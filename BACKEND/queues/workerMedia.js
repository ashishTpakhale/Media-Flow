const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { GetObjectCommand, PutObjectCommand, HeadObjectCommand } = require("@aws-sdk/client-s3");
const { spoolUpload, mediaType, MAX_UPLOAD_BYTES, MAX_THUMBNAIL_BYTES } = require("../modules/video/uploadPolicy");
const { validatePlaylist, thumbnailKey } = require("../modules/video/videoMedia");

const run = promisify(execFile);
const { mediaLimits } = require("../config/runtime");
const limits = mediaLimits();
const outputLimit = limits.outputBytes;
const segmentLimit = 32 * 1024 ** 2;

async function execute(binary, args, cwd, signal, timeout = 30_000) {
  const { PATH, SystemRoot } = process.env;
  const pending = run(binary, args, {
    cwd, windowsHide: true, timeout, signal, killSignal: "SIGKILL",
    maxBuffer: 512 * 1024, env: { PATH, SystemRoot },
  });
  // AbortSignal can reject execFile before the child releases its working directory.
  const closed = new Promise(resolve => pending.child.once("close", resolve));
  try {
    const result = await pending;
    if (result.stderr.trim()) throw new Error("Media decoding failed");
    return result.stdout;
  } finally {
    await closed;
  }
}

async function download(object, file, expected, checksum, signal) {
  try {
    const bytes = Number(expected ?? object.ContentLength);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_UPLOAD_BYTES || bytes !== object.ContentLength) {
      throw new Error("Unexpected source size");
    }
    const actual = await spoolUpload(object.Body, file, bytes, signal);
    for (const digest of [checksum, object.Metadata?.sha256, object.ChecksumSHA256]) {
      if (digest && digest !== actual) throw new Error("Source checksum mismatch");
    }
  } finally {
    object.Body.destroy();
  }
}

async function encode(dir, type, thumbnail, signal) {
  const input = ["-v", "error", "-max_alloc", "268435456", "-protocol_whitelist", "file",
    "-threads", String(limits.threads), "-f", type.demuxer, "-i", "source"];
  const probe = await execute(process.env.FFPROBE_PATH || "ffprobe", [
    ...input, "-show_entries", "format=duration:stream=index,codec_type,width,height:stream_disposition=attached_pic",
    "-of", "json",
  ], dir, signal);
  const { streams, format } = JSON.parse(probe);
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = streams.some((s) => s.codec_type === "audio");
  const duration = Number(format.duration);
  if (!video?.width || !video.height || video.width * video.height > 4096 * 2160 ||
      !(duration > 0 && duration <= limits.maxDuration)) throw new Error("Unsupported video metadata");

  const binary = process.env.FFMPEG_PATH || "ffmpeg";
  const common = ["-nostdin", "-xerror", "-filter_threads", String(limits.threads), ...input, "-map", "0:" + video.index];
  if (!thumbnail) {
    await execute(binary, [...common, "-frames:v", "1", "-vf", "scale=640:-2", "thumbnail.jpg"], dir, signal);
  }
  const args = [...common, "-map", "0:" + video.index,
    ...(audio ? ["-map", "0:a:0", "-map", "0:a:0", "-c:a", "aac", "-ac", "2", "-b:a", "128k"] : []),
    "-c:v", "libx264", "-threads", String(limits.threads), "-pix_fmt", "yuv420p", "-crf", "22",
    "-filter:v:0", "scale=640:360,fps=30", "-maxrate:v:0", "800k", "-bufsize:v:0", "1200k",
    "-filter:v:1", "scale=1280:720,fps=30", "-maxrate:v:1", "2800k", "-bufsize:v:1", "4200k",
    "-g", "180", "-sc_threshold", "0", "-var_stream_map", audio ? "v:0,a:0 v:1,a:1" : "v:0 v:1",
    "-master_pl_name", "master.m3u8", "-f", "hls", "-hls_time", "6", "-hls_playlist_type", "vod",
    "-hls_segment_filename", "stream_%v_%03d.ts", "stream_%v.m3u8"];
  const controller = new AbortController();
  const monitor = setInterval(async () => {
    try {
      let bytes = 0;
      for (const file of await fs.readdir(dir)) {
        if (file !== "source") bytes += (await fs.stat(path.join(dir, file))).size;
      }
      if (bytes > outputLimit) controller.abort();
    } catch (error) {
      if (error.code !== "ENOENT") controller.abort();
    }
  }, 5000);
  try {
    await execute(binary, args, dir, AbortSignal.any([signal, controller.signal]), limits.encodeTimeout);
    controller.signal.throwIfAborted();
  } finally {
    clearInterval(monitor);
  }
  return duration;
}

