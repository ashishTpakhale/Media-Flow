const { createHash, randomUUID } = require("node:crypto");
const { ListObjectsV2Command, DeleteObjectsCommand, ListMultipartUploadsCommand,
  AbortMultipartUploadCommand } = require("@aws-sdk/client-s3");
const { thumbnailKey, playlistKey, storedKey } = require("../modules/video/videoMedia");

const kind = "VIDEO_CLEANUP";
const cleanupId = (id, scope) => "cleanup-" + createHash("sha256").update(JSON.stringify([id, scope])).digest("hex");

async function enqueueCleanup(tx, videoId, scope, metadata, delay = 0) {
  const id = cleanupId(videoId, scope);
  return tx.processingJob.upsert({ where: { id }, update: {}, create: {
    id, videoId, jobType: kind, metadata, dispatchedAt: new Date(Date.now() + delay),
  } });
}

function queueThumbnail(tx, video, delay = 0) {
  const key = thumbnailKey(video, process.env.S3_PROCESSED_BUCKET);
  if (key) return enqueueCleanup(tx, video.id, key, { kind: "thumbnail", key }, delay);
}

async function retireVideo(tx, id, userId, remove, expired = false) {
  await tx.$queryRaw`SELECT id FROM "Video" WHERE id = ${id} FOR UPDATE`;
  const video = await tx.video.findFirst({ where: { id, userId }, include: { uploadSession: true } });
  if (!video) {
    const tombstone = await tx.processingJob.findUnique({ where: { id: cleanupId(id, "all") } });
    return remove && tombstone?.metadata?.userId === userId ? { id } : null;
  }
  if (!remove && video.status === "CANCELLED") {
    await enqueueCleanup(tx, id, "all", { kind: "all", userId });
    return video;
  }
  if (!remove && !["UPLOADING", "PROCESSING"].includes(video.status)) return false;
  if (expired && (video.status !== "UPLOADING" ||
    (video.uploadSession?.createdAt ?? video.createdAt) > new Date(Date.now() - 86400_000))) return false;
  await enqueueCleanup(tx, id, "all", { kind: "all", userId });
  await tx.processingJob.updateMany({ where: { videoId: id, jobType: "VIDEO_TRANSCODE",
    status: { in: ["PENDING", "PROCESSING"] } }, data: {
    status: "CANCELLED", completedAt: new Date(), leaseToken: null, leaseExpiresAt: null,
  } });
  if (remove) {
    await tx.subscription.updateMany({ where: { subscribedFromVideoId: id }, data: { subscribedFromVideoId: null } });
    await tx.video.delete({ where: { id } });
  }
  else {
    await tx.video.update({ where: { id }, data: { status: "CANCELLED", visibility: "PRIVATE" } });
    await tx.uploadSession.updateMany({ where: { videoId: id }, data: { status: "CANCELLED" } });
  }
  return video;
}

async function deleteKeys(client, Bucket, keys) {
  if (!keys.length) return;
  const result = await client.send(new DeleteObjectsCommand({ Bucket,
    Delete: { Objects: keys.map(Key => ({ Key })), Quiet: false },
  }), { abortSignal: AbortSignal.timeout(15000) });
  if (result.Errors?.length || keys.some(key => !result.Deleted?.some(item => item.Key === key))) {
    throw new Error("Incomplete object deletion");
  }
}

async function sweepPrefix(client, Bucket, Prefix, accept = () => true, multipart = false) {
  let ContinuationToken;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }),
      { abortSignal: AbortSignal.timeout(15000) });
    await deleteKeys(client, Bucket, (page.Contents || []).map(item => item.Key)
      .filter(key => key.startsWith(Prefix) && accept(key)));
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
  if (!multipart) return;
  // Some S3-compatible stores interpret multipart Prefix as an exact key.
  // List the bucket and apply the strict namespace filter before aborting.
  let KeyMarker, UploadIdMarker;
  do {
    const page = await client.send(new ListMultipartUploadsCommand({ Bucket, KeyMarker, UploadIdMarker }),
      { abortSignal: AbortSignal.timeout(15000) });
    for (const { Key, UploadId } of page.Uploads || []) {
      if (!Key.startsWith(Prefix) || !accept(Key)) continue;
      try {
        await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }),
          { abortSignal: AbortSignal.timeout(15000) });
      } catch (err) {
        if (err.name !== "NoSuchUpload") throw err;
      }
    }
    KeyMarker = page.NextKeyMarker;
    UploadIdMarker = page.NextUploadIdMarker;
  } while (KeyMarker);
}

