const { integer } = require("../config/runtime");

// Only remove queue history after PostgreSQL has recorded a terminal outcome.
// Cleanup tombstones remain authoritative and are periodically rechecked.
async function pruneTerminalJobs(db, queue, now = Date.now()) {
  const cutoff = now - integer("QUEUE_HISTORY_HOURS", 168, 24, 8760) * 3600000;
  for (const state of ["completed", "failed"]) {
    for (let offset = 0; offset < 1000; offset += 100) {
      const jobs = await queue.getJobs([state], offset, offset + 99, true);
      if (!jobs.length) break;
      let removed = 0;
      for (const job of jobs) {
        if (!job.finishedOn || job.finishedOn > cutoff) continue;
        const row = await db.processingJob.findUnique({ where: { id: job.id } });
        if (!row || row.jobType !== "VIDEO_TRANSCODE" || !["COMPLETED", "FAILED", "CANCELLED"].includes(row.status) || row.leaseToken) continue;
        const video = await db.video.findUnique({ where: { id: row.videoId } });
        if (video?.status === "PROCESSING" && video.processingGeneration === row.generation) continue;
        if (await job.getState() === state) { await job.remove(); removed++; }
      }
      offset -= removed;
      if (jobs.length < 100) break;
    }
  }
}

module.exports = { pruneTerminalJobs };
