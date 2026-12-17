const { randomUUID, createHash } = require("node:crypto");
const { PutObjectCommand, HeadObjectCommand } = require("@aws-sdk/client-s3");
const prisma = require("../../../lib/prisma");
const { s3 } = require("../../../config/s3");
const { videoThumbnail } = require("../../video/videoPresentation");
const { thumbnailInput } = require("../../video/controllers/upload");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execute } = require("../../../queues/workerMedia");
const { withUploadFile, UploadError } = require("../../video/uploadPolicy");
const { enqueueCleanup, queueThumbnail } = require("../../../queues/mediaCleanup");

const eligible = ["READY", "UPLOADING", "UPLOAD_FAILED", "PROCESSING_FAILED"];

async function updateThumbnail(req, res) {
  const id = req.params.videoId;
  const userId = req.user.id;
  try {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });
    const image = thumbnailInput(req);
    const video = await prisma.video.findFirst({ where: { id, userId } });
    if (!video) return res.status(404).json({ message: "Video not found" });
    if (!eligible.includes(video.status)) return res.status(409).json({ message: "Video thumbnail is not editable now" });
    try {
      await withUploadFile(async file => {
        await fs.writeFile(file, image.buffer, { mode: 0o600 });
        const format = { "image/jpeg": "jpeg_pipe", "image/png": "png_pipe",
          "image/gif": "gif", "image/webp": "webp_pipe" }[image.type];
        const output = await execute(process.env.FFPROBE_PATH || "ffprobe", [
          "-v", "error", "-max_alloc", "67108864", "-protocol_whitelist", "file",
          "-threads", "1", "-f", format, "-select_streams", "v:0", "-read_intervals", "%+#1",
          "-show_frames", "-show_entries", "frame=width,height", "-of", "json", file,
        ], path.dirname(file), AbortSignal.timeout(15000));
        if (!JSON.parse(output).frames?.some(frame => frame.width > 0 && frame.height > 0 &&
          frame.width * frame.height <= 4096 * 2160)) throw new Error("Invalid frame");
      });
    } catch (err) {
      if (err.code === "ENOENT") return res.status(503).json({ message: "Image verification unavailable" });
      return res.status(422).json({ message: "Invalid thumbnail image" });
    }
    const key = "thumbnails/" + id + "-" + randomUUID() + ".jpg";
    const candidate = await enqueueCleanup(prisma, id, key, { kind: "thumbnail", key }, 60000);
    const Bucket = process.env.S3_PROCESSED_BUCKET;
    const checksum = createHash("sha256").update(image.buffer).digest("base64");
    const put = await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: image.buffer,
      ContentType: image.type, IfNoneMatch: "*", ChecksumSHA256: checksum }), { abortSignal: AbortSignal.timeout(15000) });
    const head = await s3.send(new HeadObjectCommand({ Bucket, Key: key, IfMatch: put.ETag,
      ChecksumMode: "ENABLED" }), { abortSignal: AbortSignal.timeout(15000) });
    if (head.ContentLength !== image.buffer.length || !head.ETag || head.ETag !== put.ETag ||
      (head.ChecksumSHA256 && head.ChecksumSHA256 !== checksum)) throw new Error("Thumbnail verification failed");

    const changed = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Video" WHERE id = ${id} FOR UPDATE`;
      const current = await tx.video.findFirst({ where: { id, userId, status: { in: eligible } } });
      if (!current || current.thumbnailUrl !== video.thumbnailUrl) return false;
      // The candidate cleanup must still be unclaimed before the reference can become visible.
      const reserved = await tx.processingJob.deleteMany({ where: { id: candidate.id, status: "PENDING",
        dispatchedAt: { gt: new Date() } } });
      if (!reserved.count) return false;
      await queueThumbnail(tx, current);
      await tx.video.update({ where: { id }, data: { thumbnailUrl: key } });
      return true;
    });
    if (!changed) return res.status(409).json({ message: "Video changed. Try again." });
    return res.json({ message: "Thumbnail replaced successfully", thumbnailUrl: videoThumbnail({ id, thumbnailUrl: key }) });
  } catch (err) {
    if (err instanceof UploadError) return res.status(err.status).json({ message: err.message });
    return res.status(503).json({ message: "Failed to update thumbnail" });
  }
}

async function deleteThumbnail(req, res) {
  const id = req.params.videoId;
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Video" WHERE id = ${id} FOR UPDATE`;
      const video = await tx.video.findFirst({ where: { id, userId: req.user.id } });
      if (!video) return null;
      if (!eligible.includes(video.status)) return false;
      await queueThumbnail(tx, video);
      await tx.video.update({ where: { id }, data: { thumbnailUrl: null } });
      return true;
    });
    if (result === null) return res.status(404).json({ message: "Video not found" });
    if (!result) return res.status(409).json({ message: "Video thumbnail is not editable now" });
    return res.json({ message: "Thumbnail removed successfully" });
  } catch {
    return res.status(503).json({ message: "Failed to remove thumbnail" });
  }
}

module.exports = { updateThumbnail, deleteThumbnail };
