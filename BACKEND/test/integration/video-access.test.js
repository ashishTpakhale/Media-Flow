const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const jwt = require("jsonwebtoken");
const Redis = require("ioredis");
const { PrismaClient } = require("@prisma/client");
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");

const { MEDIAFLOW_TEST_POSTGRES_URL, MEDIAFLOW_TEST_REDIS_URL, MEDIAFLOW_TEST_S3_ENDPOINT,
  MEDIAFLOW_TEST_S3_ACCESS_KEY, MEDIAFLOW_TEST_S3_SECRET_KEY } = process.env;
const enabled = MEDIAFLOW_TEST_POSTGRES_URL && MEDIAFLOW_TEST_REDIS_URL
  && MEDIAFLOW_TEST_S3_ENDPOINT && MEDIAFLOW_TEST_S3_ACCESS_KEY && MEDIAFLOW_TEST_S3_SECRET_KEY;

function loopback(value, protocols) {
  const url = new URL(value);
  assert.ok(protocols.includes(url.protocol) && ["127.0.0.1", "[::1]"].includes(url.hostname) && url.port,
    "Supply explicit disposable loopback services");
  return url.href;
}

async function startApi(t, env) {
  const free = net.createServer();
  free.listen(0, "127.0.0.1");
  await once(free, "listening");
  const port = free.address().port;
  await new Promise((resolve) => free.close(resolve));
  const origin = "http://127.0.0.1:" + port;

  const tempParent = fs.realpathSync(os.tmpdir());
  const cwd = fs.mkdtempSync(path.join(tempParent, "mediaflow-access-"));
  const proc = spawn(process.execPath, [path.resolve(__dirname, "../../server.js")], {
    cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, PORT: String(port), BACKEND_URL: origin, CLIENT_URL: origin,
      NODE_ENV: "test", SystemRoot: process.env.SystemRoot },
  });
  const closed = once(proc, "close");
  let logs = "";
  proc.stdout.on("data", (data) => { logs = (logs + data).slice(-5000); });
  proc.stderr.on("data", (data) => { logs = (logs + data).slice(-5000); });
  t.after(async () => {
    proc.kill();
    await closed;
    assert.equal(path.dirname(fs.realpathSync(cwd)), tempParent);
    fs.rmSync(cwd, { recursive: true });
  });
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) assert.fail(logs);
    const ready = await fetch(origin + "/health").catch(() => null);
    if (ready?.ok) {
      await ready.text();
      return origin;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.fail("Fixture API did not start: " + logs);
}

async function fixtures(t) {
  const database = loopback(MEDIAFLOW_TEST_POSTGRES_URL, ["postgresql:", "postgres:"]);
  const redisUrl = loopback(MEDIAFLOW_TEST_REDIS_URL, ["redis:"]);
  const endpoint = loopback(MEDIAFLOW_TEST_S3_ENDPOINT, ["http:", "https:"]);
  const processed = process.env.S3_PROCESSED_BUCKET || "processed-videos";
  const raw = process.env.S3_RAW_BUCKET || "raw-videos";
  const secret = randomUUID();
  const db = new PrismaClient({ datasourceUrl: database });
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  redis.on("error", () => {});
  const s3 = new S3Client({
    endpoint, region: "us-east-1", forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: MEDIAFLOW_TEST_S3_ACCESS_KEY, secretAccessKey: MEDIAFLOW_TEST_S3_SECRET_KEY },
  });
  const owner = randomUUID();
  const other = randomUUID();
  const videoIds = [];
  const objects = [];
  const redisKeys = [];
  t.after(async () => {
    try {
      await Promise.all(objects.map((object) => s3.send(new DeleteObjectCommand(object))));
    } finally {
      try {
        await db.video.deleteMany({ where: { id: { in: videoIds } } });
        await db.user.deleteMany({ where: { id: { in: [owner, other] } } });
        if (redisKeys.length) await redis.del(...redisKeys);
      } finally {
        await db.$disconnect();
        redis.disconnect();
        s3.destroy();
      }
    }
  });
  await db.user.createMany({ data: [owner, other].map((id) => ({
    id, username: "fixture-" + id, email: id + "@example.invalid", passwordHash: "fixture",
  })) });
  function auth(id) {
    return "Bearer " + jwt.sign({ id }, secret, { expiresIn: 120 });
  }
  const origin = await startApi(t, {
    DATABASE_URL: database, REDIS_URL: redisUrl, JWT_SECRET: secret,
    S3_ENDPOINT: endpoint, S3_REGION: "us-east-1",
    S3_ACCESS_KEY: MEDIAFLOW_TEST_S3_ACCESS_KEY, S3_SECRET_KEY: MEDIAFLOW_TEST_S3_SECRET_KEY,
    S3_PROCESSED_BUCKET: processed, S3_RAW_BUCKET: raw,
  });

  async function addVideo(visibility, settings = {}) {
    const id = randomUUID();
    videoIds.push(id);
    return db.video.create({ data: {
      id, userId: owner, title: "Fixture " + id, status: "READY", visibility,
      masterPlaylist: "videos/" + id + "/master.m3u8", thumbnailUrl: "thumbnails/" + id + ".jpg",
      originalFileUrl: "raw/" + id + "/original.mp4", ...settings,
    } });
  }

  async function object(Bucket, Key, Body, ContentType) {
    objects.push({ Bucket, Key });
    await s3.send(new PutObjectCommand({ Bucket, Key, Body, ContentType }));
  }

  async function request(route, viewer, options = {}) {
    const url = new URL(route, origin);
    assert.equal(url.origin, origin, "The API must serve its own media URLs");
    const response = await fetch(url, {
      ...options,
      headers: { ...(viewer && { Authorization: auth(viewer) }), ...options.headers },
      redirect: "error",
    });
    return { status: response.status, headers: response.headers, body: await response.text() };
  }

  async function cache(key, value) {
    redisKeys.push(key);
    await redis.set(key, JSON.stringify(value));
  }

  return { db, addVideo, object, request, cache, owner, other, origin, raw, processed, endpoint };
}

