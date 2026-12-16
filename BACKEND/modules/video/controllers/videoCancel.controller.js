const { PrismaClient } = require("@prisma/client");
const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { videoQueue } = require("../../../queues/videoQueue");
const { s3 } = require("../../../config/s3");
const { removeRawObject } = require("../uploadStorage");
const { stagingKey } = require("../uploadPolicy");

const prisma = new PrismaClient();

const cancelVideo = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const video = await prisma.video.findUnique({ where: { id } });

    if (!video || video.userId !== userId) {
      return res.status(404).json({ message: "Video not found" });
    }

    if (!["UPLOADING", "PROCESSING"].includes(video.status)) {
      return res.status(400).json({ message: "Cannot cancel video now" });
    }

    if (video.status === "UPLOADING") {
      const cancelled = await prisma.$transaction(async (tx) => {
        const result = await tx.video.updateMany({
          where: { id, userId, status: "UPLOADING" },
          data: { status: "CANCELLED", visibility: "PRIVATE" },
        });
        if (!result.count) return false;
        const session = await tx.uploadSession.findUnique({ where: { videoId: id } });
        await tx.uploadSession.updateMany({
          where: { videoId: id, status: "IN_PROGRESS" }, data: { status: "CANCELLED" },
        });
        return { staging: session?.tempPath === stagingKey(id, session?.id) ? session.tempPath : null };
      });
      if (!cancelled) return res.status(409).json({ message: "The upload state changed. Refresh and try again." });
      await Promise.all([removeRawObject(cancelled.staging), removeRawObject(video.originalFileUrl)]);
      const { emitVideoUpdate } = require("../../../websocket");
      emitVideoUpdate(userId, id, { status: "CANCELLED", message: "Video upload was cancelled by user" });
      return res.json({ message: "Video cancelled", status: "CANCELLED" });
    }

    // Remove queue job if exists
    await videoQueue.remove(id).catch(() => {});

    // Delete raw file
    if (video.originalFileUrl) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: process.env.S3_RAW_BUCKET,
          Key: video.originalFileUrl,
        })
      ).catch(() => {});
    }

    await prisma.video.update({
      where: { id },
      data: { status: "CANCELLED", visibility: "PRIVATE" },
    });

    await prisma.uploadSession.updateMany({
      where: { videoId: id },
      data: { status: "CANCELLED" },
    }).catch(() => {});

    const { emitVideoUpdate } = require("../../../websocket");
    emitVideoUpdate(userId, id, {
      status: "CANCELLED",
      message: "Video upload was cancelled by user",
    });

    res.json({ message: "Video cancelled", status: "CANCELLED" });
  } catch {
    return res.status(503).json({ message: "Could not cancel the upload. Try again." });
  }
};

module.exports = { cancelVideo };
