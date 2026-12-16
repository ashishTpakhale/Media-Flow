const prisma = require("../../../lib/prisma");
const { videoQueue } = require("../../../queues/videoQueue");
const { emitVideoUpdate } = require("../../../websocket");
const { UploadError, uploadPlan, TRANSFER_TIMEOUT_MS, UPLOAD_SESSION_MS } = require("../uploadPolicy");
const { sealUpload, removeRawObject } = require("../uploadStorage");

const VERIFIED = "UPLOAD_VERIFIED";

function loadUpload(id, userId) {
  return prisma.video.findFirst({ where: { id, userId }, include: { uploadSession: true } });
}

async function acknowledgeUpload(res, video) {
  if (!video) throw new UploadError(404, "Video not found");
  if (!["PROCESSING", "PROCESSING_FAILED", "READY"].includes(video.status)) {
    throw new UploadError(409, "This upload session is no longer eligible for completion");
  }
  if (video.status === "PROCESSING" && video.processingStage === VERIFIED) {
    // Until the durable dispatcher is introduced, repeated completion can recover a failed enqueue.
    // Retrying the same BullMQ job ID cannot create a second logical job.
    await videoQueue.add("process-video", {
      videoId: video.id, userId: video.userId, s3Key: video.originalFileUrl,
    }, { jobId: video.id, attempts: 3, backoff: { type: "exponential", delay: 5000 } });
  }
  return res.json({ videoId: video.id, status: video.status });
}

async function completeUpload(req, res) {
  const videoId = req.body?.videoId;
  const userId = req.user.id;
  if (typeof videoId !== "string" || !videoId || videoId.length > 128) {
    return res.status(400).json({ message: "A valid video ID is required" });
  }
  const controller = new AbortController();
  const onClose = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", onClose);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]);

  try {
    const video = await loadUpload(videoId, userId);
    if (!video) throw new UploadError(404, "Video not found");
    if (video.status !== "UPLOADING") return await acknowledgeUpload(res, video);

    const plan = uploadPlan(video);
    try {
      await sealUpload(plan, signal);
    } catch (error) {
      // Another completion may have committed and removed staging while this request was reading it.
      const latest = await loadUpload(videoId, userId);
      if (latest?.status !== "UPLOADING") return await acknowledgeUpload(res, latest);
      throw error;
    }
    signal.throwIfAborted();

    const updated = await prisma.$transaction(async (tx) => {
      const changed = await tx.video.updateMany({
        where: { id: videoId, userId, status: "UPLOADING", originalFileUrl: video.originalFileUrl,
          uploadSession: { is: {
            id: video.uploadSession.id, status: "IN_PROGRESS", totalChunks: 1,
            createdAt: { gt: new Date(Date.now() - UPLOAD_SESSION_MS) },
          } } },
        data: { status: "PROCESSING", processingStage: VERIFIED, uploadProgress: 100, originalFileUrl: plan.canonical },
      });
      if (!changed.count) return null;
      await tx.uploadSession.update({
        where: { id: video.uploadSession.id, status: "IN_PROGRESS" },
        data: { status: "COMPLETED", completedAt: new Date(), uploadedChunks: 1, uploadedBytes: BigInt(plan.bytes) },
      });
      return { ...video, status: "PROCESSING", processingStage: VERIFIED, originalFileUrl: plan.canonical };
    });

    if (updated) {
      // Report the committed upload transition. The worker publishes its own stages.
      emitVideoUpdate(userId, videoId, { status: "PROCESSING", uploadProgress: 100 });
      await removeRawObject(plan.staging);
      return await acknowledgeUpload(res, updated);
    }
    const latest = await loadUpload(videoId, userId);
    if (!latest || ["CANCELLED", "DELETED"].includes(latest.status)) await removeRawObject(plan.canonical);
    return await acknowledgeUpload(res, latest);
  } catch (error) {
    if (res.destroyed || res.headersSent) return;
    if (error instanceof UploadError) return res.status(error.status).json({ message: error.message });
    console.warn("Upload completion could not finish");
    return res.status(503).json({ message: "Could not complete the upload. Try completion again." });
  } finally {
    res.off("close", onClose);
  }
}

module.exports = { completeUpload };
