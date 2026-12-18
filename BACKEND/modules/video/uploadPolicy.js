const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { mkdtemp, rm, rmdir, open } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const { freeTierEnabled, FREE_TIER_UPLOAD_BYTES } = require("../../config/freeTier");

const run = promisify(execFile);
const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;
const MAX_THUMBNAIL_BYTES = 5 * 1024 ** 2;
const UPLOAD_SESSION_MS = 24 * 60 * 60 * 1000;
const UPLOAD_URL_SECONDS = 15 * 60;
const TRANSFER_TIMEOUT_MS = 30 * 60 * 1000;
const types = {
  "video/mp4": { ext: "mp4", extensions: ["mp4", "m4v"], demuxer: "mov" },
  "video/quicktime": { ext: "mov", extensions: ["mov", "qt"], demuxer: "mov" },
  "video/webm": { ext: "webm", extensions: ["webm"], demuxer: "matroska" },
  "video/x-matroska": { ext: "mkv", extensions: ["mkv"], demuxer: "matroska" },
  "video/x-msvideo": { ext: "avi", extensions: ["avi"], demuxer: "avi" },
};
const mimeFromExtension = Object.fromEntries(Object.entries(types).flatMap(([mime, info]) =>
  info.extensions.map((ext) => [ext, mime])));

class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function mimeHeader(value) {
  return typeof value === "string" ? value.split(";")[0].trim().toLowerCase() : "";
}

function fileSize(value) {
  const bytes = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))
    ? Number(value) : NaN;
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new UploadError(400, "File size must be a positive whole number");
  if (bytes > (freeTierEnabled() ? FREE_TIER_UPLOAD_BYTES : MAX_UPLOAD_BYTES)) {
    throw new UploadError(413, freeTierEnabled() ? "Video exceeds the 100 MiB demo upload limit" : "Video exceeds the 5 GiB upload limit");
  }
  return bytes;
}

function uploadMetadata(body) {
  const title = typeof body.title === "string" && body.title.trim();
  const description = body.description ?? "";
  if (!title || title.length > 200 || typeof description !== "string" || description.length > 4000) {
    throw new UploadError(400, "Supply a title of up to 200 characters and a description of up to 4000 characters");
  }
  const suppliedName = body.originalName;
  if (suppliedName !== undefined && (typeof suppliedName !== "string" || !suppliedName.trim()
    || Buffer.byteLength(suppliedName) > 180 || /[\\/\p{Cc}\p{Cf}]/u.test(suppliedName)
    || /^\.+$/.test(suppliedName.trim()))) {
    throw new UploadError(400, "Supply a safe filename without paths or control characters");
  }
  const extension = suppliedName?.trim().match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (body.mimeType != null && typeof body.mimeType !== "string") {
    throw new UploadError(400, "Invalid declared media type");
  }
  const declared = mimeHeader(body.mimeType);
  const mime = declared && declared !== "application/octet-stream" ? declared : mimeFromExtension[extension];
  const type = Object.hasOwn(types, mime) && types[mime];
  if (!type || (suppliedName && !type.extensions.includes(extension))) {
    throw new UploadError(415, "Use a matching MP4, MOV, WebM, MKV or AVI filename and media type");
  }
  return { title, description, originalName: suppliedName?.trim() || "video." + type.ext,
    mime, bytes: fileSize(body.fileSize), type };
}

const stagingKey = (id, sessionId) => "staging/" + id + "/" + sessionId;
const originalKey = (id, sessionId, type) => "raw/" + id + "/sealed/" + sessionId + "/original." + type.ext;

