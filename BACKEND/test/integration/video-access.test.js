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
const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const { Queue, Worker } = require("bullmq");
const { processingJobId, beginProcessing, finishProcessing, renewLease } = require("../../queues/processingJobs");
const { reconcileInstruction, recoverDispatch } = require("../../queues/processingDispatcher");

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
    env: { ...env, PORT: String(port), BACKEND_URL: origin, CLIENT_URL: env.CLIENT_URL || origin,
      NODE_ENV: "test", SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
  });
  const closed = once(proc, "close");
  let logs = "";
  proc.stdout.on("data", (data) => { logs = (logs + data).slice(-5000); });
  proc.stderr.on("data", (data) => { logs = (logs + data).slice(-5000); });
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    proc.kill();
    await closed;
    assert.equal(path.dirname(fs.realpathSync(cwd)), tempParent);
    fs.rmSync(cwd, { recursive: true });
  }
  t.after(stop);
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) assert.fail(logs);
    const ready = await fetch(origin + "/health").catch(() => null);
    if (ready?.ok) {
      await ready.text();
      return { origin, stop, logs: () => logs };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.fail("Fixture API did not start: " + logs);
}

async function fixtures(t, apiStorage, apiRedis, browserOrigin) {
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
  await queue.removeRateLimitKey();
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
      for (const videoId of new Set(videoIds)) {
        const { Contents = [] } = await s3.send(new ListObjectsV2Command({
          Bucket: processed, Prefix: "videos/" + videoId + "/g",
        }));
        for (const { Key } of Contents) objects.push({ Bucket: processed, Key });
      }
      await Promise.all(objects.map((object) => s3.send(new DeleteObjectCommand(object))));
    } finally {
      try {
        await db.video.deleteMany({ where: { id: { in: videoIds } } });
        const instructions = await db.processingJob.findMany({ where: { videoId: { in: videoIds } } });
        await db.processingJob.deleteMany({ where: { videoId: { in: [...videoIds, owner] } } });
        await db.user.deleteMany({ where: { id: { in: [owner, other] } } });
        await Promise.all([...videoIds, ...instructions.map((row) => row.id)].map((id) => queue.remove(id)));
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
  const apiEnv = {
    DATABASE_URL: database, REDIS_URL: apiRedis || redisUrl, JWT_SECRET: secret, CLIENT_URL: browserOrigin,
    S3_ENDPOINT: apiStorage ? loopback(apiStorage, ["http:", "https:"]) : endpoint, S3_REGION: "us-east-1",
    FFPROBE_PATH: process.env.MEDIAFLOW_TEST_FFPROBE_PATH,
    S3_ACCESS_KEY: MEDIAFLOW_TEST_S3_ACCESS_KEY, S3_SECRET_KEY: MEDIAFLOW_TEST_S3_SECRET_KEY,
    S3_PROCESSED_BUCKET: processed, S3_RAW_BUCKET: raw, S3_USER_MEDIA_BUCKET: process.env.S3_USER_MEDIA_BUCKET,
  };
  let api = await startApi(t, apiEnv);
  async function restart(restoreStorage = false) {
    await api.stop();
    api = await startApi(t, { ...apiEnv, REDIS_URL: redisUrl, ...(restoreStorage && { S3_ENDPOINT: endpoint }) });
  }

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
    if (row.thumbnailUrl === 'thumbnails/' + id + '.jpg') objects.push({ Bucket: processed, Key: row.thumbnailUrl });
    objects.push({ Bucket: raw, Key: row.originalFileUrl });
    if (row.uploadSession.tempPath) objects.push({ Bucket: raw, Key: row.uploadSession.tempPath });
    return row;
  }

  async function request(route, viewer, options = {}) {
    const url = new URL(route, api.origin);
    assert.equal(url.origin, api.origin, "The API must serve its own media URLs");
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

  return { db, addVideo, object, request, cache, owner, other, origin: api.origin, raw, processed, endpoint,
    auth, trackUpload, s3, queue, redis, restart, apiEnv, apiLogs: () => api.logs() };
}

async function eventually(read) {
  const deadline = Date.now() + 12_000;
  do {
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail("Dispatch did not reach the expected state");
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
  const instructions = await f.db.processingJob.findMany({ where: { videoId: video.id, jobType: "VIDEO_TRANSCODE" } });
  assert.equal(instructions.length, 1);
  assert.equal(instructions[0].generation, 1);
  assert.equal(instructions[0].id, processingJobId(video.id, 1));
  const job = await eventually(() => f.queue.getJob(instructions[0].id));
  assert.equal(job.data.s3Key, video.originalFileUrl);
  const waiting = await f.queue.getWaiting();
  assert.equal(waiting.filter((job) => job.id === instructions[0].id).length, 1);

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
  assert.equal((await eventually(() => f.queue.getJob(processingJobId(upload.videoId, 1)))).data.s3Key, upload.row.originalFileUrl);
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
  assert.equal(await f.db.processingJob.count({ where: { videoId: upload.videoId, jobType: "VIDEO_TRANSCODE" } }), 0);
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
  assert.equal(await f.db.processingJob.count({ where: { videoId: expiry.videoId, jobType: "VIDEO_TRANSCODE" } }), 0);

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
  assert.equal(await f.db.processingJob.count({ where: { videoId: active.videoId, jobType: "VIDEO_TRANSCODE" } }), 0);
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
  const job = await eventually(() => f.queue.getJob(processingJobId(legacy.id, 1)));
  assert.equal(job.data.s3Key, promoted.originalFileUrl);
});

test("completion commits during Redis outage and restarts dispatch pending work", uploadOptions, async (t) => {
  const redisTarget = new URL(MEDIAFLOW_TEST_REDIS_URL);
  let connected = false;
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    if (!connected) return client.destroy();
    const upstream = net.connect({ host: redisTarget.hostname, port: Number(redisTarget.port) });
    sockets.add(client);
    sockets.add(upstream);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => { sockets.delete(client); upstream.destroy(); });
    upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
    client.pipe(upstream).pipe(client);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  });
  const proxyUrl = new URL(redisTarget.href);
  proxyUrl.port = String(proxy.address().port);
  proxyUrl.hostname = "127.0.0.1";
  const f = await fixtures(t, undefined, proxyUrl.href);
  const body = fs.readFileSync(mediaFixture);
  const complete = "/api/videos/upload/complete";
  async function completeUpload() {
    const upload = await initialize(f, uploadInfo(body.length));
    const put = await fetch(upload.uploadUrl, { method: "PUT", headers: upload.uploadHeaders, body });
    assert.equal(put.status, 200, await put.text());
    const result = await f.request(complete, f.owner, json({ videoId: upload.videoId }));
    assert.equal(result.status, 200, result.body);
    return upload.videoId;
  }
  const videoId = await completeUpload();
  const undispatched = await completeUpload();
  const cancelled = await completeUpload();
  const deleted = await completeUpload();
  const instructionId = processingJobId(videoId, 1);
  const instruction = await f.db.processingJob.findUniqueOrThrow({ where: { id: instructionId } });
  assert.equal(instruction.status, "PENDING");
  assert.equal(instruction.dispatchedAt, null);
  assert.equal(await f.queue.getJob(instructionId), undefined);
  assert.equal((await f.request(complete, f.owner, json({ videoId }))).status, 200);
  assert.equal((await f.request("/api/videos/" + cancelled + "/cancel", f.owner, json({}))).status, 200);
  await f.db.video.delete({ where: { id: deleted } });

  // Inject a lost response after Redis committed the enqueue, before the DB acknowledgement.
  const lostAckQueue = {
    getJob: (id) => f.queue.getJob(id),
    add: async (...args) => {
      await f.queue.add(...args);
      throw new Error("injected lost enqueue acknowledgement");
    },
  };
  await assert.rejects(reconcileInstruction(f.db, lostAckQueue, instruction), /lost enqueue acknowledgement/);
  assert.equal((await f.db.processingJob.findUniqueOrThrow({ where: { id: instructionId } })).dispatchedAt, null);
  assert.ok(await f.queue.getJob(instructionId));
  connected = true;
  await eventually(async () => (await f.db.processingJob.findUniqueOrThrow({ where: { id: instructionId } })).dispatchedAt);
  assert.ok(await eventually(() => f.queue.getJob(processingJobId(undispatched, 1))));
  await eventually(async () => {
    const row = await f.db.processingJob.findUniqueOrThrow({ where: { id: processingJobId(deleted, 1) } });
    return row.status === "CANCELLED";
  });
  assert.equal((await f.queue.getWaiting()).filter((job) => job.id === instructionId).length, 1);
  for (const id of [cancelled, deleted]) {
    const durableId = processingJobId(id, 1);
    const row = await f.db.processingJob.findUniqueOrThrow({ where: { id: durableId } });
    assert.equal(row.status, "CANCELLED");
    assert.equal(await f.queue.getJob(durableId), undefined);
    assert.equal(await beginProcessing(f.db, {
      id: durableId, data: { videoId: id, generation: 1, ...row.metadata },
    }), false);
  }
  // Loss of a never-started job is safe to recover under the same identity.
  connected = false;
  for (const socket of sockets) socket.destroy();
  await f.queue.remove(instructionId);
  await f.restart();
  assert.ok(await eventually(() => f.queue.getJob(instructionId)));
});

