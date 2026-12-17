require("dotenv").config();
const { validateRuntime, mediaLimits, integer } = require("./config/runtime");
validateRuntime("worker");
const limits = mediaLimits();
const logger = require("./logger");
const {
  transcodeDuration,
  failedJobsCounter,
  completedJobsCounter,
} = require("./metrics");
const { Worker, DelayedError } = require("bullmq");
const prisma = require("./lib/prisma");
const { s3 } = require("./config/s3");
const { publishVideoUpdate } = require("./redis/publisher");
const { getRedisConnection, reportRedisError } = require("./config/redis");
const { beginProcessing, renewLease, finishProcessing, LEASE_MS } = require("./queues/processingJobs");
const { processMedia } = require("./queues/workerMedia");

const activeControllers = new Set();

async function processVideo(job, lock) {
  const lease = await beginProcessing(prisma, job);
  if (!lease) return;
  if (lease.busy) {
    await job.moveToDelayed(Date.now() + 5000, lock);
    throw new DelayedError();
  }
  const { userId, videoId } = job.data;
  const controller = new AbortController();
  activeControllers.add(controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(limits.jobTimeout)]);
  async function refresh(stage, progress) {
    if (!await renewLease(prisma, job, lease.token, stage)) throw new Error("Lease lost");
    if (stage) void publishVideoUpdate(userId, videoId, {
      status: "PROCESSING", processingStage: stage, processingProgress: progress,
    });
  }
  const timer = setInterval(() => refresh().catch(() => controller.abort()), LEASE_MS / 3);
  const end = transcodeDuration.startTimer();
  try {
    const result = await processMedia(s3, lease, signal, refresh);
    signal.throwIfAborted();
    const update = { status: "READY", processingStage: "FINALIZE", processingProgress: 100 };
    if (await finishProcessing(prisma, job, lease.token, {
      ...result, status: update.status, processingStage: update.processingStage, errorMessage: null,
    }, "COMPLETED")) {
      void publishVideoUpdate(userId, videoId, update);
    }
  } catch (error) {
    const final = lease.attempt >= lease.max || job.attemptsMade + 1 >= job.opts.attempts;
    const update = {
      status: final ? "PROCESSING_FAILED" : "PROCESSING",
      processingStage: final ? "FAILED" : "RETRYING",
      errorMessage: "Video processing failed",
    };
    if (await finishProcessing(prisma, job, lease.token, update, final ? "FAILED" : null)) {
      void publishVideoUpdate(userId, videoId, { ...update, error: update.errorMessage,
        attemptsMade: lease.attempt, maxAttempts: lease.max });
    }
    logger.error({ event: "processing_failure", videoId, attempt: lease.attempt, code: "processing_failed" });
    throw new Error(update.errorMessage);
  } finally {
    activeControllers.delete(controller);
    clearInterval(timer);
    end();
  }
}

const worker = new Worker("video-processing", processVideo, {
  connection: getRedisConnection("worker"), concurrency: limits.concurrency, limiter: { max: 5, duration: 60000 },
});
worker.on("error", (error) => reportRedisError("worker", error));
  // --------------------
  // EVENTS
  // --------------------
  worker.on("completed", (job) => {
    console.log(`Job ${job.id} completed`);
 completedJobsCounter.inc();
  logger.info({ event: "job_completed", jobId: job.id });
});

  worker.on("failed", (job) => {
    console.error("Processing job failed");
 failedJobsCounter.inc();
  logger.error({ event: "job_failed", jobId: job?.id });
}); 
  console.log("Video processing worker started");



const express = require("express");
const { createLifecycle, installMetrics, installShutdown, mediaToolsReady } = require("./lib/lifecycle");
const { client } = require("./metrics");
const app = express();
const toolsReady = mediaToolsReady([process.env.FFMPEG_PATH || "ffmpeg", process.env.FFPROBE_PATH || "ffprobe"]);
const lifecycle = createLifecycle({ prisma, redis: { ping: async () => (await worker.client).ping() }, s3,
  buckets: [process.env.S3_RAW_BUCKET, process.env.S3_PROCESSED_BUCKET], ready: () => worker.isRunning(), extra: () => toolsReady });
lifecycle.install(app);
installMetrics(app, client.register);
const server = app.listen(integer("WORKER_PORT", 3001, process.env.NODE_ENV === "test" ? 0 : 1, 65535), () => logger.info("Worker listening"));
installShutdown(async () => {
  lifecycle.stop();
  const abort = setTimeout(() => { for (const controller of activeControllers) controller.abort(); },
    Math.max(0, integer("SHUTDOWN_TIMEOUT_MS", 30000, 1000, 300000) - 5000));
  try { await Promise.all([new Promise(resolve => server.close(resolve)), worker.close()]); }
  finally { clearTimeout(abort); }
  require("./redis/publisher").publisher.disconnect();
  s3.destroy();
  await prisma.$disconnect();
}, logger);
