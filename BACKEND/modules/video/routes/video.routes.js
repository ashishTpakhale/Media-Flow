const express = require("express");
const { createUpload } = require("../controllers/upload");
const { completeUpload } = require("../controllers/completeUpload");
const { updateUploadProgress } = require("../controllers/uploadProgress.controller");
const {
  getVideoById,
  getOwnerVideoStatus,
  getStreamUrl,
  getMediaObject,
} = require("../controllers/video.controller");
const { freeTierLimit } = require("../../auth/routes/authRateLimit");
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
const likeRoutes = require("../../likes/routes/videoLike.routes");
const commentRoutes = require("../../comment/routes/comment.routes");
const multer = require("multer");
const { MAX_THUMBNAIL_BYTES } = require("../uploadPolicy");
const thumbnail = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_THUMBNAIL_BYTES, files: 1, fields: 8, parts: 10, fieldSize: 16 * 1024 },
}).single("thumbnail");

function readUploadFields(req, res, next) {
  thumbnail(req, res, (error) => {
    if (!error) return next();
    if (error.code === "LIMIT_FILE_SIZE") return res.status(413).json({ message: "Thumbnail exceeds the 5 MiB limit" });
    return res.status(400).json({ message: "Invalid multipart upload metadata" });
  });
}

const router = express.Router();
router.use(noStore);
const canView = requireVideoAccess();

// Register the static liked-videos route before the parameterized video route.
router.use(likeRoutes);

const { directUploadFile } = require("../controllers/directUpload.controller");

// Upload endpoints
router.post("/upload/init", authMiddleware, freeTierLimit("upload"), readUploadFields, createUpload);
router.post("/upload/complete", authMiddleware, freeTierLimit("transfer"), completeUpload);
router.put("/upload/progress/:videoId", authMiddleware, updateUploadProgress);
router.put("/upload/direct-file/:videoId", authMiddleware, freeTierLimit("transfer"), directUploadFile);

router.post(["/upload/chunk-init", "/upload/chunk-url", "/upload/chunk-complete"], authMiddleware,
  (req, res) => res.status(410).json({ message: "Chunked uploads are disabled. Use single-file upload." }));

// Video endpoints
router.get("/stream/:id", optionalAuth, getStreamUrl);
router.get("/media/:id/:file", freeTierLimit("media"), optionalAuth, getMediaObject);
router.get("/:id/status", authMiddleware, getOwnerVideoStatus);
router.get("/:id", optionalAuth, getVideoById);

router.post("/:id/cancel", authMiddleware, cancelVideo);
router.delete("/:id", authMiddleware, deleteVideo);
router.put("/:id", authMiddleware, updateVideo);

router.get("/:id/recommendations", optionalAuth, canView, getRecommendationsForVideo);
router.get("/:id/autoplay", authMiddleware, canView, getAutoplayNext);

router.post("/:id/view", authMiddleware, canView, recordView);
router.get("/:id/recommend", optionalAuth, canView, getWatchRecommendations);

router.post("/:id/retry-processing", authMiddleware, freeTierLimit("retry"), retryProcessing);

// ─── COMMENT ROUTES ────────────────────────────────────────────────────────────
router.use(commentRoutes);

module.exports = router;