test("a failed durable instruction insert rolls back upload completion", uploadOptions, async (t) => {
  const f = await fixtures(t, undefined, "redis://127.0.0.1:1/12");
  const body = fs.readFileSync(mediaFixture);
  const upload = await initialize(f, uploadInfo(body.length));
  const put = await fetch(upload.uploadUrl, { method: "PUT", headers: upload.uploadHeaders, body });
  assert.equal(put.status, 200, await put.text());
  const id = processingJobId(upload.videoId, 1);
  await f.db.processingJob.create({ data: {
    id, videoId: upload.videoId, generation: 1, jobType: "VIDEO_TRANSCODE", status: "CANCELLED",
  } });
  const complete = () => f.request("/api/videos/upload/complete", f.owner, json({ videoId: upload.videoId }));
  assert.equal((await complete()).status, 503);
  const row = await f.db.video.findUniqueOrThrow({ where: { id: upload.videoId }, include: { uploadSession: true } });
  assert.equal(row.status, "UPLOADING");
  assert.equal(row.processingGeneration, 0);
  assert.equal(row.uploadSession.status, "IN_PROGRESS");
  await f.db.processingJob.delete({ where: { id } });
  assert.equal((await complete()).status, 200);
  assert.equal((await f.db.processingJob.findUniqueOrThrow({ where: { id } })).status, "PENDING");
});

test("manual retries have distinct generations and stale jobs cannot mutate video state", options, async (t) => {
  const f = await fixtures(t);
  const video = await f.addVideo("UNLISTED", {
    status: "PROCESSING_FAILED", processingStage: "FAILED", processingGeneration: 1, processingAttempts: 3,
  });
  const oldId = processingJobId(video.id, 1);
  await f.db.processingJob.create({ data: {
    id: oldId, videoId: video.id, generation: 1, jobType: "VIDEO_TRANSCODE", status: "FAILED",
    metadata: { userId: f.owner, s3Key: video.originalFileUrl },
  } });
  const oldJob = await f.queue.add("process-video", {
    videoId: video.id, userId: f.owner, s3Key: video.originalFileUrl, generation: 1,
  }, { jobId: oldId });
  const route = "/api/videos/" + video.id + "/retry-processing";
  assert.equal((await f.request(route, f.other, json({}))).status, 404);
  const responses = await Promise.all(Array.from({ length: 4 }, () => f.request(route, f.owner, json({}))));
  for (const response of responses) assert.equal(response.status, 200, response.body);
  const id2 = processingJobId(video.id, 2);
  const job = await eventually(() => f.queue.getJob(id2));
  assert.ok(await f.queue.getJob(oldId));
  assert.equal(await beginProcessing(f.db, oldJob), false);
  assert.equal(await finishProcessing(f.db, oldJob, "stale", { status: "READY" }, "COMPLETED"), false);
  const first = await beginProcessing(f.db, job);
  assert.ok(first.token);
  assert.equal(await renewLease(f.db, job, first.token), true);
  assert.ok((await beginProcessing(f.db, job)).busy);
  assert.equal(await finishProcessing(f.db, job, first.token, { processingStage: "RETRYING" }, null), true);
  assert.equal((await f.db.processingJob.findUniqueOrThrow({ where: { id: id2 } })).attempts, 1);
  const second = await beginProcessing(f.db, job);
  assert.ok(second.token);
  assert.equal(await finishProcessing(f.db, job, first.token, { status: "READY" }, "COMPLETED"), false);
  assert.equal(await finishProcessing(f.db, job, second.token, { status: "READY", errorMessage: null }, "COMPLETED"), true);
  const row = await f.db.video.findUniqueOrThrow({ where: { id: video.id } });
  assert.equal(row.processingGeneration, 2);
  assert.equal(row.visibility, "UNLISTED");
  assert.equal(row.status, "READY");
  assert.equal((await f.db.processingJob.findUniqueOrThrow({ where: { id: id2 } })).status, "COMPLETED");
  assert.equal(await beginProcessing(f.db, job), false);
});

test("a retained terminal BullMQ job is reconciled without re-enqueueing it", options, async (t) => {
  const f = await fixtures(t, undefined, "redis://127.0.0.1:1/12");
  const video = await f.addVideo("PRIVATE", { status: "PROCESSING", processingGeneration: 1 });
  const id = processingJobId(video.id, 1);
  const instruction = await f.db.processingJob.create({ data: {
    id, videoId: video.id, generation: 1, jobType: "VIDEO_TRANSCODE",
    metadata: { userId: f.owner, s3Key: video.originalFileUrl },
  } });
  const job = await f.queue.add("process-video", {
    videoId: video.id, userId: f.owner, s3Key: video.originalFileUrl, generation: 1,
  }, { jobId: id, attempts: 1 });
  const connection = new Redis(MEDIAFLOW_TEST_REDIS_URL, { maxRetriesPerRequest: null });
  const worker = new Worker("video-processing", async () => { throw new Error("injected terminal failure"); },
    { connection });
  try {
    await eventually(async () => (await job.getState()) === "failed");
  } finally {
    await worker.close();
    connection.disconnect();
  }
  await reconcileInstruction(f.db, f.queue, instruction);
  await reconcileInstruction(f.db, f.queue, instruction);
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: video.id } })).status, "PROCESSING_FAILED");
  assert.equal((await f.db.processingJob.findUniqueOrThrow({ where: { id } })).status, "FAILED");
  assert.equal(await job.getState(), "failed");
  assert.equal((await f.queue.getJob(id)).attemptsMade, 1);
});

test("concurrent dispatchers adopt a legacy queued video only once", options, async (t) => {
  const f = await fixtures(t, undefined, "redis://127.0.0.1:1/12");
  const video = await f.addVideo("PRIVATE", {
    status: "PROCESSING", processingStage: "UPLOAD_VERIFIED", processingGeneration: 0,
  });
  const existing = await f.addVideo("PRIVATE", {
    status: "PROCESSING", processingStage: "UPLOAD_VERIFIED", processingGeneration: 0,
  });
  await f.queue.add("process-video", {
    videoId: existing.id, userId: f.owner, s3Key: existing.originalFileUrl,
  }, { jobId: existing.id });
  await Promise.all([recoverDispatch(f.db, f.queue), recoverDispatch(f.db, f.queue)]);
  const rows = await f.db.processingJob.findMany({ where: { videoId: video.id, jobType: "VIDEO_TRANSCODE" } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].generation, 1);
  assert.equal((await f.queue.getWaiting()).filter((job) => job.id === rows[0].id).length, 1);
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: existing.id } })).processingGeneration, 0);
  assert.equal(await f.db.processingJob.count({ where: { videoId: existing.id, jobType: "VIDEO_TRANSCODE" } }), 0);
});

const { execFile } = require("node:child_process");
const runMedia = require("node:util").promisify(execFile);
const ffmpeg = process.env.MEDIAFLOW_TEST_FFMPEG_PATH;
const workerOptions = { ...options, timeout: 150_000,
  skip: options.skip || (!ffmpeg && "Set MEDIAFLOW_TEST_FFMPEG_PATH for worker verification") };

