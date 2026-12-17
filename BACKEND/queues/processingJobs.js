const { createHash, randomUUID } = require("node:crypto");

const { enqueueCleanup } = require("./mediaCleanup");

const MAX_AUTOMATIC_ATTEMPTS = 3;
const MAX_MANUAL_RETRIES = 3;
const jobType = "VIDEO_TRANSCODE";
const activeStatuses = ["PENDING", "PROCESSING"];

function processingJobId(videoId, generation) {
  return "transcode-" + createHash("sha256").update(JSON.stringify([videoId, generation])).digest("hex");
}

// Called in the transaction that advances Video.processingGeneration.
function createProcessingJob(tx, video, generation, checksum) {
  return tx.processingJob.create({ data: {
    id: processingJobId(video.id, generation), videoId: video.id, generation,
    jobType, maxAttempts: MAX_AUTOMATIC_ATTEMPTS,
    metadata: { userId: video.userId, s3Key: video.originalFileUrl, ...(checksum && { checksum }) },
  } });
}

function currentVideo(job) {
  return {
    id: job.data.videoId, userId: job.data.userId, originalFileUrl: job.data.s3Key,
    processingGeneration: job.data.generation ?? 0, status: "PROCESSING",
  };
}

function validIdentity(job) {
  const { videoId, userId, s3Key, generation } = job.data;
  if (![videoId, userId, s3Key].every((value) => typeof value === "string" && value.length)) return false;
  if (generation === undefined) return job.id === videoId;
  return Number.isSafeInteger(generation) && generation > 0 && job.id === processingJobId(videoId, generation);
}

// Lock in the same order as cancellation. All authority checks use database time.
const LEASE_MS = 30_000;

async function locked(db, job, action) {
  if (!validIdentity(job)) return false;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Video" WHERE id = ${job.data.videoId} FOR UPDATE`;
    const video = await tx.video.findFirst({ where: currentVideo(job) });
    if (!video) return false;
    if (job.data.generation === undefined) {
      await tx.processingJob.upsert({
        where: { id: job.id }, update: {},
        create: { id: job.id, videoId: video.id, generation: 0, jobType,
          metadata: { userId: video.userId, s3Key: video.originalFileUrl } },
      });
    }
    await tx.$queryRaw`SELECT id FROM "ProcessingJob" WHERE id = ${job.id} FOR UPDATE`;
    const row = await tx.processingJob.findFirst({ where: {
      id: job.id, videoId: video.id, generation: video.processingGeneration, jobType,
      status: { in: activeStatuses },
    } });
    if (!row) return false;
    const [{ now }] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
    return action(tx, video, row, now);
  });
}

function beginProcessing(db, job) {
  return locked(db, job, async (tx, video, row, now) => {
    if (row.leaseExpiresAt > now) return { busy: true };
    if (row.attempts >= row.maxAttempts) {
      await failExpired(tx, video, row, now);
      return false;
    }
    const token = randomUUID();
    const prefix = "videos/" + video.id + "/g" + row.generation + "/" + token + "/";
    const metadata = { ...row.metadata, prefixes: [...(row.metadata?.prefixes || []), prefix] };
    await tx.processingJob.update({ where: { id: row.id }, data: {
      status: "PROCESSING", startedAt: now, attempts: { increment: 1 }, metadata,
      leaseToken: token, leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
    } });
    await enqueueCleanup(tx, video.id, prefix, { kind: "attempt", prefix, processingId: row.id, token }, LEASE_MS);
    await tx.video.update({ where: { id: video.id }, data: { processingStage: "DOWNLOAD" } });
    return { token, prefix, video, attempt: row.attempts + 1, max: row.maxAttempts, metadata };
  });
}

async function failExpired(tx, video, row, now) {
  const error = "Processing attempts exhausted";
  await tx.video.update({ where: { id: video.id }, data: {
    status: "PROCESSING_FAILED", processingStage: "FAILED", processingAttempts: row.attempts, errorMessage: error,
  } });
  await tx.processingJob.update({ where: { id: row.id }, data: {
    status: "FAILED", completedAt: now, error, leaseToken: null, leaseExpiresAt: null,
  } });
}

function recoverExpired(db, job) {
  return locked(db, job, async (tx, video, row, now) => {
    if (row.status !== "PROCESSING" || row.leaseExpiresAt > now) return false;
    if (row.attempts >= row.maxAttempts) {
      await failExpired(tx, video, row, now);
      return false;
    }
    await tx.processingJob.update({ where: { id: row.id }, data: {
      status: "PENDING", leaseToken: null, leaseExpiresAt: null, dispatchedAt: null,
    } });
    return true;
  });
}

function renewLease(db, job, token, stage) {
  return locked(db, job, async (tx, video, row, now) => {
    if (!token || row.leaseToken !== token || !(row.leaseExpiresAt > now)) return false;
    await tx.processingJob.update({ where: { id: row.id }, data: {
      leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
    } });
    if (stage) await tx.video.update({ where: { id: video.id }, data: { processingStage: stage } });
    return true;
  });
}

function finishProcessing(db, job, token, data, terminalStatus) {
  return locked(db, job, async (tx, video, row, now) => {
    if (!token || row.leaseToken !== token || !(row.leaseExpiresAt > now)) return false;
    await tx.video.update({ where: { id: video.id }, data: {
      ...data, processingAttempts: row.attempts, lastProcessedAt: now,
    } });
    await tx.processingJob.update({ where: { id: row.id }, data: {
      status: terminalStatus || "PENDING", error: data.errorMessage ?? null,
      completedAt: terminalStatus ? now : null, leaseToken: null, leaseExpiresAt: null,
    } });
    return true;
  });
}

module.exports = {
  MAX_AUTOMATIC_ATTEMPTS, MAX_MANUAL_RETRIES, jobType, activeStatuses,
  processingJobId, createProcessingJob, currentVideo, beginProcessing, finishProcessing,
  renewLease, recoverExpired, LEASE_MS,
};