function profileMediaKey(id, value, bucket) {
  const key = storedKey(value, bucket);
  for (const folder of ["avatars", "banners"]) {
    const prefix = folder + "/" + id + "-";
    if (key?.startsWith(prefix) && /^\d+\.[a-zA-Z0-9]+$/.test(key.slice(prefix.length))) return key;
  }
  return null;
}

async function sweep(db, client, row) {
  const id = row.videoId;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid cleanup identity");
  const raw = process.env.S3_RAW_BUCKET, processed = process.env.S3_PROCESSED_BUCKET;
  if (!raw || !processed) throw new Error("Storage not configured");
  const { kind, prefix, key, processingId, token } = row.metadata || {};
  let video = await db.video.findUnique({ where: { id } });
  if (kind === "profile") {
    const bucket = process.env.S3_USER_MEDIA_BUCKET || "user-media";
    if (profileMediaKey(id, key, bucket) !== key) throw new Error("Invalid profile key");
    const user = await db.user.findUnique({ where: { id }, select: { avatarUrl: true, channelBanner: true } });
    if ([user?.avatarUrl, user?.channelBanner].some(value => profileMediaKey(id, value, bucket) === key)) return;
    await deleteKeys(client, bucket, [key]);
  } else if (kind === "account") {
    if (await db.user.findUnique({ where: { id } })) throw new Error("Account active");
    const bucket = process.env.S3_USER_MEDIA_BUCKET || "user-media";
    for (const folder of ["avatars", "banners"]) {
      const base = folder + "/" + id + "-";
      await sweepPrefix(client, bucket, base, name => /^\d+\.[a-zA-Z0-9]+$/.test(name.slice(base.length)), true);
    }
  } else if (kind === "all") {
    if (video && !["CANCELLED", "DELETED"].includes(video.status)) throw new Error("Video still active");
    const results = await Promise.allSettled([
      sweepPrefix(client, raw, "raw/" + id + "/", undefined, true),
      sweepPrefix(client, raw, "staging/" + id + "/", undefined, true),
      sweepPrefix(client, processed, "videos/" + id + "/", undefined, true),
      deleteKeys(client, processed, ["thumbnails/" + id + ".jpg"]),
      sweepPrefix(client, processed, "thumbnails/" + id + "-", name =>
        /^(?:\d+|[a-f0-9-]{36})\.jpg$/.test(name.slice(("thumbnails/" + id + "-").length))),
    ]);
    if (results.some(result => result.status === "rejected")) throw new Error("Incomplete video cleanup");
  } else if (kind === "staging") {
    if (video?.status === "UPLOADING") throw new Error("Upload still active");
    await sweepPrefix(client, raw, "staging/" + id + "/", undefined, true);
    if (typeof key === "string" && key.startsWith("raw/" + id + "/") &&
        !key.includes("/sealed/") && key !== video?.originalFileUrl) await deleteKeys(client, raw, [key]);
  } else if (kind === "attempt") {
    const base = "videos/" + id + "/";
    if (typeof prefix !== "string" || !prefix.startsWith(base) ||
      !/^g\d+\/[a-f0-9-]{36}\/$/.test(prefix.slice(base.length))) throw new Error("Invalid attempt");
    const job = await db.processingJob.findUnique({ where: { id: processingId } });
    if (job?.leaseToken === token && job.status === "PROCESSING") return false;
    video = await db.video.findUnique({ where: { id } });
    if (video && (playlistKey(video, processed)?.startsWith(prefix) ||
        thumbnailKey(video, processed)?.startsWith(prefix))) return;
    await sweepPrefix(client, processed, prefix, undefined, true);
  } else if (kind === "thumbnail") {
    const base = "thumbnails/" + id;
    const attempt = "videos/" + id + "/";
    if (typeof key !== "string" || !(key.startsWith(base) &&
      /^(?:-(?:\d+|[a-f0-9-]{36}))?\.jpg$/.test(key.slice(base.length))) &&
      !(key.startsWith(attempt) && /^g\d+\/[a-f0-9-]{36}\/thumbnail\.jpg$/.test(key.slice(attempt.length)))) {
      throw new Error("Invalid thumbnail");
    }
    if (video && thumbnailKey(video, processed) === key) return;
    await deleteKeys(client, processed, [key]);
  } else throw new Error("Unknown cleanup scope");
  return true;
}

