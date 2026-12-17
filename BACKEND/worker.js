require("dotenv").config();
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

async function processVideo(job, lock) {
  const lease = await beginProcessing(prisma, job);
  if (!lease) return;
  if (lease.busy) {
    await job.moveToDelayed(Date.now() + 5000, lock);
    throw new DelayedError();
  }
  const { userId, videoId } = job.data;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3 * 3600_000)]);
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
    logger.error({ event: "processing_failure", videoId, attempt: lease.attempt, code: error.name });
    throw new Error(update.errorMessage);
  } finally {
    clearInterval(timer);
    end();
  }
}

const worker = new Worker("video-processing", processVideo, {
  connection: getRedisConnection("worker"), concurrency: 1, limiter: { max: 5, duration: 60000 },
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

  worker.on("failed", (job, err) => {
    console.error(`Job ${job?.id} failed:`, err.message);
 failedJobsCounter.inc();
  logger.error({ event: "job_failed", jobId: job?.id, error: err.message });
}); 
  console.log("Video processing worker started");



  const express = require("express");
const cron = require("node-cron");
const axios = require("axios");

// Small HTTP server so Render keeps it alive as a Web Service
const app = express();
const PORT = process.env.WORKER_PORT || 3001;

app.get("/health", (req, res) => {
  res.json({ status: "worker running", timestamp: new Date() });
});

app.listen(PORT, () => {
  console.log(`Worker health server on port ${PORT}`);
});

// Self ping every 14 mins to prevent Render sleep
cron.schedule("*/14 * * * *", async () => {
  try {
    await axios.get(`${process.env.WORKER_URL}/health`);
    console.log("Worker self-ping ok");
  } catch (err) {
    console.log("Worker self-ping failed:", err.message);
  }
});