function uploadPlan(video) {
  const session = video.uploadSession;
  if (video.status !== "UPLOADING" || session?.status !== "IN_PROGRESS" || session.totalChunks !== 1) {
    throw new UploadError(409, "This upload session is closed or no longer supported");
  }
  if (Date.now() - session.createdAt.getTime() >= UPLOAD_SESSION_MS) {
    throw new UploadError(409, "Upload session expired. Start a new upload");
  }
  const mime = mimeHeader(video.mimeType);
  const type = Object.hasOwn(types, mime) && types[mime];
  const bytes = Number(session.totalSize);
  if (!type || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_UPLOAD_BYTES
    || typeof video.fileSize !== "string" || !/^\d+$/.test(video.fileSize) || Number(video.fileSize) !== bytes) {
    throw new UploadError(409, "Upload metadata is inconsistent. Start a new upload");
  }
  const canonical = originalKey(video.id, session.id, type);
  const staging = stagingKey(video.id, session.id);
  if (session.tempPath === staging && video.originalFileUrl === canonical) {
    return { bytes, mime, type, staging, canonical };
  }
  // Pre-existing single-file sessions used the original key as their upload target.
  if (session.tempPath === null && video.originalFileUrl?.startsWith("raw/" + video.id + "/")
    && video.originalFileUrl !== canonical) {
    return { bytes, mime, type, staging: video.originalFileUrl, canonical };
  }
  throw new UploadError(409, "Unrecognized upload session. Start a new upload");
}

let activeUploads = 0;
async function withUploadFile(handler) {
  if (activeUploads >= (freeTierEnabled() ? 2 : 4)) throw new UploadError(503, "Media verification is busy. Try again.");
  activeUploads++;
  let directory;
  try { directory = await mkdtemp(path.join(os.tmpdir(), "mediaflow-upload-")); } catch (error) { activeUploads--; throw error; }
  const file = path.join(directory, "video");
  try {
    return await handler(file);
  } finally {
    try {
      await rm(file, { force: true });
      await rmdir(directory);
    } catch {
      console.warn("Temporary upload cleanup failed");
    } finally { activeUploads--; }
  }
}

async function spoolUpload(input, file, expectedBytes, signal) {
  let total = 0;
  const hash = createHash("sha256");
  async function* bounded() {
    for await (const chunk of input) {
      total += chunk.length;
      if (total > expectedBytes) throw new UploadError(413, "Upload exceeds its declared size");
      hash.update(chunk);
      yield chunk;
    }
    if (total !== expectedBytes) throw new UploadError(422, "Upload is shorter than its declared size");
  }
  await pipeline(Readable.from(bounded()), fs.createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
  return hash.digest("base64");
}

async function verifyVideoFile(file, type) {
  const handle = await open(file, "r");
  const header = Buffer.alloc(12);
  try {
    await handle.read(header, 0, header.length, 0);
  } finally {
    await handle.close();
  }
  const signature = type.demuxer === "mov"
    ? ["ftyp", "moov", "mdat", "wide", "free"].includes(header.toString("ascii", 4, 8))
    : type.demuxer === "matroska"
      ? header.readUInt32BE(0) === 0x1a45dfa3
      : header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "AVI ";
  if (!signature) throw new UploadError(422, "Video bytes do not match the declared format");

  try {
    const { stdout } = await run(process.env.FFPROBE_PATH || "ffprobe", [
      "-v", "error", "-max_alloc", "67108864", "-probesize", "5000000", "-analyzeduration", "5000000",
      "-protocol_whitelist", "file", "-f", type.demuxer,
      ...(type.demuxer === "mov" ? ["-enable_drefs", "0"] : []),
      "-select_streams", "V:0", "-threads", "1", "-read_intervals", "%+#128",
      "-show_frames", "-show_entries", "frame=width,height", "-of", "json", file,
    ], {
      timeout: 15_000, maxBuffer: 32 * 1024, windowsHide: true,
      cwd: path.dirname(file),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    });
    const { frames } = JSON.parse(stdout);
    if (!frames?.some((frame) => frame.width > 0 && frame.height > 0 && frame.width * frame.height <= 4096 * 2160)) throw new Error("Missing decodable video frame");
  } catch (error) {
    if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) {
      throw new UploadError(503, "Video verification is temporarily unavailable");
    }
    throw new UploadError(422, "The uploaded file could not be read as video");
  }
}

module.exports = {
  MAX_UPLOAD_BYTES, MAX_THUMBNAIL_BYTES, UPLOAD_URL_SECONDS, UPLOAD_SESSION_MS, TRANSFER_TIMEOUT_MS, UploadError,
  mediaType: (mime) => types[mimeHeader(mime)],
  mimeHeader, uploadMetadata, uploadPlan, originalKey, stagingKey, withUploadFile, spoolUpload, verifyVideoFile,
};
