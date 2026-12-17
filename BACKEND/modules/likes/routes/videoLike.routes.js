const express = require("express");
const { authMiddleware, optionalAuth } = require("../../../middleware/authMiddleware");
const { noStore, requireVideoAccess } = require("../../video/videoAccess");

const {
  likedvideos,
  likeVideo,
  unlikeVideo,
  getVideoLikes,
} = require("../controller/likedvideo.Controller");

const router = express.Router();

router.get(
  "/likedvideos",
  noStore,
  authMiddleware,
  likedvideos
);

router.post(
  "/like/:videoId",
  noStore,
  authMiddleware,
  requireVideoAccess("videoId"),
  likeVideo
);

router.delete(
  "/like/:videoId",
  noStore,
  authMiddleware,
  requireVideoAccess("videoId"),
  unlikeVideo
);

router.get(
  "/:id/likes",
  noStore,
  optionalAuth,
  requireVideoAccess(),
  getVideoLikes
);

module.exports = router;