async function startWorker(t, env) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mediaflow-worker-test-"));
  const proc = spawn(process.execPath, [path.resolve(__dirname, "../../worker.js")], {
    cwd, windowsHide: true, stdio: "ignore",
    env: { ...env, WORKER_PORT: env.WORKER_PORT || "0", FFMPEG_PATH: ffmpeg, TMP: cwd, TEMP: cwd, TMPDIR: cwd,
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, NODE_ENV: "test" },
  });
  const closed = once(proc, "close");
  async function stop() {
    if (!proc.killed) proc.kill("SIGKILL");
    await closed;
  }
  t.after(async () => {
    await stop();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  return stop;
}

async function submitMedia(f, visibility, audio) {
  const args = ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25"];
  if (audio) args.push("-f", "lavfi", "-i", "sine=frequency=440", "-c:a", "aac");
  const { stdout: body } = await runMedia(ffmpeg, [...args, "-t", "2", "-c:v", "libx264",
    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"], { encoding: "buffer" });
  const info = uploadInfo(body.length);
  if (visibility === "PUBLIC") {
    const image = await runMedia(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90",
      "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"], { encoding: "buffer" });
    info.thumbnailBase64 = "data:image/png;base64," + image.stdout.toString("base64");
  }
  const upload = await initialize(f, info);
  const put = await fetch(upload.uploadUrl, { method: "PUT", headers: upload.uploadHeaders, body });
  assert.equal(put.status, 200);
  const where = { id: upload.videoId };
  await f.db.video.update({ where, data: { visibility } });
  const result = await f.request("/api/videos/upload/complete", f.owner, json({ videoId: upload.videoId }));
  assert.equal(result.status, 200, result.body);
  return upload.videoId;
}

test("production worker recovers after termination and Redis loss and serves playable HLS", workerOptions, async (t) => {
  const f = await fixtures(t);
  const stalled = http.createServer(() => {});
  stalled.listen(0, "127.0.0.1");
  await once(stalled, "listening");
  t.after(() => { stalled.closeAllConnections(); stalled.close(); });
  const stop = await startWorker(t, { ...f.apiEnv, S3_ENDPOINT: "http://127.0.0.1:" + stalled.address().port });
  const first = await submitMedia(f, "PRIVATE", true);
  const id = processingJobId(first, 1);
  const instruction = () => f.db.processingJob.findUniqueOrThrow({ where: { id } });
  const token = await eventually(async () => (await instruction()).leaseToken);
  const job = await f.queue.getJob(id);
  await stop();
  await (await f.queue.client).del(f.queue.toKey(id) + ":lock");
  await job.remove();
  await recoverDispatch(f.db, f.queue);
  assert.equal(await f.queue.getJob(id), undefined);
  await f.db.processingJob.update({ where: { id }, data: { leaseExpiresAt: new Date(0) } });
  assert.equal(await renewLease(f.db, job, token), false);
  await recoverDispatch(f.db, f.queue);
  const recovered = await eventually(() => f.queue.getJob(id));
  assert.equal(recovered.opts.attempts, 2);
  await startWorker(t, f.apiEnv);
  for (const visibility of ["PRIVATE", "PUBLIC", "UNLISTED"]) {
    const videoId = visibility === "PRIVATE" ? first : await submitMedia(f, visibility, false);
    const video = await eventually(async () => {
      const row = await f.db.video.findUniqueOrThrow({ where: { id: videoId } });
      assert.equal(row.errorMessage, null, row.processingStage);
      return row.status === "READY" && row;
    });
    assert.equal(video.visibility, visibility);
    assert.ok(video.masterPlaylist.startsWith("videos/" + videoId + "/g1/"));
    const base = "/api/videos/media/" + videoId + "/";
    assert.equal((await f.request(base + "thumbnail", f.owner)).status, 200);
    assert.equal((await f.request(base + "master.m3u8")).status, visibility === "PRIVATE" ? 404 : 200);
    const headers = visibility === "PRIVATE" ? ["-headers", "Authorization: " + f.auth(f.owner) + "\r\n"] : [];
    await runMedia(ffmpeg, ["-v", "error", "-xerror", ...headers, "-i", f.origin + base + "master.m3u8",
      "-map", "0:v:0", ...(visibility === "PRIVATE" ? ["-map", "0:a:0"] : []), "-f", "null", "-"], { timeout: 15000 });
  }
  const row = await instruction();
  assert.equal(row.attempts, 2);
  assert.equal(row.status, "COMPLETED");
  assert.equal(new Set(row.metadata.prefixes).size, 2);
});

test("concurrent claims, expired owners and cancellation are fenced across attempts", options, async (t) => {
  const f = await fixtures(t);
  const video = await f.addVideo("PRIVATE", { status: "PROCESSING_FAILED" });
  const response = await f.request("/api/videos/" + video.id + "/retry-processing", f.owner, json({}));
  assert.equal(response.status, 200);
  const id = processingJobId(video.id, 2);
  const job = await eventually(() => f.queue.getJob(id));
  const claims = await Promise.all([beginProcessing(f.db, job), beginProcessing(f.db, job)]);
  assert.equal(claims.filter((claim) => claim.busy).length, 1);
  const first = claims.find((claim) => claim.token);
  await f.db.processingJob.update({ where: { id }, data: { leaseExpiresAt: new Date(0) } });
  const second = await beginProcessing(f.db, job);
  assert.ok(second.token);
  assert.notEqual(first.prefix, second.prefix);
  assert.equal(await renewLease(f.db, job, first.token, "UPLOAD"), false);
  assert.equal(await finishProcessing(f.db, job, first.token, { status: "READY" }, "COMPLETED"), false);
  assert.equal((await f.request("/api/videos/" + video.id + "/cancel", f.owner, json({}))).status, 200);
  assert.equal(await finishProcessing(f.db, job, second.token, { status: "READY" }, "COMPLETED"), false);
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: video.id } })).status, "CANCELLED");
});

test("real media tools reject corruption, conversion failures and a timed-out encode", workerOptions, async (t) => {
  const { execute } = require("../../queues/workerMedia");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mediaflow-invalid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  await assert.rejects(execute(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color", "-c:v",
    "invalid_encoder", "-f", "null", "-"], dir, signal), (error) => error.code !== "ENOENT");
  await assert.rejects(execute(ffmpeg, ["-v", "error", "-re", "-f", "lavfi", "-i", "color",
    "-f", "null", "-"], dir, signal, 500), (error) => error.killed || error.signal === "SIGKILL");

  const f = await fixtures(t);
  const video = await f.addVideo("PRIVATE", { status: "PROCESSING_FAILED", mimeType: "video/mp4",
    fileSize: "128", masterPlaylist: null, thumbnailUrl: null });
  await f.object(f.raw, video.originalFileUrl, Buffer.alloc(128), "video/mp4");
  const result = await f.request("/api/videos/" + video.id + "/retry-processing", f.owner, json({}));
  assert.equal(result.status, 200);
  const id = processingJobId(video.id, 2);
  await eventually(() => f.queue.getJob(id));
  const stop = await startWorker(t, f.apiEnv);
  await eventually(async () => (await f.db.processingJob.findUniqueOrThrow({ where: { id } })).attempts > 0);
  await eventually(async () => (await f.db.video.findUniqueOrThrow({ where: { id: video.id } })).processingStage === "RETRYING");
  await stop();
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: video.id } })).masterPlaylist, null);
});

test("a MinIO write conflict leaves a partial attempt unpublished", options, async (t) => {
  const { upload } = require("../../queues/workerMedia");
  const f = await fixtures(t);
  const video = await f.addVideo("PRIVATE", { status: "PROCESSING_FAILED", masterPlaylist: null });
  const prefix = "videos/" + video.id + "/g1/" + randomUUID() + "/";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mediaflow-conflict-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["stream_0_000.ts", "stream_0.m3u8", "master.m3u8"];
  for (const name of files) fs.writeFileSync(path.join(dir, name), "fixture");
  await f.object(f.processed, prefix + files[1], "original", "application/vnd.apple.mpegurl");
  // MinIO closes the failing conditional PUT connection. Inspect via the independent fixture client.
  const writer = new S3Client({
    endpoint: f.endpoint, region: "us-east-1", forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: MEDIAFLOW_TEST_S3_ACCESS_KEY, secretAccessKey: MEDIAFLOW_TEST_S3_SECRET_KEY },
  });
  t.after(() => writer.destroy());
  await assert.rejects(upload(writer, f.processed, dir, prefix, files, new AbortController().signal),
    (error) => error.$metadata?.httpStatusCode === 412);
  const list = await f.s3.send(new ListObjectsV2Command({ Bucket: f.processed, Prefix: prefix }));
  assert.deepEqual(list.Contents.map((entry) => entry.Key).sort(), files.slice(0, 2).map((name) => prefix + name).sort());
});

const { cleanupId, deleteKeys } = require("../../queues/mediaCleanup");

async function missingObject(f, Bucket, Key) {
  try {
    const object = await f.s3.send(new GetObjectCommand({ Bucket, Key }));
    object.Body.destroy();
    return false;
  } catch (err) {
    if (err.$metadata?.httpStatusCode === 404) return true;
    throw err;
  }
}

test("deletion survives storage outage and restart, revokes access and sweeps late writes", options, async t => {
  const f = await fixtures(t, "http://127.0.0.1:1");
  const video = await f.addVideo("PUBLIC");
  await f.object(f.raw, video.originalFileUrl, "raw", "video/mp4");
  await f.object(f.processed, video.masterPlaylist, "playlist", "application/vnd.apple.mpegurl");
  await f.object(f.processed, video.thumbnailUrl, "thumbnail", "image/jpeg");
  const route = "/api/videos/" + video.id;
  const id = cleanupId(video.id, "all");
  assert.equal((await f.request(route, f.owner, { method: "DELETE" })).status, 200);
  assert.equal((await f.request(route, f.owner, { method: "DELETE" })).status, 200);
  assert.equal((await f.request(route, f.other, { method: "DELETE" })).status, 404);
  assert.equal((await f.request(route, null)).status, 404);
  await eventually(async () => (await f.db.processingJob.findUniqueOrThrow({ where: { id } })).status === "FAILED");
  await f.restart(true);
  await eventually(async () => (await f.db.processingJob.findUniqueOrThrow({ where: { id } })).status === "COMPLETED");
  for (const [bucket, key] of [[f.raw, video.originalFileUrl], [f.processed, video.masterPlaylist], [f.processed, video.thumbnailUrl]]) {
    assert.equal(await missingObject(f, bucket, key), true);
  }
  const late = "videos/" + video.id + "/g1/" + randomUUID() + "/late.ts";
  await f.object(f.processed, late, "late", "video/mp2t");
  await f.db.processingJob.update({ where: { id }, data: { dispatchedAt: new Date(0) } });
  await eventually(() => missingObject(f, f.processed, late));
});

