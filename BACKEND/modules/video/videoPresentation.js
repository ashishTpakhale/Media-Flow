const { createHash } = require("node:crypto");

const videoFields = {
  id: true, userId: true, title: true, description: true, status: true, visibility: true,
  views: true, duration: true, thumbnailUrl: true, createdAt: true, publishedAt: true,
  user: { select: { id: true, username: true, displayName: true, avatarUrl: true, isVerified: true } },
};

function mediaPath(id, name = "") {
  return "/api/videos/media/" + encodeURIComponent(id) + "/" + name;
}

function mediaUrl(id, name) {
  const base = process.env.BACKEND_URL?.replace(/\/+$/, "") || "";
  return base + mediaPath(id, name);
}

function videoThumbnail(video) {
  if (!video.thumbnailUrl) return null;
  const version = createHash("sha256").update(video.thumbnailUrl).digest("hex").slice(0, 16);
  return mediaUrl(video.id, "thumbnail") + "?v=" + version;
}

function videoCard(video) {
  const { id, userId, title, description, status, visibility, views, duration, createdAt, publishedAt, user } = video;
  return {
    id, userId, title, description, status, visibility, views: Number(views || 0), duration, createdAt, publishedAt,
    thumbnailUrl: videoThumbnail(video),
    ...(user && { user: {
      id: user.id, username: user.username, displayName: user.displayName,
      avatarUrl: user.avatarUrl, isVerified: user.isVerified,
    } }),
  };
}

function ownerVideo(video) {
  return {
    ...videoCard(video),
    fileSize: video.fileSize, scheduledAt: video.scheduledAt, uploadProgress: video.uploadProgress,
    processingStage: video.processingStage, processingGeneration: video.processingGeneration,
    processingAttempts: video.processingAttempts,
    errorMessage: video.errorMessage ? "Video processing failed. Retry processing." : null, updatedAt: video.updatedAt,
  };
}

module.exports = { mediaPath, mediaUrl, videoCard, videoFields, videoThumbnail, ownerVideo };
