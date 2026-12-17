const { pipeline } = require("node:stream/promises");
const { addAbortSignal } = require("node:stream");
const { GetObjectCommand } = require("@aws-sdk/client-s3");
const prisma = require("../../../lib/prisma");
const { s3 } = require("../../../config/s3");
const { accessibleVideos } = require("../videoAccess");
const { mediaUrl, videoCard, videoFields, ownerVideo } = require("../videoPresentation");
const {
  mediaFile, playlistKey, thumbnailKey, validatePlaylist,
  playbackCookieUser, setPlaybackCookie, MEDIA_TIMEOUT_MS,
} = require("../videoMedia");

const bucket = process.env.S3_PROCESSED_BUCKET || "processed-videos";
const imageTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const contentTypes = {
  ts: "video/mp2t", mp4: "video/mp4", m4s: "video/mp4", aac: "audio/aac", vtt: "text/vtt",
};
const notFound = (res) => res.status(404).json({ message: "Video not found" });

async function getVideoById(req, res, next) {
  try {
    const video = await prisma.video.findFirst({
      where: { id: req.params.id, ...accessibleVideos(req.user?.id) },
      select: { ...videoFields, masterPlaylist: true },
    });
    if (!video) return notFound(res);
    const key = playlistKey(video, bucket);
    return res.json({ ...videoCard(video), streamUrl: key ? mediaUrl(video.id, key.split("/").at(-1)) : null });
  } catch (error) {
    next(error);
  }
}

async function getStreamUrl(req, res, next) {
  try {
    const video = await prisma.video.findFirst({
      where: { id: req.params.id, ...accessibleVideos(req.user?.id) },
      select: { id: true, userId: true, masterPlaylist: true },
    });
    const key = video && playlistKey(video, bucket);
    if (!key) return notFound(res);
    if (req.query.native === "1") setPlaybackCookie(res, video, req.user);
    return res.json({ streamUrl: mediaUrl(video.id, key.split("/").at(-1)) });
  } catch (error) {
    next(error);
  }
}

async function sendPlaylist(object, res) {
  const maximumBytes = 4 * 1024 * 1024;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of object.Body) {
    bytes += chunk.length;
    if (bytes > maximumBytes) return res.status(502).end();
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!validatePlaylist(text)) return res.status(502).end();
  // FFmpeg emits relative asset names. They resolve back through this authorized route.
  return res.type("application/vnd.apple.mpegurl").send(text);
}

async function getMediaObject(req, res) {
  const { id, file } = req.params;
  const thumbnail = file === "thumbnail";
  if (!thumbnail && !mediaFile.test(file)) return notFound(res);

  const range = req.headers.range;
  const playlist = file.endsWith(".m3u8");
  if (!playlist && range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return res.status(416).end();

  // Apply one deadline to storage reads and active responses. Subsequent requests recheck PostgreSQL.
  const signal = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
  try {
    const video = await prisma.video.findFirst({
      where: { id, ...accessibleVideos(req.user?.id ?? playbackCookieUser(req), thumbnail) },
      select: { id: true, masterPlaylist: true, thumbnailUrl: true },
    });
    if (!video) return notFound(res);

    const master = playlistKey(video, bucket);
    const key = thumbnail ? thumbnailKey(video, bucket) : master && master.slice(0, master.lastIndexOf("/") + 1) + file;
    if (!key) return notFound(res);

    const object = await s3.send(new GetObjectCommand({
      Bucket: bucket, Key: key, Range: playlist ? undefined : range,
    }), { abortSignal: signal });
    addAbortSignal(signal, object.Body);
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range");
    if (playlist && req.method !== "HEAD") return await sendPlaylist(object, res);

    const type = playlist ? "application/vnd.apple.mpegurl"
      : thumbnail ? object.ContentType?.split(";")[0] : contentTypes[file.split(".").at(-1)];
    if (!type || (thumbnail && !imageTypes.has(type))) {
      object.Body.destroy();
      return res.status(415).end();
    }
    res.type(type);
    res.set("Accept-Ranges", "bytes");
    if (object.ContentLength !== undefined) res.set("Content-Length", String(object.ContentLength));
    if (object.ContentRange) res.status(206).set("Content-Range", object.ContentRange);
    if (req.method === "HEAD") {
      object.Body.destroy();
      return res.end();
    }
    await pipeline(object.Body, res, { signal });
  } catch (error) {
    if (res.destroyed || res.headersSent) return;
    if (error.$metadata?.httpStatusCode === 404) return notFound(res);
    if (error.$metadata?.httpStatusCode === 416) return res.status(416).end();
    return res.status(502).end();
  }
}

async function getOwnerVideoStatus(req, res, next) {
  try {
    const video = await prisma.video.findFirst({ where: { id: req.params.id, userId: req.user.id } });
    if (!video) return res.status(404).json({ message: "Video not found" });
    return res.json({ video: ownerVideo(video) });
  } catch (error) { next(error); }
}
module.exports = { getVideoById, getStreamUrl, getMediaObject, getOwnerVideoStatus };