test("account deletion saves video cleanup before cascading and removes access", options, async t => {
  const f = await fixtures(t);
  const videos = await Promise.all([f.addVideo("PRIVATE"), f.addVideo("PUBLIC")]);
  for (const video of videos) await f.object(f.raw, video.originalFileUrl, "raw", "video/mp4");
  assert.equal((await f.request("/api/delete", f.owner, { method: "DELETE" })).status, 200);
  assert.equal(await f.db.user.findUnique({ where: { id: f.owner } }), null);
  for (const video of videos) {
    assert.equal(await f.db.video.findUnique({ where: { id: video.id } }), null);
    assert.equal((await f.request("/api/videos/" + video.id, f.owner)).status, 404);
    assert.ok(await f.db.processingJob.findUnique({ where: { id: cleanupId(video.id, "all") } }));
    await eventually(() => missingObject(f, f.raw, video.originalFileUrl));
  }
});

test("thumbnail replacement preserves the prior image on invalid input and removes replaced assets", workerOptions, async t => {
  const f = await fixtures(t);
  const video = await f.addVideo("PUBLIC");
  const { stdout: bytes } = await runMedia(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90",
    "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"], { encoding: "buffer" });
  await f.object(f.processed, video.thumbnailUrl, bytes, "image/png");
  const route = "/api/thumbnail/" + video.id;
  function form(buffer) {
    const body = new FormData();
    body.append("thumbnail", new Blob([buffer], { type: "image/png" }), "thumbnail.png");
    return { method: "PUT", body };
  }
  assert.equal((await f.request(route, f.owner, form(bytes.subarray(0, 8)))).status, 422);
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: video.id } })).thumbnailUrl, video.thumbnailUrl);
  const result = await f.request(route, f.owner, form(bytes));
  assert.equal(result.status, 200, result.body);
  const current = await f.db.video.findUniqueOrThrow({ where: { id: video.id } });
  assert.notEqual(current.thumbnailUrl, video.thumbnailUrl);
  assert.equal((await f.request("/api/videos/media/" + video.id + "/thumbnail")).status, 200);
  await eventually(() => missingObject(f, f.processed, video.thumbnailUrl));
  assert.equal((await f.request(route, f.owner, { method: "DELETE" })).status, 200);
  await eventually(() => missingObject(f, f.processed, current.thumbnailUrl));
});

test("partial object deletion results fail the cleanup operation", async () => {
  const client = { send: async () => ({ Deleted: [{ Key: "a" }], Errors: [{ Key: "b", Code: "AccessDenied" }] }) };
  await assert.rejects(deleteKeys(client, "bucket", ["a", "b"]), /Incomplete object deletion/);
});

test("cancellation during a live blocked download revokes the lease and prevents publication", workerOptions, async t => {
  const f = await fixtures(t);
  const stalled = http.createServer(() => {});
  stalled.listen(0, "127.0.0.1");
  await once(stalled, "listening");
  t.after(() => { stalled.closeAllConnections(); stalled.close(); });
  const stop = await startWorker(t, { ...f.apiEnv, S3_ENDPOINT: "http://127.0.0.1:" + stalled.address().port });
  const id = await submitMedia(f, "PUBLIC", false);
  const instruction = () => f.db.processingJob.findUniqueOrThrow({ where: { id: processingJobId(id, 1) } });
  const token = await eventually(async () => (await instruction()).leaseToken);
  const job = await f.queue.getJob(processingJobId(id, 1));
  const route = "/api/videos/" + id + "/cancel";
  assert.equal((await f.request(route, f.owner, json({}))).status, 200);
  assert.equal((await f.request(route, f.owner, json({}))).status, 200);
  assert.equal(await renewLease(f.db, job, token), false);
  assert.equal(await finishProcessing(f.db, job, token, { status: "READY" }, "COMPLETED"), false);
  await eventually(async () => (await job.getState()) !== "active");
  await stop();
  const row = await f.db.video.findUniqueOrThrow({ where: { id } });
  assert.equal(row.status, "CANCELLED");
  assert.equal(row.masterPlaylist, null);
  assert.equal((await f.request("/api/videos/media/" + id + "/master.m3u8", f.owner)).status, 404);
  assert.equal((await instruction()).status, "CANCELLED");
});

test("expired staging and incomplete multipart uploads are recovered without touching other videos", uploadOptions, async t => {
  const f = await fixtures(t);
  const body = fs.readFileSync(mediaFixture);
  const upload = await initialize(f, uploadInfo(body.length));
  const other = await initialize(f, uploadInfo(body.length));
  const { CreateMultipartUploadCommand, ListMultipartUploadsCommand } = require("@aws-sdk/client-s3");
  const put = await fetch(upload.uploadUrl, { method: "PUT", headers: upload.uploadHeaders, body });
  assert.equal(put.status, 200);
  await f.object(f.raw, other.s3Key, body, "video/mp4");
  const part = await f.s3.send(new CreateMultipartUploadCommand({ Bucket: f.raw, Key: upload.s3Key }));
  assert.ok(part.UploadId);
  await f.db.uploadSession.update({ where: { videoId: upload.videoId },
    data: { createdAt: new Date(Date.now() - 25 * 3600_000) } });
  await eventually(async () => (await f.db.video.findUniqueOrThrow({ where: { id: upload.videoId } })).status === "CANCELLED");
  await eventually(() => missingObject(f, f.raw, upload.s3Key));
  await eventually(async () => {
    const uploads = await f.s3.send(new ListMultipartUploadsCommand({ Bucket: f.raw, Prefix: upload.s3Key }));
    return !uploads.Uploads?.some(item => item.UploadId === part.UploadId);
  });
  assert.equal(await missingObject(f, f.raw, other.s3Key), false);
});

test("valid thumbnail replacement during a storage outage preserves the old reference", workerOptions, async t => {
  const f = await fixtures(t, "http://127.0.0.1:1");
  const video = await f.addVideo("PUBLIC");
  const { stdout: bytes } = await runMedia(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90",
    "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"], { encoding: "buffer" });
  await f.object(f.processed, video.thumbnailUrl, bytes, "image/png");
  const body = new FormData();
  body.append("thumbnail", new Blob([bytes], { type: "image/png" }), "thumbnail.png");
  assert.equal((await f.request("/api/thumbnail/" + video.id, f.owner, { method: "PUT", body })).status, 503);
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: video.id } })).thumbnailUrl, video.thumbnailUrl);
  assert.equal(await missingObject(f, f.processed, video.thumbnailUrl), false);
  assert.equal(await f.db.processingJob.count({ where: { videoId: video.id, jobType: "VIDEO_CLEANUP" } }), 1);
});

test("worker cancellation during a blocked HLS upload prevents publication", workerOptions, async t => {
  const f = await fixtures(t);
  const target = new URL(f.endpoint);
  const proxy = http.createServer((req, res) => {
    if (req.method === "PUT") return;
    const upstream = http.request({ hostname: target.hostname, port: target.port,
      path: req.url, method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const stop = await startWorker(t, { ...f.apiEnv, S3_ENDPOINT: "http://127.0.0.1:" + proxy.address().port });
  const id = await submitMedia(f, "PUBLIC", false);
  const instruction = () => f.db.processingJob.findUniqueOrThrow({ where: { id: processingJobId(id, 1) } });
  await eventually(async () => (await f.db.video.findUniqueOrThrow({ where: { id } })).processingStage === "UPLOAD");
  const job = await f.queue.getJob(processingJobId(id, 1));
  const token = (await instruction()).leaseToken;
  assert.equal((await f.request("/api/videos/" + id + "/cancel", f.owner, json({}))).status, 200);
  assert.equal(await finishProcessing(f.db, job, token, { status: "READY" }, "COMPLETED"), false);
  await eventually(async () => (await job.getState()) !== "active");
  await stop();
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id } })).masterPlaylist, null);
  assert.equal((await instruction()).status, "CANCELLED");
});