const options = { skip: enabled ? false : "Use disposable loopback database, Redis and S3 fixtures", timeout: 60_000 };

test("actual API protects metadata, HLS, native playback cookies and thumbnails", options, async (t) => {
  const f = await fixtures(t);
  for (const visibility of ["PRIVATE", "PUBLIC", "UNLISTED"]) {
    const video = await f.addVideo(visibility);
    const base = "/api/videos/media/" + video.id + "/";
    await f.object(f.processed, video.masterPlaylist,
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nstream_0.m3u8\n");
    await f.object(f.processed, "videos/" + video.id + "/stream_0.m3u8",
      "#EXTM3U\n#EXTINF:6,\nstream_0_000.ts\n#EXT-X-ENDLIST\n");
    await f.object(f.processed, "videos/" + video.id + "/stream_0_000.ts", "fixture segment", "video/mp2t");
    await f.object(f.processed, video.thumbnailUrl, "fixture thumbnail", "image/jpeg");
    await f.object(f.raw, video.originalFileUrl, "fixture original", "video/mp4");
    for (const viewer of [undefined, f.owner, f.other]) {
      const expected = visibility === "PRIVATE" && viewer !== f.owner ? 404 : 200;
      for (const route of [
        "/api/videos/" + video.id, "/api/videos/stream/" + video.id,
        ...["master.m3u8", "stream_0.m3u8", "stream_0_000.ts", "thumbnail"].map((name) => base + name),
      ]) {
        const response = await f.request(route, viewer);
        assert.equal(response.status, expected, visibility + " " + route);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.ok(!response.body.includes(video.originalFileUrl));
      }
    }
    for (const [bucket, key] of [[f.raw, video.originalFileUrl], [f.processed, video.masterPlaylist]]) {
      const direct = await fetch(new URL("/" + bucket + "/" + key, f.endpoint), { redirect: "error" });
      assert.equal(direct.status, 403, "Anonymous storage must deny reads");
      await direct.text();
    }

    if (visibility === "PRIVATE") {
      const native = await f.request("/api/videos/stream/" + video.id + "?native=1", f.owner);
      const cookie = native.headers.get("set-cookie");
      assert.match(cookie, /HttpOnly/);
      const range = await f.request(base + "stream_0_000.ts", null, {
        headers: { Cookie: cookie.split(";")[0], Range: "bytes=0-6" },
      });
      assert.equal(range.status, 206);
      assert.equal(range.body, "fixture");
      assert.match(range.headers.get("content-range"), /^bytes 0-6\//);
      assert.equal((await f.request("/api/videos/" + video.id, null,
        { headers: { Cookie: cookie.split(";")[0] } })).status, 404);
    }

    if (visibility === "PUBLIC") {
      const change = await f.request("/api/videos/" + video.id, f.owner, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"visibility":"private"}',
      });
      assert.equal(change.status, 200);
      assert.equal(JSON.parse(change.body).video.visibility, "PRIVATE");
      for (const name of ["master.m3u8", "stream_0.m3u8", "stream_0_000.ts", "thumbnail"]) {
        assert.equal((await f.request(base + name)).status, 404, "Previously issued URL must require ownership immediately");
        assert.equal((await f.request(base + name, f.owner)).status, 200);
      }
    }
  }
});

