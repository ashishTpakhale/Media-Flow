const { randomUUID } = require("node:crypto");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const { enqueueCleanup } = require("../../../queues/mediaCleanup");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const prisma = require("../../../lib/prisma");
const { s3 } = require("../../../config/s3");
const {
  stagingKey, originalKey, uploadMetadata, mimeHeader, UploadError,
  MAX_THUMBNAIL_BYTES, UPLOAD_URL_SECONDS,
} = require("../uploadPolicy");

function thumbnailInput(req) {
  if (req.body?.thumbnailUrl !== undefined) {
    throw new UploadError(400, "Remote thumbnail URLs are disabled. Upload an image instead");
  }

  let file = req.file;
  if (!file && req.body?.thumbnailBase64 !== undefined) {
    const data = req.body.thumbnailBase64;
    if (typeof data !== "string" || data.length > Math.ceil(MAX_THUMBNAIL_BYTES / 3) * 4 + 64) {
      throw new UploadError(413, "Thumbnail exceeds the 5 MiB limit");
    }
    const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,([a-z0-9+/]+={0,2})$/i.exec(data);
    if (!match || match[2].length % 4 !== 0) throw new UploadError(415, "Invalid thumbnail data");
    file = { buffer: Buffer.from(match[2], "base64"), mimetype: match[1] };
  }
  if (!file) return null;

  const { buffer } = file;
  if (buffer.length > MAX_THUMBNAIL_BYTES) throw new UploadError(413, "Thumbnail exceeds the 5 MiB limit");
  const type = mimeHeader(file.mimetype);
  const supported =
    (type === "image/jpeg" && buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
    || (type === "image/png" && buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    || (type === "image/gif" && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6)))
    || (type === "image/webp" && buffer.toString("ascii", 0, 4) === "RIFF"
      && buffer.toString("ascii", 8, 12) === "WEBP");
  if (!supported) throw new UploadError(415, "Thumbnail must be a JPEG, PNG, GIF or WebP image");
  return { buffer, type };
}

async function createUpload(req, res) {
  let storedThumbnail;
  let candidate;
  try {
    const { title, description, originalName, mime, bytes, type } = uploadMetadata(req.body || {});
    const image = thumbnailInput(req);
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

    await prisma.$transaction(async tx => {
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
    });
    return res.json({ videoId, uploadUrl, s3Key: staging, uploadHeaders: { "Content-Type": mime } });
  } catch (error) {
    if (error instanceof UploadError) return res.status(error.status).json({ message: error.message });
    console.warn("Upload initialization failed");
    return res.status(503).json({ message: "Could not initialize the upload. Try again." });
  }
}

module.exports = { createUpload, thumbnailInput };
