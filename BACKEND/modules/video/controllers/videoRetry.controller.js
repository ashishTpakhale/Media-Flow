const prisma = require("../../../lib/prisma");
const { createProcessingJob, MAX_MANUAL_RETRIES } = require("../../../queues/processingJobs");
const { emitVideoUpdate } = require("../../../websocket");

const retryProcessing = async (req, res) => {
  const videoId = req.params.id;
  const userId = req.user.id;
  const where = { id: videoId, userId };
  const acknowledge = () => res.json({ message: "Processing retry started", videoId, status: "PROCESSING" });

  try {
    const video = await prisma.video.findFirst({ where });
    if (!video) return res.status(404).json({ message: "Video not found" });
    if (video.status === "PROCESSING" && video.processingGeneration > 1) return acknowledge();
    if (video.status !== "PROCESSING_FAILED" || !video.originalFileUrl) {
      return res.status(400).json({ message: "Video is not retryable", status: video.status });
    }
    const generation = Math.max(1, video.processingGeneration) + 1;
    if (generation > MAX_MANUAL_RETRIES + 1) {
      return res.status(409).json({ message: "Retry limit exceeded", maxRetries: MAX_MANUAL_RETRIES });
    }

    const committed = await prisma.$transaction(async (tx) => {
      const changed = await tx.video.updateMany({
        where: { ...where, status: "PROCESSING_FAILED", processingGeneration: video.processingGeneration,
          originalFileUrl: video.originalFileUrl },
        data: { status: "PROCESSING", processingGeneration: generation, processingAttempts: 0,
          errorMessage: null, processingStage: "RETRY_QUEUED" },
      });
      if (!changed.count) return false;
      const previous = await tx.processingJob.findFirst({
        where: { videoId, generation: video.processingGeneration, jobType: "VIDEO_TRANSCODE" },
      });
      await createProcessingJob(tx, video, generation, previous?.metadata?.checksum);
      return true;
    });
    if (!committed) {
      const latest = await prisma.video.findFirst({ where });
      if (latest?.status === "PROCESSING" && latest.processingGeneration === generation) return acknowledge();
      return res.status(409).json({ message: "Video state changed. Refresh and try again." });
    }

    emitVideoUpdate(userId, videoId, {
      status: "PROCESSING", processingStage: "RETRY_QUEUED", uploadProgress: 100,
    });
    return acknowledge();
  } catch {
    return res.status(503).json({ message: "Retry processing failed. Try again." });
  }
};

module.exports = { retryProcessing };