test("live FFmpeg and FFprobe commands terminate on cancellation signal", workerOptions, async t => {
  const { execute } = require("../../queues/workerMedia");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mediaflow-abort-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [runtime, args] of [
    [ffmpeg, ["-v", "error", "-re", "-f", "lavfi", "-i", "color", "-f", "null", "-"]],
    [process.env.MEDIAFLOW_TEST_FFPROBE_PATH, ["-v", "error", "-f", "mpegts", "-i", "pipe:0", "-show_streams"]],
  ]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      await assert.rejects(execute(runtime, args, dir, controller.signal, 3000), error => error.name === "AbortError");
    } finally { clearTimeout(timer); }
  }
});

test("obsolete attempt assets are swept while the published attempt remains protected", options, async t => {
  const f = await fixtures(t);
  const video = await f.addVideo("PRIVATE", { status: "PROCESSING_FAILED", masterPlaylist: null, thumbnailUrl: null });
  assert.equal((await f.request("/api/videos/" + video.id + "/retry-processing", f.owner, json({}))).status, 200);
  const job = await eventually(() => f.queue.getJob(processingJobId(video.id, 2)));
  const old = await beginProcessing(f.db, job);
  assert.ok(old.token);
  assert.equal(await finishProcessing(f.db, job, old.token, { processingStage: "RETRYING" }, null), true);
  const current = await beginProcessing(f.db, job);
  assert.ok(current.token);
  const oldKey = old.prefix + "stream_0_000.ts";
  const currentKey = current.prefix + "master.m3u8";
  await f.object(f.processed, oldKey, "old", "video/mp2t");
  await f.object(f.processed, currentKey, "#EXTM3U", "application/vnd.apple.mpegurl");
  assert.equal(await finishProcessing(f.db, job, current.token,
    { status: "READY", masterPlaylist: currentKey }, "COMPLETED"), true);
  await f.db.processingJob.updateMany({ where: { id: { in: [cleanupId(video.id, old.prefix), cleanupId(video.id, current.prefix)] } },
    data: { dispatchedAt: new Date(0) } });
  await eventually(() => missingObject(f, f.processed, oldKey));
  await eventually(async () => (await f.db.processingJob.findUniqueOrThrow({ where: { id: cleanupId(video.id, old.prefix) } })).status === "COMPLETED");
  assert.equal(await missingObject(f, f.processed, currentKey), false);
  await f.object(f.processed, oldKey, "late", "video/mp2t");
  await f.db.processingJob.update({ where: { id: cleanupId(video.id, old.prefix) }, data: { dispatchedAt: new Date(0) } });
  await eventually(() => missingObject(f, f.processed, oldKey));
  assert.equal(await missingObject(f, f.processed, currentKey), false);
});

test("concurrent cancellation, retry and deletion converge on a durable deleted video", options, async t => {
  const f = await fixtures(t);
  const video = await f.addVideo("PUBLIC", { status: "PROCESSING_FAILED" });
  const base = "/api/videos/" + video.id;
  const responses = await Promise.all([
    f.request(base + "/cancel", f.owner, json({})),
    f.request(base + "/retry-processing", f.owner, json({})),
    f.request(base, f.owner, { method: "DELETE" }),
  ]);
  assert.equal(responses[2].status, 200, responses[2].body);
  assert.ok([200, 404, 409].includes(responses[0].status));
  assert.ok([200, 400, 404, 409].includes(responses[1].status));
  assert.equal(await f.db.video.findUnique({ where: { id: video.id } }), null);
  assert.ok(await f.db.processingJob.findUnique({ where: { id: cleanupId(video.id, "all") } }));
  assert.equal((await f.request(base, f.owner)).status, 404);
});

