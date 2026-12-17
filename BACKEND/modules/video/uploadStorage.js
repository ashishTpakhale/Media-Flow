const { createReadStream } = require("node:fs");
const { addAbortSignal } = require("node:stream");
const { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
const { s3 } = require("../../config/s3");
const { UploadError, mimeHeader, withUploadFile, spoolUpload, verifyVideoFile } = require("./uploadPolicy");

const notFound = (error) => error.$metadata?.httpStatusCode === 404;

async function hasSealedOriginal(plan, bucket, signal) {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: plan.canonical }), { abortSignal: signal });
    if (head.ContentLength !== plan.bytes || mimeHeader(head.ContentType) !== plan.mime
      || !/^[a-zA-Z0-9+/]{43}=$/.test(head.Metadata?.sha256 || "")) {
      throw new UploadError(503, "The stored processing input could not be verified");
    }
    return head.Metadata.sha256;
  } catch (error) {
    if (notFound(error)) return false;
    throw error;
  }
}

async function sealUpload(plan, signal) {
  const Bucket = process.env.S3_RAW_BUCKET;
  if (!Bucket) throw new UploadError(503, "Upload storage is not configured");
  const existing = await hasSealedOriginal(plan, Bucket, signal);
  if (existing) return existing;

  let source;
  try {
    source = await s3.send(new GetObjectCommand({ Bucket, Key: plan.staging }), { abortSignal: signal });
  } catch (error) {
    if (notFound(error)) throw new UploadError(409, "Finish uploading the file before completing the session");
    throw error;
  }

  addAbortSignal(signal, source.Body);
  try {
    if (source.ContentLength !== plan.bytes || mimeHeader(source.ContentType) !== plan.mime) {
      throw new UploadError(422, "Stored upload does not match its declared size or media type");
    }
    return await withUploadFile(async (file) => {
      const checksum = await spoolUpload(source.Body, file, plan.bytes, signal);
      await verifyVideoFile(file, plan.type);
      signal.throwIfAborted();
      const body = createReadStream(file);
      try {
        // Write the exact bytes just verified. This key has never been signed for a client PUT.
        await s3.send(new PutObjectCommand({
          Bucket, Key: plan.canonical, Body: body, ContentLength: plan.bytes, ContentType: plan.mime,
          IfNoneMatch: "*", ChecksumSHA256: checksum, Metadata: { sha256: checksum },
        }), { abortSignal: signal });
        return checksum;
      } catch (error) {
        const status = error.$metadata?.httpStatusCode;
        if (status !== 412 && status !== 409) throw error;
        const sealed = await hasSealedOriginal(plan, Bucket, signal);
        if (!sealed) throw error;
        return sealed;
      } finally {
        body.destroy();
      }
    });
  } finally {
    source.Body.destroy();
  }
}

async function removeRawObject(key) {
  if (!key) return;
  await s3.send(new DeleteObjectCommand({ Bucket: process.env.S3_RAW_BUCKET, Key: key }),
    { abortSignal: AbortSignal.timeout(5_000) }).catch(() => console.warn("Upload object cleanup failed"));
}

module.exports = { sealUpload, removeRawObject };
