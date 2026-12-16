const assert = require("node:assert/strict");
const { test } = require("node:test");
const { accessibleVideos, discoverableVideos } = require("../../modules/video/videoAccess");
const {
  playlistKey, thumbnailKey, validatePlaylist, playbackCookieUser, setPlaybackCookie,
} = require("../../modules/video/videoMedia");

test("discovery and direct access have separate visibility rules", () => {
  assert.equal(discoverableVideos().visibility, "PUBLIC");
  assert.equal(discoverableVideos().status, "READY");
  assert.deepEqual(accessibleVideos().visibility.in, ["PUBLIC", "UNLISTED"]);
  assert.deepEqual(accessibleVideos("owner").OR[1], { userId: "owner", status: "READY" });
  assert.deepEqual(accessibleVideos("owner", true).OR[1].status.notIn, ["CANCELLED", "DELETED"]);
});

test("media keys allow legacy locators only within the requested video's assets", () => {
  const video = { id: "movie", masterPlaylist: "videos/movie/master.m3u8", thumbnailUrl: "thumbnails/movie-123.jpg" };
  assert.equal(playlistKey(video, "processed"), "videos/movie/master.m3u8");
  assert.equal(thumbnailKey(video, "processed"), "thumbnails/movie-123.jpg");
  assert.equal(thumbnailKey({
    ...video, thumbnailUrl: "https://storage.example.invalid/storage/v1/object/public/processed/thumbnails/movie.jpg",
  }, "processed"), "thumbnails/movie.jpg");
  assert.equal(playlistKey({ ...video, masterPlaylist: "videos/other/master.m3u8" }, "processed"), null);
  assert.equal(thumbnailKey({ ...video, thumbnailUrl: "thumbnails/other.jpg" }, "processed"), null);
});

test("FFmpeg playlists use relative assets under the same authorized route", () => {
  assert.equal(validatePlaylist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nstream_0.m3u8\n"), true);
  assert.equal(validatePlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nseg.ts\n'), true);
  assert.equal(validatePlaylist("#EXTM3U\nhttps://storage.example.invalid/file.ts\n"), false);
  assert.equal(validatePlaylist('#EXTM3U\n#EXT-X-MAP:URI="/other/init.mp4"\n'), false);
});

test("native playback cookies are short-lived, owner-only and bound to one video", () => {
  const issued = [];
  const res = { cookie(...args) { issued.push(args); } };
  const video = { id: "movie", userId: "owner" };
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  setPlaybackCookie(res, video, { id: "another-user", expiresAt });
  assert.equal(issued.length, 0);
  setPlaybackCookie(res, video, { id: "owner", expiresAt });
  const [[name, value, options]] = issued;
  assert.equal(options.path, "/api/videos/media/movie/");
  assert.equal(options.maxAge, 60_000);
  assert.equal(options.httpOnly, true);
  assert.equal(options.sameSite, "strict");
  const req = { params: { id: "movie" }, headers: { cookie: name + "=" + value } };
  assert.equal(playbackCookieUser(req), "owner");
  req.headers.origin = "https://unconfigured.example.invalid";
  assert.equal(playbackCookieUser(req), null);
  delete req.headers.origin;
  req.params.id = "other";
  assert.equal(playbackCookieUser(req), null);
});