test("owner status is private, publishing is explicit and feed cursors preserve tied rows", options, async t => {
  const f = await fixtures(t);
  const ownerOnly = await f.addVideo("PRIVATE", { status: "PROCESSING", processingGeneration: 2, processingAttempts: 1 });
  const status = "/api/videos/" + ownerOnly.id + "/status";
  assert.equal((await f.request(status)).status, 401);
  assert.equal((await f.request(status, f.other)).status, 404);
  const snapshot = JSON.parse((await f.request(status, f.owner)).body).video;
  assert.equal(snapshot.processingGeneration, 2);
  assert.equal(snapshot.processingAttempts, 1);
  assert.ok(!("originalFileUrl" in snapshot));
  const publish = await f.addVideo("PRIVATE", { publishedAt: null });
  assert.equal((await f.request("/api/videos/" + publish.id, f.owner, json({ visibility: "PUBLIC" }, "PUT"))).status, 200);
  assert.ok((await f.db.video.findUniqueOrThrow({ where: { id: publish.id } })).publishedAt);

  const time = new Date("2025-01-01T00:00:00.000Z");
  const videos = await Promise.all(Array.from({ length: 23 }, (_, index) =>
    f.addVideo("PUBLIC", { title: "Page " + index, createdAt: time })));
  await f.addVideo("UNLISTED", { createdAt: time });
  await f.addVideo("PRIVATE", { createdAt: time });
  const expected = await f.db.video.findMany({ where: { id: { in: videos.map(v => v.id) } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } });
  const seen = [];
  let cursor = null;
  do {
    const response = await f.request("/api/feed/home" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
    assert.equal(response.status, 200, response.body);
    const page = JSON.parse(response.body);
    seen.push(...page.videos.map(v => v.id));
    cursor = page.nextCursor;
    assert.ok(seen.length <= 30);
  } while (cursor);
  assert.deepEqual(seen.filter(id => expected.some(v => v.id === id)), expected.map(v => v.id));
  assert.equal(new Set(seen).size, seen.length);
  assert.equal((await f.request("/api/feed/home?cursor=bad")).status, 400);
  const first = JSON.parse((await f.request("/api/feed/home")).body);
  const anchor = first.videos.at(-1).id;
  assert.equal((await f.request("/api/videos/" + anchor, f.owner, { method: "DELETE" })).status, 200);
  const second = JSON.parse((await f.request("/api/feed/home?cursor=" + encodeURIComponent(first.nextCursor))).body);
  assert.deepEqual(second.videos.map(video => video.id), seen.slice(10, 20));

});

const browserModule = process.env.MEDIAFLOW_TEST_PLAYWRIGHT_MODULE;
const chromePath = process.env.MEDIAFLOW_TEST_CHROME_PATH;
const browserOptions = { ...workerOptions, timeout: 240_000,
  skip: workerOptions.skip || (!browserModule || !chromePath ? "Supply local Playwright and Chromium paths" : false) };

async function serveFrontend(t, api, web) {
  const frontend = path.resolve(__dirname, "../../../FRONTEND");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mediaflow-browser-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  await runMedia(process.execPath, [path.join(frontend, "node_modules/vite/bin/vite.js"), "build",
    "--outDir", dir, "--emptyOutDir"], { cwd: frontend, env: { ...process.env, VITE_BASE_URL: api }, timeout: 90000 });
  const server = http.createServer((req, res) => {
    const name = new URL(req.url, web).pathname;
    const file = name.startsWith("/assets/") && !name.includes("..") ? path.join(dir, name.slice(1)) : path.join(dir, "index.html");
    const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    res.setHeader("Content-Type", types[path.extname(file)] || "application/octet-stream");
    try { res.end(fs.readFileSync(file)); } catch { res.statusCode = 404; res.end(); }
  });
  server.listen(Number(new URL(web).port), "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
}

test("browser recovers missed processing events and verifies publishing, owner playback and workflow actions", browserOptions, async t => {
  const web = loopback(process.env.MEDIAFLOW_TEST_BROWSER_ORIGIN, ["http:"]).replace(/\/$/, "");
  const f = await fixtures(t, undefined, undefined, web);
  const password = randomUUID();
  await f.db.user.update({ where: { id: f.owner }, data: { passwordHash: await require("bcrypt").hash(password, 10) } });
  await serveFrontend(t, f.origin, web);
  const { chromium } = require(path.resolve(browserModule));
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const guest = await browser.newContext();
  t.after(async () => { await context.close(); await guest.close(); });
  let socketsBlocked = true;
  let failSecondary = false;
  for (const ctx of [context, guest]) {
    await ctx.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.hostname !== "127.0.0.1" && url.protocol !== "blob:") return route.abort();
      if (socketsBlocked && url.pathname.startsWith("/socket.io")) return route.abort();
      if (failSecondary && /\/(?:recommend|likes|comments|subscribers|check)\b/.test(url.pathname)) return route.fulfill({ status: 503, body: "{}" });
      return route.continue();
    });
  }
  const page = await context.newPage();
  const guestPage = await guest.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("dialog", dialog => dialog.accept());
  await page.goto(web + "/upload");
  await page.waitForURL("**/signin");
  await page.locator("#email").fill(f.owner + "@example.invalid");
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "Login", exact: true }).click();
  await page.waitForURL("**/upload");

  await page.locator('input[type="file"]').first().setInputFiles(mediaFixture);
  await page.getByPlaceholder("Enter video title...").fill("Browser lifecycle fixture");
  const completion = page.waitForResponse(response => response.url() === f.origin + "/api/videos/upload/complete"
    && response.request().method() === "POST", { timeout: 25000 });
  await page.getByRole("button", { name: "Upload Video", exact: true }).click();
  const completed = await completion;
  assert.equal(completed.status(), 200);
  const { videoId } = await completed.json();
  await f.trackUpload(videoId);
  await page.getByText(/Waiting for processing|Processing video|Downloading from storage/i).first().waitFor();
  await page.reload();
  await page.getByText(/Waiting for processing|Processing video|Downloading from storage/i).first().waitFor();
  const stop = await startWorker(t, f.apiEnv);
  await page.getByText("Video uploaded and processed successfully", { exact: true }).waitFor({ timeout: 40000 });
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: videoId } })).visibility, "PRIVATE");
  socketsBlocked = false;
  await page.waitForResponse(response => response.url().includes("/socket.io") && response.status() === 200, { timeout: 20000 });
  const refreshed = page.waitForResponse(response => response.url().endsWith("/" + videoId + "/status"), { timeout: 15000 });
  await f.redis.publish("video:updates", JSON.stringify({ userId: f.owner, videoId, status: "PROCESSING", processingProgress: 20 }));
  await refreshed;
  await page.getByText("Video uploaded and processed successfully", { exact: true }).waitFor();

  const pendingUpload = await initialize(f, uploadInfo(fs.statSync(mediaFixture).size));
  await f.request("/api/videos/upload/progress/" + pendingUpload.videoId, f.owner, json({ progress: 47 }, "PUT"));
  await page.evaluate(({ owner, id }) => sessionStorage.setItem("mediaflow:upload:" + owner, id), { owner: f.owner, id: pendingUpload.videoId });
  await page.reload();
  await page.getByText("47%", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Finish uploaded file" }).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await eventually(async () => (await f.db.video.findUniqueOrThrow({ where: { id: pendingUpload.videoId } })).status === "CANCELLED");
  const watch = web + "/videos/" + videoId;
  failSecondary = true;
  await page.goto(watch);
  await page.locator("video").waitFor();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await guestPage.goto(watch);
  await guestPage.getByText("Video not found", { exact: true }).waitFor();
  failSecondary = false;

  async function openEdit(id, title) {
    await page.goto(web + "/channel");
    await page.getByRole("button", { name: "Actions for " + title }).click();
    await page.getByRole("button", { name: "Edit Details" }).click();
    await page.locator('select[name="visibility"]').waitFor();
    assert.ok(await f.db.video.findUnique({ where: { id } }));
  }
  for (const visibility of ["public", "unlisted", "private"]) {
    await openEdit(videoId, "Browser lifecycle fixture");
    await page.locator('select[name="visibility"]').selectOption(visibility);
    const updated = page.waitForResponse(response => response.url() === f.origin + "/api/videos/" + videoId
      && response.request().method() === "PUT");
    await page.getByRole("button", { name: "Save Changes" }).click();
    assert.equal((await updated).status(), 200);
    assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: videoId } })).visibility, visibility.toUpperCase());
    await guestPage.goto(watch);
    if (visibility === "private") await guestPage.getByText("Video not found", { exact: true }).waitFor();
    else await guestPage.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  }
  await openEdit(videoId, "Browser lifecycle fixture");
  const firstThumbnail = (await f.db.video.findUniqueOrThrow({ where: { id: videoId } })).thumbnailUrl;
  const { stdout: image } = await runMedia(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=160x90",
    "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"], { encoding: "buffer" });
  await page.locator('input[type="file"]').setInputFiles({ name: "replacement.png", mimeType: "image/png", buffer: image });
  const changed = page.waitForResponse(response => response.url() === f.origin + "/api/thumbnail/" + videoId
    && response.request().method() === "PUT");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  assert.equal((await changed).status(), 200);
  assert.notEqual((await f.db.video.findUniqueOrThrow({ where: { id: videoId } })).thumbnailUrl, firstThumbnail);

  await stop();
  const cancelled = await f.addVideo("PRIVATE", { title: "Browser cancel fixture", status: "PROCESSING", processingStage: "UPLOAD_VERIFIED" });
  await page.goto(web + "/channel");
  await page.getByRole("button", { name: "Cancel processing" }).click();
  await eventually(async () => (await f.db.video.findUniqueOrThrow({ where: { id: cancelled.id } })).status === "CANCELLED");
  await page.getByRole("button", { name: "Actions for Browser cancel fixture" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByPlaceholder('Type "Browser"').fill("Browser");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await eventually(async () => !await f.db.video.findUnique({ where: { id: cancelled.id } }));

  const bytes = fs.readFileSync(mediaFixture);
  const failed = await f.addVideo("PRIVATE", { title: "Browser retry fixture", status: "PROCESSING_FAILED",
    mimeType: "video/mp4", fileSize: String(bytes.length), thumbnailUrl: null, masterPlaylist: null });
  await f.object(f.raw, failed.originalFileUrl, bytes, "video/mp4");
  await page.goto(web + "/channel");
  await page.getByRole("button", { name: "Retry processing" }).click();
  await eventually(async () => (await f.db.video.findUniqueOrThrow({ where: { id: failed.id } })).processingGeneration === 2);
  await startWorker(t, f.apiEnv);
  await page.getByRole("button", { name: "Watch video" }).last().waitFor({ timeout: 40000 });
  await eventually(async () => (await f.db.video.findUniqueOrThrow({ where: { id: failed.id } })).status === "READY");

  const feedVideos = await Promise.all(Array.from({ length: 22 }, (_, i) => f.addVideo("PUBLIC", { title: "Browser feed " + i })));
  await guestPage.goto(web);
  await guestPage.getByRole("button", { name: "Load more" }).waitFor();
  const rows = guestPage.locator(".grid h3");
  assert.equal(await rows.count(), 10);
  await guestPage.getByRole("button", { name: "Load more" }).click();
  await guestPage.waitForFunction(() => document.querySelectorAll(".grid h3").length === 20);
  assert.equal(new Set(await rows.allTextContents()).size, 20);
  await f.db.watchHistory.createMany({ data: feedVideos.map(video => ({ videoId: video.id, userId: f.owner, watchDuration: 30, watchedAt: new Date("2025-02-01T00:00:00Z") })) });
  await page.goto(web + "/feed/history");
  await page.getByRole("button", { name: "Next", exact: true }).waitFor();
  const historyRows = page.locator(".group h3");
  const firstHistory = await historyRows.allTextContents();
  assert.equal(firstHistory.length, 10);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByText("Page 2", { exact: true }).waitFor();
  const nextHistory = await historyRows.allTextContents();
  assert.equal(nextHistory.length, 10);
  assert.equal(new Set([...firstHistory, ...nextHistory]).size, 20);
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await page.getByText("Page 1", { exact: true }).waitFor();
  assert.deepEqual(await historyRows.allTextContents(), firstHistory);
  assert.deepEqual(errors, []);
});

test("watch history uses deterministic cursors after removing the previous page anchor", options, async t => {
  const f = await fixtures(t);
  const watchedAt = new Date("2025-02-01T00:00:00.000Z");
  const videos = await Promise.all(Array.from({ length: 22 }, (_, i) => f.addVideo("PUBLIC", { title: "History " + i })));
  await f.db.watchHistory.createMany({ data: videos.map(video => ({ videoId: video.id, userId: f.owner, watchDuration: 30, watchedAt })) });
  const expected = await f.db.watchHistory.findMany({ where: { userId: f.owner },
    orderBy: [{ watchedAt: "desc" }, { id: "desc" }] });
  const first = JSON.parse((await f.request("/api/feed/history?limit=10", f.owner)).body);
  assert.deepEqual(first.data.map(entry => entry.id), expected.slice(0, 10).map(entry => entry.id));
  assert.ok(first.nextCursor);
  assert.equal((await f.request("/api/feed/history/" + first.data.at(-1).videoId, f.owner, { method: "DELETE" })).status, 200);
  const second = JSON.parse((await f.request("/api/feed/history?limit=10&cursor=" + encodeURIComponent(first.nextCursor), f.owner)).body);
  assert.deepEqual(second.data.map(entry => entry.id), expected.slice(10, 20).map(entry => entry.id));
  const last = JSON.parse((await f.request("/api/feed/history?limit=10&cursor=" + encodeURIComponent(second.nextCursor), f.owner)).body);
  assert.deepEqual(last.data.map(entry => entry.id), expected.slice(20).map(entry => entry.id));
  assert.equal(last.nextCursor, null);
});

