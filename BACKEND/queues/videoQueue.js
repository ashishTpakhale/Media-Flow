const { Queue } = require("bullmq");
const { getRedisConnection, reportRedisError } = require("../config/redis");

const videoQueue = new Queue("video-processing", { connection: getRedisConnection("queue") });
videoQueue.on("error", (error) => reportRedisError("queue", error));

module.exports = { videoQueue };
