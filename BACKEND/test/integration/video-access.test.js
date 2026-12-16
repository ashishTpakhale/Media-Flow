const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const jwt = require("jsonwebtoken");
const Redis = require("ioredis");
const { PrismaClient } = require("@prisma/client");
const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { Queue } = require("bullmq");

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
      NODE_ENV: "test", SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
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

async function fixtures(t, apiStorage) {
  const database = loopback(MEDIAFLOW_TEST_POSTGRES_URL, ["postgresql:", "postgres:"]);
  const redisUrl = loopback(MEDIAFLOW_TEST_REDIS_URL, ["redis:"]);
  const endpoint = loopback(MEDIAFLOW_TEST_S3_ENDPOINT, ["http:", "https:"]);
  const processed = process.env.S3_PROCESSED_BUCKET || "processed-videos";
  const raw = process.env.S3_RAW_BUCKET || "raw-videos";
  const secret = randomUUID();
  const db = new PrismaClient({ datasourceUrl: database });
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  redis.on("error", () => {});
  const queue = new Queue("video-processing", { connection: redis });
  queue.on("error", () => {});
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
        await Promise.all(videoIds.map((id) => queue.remove(id)));
        if (redisKeys.length) await redis.del(...redisKeys);
      } finally {
        await db.$disconnect();
        await queue.close();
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
    S3_ENDPOINT: apiStorage ? loopback(apiStorage, ["http:", "https:"]) : endpoint, S3_REGION: "us-east-1",
    FFPROBE_PATH: process.env.MEDIAFLOW_TEST_FFPROBE_PATH,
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

  async function trackUpload(id) {
    videoIds.push(id);
    const row = await db.video.findUniqueOrThrow({ where: { id }, include: { uploadSession: true } });
    objects.push({ Bucket: raw, Key: row.originalFileUrl });
    if (row.uploadSession.tempPath) objects.push({ Bucket: raw, Key: row.uploadSession.tempPath });
    return row;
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

  return { db, addVideo, object, request, cache, owner, other, origin, raw, processed, endpoint,
    auth, trackUpload, s3, queue };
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

const json = (body, method = "POST") => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const mediaFixture = process.env.MEDIAFLOW_TEST_VIDEO_FILE;
const uploadOptions = {
  ...options,
  skip: options.skip || (!mediaFixture && "Supply MEDIAFLOW_TEST_VIDEO_FILE with a short disposable MP4"),
};

function uploadInfo(bytes, overrides = {}) {
  return { title: "Upload fixture", originalName: "fixture.mp4", mimeType: "video/mp4", fileSize: bytes, ...overrides };
}

async function initialize(f, info) {
  const result = await f.request("/api/videos/upload/init", f.owner, json(info));
  assert.equal(result.status, 200, result.body);
  const upload = JSON.parse(result.body);
  const row = await f.trackUpload(upload.videoId);
  return { ...upload, row };
}

test("single-file metadata is bounded and the unfinished HTTP chunk API is disabled", options, async (t) => {
  const f = await fixtures(t);
  const init = "/api/videos/upload/init";
  for (const [info, status] of [
    [uploadInfo(0), 400],
    [uploadInfo(1.2), 400],
    [uploadInfo("1e6"), 400],
    [uploadInfo(5 * 1024 ** 3 + 1), 413],
    [uploadInfo(100, { originalName: "../video.mp4" }), 400],
    [uploadInfo(100, { originalName: "wrong.webm" }), 415],
    [uploadInfo(100, { thumbnailUrl: "https://example.invalid/thumbnail.png" }), 400],
  ]) {
    assert.equal((await f.request(init, f.owner, json(info))).status, status);
  }
  for (const route of ["chunk-init", "chunk-url", "chunk-complete"]) {
    assert.equal((await f.request("/api/videos/upload/" + route, f.owner, json({}))).status, 410);
  }
  const max = await initialize(f, uploadInfo(5 * 1024 ** 3, { originalName: undefined }));
  assert.equal(max.row.uploadSession.totalSize, BigInt(5 * 1024 ** 3));
  assert.equal(max.row.originalName, "video.mp4");
  const location = new URL(max.uploadUrl);
  assert.ok(location.pathname.endsWith(max.row.uploadSession.tempPath));
  assert.match(location.searchParams.get("X-Amz-SignedHeaders"), /content-length;content-type;host/);
  assert.equal(max.s3Key, max.row.uploadSession.tempPath);
  assert.notEqual(max.row.originalFileUrl, max.row.uploadSession.tempPath);
});

test("direct upload and parallel completion seal one immutable processing input", uploadOptions, async (t) => {
  const f = await fixtures(t);
  const body = fs.readFileSync(mediaFixture);
  const upload = await initialize(f, uploadInfo(body.length));
  const complete = "/api/videos/upload/complete";
  const put = (bytes, headers = upload.uploadHeaders) => fetch(upload.uploadUrl, { method: "PUT", headers, body: bytes, redirect: "error" });
  const premature = await f.request(complete, f.owner, json({ videoId: upload.videoId }));
  assert.equal(premature.status, 409, premature.body);
  for (const [bytes, headers] of [[body.subarray(0, body.length - 1), upload.uploadHeaders], [body, { "Content-Type": "video/webm" }]]) {
    const wrong = await put(bytes, headers);
    assert.equal(wrong.status, 403, await wrong.text());
  }
  const first = await put(body);
  assert.equal(first.status, 200, await first.text());
  assert.equal((await f.request(complete, f.other, json({ videoId: upload.videoId }))).status, 404);
  const results = await Promise.all(Array.from({ length: 3 }, () => f.request(complete, f.owner, json({ videoId: upload.videoId }))));
  for (const result of results) {
    assert.equal(result.status, 200, result.body);
    assert.equal(JSON.parse(result.body).status, "PROCESSING");
  }

  const video = await f.db.video.findUniqueOrThrow({ where: { id: upload.videoId }, include: { uploadSession: true } });
  assert.equal(video.visibility, "PRIVATE");
  assert.equal(video.status, "PROCESSING");
  assert.equal(video.uploadSession.status, "COMPLETED");
  assert.equal(video.uploadSession.uploadedBytes, BigInt(body.length));
  assert.equal(video.originalFileUrl, upload.row.originalFileUrl);
  const job = await f.queue.getJob(video.id);
  assert.equal(job.data.s3Key, video.originalFileUrl);
  const waiting = await f.queue.getWaiting();
  assert.equal(waiting.filter((job) => job.id === video.id).length, 1);

  // A still-valid upload URL can write only to staging, never the verified worker key.
  const replay = await put(Buffer.alloc(body.length, 2));
  assert.equal(replay.status, 200, await replay.text());
  const saved = await f.s3.send(new GetObjectCommand({ Bucket: f.raw, Key: job.data.s3Key }));
  assert.deepEqual(Buffer.from(await saved.Body.transformToByteArray()), body);
  assert.equal((await f.request(complete, f.owner, json({ videoId: upload.videoId }))).status, 200);
  assert.equal((await f.request("/api/videos/upload/direct-file/" + video.id, f.owner, {
    method: "PUT", headers: upload.uploadHeaders, body,
  })).status, 409);
});

test("fallback rejects invalid bytes and interrupted uploads before accepting a valid retry", uploadOptions, async (t) => {
  const f = await fixtures(t);
  const body = fs.readFileSync(mediaFixture);
  const upload = await initialize(f, uploadInfo(body.length));
  const route = "/api/videos/upload/direct-file/" + upload.videoId;
  const options = { method: "PUT", headers: upload.uploadHeaders };
  assert.equal((await f.request(route, f.other, { ...options, body })).status, 404);
  assert.equal((await f.request(route, f.owner, { ...options, body: Buffer.alloc(body.length + 1) })).status, 413);
  assert.equal((await f.request(route, f.owner, { ...options, body: body.subarray(0, body.length - 1) })).status, 422);
  assert.equal((await f.request(route, f.owner, { ...options, body: Buffer.alloc(body.length) })).status, 422);
  const invalidStorage = await fetch(upload.uploadUrl, { ...options, body: Buffer.alloc(body.length) });
  assert.equal(invalidStorage.status, 200, await invalidStorage.text());
  const invalidFinish = await f.request("/api/videos/upload/complete", f.owner, json({ videoId: upload.videoId }));
  assert.equal(invalidFinish.status, 422, invalidFinish.body);
  await new Promise((resolve) => {
    const partial = http.request(f.origin + route, {
      method: "PUT", headers: { ...upload.uploadHeaders, Authorization: f.auth(f.owner) },
    });
    partial.once("error", resolve);
    partial.once("close", resolve);
    partial.write(body.subarray(0, 20));
    setTimeout(() => partial.destroy(), 75);
  });
  const beforeRetry = await f.s3.send(new GetObjectCommand({ Bucket: f.raw, Key: upload.s3Key }));
  assert.deepEqual(Buffer.from(await beforeRetry.Body.transformToByteArray()), Buffer.alloc(body.length),
    "An interrupted fallback upload must leave the existing staging object intact");

  const retry = await f.request(route, f.owner, { ...options, body });
  assert.equal(retry.status, 200, retry.body);
  const result = await f.request("/api/videos/upload/complete", f.owner, json({ videoId: upload.videoId }));
  assert.equal(result.status, 200, result.body);
  assert.equal((await f.queue.getJob(upload.videoId)).data.s3Key, upload.row.originalFileUrl);
});

test("a storage outage leaves the upload state retryable", options, async (t) => {
  const f = await fixtures(t, "http://127.0.0.1:1");
  const upload = await initialize(f, uploadInfo(64));
  const response = await f.request("/api/videos/upload/complete", f.owner, json({ videoId: upload.videoId }));
  assert.equal(response.status, 503, response.body);
  const state = await f.db.video.findUniqueOrThrow({ where: { id: upload.videoId }, include: { uploadSession: true } });
  assert.equal(state.status, "UPLOADING");
  assert.equal(state.uploadSession.status, "IN_PROGRESS");
  assert.equal(await f.queue.getJob(upload.videoId), undefined);
});

test("expired and cancelled sessions cannot write or complete and progress stays monotonic", uploadOptions, async (t) => {
  const f = await fixtures(t);
  const body = fs.readFileSync(mediaFixture);
  const complete = "/api/videos/upload/complete";
  const expiry = await initialize(f, uploadInfo(body.length));
  await f.db.uploadSession.update({
    where: { videoId: expiry.videoId }, data: { createdAt: new Date(Date.now() - 25 * 3600_000) },
  });
  const fallback = (upload) => f.request("/api/videos/upload/direct-file/" + upload.videoId, f.owner, {
    method: "PUT", headers: upload.uploadHeaders, body,
  });
  assert.equal((await fallback(expiry)).status, 409);
  assert.equal((await f.request(complete, f.owner, json({ videoId: expiry.videoId }))).status, 409);
  assert.equal(await f.queue.getJob(expiry.videoId), undefined);

  const active = await initialize(f, uploadInfo(body.length));
  const progress = "/api/videos/upload/progress/" + active.videoId;
  assert.equal((await f.request(progress, f.other, json({ progress: 100 }, "PUT"))).status, 404);
  assert.equal((await f.request(progress, f.owner, json({ progress: "70" }, "PUT"))).status, 400);
  await Promise.all([10, 80, 100, 51].map((value) => f.request(progress, f.owner, json({ progress: value }, "PUT"))));
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: active.videoId } })).uploadProgress, 99);
  assert.equal((await fallback(active)).status, 200);
  const cancelled = await f.request("/api/videos/" + active.videoId + "/cancel", f.owner, json({}));
  assert.equal(cancelled.status, 200, cancelled.body);
  assert.equal((await fallback(active)).status, 409);
  assert.equal((await f.request(complete, f.owner, json({ videoId: active.videoId }))).status, 409);
  const row = await f.db.video.findUniqueOrThrow({ where: { id: active.videoId }, include: { uploadSession: true } });
  assert.equal(row.status, "CANCELLED");
  assert.equal(row.uploadSession.status, "CANCELLED");
  assert.equal(await f.queue.getJob(active.videoId), undefined);
});

test("an outstanding legacy single-file session is promoted to a separate processing key", uploadOptions, async (t) => {
  const f = await fixtures(t);
  const body = fs.readFileSync(mediaFixture);
  const legacy = await f.addVideo("UNLISTED", {
    status: "UPLOADING", mimeType: "video/mp4", fileSize: String(body.length),
    uploadSession: { create: { totalChunks: 1, chunkSize: BigInt(body.length), totalSize: BigInt(body.length) } },
  });
  await f.object(f.raw, legacy.originalFileUrl, body, "video/mp4");
  const result = await f.request("/api/videos/upload/complete", f.owner, json({ videoId: legacy.id }));
  assert.equal(result.status, 200, result.body);
  const promoted = await f.trackUpload(legacy.id);
  assert.notEqual(promoted.originalFileUrl, legacy.originalFileUrl);
  assert.equal(promoted.visibility, "UNLISTED");
  const job = await f.queue.getJob(legacy.id);
  assert.equal(job.data.s3Key, promoted.originalFileUrl);
});