test("authentication throttles normalized accounts across API instances and ignores spoofed forwarding headers", options, async t => {
  const f = await fixtures(t);
  const otherApi = await startApi(t, f.apiEnv);
  const password = randomUUID();
  const email = f.owner + "@example.invalid";
  await f.db.user.update({ where: { id: f.owner }, data: { passwordHash: await require("bcrypt").hash(password, 10) } });
  const login = async (origin, details, headers = {}) => {
    const response = await fetch(origin + "/api/login", { ...json(details), headers: { "Content-Type": "application/json", ...headers } });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const known = await login(f.origin, { email, password: "incorrect" });
  const unknown = await login(otherApi.origin, { email: randomUUID() + "@example.invalid", password: "incorrect" });
  assert.equal(known.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(known.body, unknown.body);
  const success = await login(otherApi.origin, { email: email.toUpperCase(), password });
  assert.equal(success.status, 200);
  assert.match(success.headers.get("cache-control"), /no-store/);
  for (let i = 0; i < 8; i++) assert.equal((await login(i % 2 ? f.origin : otherApi.origin, { email, password: "incorrect" })).status, 401);
  const blocked = await login(otherApi.origin, { email: email.toUpperCase(), password }, { "X-Forwarded-For": "198.51.100.21" });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  const registration = { email, username: "duplicate-fixture", password };
  for (let i = 0; i < 5; i++) assert.equal((await f.request("/api/register", null, json(registration))).status, 409);
  const denied = await fetch(otherApi.origin + "/api/register", json(registration));
  assert.equal(denied.status, 429);
  await denied.text();
});

test("authentication fails closed when the distributed limiter is unavailable", options, async t => {
  const f = await fixtures(t, undefined, "redis://127.0.0.1:1/12");
  assert.equal((await f.request("/api/login", null, json({ email: f.owner + "@example.invalid", password: "incorrect" }))).status, 503);
});

test("view qualification remains monotonic and idempotent even after clearing history", options, async t => {
  const f = await fixtures(t);
  const video = await f.addVideo("PUBLIC", { duration: 100, views: 0 });
  const url = "/api/videos/" + video.id + "/view";
  const view = async watchDuration => {
    const response = await f.request(url, f.other, json({ watchDuration }));
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  };
  assert.equal((await view(10)).viewCounted, false);
  const concurrent = await Promise.all(Array.from({ length: 4 }, () => view(20)));
  assert.equal(concurrent.filter(result => result.viewCounted).length, 1);
  assert.equal((await view(5)).viewCounted, false);
  await view(100);
  await view(1);
  const where = { userId_videoId: { userId: f.other, videoId: video.id } };
  const history = await f.db.watchHistory.findUniqueOrThrow({ where });
  assert.equal(history.watchDuration, 100);
  assert.equal(history.completed, true);
  assert.equal((await f.request("/api/feed/history", f.other, { method: "DELETE" })).status, 200);
  assert.equal(await f.db.watchHistory.findUnique({ where }), null);
  assert.equal((await view(30)).viewCounted, false);
  assert.equal((await f.db.video.findUniqueOrThrow({ where: { id: video.id } })).views, 1);
  assert.ok(await f.db.qualifiedView.findUnique({ where }));
  assert.equal((await f.request(url, f.other, json({ watchDuration: -1 }))).status, 400);
});

test("subscriptions attribute only accessible channel videos and preserve original attribution", options, async t => {
  const f = await fixtures(t);
  const first = await f.addVideo("PUBLIC");
  const second = await f.addVideo("UNLISTED");
  const unrelated = await f.addVideo("PUBLIC", { userId: f.other });
  const url = "/api/subscribe/" + f.owner;
  assert.equal((await f.request(url, f.other, json({ videoId: unrelated.id }))).status, 404);
  assert.equal((await f.request(url, f.other, json({ videoId: 123 }))).status, 400);
  assert.equal((await f.request(url, f.other, json({ videoId: first.id }))).status, 200);
  assert.equal((await f.request(url, f.other, json({ videoId: second.id }))).status, 200);
  const where = { subscriberId_channelId: { subscriberId: f.other, channelId: f.owner } };
  assert.equal((await f.db.subscription.findUniqueOrThrow({ where })).subscribedFromVideoId, first.id);
  assert.ok(!JSON.parse((await f.request("/api/subscriptions", f.other)).body).data[0].subscribedFromVideoId);
  assert.equal((await f.request("/api/videos/" + first.id, f.owner, { method: "DELETE" })).status, 200);
  assert.equal((await f.db.subscription.findUniqueOrThrow({ where })).subscribedFromVideoId, null);
});

test("remote image imports reject untrusted URLs and public profile uploads reject malformed content", workerOptions, async t => {
  const f = await fixtures(t);
  let requests = 0;
  const canary = http.createServer((req, res) => { requests++; res.end("unexpected"); });
  canary.listen(0, "127.0.0.1");
  await once(canary, "listening");
  t.after(() => new Promise(resolve => canary.close(resolve)));
  const remote = "http://127.0.0.1:" + canary.address().port + "/image";
  const video = await f.addVideo("PRIVATE");
  assert.equal((await f.request("/api/videos/upload/init", f.owner, json(uploadInfo(64, { thumbnailUrl: remote })))).status, 400);
  assert.equal((await f.request("/api/videos/" + video.id, f.owner, json({ thumbnailUrl: remote }, "PUT"))).status, 400);
  const image = (bytes, type) => {
    const form = new FormData();
    form.append("avatar", new Blob([bytes], { type }), "fixture.png");
    return { method: "PUT", body: form };
  };
  assert.equal((await f.request("/api/update", f.owner, image("not an image", "text/html"))).status, 415);
  const corrupt = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal((await f.request("/api/update", f.owner, image(corrupt, "image/png"))).status, 422);
  assert.equal((await f.request("/api/update", f.owner, image(Buffer.alloc(5 * 1024 * 1024 + 1), "image/png"))).status, 413);
  assert.equal(requests, 0);
  assert.equal((await f.db.user.findUniqueOrThrow({ where: { id: f.owner } })).avatarUrl, null);
  const { stdout: bytes } = await runMedia(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90",
    "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"], { encoding: "buffer" });
  const thumbnail = new FormData();
  thumbnail.append("thumbnail", new Blob([bytes], { type: "image/png" }), "thumbnail.png");
  thumbnail.append("thumbnailUrl", remote);
  assert.equal((await f.request("/api/thumbnail/" + video.id, f.owner, { method: "PUT", body: thumbnail })).status, 400);
  assert.equal(requests, 0);
  const completeProfile = image(bytes, "image/png");
  completeProfile.body.append("displayName", "Fixture profile");
  completeProfile.body.append("bio", "Fixture biography");
  completeProfile.body.append("banner", new Blob([bytes], { type: "image/png" }), "banner.png");
  const replacement = await f.request("/api/update", f.owner, completeProfile);
  assert.equal(replacement.status, 200, replacement.body);
  const user = JSON.parse(replacement.body).user;
  assert.equal(user.displayName, "Fixture profile");
  assert.equal(user.bio, "Fixture biography");
  assert.ok(user.channelBanner);
  const current = user.avatarUrl;
  const publicImage = await fetch(current);
  assert.equal(publicImage.status, 200);
  assert.deepEqual(Buffer.from(await publicImage.arrayBuffer()), bytes);
  assert.equal((await f.request("/api/update", f.owner, image(bytes, "image/png"))).status, 200);
  const bucket = f.apiEnv.S3_USER_MEDIA_BUCKET;
  const key = new URL(current).pathname.slice(bucket.length + 2);
  await eventually(() => missingObject(f, bucket, key));
  assert.equal((await f.request("/api/delete", f.owner, { method: "DELETE" })).status, 200);
  assert.equal((await f.request("/api/aboutme", f.owner)).status, 401);
});

test("diagnostics and metrics redact request credentials and sensitive fields", options, async t => {
  const f = await fixtures(t);
  const marker = randomUUID();
  const failed = await f.addVideo("PRIVATE", { status: "PROCESSING_FAILED", errorMessage: marker, errorCode: marker });
  const ownerStatus = await f.request("/api/videos/" + failed.id + "/status", f.owner);
  assert.equal(ownerStatus.status, 200);
  assert.ok(!ownerStatus.body.includes(marker));
  assert.ok(!("errorCode" in JSON.parse(ownerStatus.body).video));
  const channel = JSON.parse((await f.request("/api/channel/" + f.owner)).body).channel;
  assert.ok(!("email" in channel) && !("passwordHash" in channel));
  const bad = await f.request("/api/login?secret=" + marker, null, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + marker },
    body: '{"password":"' + marker,
  });
  assert.equal(bad.status, 400);
  assert.ok(!bad.body.includes(marker));
  await eventually(() => f.apiLogs().includes("request_failed"));
  assert.ok(!f.apiLogs().includes(marker));
  assert.equal((await f.request("/metrics")).status, 404);
  const token = randomUUID();
  const api = await startApi(t, { ...f.apiEnv, METRICS_TOKEN: token });
  const forbidden = await fetch(api.origin + "/metrics");
  assert.equal(forbidden.status, 401);
  const authorized = await fetch(api.origin + "/metrics", { headers: { Authorization: "Bearer " + token } });
  assert.equal(authorized.status, 200);
  const metrics = await authorized.text();
  assert.ok(!metrics.includes(token));
  assert.ok(!metrics.includes(marker));
});

