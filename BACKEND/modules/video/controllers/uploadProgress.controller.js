const prisma = require("../../../lib/prisma");
const { emitVideoUpdate } = require("../../../websocket");
const { UPLOAD_SESSION_MS } = require("../uploadPolicy");

async function updateUploadProgress(req, res) {
  const { videoId } = req.params;
  const userId = req.user.id;
  const { progress } = req.body || {};
  if (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0 || progress > 100) {
    return res.status(400).json({ message: "Invalid progress value" });
  }

  try {
    const uploadProgress = Math.min(99, Math.floor(progress));
    const result = await prisma.video.updateMany({
      where: { id: videoId, userId, status: "UPLOADING", uploadProgress: { lt: uploadProgress },
        uploadSession: { is: {
          status: "IN_PROGRESS", totalChunks: 1, createdAt: { gt: new Date(Date.now() - UPLOAD_SESSION_MS) },
        } } },
      data: { uploadProgress },
    });
    if (result.count) emitVideoUpdate(userId, videoId, { uploadProgress, status: "UPLOADING" });
    else if (!await prisma.video.findFirst({ where: { id: videoId, userId }, select: { id: true } })) {
      return res.status(404).json({ message: "Video not found" });
    }
    return res.json({ success: true });
  } catch {
    return res.status(503).json({ message: "Could not update upload progress" });
  }
}

module.exports = { updateUploadProgress };
