const { createHmac } = require("node:crypto");
const jwt = require("jsonwebtoken");
const { mediaPath } = require("./videoPresentation");

const mediaFile = /^[\w-][\w.-]*\.(m3u8|ts|m4s|mp4|aac|vtt)$/;
const attemptMaster = /^g\d+\/[a-f0-9-]{36}\/master\.m3u8$/;
const MEDIA_COOKIE = "mediaflow_playback";
const MEDIA_TIMEOUT_MS = 15_000;

function storedKey(value, bucket) {
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const pathname = decodeURIComponent(new URL(value).pathname);
    for (const prefix of ["/" + bucket + "/", "/storage/v1/object/public/" + bucket + "/"]) {
      if (pathname.startsWith(prefix)) return pathname.slice(prefix.length);
    }
    return null;
  } catch {
    return null;
  }
}

function playlistKey(video, bucket) {
  const key = storedKey(video.masterPlaylist, bucket);
  const prefix = "videos/" + video.id + "/";
  const file = key?.startsWith(prefix) ? key.slice(prefix.length) : "";
  if (attemptMaster.test(file)) return key;
  return mediaFile.test(file) && file.endsWith(".m3u8") ? key : null;
}

function thumbnailKey(video, bucket) {
  const key = storedKey(video.thumbnailUrl, bucket);
  const master = playlistKey(video, bucket);
  if (master && attemptMaster.test(master.slice(("videos/" + video.id + "/").length)) &&
      key === master.replace(/master\.m3u8$/, "thumbnail.jpg")) return key;
  const prefix = "thumbnails/" + video.id;
  return key?.startsWith(prefix) && /^(?:-(?:\d+|[a-f0-9-]{36}))?\.jpg$/.test(key.slice(prefix.length)) ? key : null;
}

function validatePlaylist(text) {
  if (!text.startsWith("#EXTM3U")) return false;
  return text.split(/\r?\n/).every((line) => {
    line = line.trim();
    if (!line) return true;
    if (!line.startsWith("#")) return mediaFile.test(line);
    const attributes = [...line.matchAll(/(?:[:,])\s*[\w-]*URI\s*=\s*([^,]*)/gi)];
    return attributes.every(([, value]) => {
      const match = /^"([^"]+)"$/.exec(value.trim());
      return match && mediaFile.test(match[1]);
    });
  });
}

function playbackKey() {
  return createHmac("sha256", process.env.JWT_SECRET).update("mediaflow-playback-cookie").digest();
}

function setPlaybackCookie(res, video, user) {
  if (video.userId !== user?.id || !Number.isFinite(user.expiresAt)) return;
  const seconds = Math.min(60, user.expiresAt - Math.floor(Date.now() / 1000));
  if (seconds <= 0) return;
  const token = jwt.sign({ videoId: video.id }, playbackKey(), {
    subject: user.id, audience: "video-media", expiresIn: seconds,
  });
  res.cookie(MEDIA_COOKIE, token, {
    path: mediaPath(video.id),
    maxAge: seconds * 1000,
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
  });
}

function playbackCookieUser(req) {
  if (req.headers.origin) {
    const origins = (process.env.CLIENT_URL || "http://localhost:5173,http://localhost:3000").split(",");
    const apiOrigin = process.env.BACKEND_URL?.replace(/\/+$/, "");
    if (!origins.some((origin) => origin.trim() === req.headers.origin) && apiOrigin !== req.headers.origin) {
      return null;
    }
  }
  const value = req.headers.cookie?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(MEDIA_COOKIE + "="))?.slice(MEDIA_COOKIE.length + 1);
  if (!value || !process.env.JWT_SECRET) return null;
  try {
    const grant = jwt.verify(value, playbackKey(), { algorithms: ["HS256"], audience: "video-media" });
    return grant.videoId === req.params.id && typeof grant.sub === "string" ? grant.sub : null;
  } catch {
    return null;
  }
}

module.exports = {
  mediaFile, playlistKey, thumbnailKey, validatePlaylist, storedKey,
  playbackCookieUser, setPlaybackCookie, MEDIA_TIMEOUT_MS,
};
