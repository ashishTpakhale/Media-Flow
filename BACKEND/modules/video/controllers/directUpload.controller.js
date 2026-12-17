const { createReadStream } = require("node:fs");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const prisma = require("../../../lib/prisma");
const { s3 } = require("../../../config/s3");
const {
  UploadError, uploadPlan, mimeHeader, withUploadFile, spoolUpload, verifyVideoFile,
  TRANSFER_TIMEOUT_MS, UPLOAD_SESSION_MS,
} = require("../uploadPolicy");

async function directUploadFile(req, res) {
  const { videoId } = req.params;
  const userId = req.user.id;
  const controller = new AbortController();
  const onClose = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", onClose);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]);

  try {
    const video = await prisma.video.findFirst({
      where: { id: videoId, userId }, include: { uploadSession: true },
    });
    if (!video) throw new UploadError(404, "Video not found");
    const plan = uploadPlan(video);
    const length = req.headers["content-length"];
    if (length !== undefined && Number(length) > plan.bytes) throw new UploadError(413, "Upload exceeds its declared size");
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) !== plan.bytes)) {
      throw new UploadError(422, "Upload length does not match the session");
    }
    if (mimeHeader(req.headers["content-type"]) !== plan.mime) {
      throw new UploadError(415, "Upload type does not match the session");
    }

    await withUploadFile(async (file) => {
      // Keep the HTTP connection available for an error response when validation stops the read early.
      const checksum = await spoolUpload(req.iterator({ destroyOnReturn: false }), file, plan.bytes, signal);
      await verifyVideoFile(file, plan.type);
      const active = await prisma.video.findFirst({
        where: { id: videoId, userId, status: "UPLOADING",
          uploadSession: { is: {
            id: video.uploadSession.id, status: "IN_PROGRESS",
            createdAt: { gt: new Date(Date.now() - UPLOAD_SESSION_MS) },
          } } },
        select: { id: true },
      });
      if (!active) throw new UploadError(409, "This upload session is closed");

      // Legacy sessions used the old upload location. Completion still seals that object to a different key.
      const body = createReadStream(file);
      try {
        await s3.send(new PutObjectCommand({
          Bucket: process.env.S3_RAW_BUCKET, Key: plan.staging, Body: body,
          ContentLength: plan.bytes, ContentType: plan.mime, ChecksumSHA256: checksum,
        }), { abortSignal: signal });
      } finally {
        body.destroy();
      }
    });

    return res.json({ success: true, videoId });
  } catch (error) {
    if (res.destroyed || res.headersSent) return;
    if (!req.readableEnded) res.set("Connection", "close");
    if (error instanceof UploadError) return res.status(error.status).json({ message: error.message });
    console.warn("Fallback video upload failed");
    const message = process.env.NODE_ENV === "development"
      ? "Upload failed. Check that local object storage is running and try again."
      : "Upload is temporarily unavailable. Try again.";
    return res.status(503).json({ message, code: "UPLOAD_UNAVAILABLE" });
  } finally {
    res.off("close", onClose);
  }
}

module.exports = { directUploadFile };
