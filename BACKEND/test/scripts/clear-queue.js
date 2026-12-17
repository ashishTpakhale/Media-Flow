const { Queue } = require("bullmq");
const { getRedisConnection } = require("../../config/redis");

async function clearQueue() {
  // Require an explicit disposable fixture URL and forbid active-job obliteration.
  const value = process.env.MEDIAFLOW_TEST_REDIS_URL;
  if (!value || process.env.MEDIAFLOW_ALLOW_QUEUE_RESET !== "disposable") throw new Error("Disposable test queue reset not enabled");
  const url = new URL(value);
  if (!["redis:", "rediss:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname) || !url.port) {
    throw new Error("Use an explicit loopback fixture Redis URL");
  }
  const queue = new Queue("video-processing", { connection: getRedisConnection("queue", { REDIS_URL: value }) });
  try { await queue.obliterate({ force: false }); }
  finally { await queue.close(); }
}

clearQueue().catch(() => { console.error("Disposable queue reset refused or failed"); process.exitCode = 1; });
