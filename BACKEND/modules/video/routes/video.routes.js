const express = require("express");
const { createUpload } = require("../controllers/upload");
const { completeUpload } = require("../controllers/completeUpload");
const { updateUploadProgress } = require("../controllers/uploadProgress.controller");
const {
  getVideoById,
  getStreamUrl,
  getMediaObject,
} = require("../controllers/video.controller");
const { authMiddleware, optionalAuth } = require("../../../middleware/authMiddleware");
const { noStore, requireVideoAccess } = require("../videoAccess");
const { cancelVideo } = require("../controllers/videoCancel.controller");
const { deleteVideo } = require("../controllers/videoDelete.controller");
const { updateVideo } = require("../controllers/videoUpdate.controller");
const { retryProcessing } = require("../controllers/videoRetry.controller");
const { getRecommendationsForVideo } = require("../../recommendation/services/videoRecommendation.service");
const { recordView } = require("../controllers/recordView.controller");
const { getWatchRecommendations } = require("../../recommendation/controller/recommend.controller");
const { getAutoplayNext } = require("../../recommendation/controller/autoplay.controller");
const { likedvideos, likeVideo, unlikeVideo, getVideoLikes } = require("../../likes/controller/likedvideo.Controller");
const {
  getComments,
  getReplies,
  createComment,
  editComment,
  deleteComment,
  toggleCommentLike,
} = require("../../comment/controller/Comment.controller");
const multer = require("multer");
const upload = multer({ storage: multer.memoryStorage() });

const router = express.Router();
router.use(noStore);
const canView = requireVideoAccess();
const canViewFromVideoId = requireVideoAccess("videoId");

// liked videos routes FIRST
router.get("/likedvideos", authMiddleware, likedvideos);
router.post("/like/:videoId", authMiddleware, canViewFromVideoId, likeVideo);
router.delete("/like/:videoId", authMiddleware, canViewFromVideoId, unlikeVideo);

const {
  initChunkSession,
  getChunkUploadUrl,
  recordChunkUploaded,
} = require("../controllers/chunkUpload.controller");
const { directUploadFile } = require("../controllers/directUpload.controller");

// Upload endpoints
router.post("/upload/init", authMiddleware, upload.single("thumbnail"), createUpload);
router.post("/upload/complete", authMiddleware, completeUpload);
router.put("/upload/progress/:videoId", authMiddleware, updateUploadProgress);
router.put("/upload/direct-file/:videoId", authMiddleware, directUploadFile);

// Chunked Upload endpoints (supports UploadSession & UploadChunk schema)
router.post("/upload/chunk-init", authMiddleware, initChunkSession);
router.post("/upload/chunk-url", authMiddleware, getChunkUploadUrl);
router.post("/upload/chunk-complete", authMiddleware, recordChunkUploaded);

// Video endpoints
router.get("/stream/:id", optionalAuth, getStreamUrl);
router.get("/media/:id/:file", optionalAuth, getMediaObject);
router.get("/:id", optionalAuth, getVideoById);

router.post("/:id/cancel", authMiddleware, cancelVideo);
router.delete("/:id", authMiddleware, deleteVideo);
router.put("/:id", authMiddleware, updateVideo);

router.get("/:id/recommendations", optionalAuth, canView, getRecommendationsForVideo);
router.get("/:id/autoplay", authMiddleware, canView, getAutoplayNext);

router.post("/:id/view", authMiddleware, canView, recordView);
router.get("/:id/recommend", optionalAuth, canView, getWatchRecommendations);

router.post("/:id/retry-processing", authMiddleware, retryProcessing);
router.get("/:id/likes", optionalAuth, canView, getVideoLikes);

// ─── COMMENT ROUTES ────────────────────────────────────────────────────────────
router.get("/:id/comments", optionalAuth, canView, getComments);
router.post("/:id/comments", authMiddleware, canView, createComment);
router.put("/:id/comments/:commentId", authMiddleware, canView, editComment);
router.delete("/:id/comments/:commentId", authMiddleware, canView, deleteComment);
router.get("/:id/comments/:commentId/replies", optionalAuth, canView, getReplies);
router.post("/:id/comments/:commentId/like", authMiddleware, canView, toggleCommentLike);

module.exports = router;
