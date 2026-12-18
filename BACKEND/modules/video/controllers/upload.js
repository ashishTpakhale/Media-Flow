const { randomUUID } = require("node:crypto");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const { enqueueCleanup } = require("../../../queues/mediaCleanup");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const prisma = require("../../../lib/prisma");
const { s3 } = require("../../../config/s3");
const {
  stagingKey, originalKey, uploadMetadata, UploadError,
  UPLOAD_URL_SECONDS,
} = require("../uploadPolicy");

const { thumbnailInput, verifyImage } = require("../imagePolicy");
const { freeTierEnabled, FREE_TIER_VIDEO_LIMIT, FREE_TIER_OWNER_VIDEO_LIMIT } = require("../../../config/freeTier");

async function createUpload(req, res) {
  let storedThumbnail;
  let candidate;
  try {
    const { title, description, originalName, mime, bytes, type } = uploadMetadata(req.body || {});
    const image = thumbnailInput(req);
    if (image) await verifyImage(image);
    const rawBucket = process.env.S3_RAW_BUCKET;
    const imageBucket = process.env.S3_PROCESSED_BUCKET;
    if (!process.env.S3_ENDPOINT || !rawBucket || (image && !imageBucket)) {
      throw new UploadError(503, "Upload storage is not configured");
    }

    const videoId = randomUUID();
    const sessionId = randomUUID();
    const staging = stagingKey(videoId, sessionId);
    const s3Key = originalKey(videoId, sessionId, type);
    const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({
      Bucket: rawBucket, Key: staging, ContentType: mime, ContentLength: bytes,
    }), { expiresIn: UPLOAD_URL_SECONDS, signableHeaders: new Set(["content-type", "content-length"]) });

    if (image) {
      const key = "thumbnails/" + videoId + ".jpg";
      candidate = await enqueueCleanup(prisma, videoId, key, { kind: "thumbnail", key }, 60000);
      await s3.send(new PutObjectCommand({
        Bucket: imageBucket, Key: key, Body: image.buffer, ContentType: image.type,
      }), { abortSignal: AbortSignal.timeout(15_000) });
      storedThumbnail = { Bucket: imageBucket, Key: key };
    }

    const demo = freeTierEnabled();
    await prisma.$transaction(async tx => {
      if (demo) {
        const total = await tx.video.count();
        const owned = await tx.video.count({ where: { userId: req.user.id } });
        if (total >= FREE_TIER_VIDEO_LIMIT || owned >= FREE_TIER_OWNER_VIDEO_LIMIT) {
          throw new UploadError(409, "Demo video capacity reached. Delete a video before uploading again.");
        }
      }
      if (candidate) {
        const reserved = await tx.processingJob.deleteMany({ where: { id: candidate.id, status: "PENDING", dispatchedAt: { gt: new Date() } } });
        if (!reserved.count) throw new Error("Thumbnail reservation expired");
      }
      await tx.video.create({ data: {
        id: videoId, userId: req.user.id, title, description, originalName, mimeType: mime,
        status: "UPLOADING", visibility: "PRIVATE", originalFileUrl: s3Key, fileSize: String(bytes),
        thumbnailUrl: storedThumbnail?.Key ?? null,
        uploadSession: { create: {
          id: sessionId, tempPath: staging, totalChunks: 1,
          chunkSize: BigInt(bytes), totalSize: BigInt(bytes), status: "IN_PROGRESS",
        } },
      } });
    }, demo ? { isolationLevel: "Serializable" } : undefined);
    return res.json({ videoId, uploadUrl, s3Key: staging, uploadHeaders: { "Content-Type": mime } });
  } catch (error) {
    if (error instanceof UploadError) return res.status(error.status).json({ message: error.message });
    console.warn("Upload initialization failed");
    return res.status(503).json({ message: "Could not initialize the upload. Try again." });
  }
}

module.exports = { createUpload };
