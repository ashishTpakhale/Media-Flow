const { createHash } = require("node:crypto");

const MAX_AUTOMATIC_ATTEMPTS = 3;
const MAX_MANUAL_RETRIES = 3;
const jobType = "VIDEO_TRANSCODE";
const activeStatuses = ["PENDING", "PROCESSING"];

function processingJobId(videoId, generation) {
  return "transcode-" + createHash("sha256").update(JSON.stringify([videoId, generation])).digest("hex");
}

// Called in the transaction that advances Video.processingGeneration.
function createProcessingJob(tx, video, generation) {
  return tx.processingJob.create({ data: {
    id: processingJobId(video.id, generation), videoId: video.id, generation,
    jobType, maxAttempts: MAX_AUTOMATIC_ATTEMPTS,
    metadata: { userId: video.userId, s3Key: video.originalFileUrl },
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

function durableJob(job) {
  return job.data.generation === undefined ? null : {
    id: job.id, videoId: job.data.videoId, generation: job.data.generation, jobType,
    status: { in: activeStatuses },
  };
}

// This is a generation guard. BullMQ still owns attempt locking and stalled-job recovery.
async function beginProcessing(prisma, job) {
  if (!validIdentity(job)) return false;
  const durable = durableJob(job);
  return prisma.$transaction(async (tx) => {
    const video = await tx.video.updateMany({
      where: currentVideo(job), data: { processingStage: "DOWNLOAD" },
    });
    if (!video.count) return false;
    if (durable) {
      const instruction = await tx.processingJob.updateMany({
        where: durable, data: { status: "PROCESSING", startedAt: new Date() },
      });
      if (!instruction.count) throw new Error("Processing instruction is no longer active");
    }
    return true;
  });
}

async function finishProcessing(prisma, job, data, terminalStatus, attempts) {
  if (!validIdentity(job)) return false;
  const durable = durableJob(job);
  return prisma.$transaction(async (tx) => {
    const updated = await tx.video.updateMany({ where: currentVideo(job), data });
    if (!updated.count) return false;
    if (durable) {
      const instruction = await tx.processingJob.updateMany({
        where: durable,
        data: {
          ...(attempts !== undefined && { attempts }),
          ...(data.errorMessage !== undefined && { error: data.errorMessage }),
          ...(terminalStatus && { status: terminalStatus, completedAt: new Date() }),
        },
      });
      if (!instruction.count) throw new Error("Processing instruction is no longer active");
    }
    return true;
  });
}

module.exports = {
  MAX_AUTOMATIC_ATTEMPTS, MAX_MANUAL_RETRIES, jobType, activeStatuses,
  processingJobId, createProcessingJob, currentVideo, beginProcessing, finishProcessing,
};