async function recoverCleanup(db, client) {
  const now = new Date();
  const expired = await db.video.findMany({ where: { status: "UPLOADING",
    OR: [
      { uploadSession: { is: { createdAt: { lt: new Date(now.getTime() - 86400_000) } } } },
      { uploadSession: { is: null }, createdAt: { lt: new Date(now.getTime() - 86400_000) } },
    ] }, take: 25 });
  for (const video of expired) await db.$transaction(tx => retireVideo(tx, video.id, video.userId, false, true));
  const rows = await db.processingJob.findMany({ where: { jobType: kind, OR: [
    { status: { in: ["PENDING", "FAILED", "COMPLETED"] }, dispatchedAt: { lte: now } },
    { status: "PROCESSING", leaseExpiresAt: { lte: now } },
  ] }, orderBy: { dispatchedAt: "asc" }, take: 25 });
  for (const row of rows) {
    const token = randomUUID();
    const claimed = await db.processingJob.updateMany({ where: { id: row.id, status: row.status,
      leaseToken: row.leaseToken, dispatchedAt: row.dispatchedAt }, data: {
      status: "PROCESSING", leaseToken: token, leaseExpiresAt: new Date(Date.now() + 120_000),
      attempts: { increment: 1 }, dispatchedAt: new Date(),
    } });
    if (!claimed.count) continue;
    let error = null;
    let deferred = false;
    try { deferred = await sweep(db, client, row) === false; }
    catch { error = "Storage cleanup incomplete"; }
    // Recheck durable tombstones periodically: a signed upload or obsolete worker can write late.
    await db.processingJob.updateMany({ where: { id: row.id, leaseToken: token }, data: {
      status: error ? "FAILED" : deferred ? "PENDING" : "COMPLETED", error, leaseToken: null, leaseExpiresAt: null,
      completedAt: error || deferred ? null : new Date(),
      dispatchedAt: new Date(Date.now() + (error || deferred ? 5000 : Date.now() - row.createdAt.getTime() < 4 * 3600_000 ? 30000 : 86400_000)),
    } });
  }
}

async function backfillCleanup(db, cursor) {
  const jobs = await db.processingJob.findMany({ where: { jobType: "VIDEO_TRANSCODE" },
    orderBy: { id: "asc" }, take: 50, ...(cursor && { cursor: { id: cursor }, skip: 1 }) });
  for (const job of jobs) {
    for (const prefix of job.metadata?.prefixes || []) {
      if (typeof prefix !== "string") continue;
      const token = prefix.split("/").at(-2);
      await enqueueCleanup(db, job.videoId, prefix, { kind: "attempt", prefix, processingId: job.id, token }, 30000);
    }
  }
  return jobs.length === 50 ? jobs.at(-1).id : undefined;
}

async function backfillVideos(db, cursor) {
  const videos = await db.video.findMany({ where: { OR: [
    { status: { in: ["CANCELLED", "DELETED"] } },
    { uploadSession: { is: { status: "COMPLETED" } } },
  ] }, include: { uploadSession: true }, orderBy: { id: "asc" }, take: 50,
    ...(cursor && { cursor: { id: cursor }, skip: 1 }) });
  for (const video of videos) {
    if (["CANCELLED", "DELETED"].includes(video.status)) {
      await enqueueCleanup(db, video.id, "all", { kind: "all", userId: video.userId });
    } else {
      await enqueueCleanup(db, video.id, "staging", { kind: "staging", key: video.uploadSession.tempPath });
    }
  }
  return videos.length === 50 ? videos.at(-1).id : undefined;
}

function startCleanup(db, client) {
  let videoCursor;
  let nextVideoBackfill = 0;
  let cursor;
  let nextBackfill = 0;
  let running;
  let stopped = false;
  function tick() {
    if (running || stopped) return;
    running = (async () => {
      try {
        await recoverCleanup(db, client);
        if (Date.now() >= nextBackfill) {
          cursor = await backfillCleanup(db, cursor);
          if (!cursor) nextBackfill = Date.now() + 60000;
        }
        if (Date.now() >= nextVideoBackfill) {
          videoCursor = await backfillVideos(db, videoCursor);
          if (!videoCursor) nextVideoBackfill = Date.now() + 60000;
        }
      }
      catch { console.warn("Media cleanup will retry"); }
      finally { running = undefined; }
    })();
  }
  const timer = setInterval(tick, 2000);
  timer.unref();
  void tick();
  return async () => { stopped = true; clearInterval(timer); await running; };
}

module.exports = { enqueueCleanup, queueThumbnail, retireVideo, recoverCleanup, startCleanup, deleteKeys, cleanupId, profileMediaKey };
