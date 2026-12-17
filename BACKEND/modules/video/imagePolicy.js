const fs = require("node:fs/promises");
const path = require("node:path");
const { execute } = require("../../queues/workerMedia");
const { mimeHeader, MAX_THUMBNAIL_BYTES, UploadError, withUploadFile } = require("./uploadPolicy");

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

  return imageInput(file);
}

function imageInput(file) {
  if (!file || !Buffer.isBuffer(file.buffer)) throw new UploadError(400, "Image is required");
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

async function verifyImage(image) {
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
          frame.width * frame.height <= 4096 * 2160)) throw new Error("Invalid image frame");
    });
  } catch (error) {
    if (error instanceof UploadError) throw error;
    if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) throw new UploadError(503, "Image verification unavailable");
    throw new UploadError(422, "Invalid image");
  }
}

module.exports = { thumbnailInput, imageInput, verifyImage };
