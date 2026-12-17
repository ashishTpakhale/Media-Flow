const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();
const { withAccessibleVideo } = require("../../video/videoAccess");

// Base include for a comment (NO commentLikes — avoids crash before migration)
const commentInclude = (videoId) => ({
  user: {
    select: { id: true, username: true, displayName: true, avatarUrl: true },
  },
  _count: { select: { replies: { where: { videoId } } } },
});

// ─── GET COMMENTS ──────────────────────────────────────────────────────────────
const getComments = async (req, res) => {
  try {
    const { id: videoId } = req.params;
    const page = Math.min(10000, Math.max(1, parseInt(req.query.page, 10) || 1));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const sort = req.query.sort || "newest";
    const skip = (page - 1) * limit;
    const userId = req.user?.id;

    const orderBy =
      sort === "top"
        ? [{ likes: "desc" }, { createdAt: "desc" }]
        : [{ isPinned: "desc" }, { createdAt: "desc" }];

    const [comments, total] = await Promise.all([
      prisma.comment.findMany({
        where: { videoId, parentId: null },
        orderBy,
        skip,
        take: limit,
        include: {
          ...commentInclude(videoId),
          replies: {
            where: { videoId },
            orderBy: { createdAt: "asc" },
            take: 3,
            include: commentInclude(videoId),
          },
        },
      }),
      prisma.comment.count({ where: { videoId, parentId: null } }),
    ]);

    // Attach isLikedByUser per comment (batch lookup)
    const allCommentIds = [
      ...comments.map((c) => c.id),
      ...comments.flatMap((c) => c.replies.map((r) => r.id)),
    ];

    let likedSet = new Set();
    if (userId && allCommentIds.length > 0) {
      try {
        const liked = await prisma.commentLike.findMany({
          where: { userId, commentId: { in: allCommentIds } },
          select: { commentId: true },
        });
        likedSet = new Set(liked.map((l) => l.commentId));
      } catch {
        // commentLike table not migrated yet — safe to skip
      }
    }

    const shaped = comments.map((c) => ({
      ...c,
      isLikedByUser: likedSet.has(c.id),
      replies: c.replies.map((r) => ({ ...r, isLikedByUser: likedSet.has(r.id) })),
    }));

    res.json({
      comments: shaped,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + limit < total,
      },
    });
  } catch (err) {
    console.error("getComments error:");
    res.status(500).json({ error: "Failed to fetch comments" });
  }
};

// ─── GET REPLIES ───────────────────────────────────────────────────────────────
const getReplies = async (req, res) => {
  try {
    const { id: videoId, commentId } = req.params;
    const page = Math.min(10000, Math.max(1, parseInt(req.query.page, 10) || 1));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const skip = (page - 1) * limit;
    const userId = req.user?.id;

    const parent = await prisma.comment.findFirst({ where: { id: commentId, videoId }, select: { id: true } });
    if (!parent) return res.status(404).json({ error: "Comment not found" });

    const [replies, total] = await Promise.all([
      prisma.comment.findMany({
        where: { parentId: commentId, videoId },
        orderBy: { createdAt: "asc" },
        skip,
        take: limit,
        include: commentInclude(videoId),
      }),
      prisma.comment.count({ where: { parentId: commentId, videoId } }),
    ]);

    let likedSet = new Set();
    if (userId && replies.length > 0) {
      try {
        const liked = await prisma.commentLike.findMany({
          where: { userId, commentId: { in: replies.map((r) => r.id) } },
          select: { commentId: true },
        });
        likedSet = new Set(liked.map((l) => l.commentId));
      } catch {}
    }

    res.json({
      replies: replies.map((r) => ({ ...r, isLikedByUser: likedSet.has(r.id) })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + limit < total,
      },
    });
  } catch (err) {
    console.error("getReplies error:");
    res.status(500).json({ error: "Failed to fetch replies" });
  }
};

