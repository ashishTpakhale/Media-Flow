const express = require("express");
const { authMiddleware, optionalAuth } = require("../../../middleware/authMiddleware");
const { noStore, requireVideoAccess } = require("../../video/videoAccess");

const {
  getComments,
  getReplies,
  createComment,
  editComment,
  deleteComment,
  toggleCommentLike,
} = require("../../comment/controller/Comment.controller");

const router = express.Router();
const canView = requireVideoAccess();

router.get("/:id/comments", noStore, optionalAuth, canView, getComments);

router.post("/:id/comments", noStore, authMiddleware, canView, createComment);

router.put(
  "/:id/comments/:commentId",
  noStore,
  authMiddleware,
  canView,
  editComment
);

router.delete(
  "/:id/comments/:commentId",
  noStore,
  authMiddleware,
  canView,
  deleteComment
);

router.get(
  "/:id/comments/:commentId/replies",
  noStore,
  optionalAuth,
  canView,
  getReplies
);

router.post(
  "/:id/comments/:commentId/like",
  noStore,
  authMiddleware,
  canView,
  toggleCommentLike
);

module.exports = router;