test("readiness reports live dependency failures without leaking configuration", options, async t => {
  const f = await fixtures(t);
  await eventually(async () => (await f.request("/ready")).status === 200);
  assert.equal((await f.request("/live")).status, 200);
  const unavailable = await startApi(t, { ...f.apiEnv, REDIS_URL: "redis://127.0.0.1:1/12" });
  const response = await fetch(unavailable.origin + "/ready");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: "unavailable" });
  assert.equal((await fetch(unavailable.origin + "/live")).status, 200);
  const storage = await startApi(t, { ...f.apiEnv, S3_ENDPOINT: "http://127.0.0.1:1" });
  assert.equal((await fetch(storage.origin + "/ready")).status, 503);
});

test("old queue history is removed only after a durable terminal instruction", options, async t => {
  const f = await fixtures(t, undefined, "redis://127.0.0.1:1/12");
  const video = await f.addVideo("PRIVATE", { status: "PROCESSING", processingGeneration: 1 });
  const id = processingJobId(video.id, 1);
  await f.db.processingJob.create({ data: { id, videoId: video.id, generation: 1, jobType: "VIDEO_TRANSCODE" } });
  const job = await f.queue.add("retention-fixture", {}, { jobId: id });
  const connection = new Redis(MEDIAFLOW_TEST_REDIS_URL, { maxRetriesPerRequest: null });
  const worker = new Worker("video-processing", async () => {}, { connection });
  try { await eventually(async () => (await job.getState()) === "completed"); }
  finally { await worker.close(); connection.disconnect(); }
  const { pruneTerminalJobs } = require("../../queues/retention");
  const future = Date.now() + 366 * 86400000;
  await pruneTerminalJobs(f.db, f.queue, future);
  assert.ok(await f.queue.getJob(id));
  await f.db.processingJob.update({ where: { id }, data: { status: "COMPLETED", completedAt: new Date() } });
  await pruneTerminalJobs(f.db, f.queue, future);
  assert.ok(await f.queue.getJob(id));
  await f.db.video.update({ where: { id: video.id }, data: { status: "READY" } });
  await pruneTerminalJobs(f.db, f.queue, future);
  assert.equal(await f.queue.getJob(id), undefined);
  assert.ok(await f.db.processingJob.findUnique({ where: { id } }));
});

test("worker readiness and metrics reflect configured runtime", workerOptions, async t => {
  const f = await fixtures(t);
  const free = net.createServer();
  free.listen(0, "127.0.0.1");
  await once(free, "listening");
  const port = free.address().port;
  await new Promise(resolve => free.close(resolve));
  const token = randomUUID();
  await startWorker(t, { ...f.apiEnv, WORKER_PORT: String(port), METRICS_TOKEN: token });
  const origin = "http://127.0.0.1:" + port;
  await eventually(async () => (await fetch(origin + "/ready").catch(() => null))?.status === 200);
  assert.equal((await fetch(origin + "/live")).status, 200);
  assert.equal((await fetch(origin + "/metrics")).status, 401);
  const metrics = await fetch(origin + "/metrics", { headers: { Authorization: "Bearer " + token } });
  assert.equal(metrics.status, 200);
  assert.match(await metrics.text(), /worker_jobs_completed_total/);
});

test("a new registration can authenticate and revoke its session by deleting the account", options, async t => {
  const f = await fixtures(t);
  await eventually(async () => (await f.request("/ready")).status === 200);
  const username = "registration-" + randomUUID();
  const credentials = { email: username + "@example.invalid", password: randomUUID() };
  const registered = await f.request("/api/register", null, json({ ...credentials, username }));
  assert.equal(registered.status, 201);
  const { user } = JSON.parse(registered.body);
  t.after(async () => {
    const db = new PrismaClient({ datasourceUrl: loopback(MEDIAFLOW_TEST_POSTGRES_URL, ["postgresql:", "postgres:"]) });
    try {
      await db.user.deleteMany({ where: { id: user.id } });
      await db.processingJob.deleteMany({ where: { videoId: user.id } });
    } finally { await db.$disconnect(); }
  });
  assert.ok(!("passwordHash" in user));
  const login = await f.request("/api/login", null, json(credentials));
  assert.equal(login.status, 200);
  const headers = { Authorization: "Bearer " + JSON.parse(login.body).token };
  assert.equal((await f.request("/api/aboutme", null, { headers })).status, 200);
  assert.equal((await f.request("/api/delete", null, { method: "DELETE", headers })).status, 200);
  assert.equal((await f.request("/api/aboutme", null, { headers })).status, 401);
});

test("demo limits persist across API replicas, reject oversized uploads and protect capacity", options, async t => {
  const f = await fixtures(t);
  const env = { ...f.apiEnv, FREE_TIER_MODE: "true" };
  const first = await startApi(t, env);
  const second = await startApi(t, env);
  await eventually(async () => (await fetch(first.origin + "/ready")).status === 200);
  await eventually(async () => (await fetch(second.origin + "/ready")).status === 200);

  async function init(origin, owner, size) {
    const response = await fetch(origin + "/api/videos/upload/init", {
      ...json({ title: "Demo fixture", originalName: "video.mp4", fileSize: size }),
      headers: { "Content-Type": "application/json", Authorization: f.auth(owner) },
    });
    const result = await response.json();
    if (response.ok) await f.trackUpload(result.videoId);
    return response;
  }

  assert.equal((await init(first.origin, f.owner, 100 * 1024 ** 2 + 1)).status, 413);
  assert.equal((await init(second.origin, f.owner, 1024)).status, 200);
  const rejected = await init(first.origin, f.owner, 1024);
  assert.equal(rejected.status, 429);
  assert.ok(Number(rejected.headers.get("Retry-After")) > 0);

  const { createHmac } = require("node:crypto");
  const globalKey = action => "mediaflow:auth:demo-" + action + "-global:" +
    createHmac("sha256", env.JWT_SECRET).update("all").digest("hex");
  assert.equal(await f.redis.get(globalKey("upload")), "2");
  await f.redis.set(globalKey("upload"), "10", "PX", 60_000);
  assert.equal((await init(second.origin, f.other, 1024)).status, 429);
  await f.redis.set(globalKey("upload"), "2", "PX", 60_000);
  await f.redis.set(globalKey("media"), "6000", "PX", 60_000);
  assert.equal((await fetch(first.origin + "/api/videos/media/unused/thumbnail")).status, 429);

  for (let i = 0; i < 5; i++) await f.addVideo("PRIVATE", { userId: f.other });
  assert.equal((await init(second.origin, f.other, 1024)).status, 409);
});

test("demo catalogue capacity is concurrency safe across API replicas", options, async t => {
  const f = await fixtures(t);
  const env = { ...f.apiEnv, FREE_TIER_MODE: "true" };
  const first = await startApi(t, env);
  const second = await startApi(t, env);
  await eventually(async () => (await fetch(first.origin + "/ready")).status === 200);
  await eventually(async () => (await fetch(second.origin + "/ready")).status === 200);
  // Seed a historical catalogue with one remaining slot.
  for (let i = 0; i < 29; i++) await f.addVideo("PRIVATE");
  async function init(origin) {
    const response = await fetch(origin + "/api/videos/upload/init", {
      ...json({ title: "Capacity fixture", originalName: "video.mp4", fileSize: 1024 }),
      headers: { "Content-Type": "application/json", Authorization: f.auth(f.other) },
    });
    const result = await response.json();
    if (response.ok) await f.trackUpload(result.videoId);
    return response.status;
  }
  const outcomes = await Promise.all([init(first.origin), init(second.origin)]);
  assert.equal(outcomes.filter(status => status === 200).length, 1);
  assert.ok(outcomes.some(status => status === 409 || status === 503));
  assert.equal(await f.db.video.count({ where: { userId: f.other } }), 1);
});

test("demo worker transcodes a short video and preserves protected playback", workerOptions, async t => {
  const f = await fixtures(t);
  await startWorker(t, { ...f.apiEnv, FREE_TIER_MODE: "true" });
  const videoId = await submitMedia(f, "PRIVATE", true);
  const video = await eventually(async () => {
    const row = await f.db.video.findUniqueOrThrow({ where: { id: videoId } });
    assert.equal(row.errorMessage, null, row.processingStage);
    return row.status === "READY" && row;
  });
  assert.equal(video.visibility, "PRIVATE");
  const base = "/api/videos/media/" + videoId + "/";
  assert.equal((await f.request(base + "master.m3u8")).status, 404);
  await runMedia(ffmpeg, ["-v", "error", "-xerror", "-headers", "Authorization: " + f.auth(f.owner) + "\r\n",
    "-i", f.origin + base + "master.m3u8", "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"], { timeout: 15000 });
});