test("comment resources and video interactions use the video's access policy", options, async (t) => {
  const f = await fixtures(t);
  const privateVideo = await f.addVideo("PRIVATE");
  const publicVideo = await f.addVideo("PUBLIC");
  const unlistedVideo = await f.addVideo("UNLISTED");
  const posted = await f.request("/api/videos/" + privateVideo.id + "/comments", f.owner, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: '{"content":"Owner only"}',
  });
  assert.equal(posted.status, 201);
  const commentId = JSON.parse(posted.body).id;
  const comments = "/api/videos/" + privateVideo.id + "/comments";
  assert.equal((await f.request(comments, f.owner)).status, 200);
  assert.equal((await f.request(comments)).status, 404);
  assert.equal((await f.request(comments, f.other, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: '{"content":"Unauthorized"}',
  })).status, 404);
  assert.equal((await f.request(comments + "/" + commentId + "/like", f.other, { method: "POST" })).status, 404);

  const mismatched = "/api/videos/" + publicVideo.id + "/comments/" + commentId;
  assert.equal((await f.request(mismatched + "/replies", f.owner)).status, 404);
  assert.equal((await f.request(mismatched + "/like", f.owner, { method: "POST" })).status, 404);
  assert.equal((await f.request(mismatched, f.owner, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"content":"Wrong video"}',
  })).status, 404);
  assert.equal((await f.request(mismatched, f.owner, { method: "DELETE" })).status, 404);
  assert.equal((await f.db.comment.findUnique({ where: { id: commentId } })).content, "Owner only");
  assert.equal((await f.request("/api/videos/" + unlistedVideo.id + "/comments")).status, 200);

  for (const route of ["/api/videos/", "/api/feed/"]) {
    assert.equal((await f.request(route + privateVideo.id + "/view", f.other, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"watchDuration":22}',
    })).status, 404);
  }
  assert.equal((await f.request("/api/videos/like/" + privateVideo.id, f.other, { method: "POST" })).status, 404);
  assert.equal((await f.request("/api/videos/" + privateVideo.id + "/likes", f.other)).status, 404);
  assert.equal((await f.request("/api/videos/like/" + unlistedVideo.id, f.other, { method: "POST" })).status, 200);
  assert.equal((await f.request("/api/subscribe/" + f.owner, f.other, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoId: privateVideo.id }),
  })).status, 404);
  for (const route of ["recommend", "recommendations", "related", "autoplay"]) {
    assert.equal((await f.request("/api/videos/" + privateVideo.id + "/" + route, f.other)).status, 404);
  }
});

test("live visibility and schedules override stale discovery cache entries", options, async (t) => {
  const f = await fixtures(t);
  const publicVideo = await f.addVideo("PUBLIC");
  const changed = await f.addVideo("PUBLIC");
  const unlisted = await f.addVideo("UNLISTED");
  const scheduled = await f.addVideo("PUBLIC", { scheduledAt: new Date(Date.now() + 3600_000) });
  const pending = await f.addVideo("PUBLIC", { status: "PROCESSING" });
  const rows = [publicVideo, changed, unlisted, scheduled, pending];
  const query = "privacyfixture";
  await f.cache("feed:trending:global:20", rows);
  await f.cache("hybrid:" + f.other, rows);
  await f.cache("recommendations:related:" + publicVideo.id + ":10", rows);
  await f.cache("search:candidates:v4:video:" + query, {
    videoCandidates: rows.map((video) => video.id), channelCandidates: [],
  });
  await f.db.subscription.create({ data: { subscriberId: f.other, channelId: f.owner } });

  const before = await f.request("/api/feed/trending");
  assert.equal(before.status, 200);
  assert.ok(before.body.includes(changed.id));

  const updated = await f.request("/api/videos/" + changed.id, f.owner, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"visibility":"PRIVATE"}',
  });
  assert.equal(updated.status, 200);
  const routes = [
    ["/api/feed/home", null],
    ["/api/feed/trending", null],
    ["/api/feed/hybrid", f.other],
    ["/api/subscriptions/videos", f.other],
    ["/api/channel/" + f.owner, null],
    ["/api/videos/" + publicVideo.id + "/recommend", null],
    ["/api/videos/" + publicVideo.id + "/related", null],
    ["/api/search?type=video&q=" + query, null],
  ];
  for (const [route, viewer] of routes) {
    const response = await f.request(route, viewer);
    assert.equal(response.status, 200, route);
    assert.ok(response.body.includes(publicVideo.id), route);
    for (const hidden of [changed, unlisted, scheduled, pending]) {
      assert.ok(!response.body.includes(hidden.id), route);
    }
    assert.ok(!response.body.includes("originalFileUrl") && !response.body.includes("masterPlaylist"), route);
  }
  assert.equal((await f.request("/api/videos/" + scheduled.id)).status, 404);
  assert.equal((await f.request("/api/videos/" + scheduled.id, f.owner)).status, 200);
  const studio = await f.request("/api/my-videos", f.owner);
  assert.equal(studio.status, 200);
  assert.ok(studio.body.includes(changed.id) && !studio.body.includes("originalFileUrl"));
});