// Only the two MPEG-TS renditions produced above are publishable. No external maps or keys.
async function assets(dir, duration, thumbnail) {
  let total = 0;
  async function check(name, limit) {
    const file = path.join(dir, name);
    const stat = await fs.lstat(file);
    total += stat.size;
    if (!stat.isFile() || !stat.size || stat.size > limit || total > outputLimit) throw new Error("Invalid asset");
    return file;
  }
  async function playlist(name) {
    const text = await fs.readFile(await check(name, 512 * 1024), "utf8");
    if (!validatePlaylist(text) || /URI\s*=|#EXT-X-(MAP|KEY|BYTERANGE)/i.test(text)) throw new Error("Unsafe playlist");
    return text.trim().split(/\r?\n/);
  }
  const master = await playlist("master.m3u8");
  const variants = master.filter((line) => line && !line.startsWith("#"));
  if (master[0] !== "#EXTM3U" || variants.some((name) =>
    !/^#EXT-X-STREAM-INF:.*BANDWIDTH=[1-9]\d*/.test(master[master.indexOf(name) - 1]))) {
    throw new Error("Invalid master");
  }
  if (variants.join(",") !== "stream_0.m3u8,stream_1.m3u8" ||
      master.filter((line) => line.startsWith("#EXT-X-STREAM-INF:")).length !== 2) throw new Error("Invalid master");
  const files = [];
  for (const [index, name] of variants.entries()) {
    const lines = await playlist(name);
    let seconds = 0;
    let count = 0;
    for (const [i, line] of lines.entries()) {
      if (line.startsWith("#") || !line) continue;
      const length = Number(/^#EXTINF:([\d.]+),/.exec(lines[i - 1])?.[1]);
      if (!(length > 0) || line !== "stream_" + index + "_" + String(count++).padStart(3, "0") + ".ts") {
        throw new Error("Invalid segment reference");
      }
      seconds += length;
      const segment = await fs.readFile(await check(line, segmentLimit));
      if (segment.length % 188) throw new Error("Invalid MPEG-TS");
      for (let offset = 0; offset < segment.length; offset += 188) {
        if (segment[offset] !== 0x47) throw new Error("Invalid MPEG-TS packet");
      }
      files.push(line);
    }
    if (!count || lines[0] !== "#EXTM3U" || lines.filter((line) => line.startsWith("#EXTINF:")).length !== count
        || lines.at(-1) !== "#EXT-X-ENDLIST" || Math.abs(seconds - duration) > Math.max(1, duration * 0.01)) {
      throw new Error("Incomplete rendition");
    }
    files.push(name);
  }
  if (!thumbnail) {
    const image = await fs.readFile(await check("thumbnail.jpg", MAX_THUMBNAIL_BYTES));
    if (image.readUInt16BE() !== 0xffd8 || image.readUInt16BE(image.length - 2) !== 0xffd9) throw new Error("Invalid thumbnail");
    files.push("thumbnail.jpg");
  }
  return [...files, "master.m3u8"];
}

async function upload(client, Bucket, dir, prefix, files, signal) {
  for (const file of files) {
    signal.throwIfAborted();
    const Body = await fs.readFile(path.join(dir, file));
    const Key = prefix + file;
    const ChecksumSHA256 = createHash("sha256").update(Body).digest("base64");
    const ContentType = file.endsWith(".ts") ? "video/mp2t" :
      file.endsWith(".jpg") ? "image/jpeg" : "application/vnd.apple.mpegurl";
    const put = await client.send(new PutObjectCommand({
      Bucket, Key, Body, ContentType, ChecksumSHA256, IfNoneMatch: "*",
    }), { abortSignal: signal });
    const head = await client.send(new HeadObjectCommand({ Bucket, Key, IfMatch: put.ETag,
      ChecksumMode: "ENABLED" }), { abortSignal: signal });
    if (head.ContentLength !== Body.length || !head.ETag || head.ETag !== put.ETag ||
        (head.ChecksumSHA256 && head.ChecksumSHA256 !== ChecksumSHA256)) throw new Error("Storage verification failed");
  }
}

async function processMedia(client, lease, signal, stage) {
  const { video, prefix, metadata } = lease;
  const Bucket = process.env.S3_PROCESSED_BUCKET;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mediaflow-" + lease.token + "-"));
  try {
    const source = await client.send(new GetObjectCommand({
      Bucket: process.env.S3_RAW_BUCKET, Key: video.originalFileUrl, ChecksumMode: "ENABLED",
    }), { abortSignal: signal });
    await download(source, path.join(dir, "source"), video.fileSize, metadata.checksum, signal);
    const type = mediaType(video.mimeType || source.ContentType);
    if (!type) throw new Error("Unsupported input format");
    const thumbnail = thumbnailKey(video, Bucket);
    await stage("TRANSCODE", 20);
    const duration = await encode(dir, type, thumbnail, signal);
    const files = await assets(dir, duration, thumbnail);
    // Decode both local renditions before exposing a reference to either one.
    for (const variant of files.filter((file) => /^stream_\d+\.m3u8$/.test(file))) {
      await execute(process.env.FFMPEG_PATH || "ffmpeg", [
        "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file", "-threads", String(limits.threads),
        "-i", variant, "-map", "0:v:0", "-map", "0:a?", "-f", "null", "-",
      ], dir, signal, 30 * 60_000);
    }
    await stage("UPLOAD", 70);
    await upload(client, Bucket, dir, prefix, files, signal);
    if (thumbnail) {
      const image = await client.send(new GetObjectCommand({ Bucket, Key: thumbnail }), { abortSignal: signal });
      if (!image.ContentLength || image.ContentLength > MAX_THUMBNAIL_BYTES) {
        image.Body.destroy();
        throw new Error("Invalid thumbnail");
      }
      await download(image, path.join(dir, "custom.jpg"), image.ContentLength, null, signal);
      const header = await fs.readFile(path.join(dir, "custom.jpg"));
      const demuxer = header[0] === 0xff ? "jpeg_pipe" : header[0] === 0x89 ? "png_pipe"
        : header[0] === 0x47 ? "gif" : "webp_pipe";
      await execute(process.env.FFMPEG_PATH || "ffmpeg", [
        "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file",
        "-max_alloc", "67108864", "-threads", "1", "-f", demuxer,
        "-i", "custom.jpg", "-frames:v", "1", "-f", "null", "-",
      ], dir, signal);
    }
    return { masterPlaylist: prefix + "master.m3u8", thumbnailUrl: thumbnail || prefix + "thumbnail.jpg",
      duration: Math.ceil(duration) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { processMedia, assets, execute, download, upload };