// ─── CREATE COMMENT ────────────────────────────────────────────────────────────
const createComment = async (req, res) => {
  try {
    const { id: videoId } = req.params;
    const userId = req.user.id;
    const { content, parentId } = req.body || {};

    if (typeof content !== "string" || !content.trim()) return res.status(400).json({ error: "Comment content is required" });
    if (content.trim().length > 2000) return res.status(400).json({ error: "Comment too long (max 2000 chars)" });

    if (parentId !== undefined && parentId !== null && (typeof parentId !== "string" || !parentId)) {
      return res.status(400).json({ error: "Invalid parent comment" });
    }
    const result = await withAccessibleVideo(prisma, videoId, userId, async tx => {
      if (parentId && !await tx.comment.findFirst({ where: { id: parentId, videoId }, select: { id: true } })) {
        return { status: 404, body: { error: "Parent comment not found" } };
      }
      const comment = await tx.comment.create({
        data: { content: content.trim(), userId, videoId, parentId: parentId || null },
        include: commentInclude(videoId),
      });
      return { status: 201, body: { ...comment, isLikedByUser: false } };
    });
    if (!result) return res.status(404).json({ message: "Video not found" });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("createComment error:");
    res.status(500).json({ error: "Failed to create comment" });
  }
};

// ─── EDIT COMMENT ──────────────────────────────────────────────────────────────
const editComment = async (req, res) => {
  try {
    const { id: videoId, commentId } = req.params;
    const userId = req.user.id;
    const { content } = req.body || {};

    if (typeof content !== "string" || !content.trim()) return res.status(400).json({ error: "Comment content is required" });
    if (content.trim().length > 2000) return res.status(400).json({ error: "Comment too long (max 2000 chars)" });

    const result = await withAccessibleVideo(prisma, videoId, userId, async tx => {
      const comment = await tx.comment.findFirst({ where: { id: commentId, videoId } });
      if (!comment) return { status: 404, body: { error: "Comment not found" } };
      if (comment.userId !== userId) return { status: 403, body: { error: "Not authorized" } };
      const updated = await tx.comment.update({
        where: { id: commentId }, data: { content: content.trim(), isEdited: true },
        include: commentInclude(videoId),
      });
      const liked = await tx.commentLike.findUnique({ where: { userId_commentId: { userId, commentId } } });
      return { status: 200, body: { ...updated, isLikedByUser: Boolean(liked) } };
    });
    if (!result) return res.status(404).json({ message: "Video not found" });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("editComment error:");
    res.status(500).json({ error: "Failed to edit comment" });
  }
};

// ─── DELETE COMMENT ────────────────────────────────────────────────────────────
const deleteComment = async (req, res) => {
  try {
    const { id: videoId, commentId } = req.params;
    const userId = req.user.id;

    const result = await withAccessibleVideo(prisma, videoId, userId, async (tx, video) => {
      const comment = await tx.comment.findFirst({ where: { id: commentId, videoId } });
      if (!comment) return { status: 404, body: { error: "Comment not found" } };
      if (comment.userId !== userId && video.userId !== userId) {
        return { status: 403, body: { error: "Not authorized" } };
      }
      await tx.comment.delete({ where: { id: commentId } });
      return { status: 200, body: { success: true } };
    });
    if (!result) return res.status(404).json({ message: "Video not found" });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("deleteComment error:");
    res.status(500).json({ error: "Failed to delete comment" });
  }
};

// ─── TOGGLE COMMENT LIKE ───────────────────────────────────────────────────────
const toggleCommentLike = async (req, res) => {
  try {
    const { id: videoId, commentId } = req.params;
    const userId = req.user.id;

    const result = await withAccessibleVideo(prisma, videoId, userId, async tx => {
      const comment = await tx.comment.findFirst({ where: { id: commentId, videoId } });
      if (!comment) return { missing: true };
      const existing = await tx.commentLike.findUnique({
        where: { userId_commentId: { userId, commentId } },
      });

      if (existing) {
        await tx.commentLike.delete({ where: { userId_commentId: { userId, commentId } } });
        const updated = await tx.comment.update({
          where: { id: commentId },
          data: { likes: Math.max(0, comment.likes - 1) },
          select: { likes: true },
        });
        return { liked: false, likes: Math.max(0, updated.likes) };
      } else {
        await tx.commentLike.create({ data: { userId, commentId } });
        const updated = await tx.comment.update({
          where: { id: commentId },
          data: { likes: { increment: 1 } },
          select: { likes: true },
        });
        return { liked: true, likes: updated.likes };
      }
    });

    if (!result) return res.status(404).json({ message: "Video not found" });
    if (result.missing) return res.status(404).json({ error: "Comment not found" });
    res.json(result);

  } catch (err) {
    console.error("toggleCommentLike error:");
    res.status(500).json({ error: "Failed to toggle like" });
  }
};

module.exports = {
  getComments,
  getReplies,
  createComment,
  editComment,
  deleteComment,
  toggleCommentLike,
};