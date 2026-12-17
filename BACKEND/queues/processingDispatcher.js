const prisma = require("../lib/prisma");
const { createProcessingJob, recoverExpired, activeStatuses, jobType } = require("./processingJobs");

async function reconcileInstruction(db, queue, instruction) {
  const video = await db.video.findUnique({ where: { id: instruction.videoId } });
  const matches = video && video.processingGeneration === instruction.generation
    && video.userId === instruction.metadata?.userId && video.originalFileUrl === instruction.metadata?.s3Key;
  const live = matches && video.status === "PROCESSING";
  const where = { id: instruction.id, status: { in: activeStatuses } };

  if (!live) {
    const status = matches && video.status === "READY" ? "COMPLETED"
      : matches && video.status === "PROCESSING_FAILED" ? "FAILED" : "CANCELLED";
    await db.processingJob.updateMany({ where, data: { status, completedAt: new Date() } });
    return;
  }

  let job = await queue.getJob(instruction.id);
  const data = { videoId: video.id, userId: video.userId, s3Key: video.originalFileUrl,
    ...(instruction.generation > 0 && { generation: instruction.generation }) };
  if (instruction.status === "PROCESSING") {
    if (!await recoverExpired(db, { id: instruction.id, data })) return;
  }
  if (!job) {
    const pending = await db.processingJob.findFirst({
      where: { id: instruction.id, status: "PENDING" }, select: { id: true },
    });
    if (!pending) return;
    // A fresh read closes the normal cancellation race. Worker admission also checks the generation.
    const eligible = await db.video.findFirst({
      where: { id: video.id, processingGeneration: instruction.generation, status: "PROCESSING",
        userId: instruction.metadata.userId, originalFileUrl: instruction.metadata.s3Key },
      select: { id: true },
    });
    if (!eligible) return;
    await queue.add("process-video", data, {
      jobId: instruction.id, attempts: Math.max(1, instruction.maxAttempts - instruction.attempts),
      backoff: { type: "exponential", delay: 5000 }, removeOnComplete: false, removeOnFail: false,
    });
    job = await queue.getJob(instruction.id);
    if (!job) return;
  }

  const state = await job.getState();
  if (["failed", "completed"].includes(state)) {
    // A retained terminal queue job must never be re-added as a new attempt.
    // The worker normally records the terminal result itself; handle an interrupted DB update.
    const error = "Processing ended before the result was recorded. Retry processing.";
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Video" WHERE id = ${video.id} FOR UPDATE`;
      const pending = await tx.processingJob.findFirst({ where: { id: instruction.id, status: "PENDING" } });
      if (!pending) return;
      const changed = await tx.video.updateMany({
        where: { id: video.id, processingGeneration: instruction.generation, status: "PROCESSING" },
        data: { status: "PROCESSING_FAILED", processingStage: "FAILED",
          processingAttempts: Math.max(instruction.attempts, job.attemptsMade), errorMessage: error },
      });
      if (changed.count) await tx.processingJob.updateMany({
        where, data: { status: "FAILED", attempts: Math.max(instruction.attempts, job.attemptsMade), error,
          completedAt: new Date(), dispatchedAt: instruction.dispatchedAt ?? new Date() },
      });
    });
    return;
  }
  await db.processingJob.updateMany({
    where: { ...where, dispatchedAt: null }, data: { dispatchedAt: new Date() },
  });
}

async function recoverLegacyQueued(db, queue) {
  const videos = await db.video.findMany({
    where: { status: "PROCESSING", processingGeneration: 0, originalFileUrl: { not: null },
      processingStage: { in: ["UPLOAD_VERIFIED", "RETRY_QUEUED"] } },
    orderBy: { id: "asc" },
  });
  for (const video of videos) {
    const tracked = await db.processingJob.findUnique({ where: { id: video.id } });
    if (tracked?.generation === 0) continue;
    const oldJob = await queue.getJob(video.id);
    if (oldJob) {
      if (["completed", "failed"].includes(await oldJob.getState())) {
        await db.video.updateMany({
          where: { id: video.id, status: "PROCESSING", processingGeneration: 0, processingStage: video.processingStage },
          data: { status: "PROCESSING_FAILED", processingStage: "FAILED",
            errorMessage: "Processing ended before the result was recorded. Retry processing." },
        });
      }
      continue;
    }
    await db.$transaction(async (tx) => {
      const changed = await tx.video.updateMany({
        where: { id: video.id, status: "PROCESSING", processingGeneration: 0,
          processingStage: video.processingStage, originalFileUrl: video.originalFileUrl },
        data: { processingGeneration: 1 },
      });
      if (changed.count) await createProcessingJob(tx, video, 1);
    });
  }
}

async function recoverDispatch(db, queue) {
  const client = await queue.client;
  if (client.status !== "ready") return;
  await recoverLegacyQueued(db, queue);
  let cursor;
  do {
    const rows = await db.processingJob.findMany({
      where: { jobType, generation: { not: null }, status: { in: activeStatuses } },
      orderBy: { id: "asc" }, take: 50,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    });
    if (!rows.length) break;
    for (const row of rows) {
      if (client.status !== "ready") return;
      await reconcileInstruction(db, queue, row);
    }
    cursor = rows.at(-1).id;
  } while (cursor);
}

function startProcessingDispatcher() {
  const { videoQueue } = require("./videoQueue");
  const { startCleanup } = require("./mediaCleanup");
  const stopCleanup = startCleanup(prisma, require("../config/s3").s3);
  let running;
  let stopped = false;
  let nextRetention = 0;
  function tick() {
    if (running || stopped) return;
    running = (async () => {
      try {
        await recoverDispatch(prisma, videoQueue);
        if (Date.now() >= nextRetention) {
          await require("./retention").pruneTerminalJobs(prisma, videoQueue);
          nextRetention = Date.now() + 60000;
        }
      } catch {
        console.warn("Processing dispatch will retry");
      } finally {
        running = undefined;
      }
    })();
  }
  const timer = setInterval(tick, 2_000);
  timer.unref();
  void tick();
  return async () => { stopped = true; clearInterval(timer); await Promise.all([running, stopCleanup()]); };
}

module.exports = { reconcileInstruction, recoverDispatch, startProcessingDispatcher };
