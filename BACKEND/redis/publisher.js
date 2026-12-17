const Redis = require("ioredis");
const { getRedisConnection, reportRedisError } = require("../config/redis");

const publisher = new Redis(getRedisConnection("publisher"));
publisher.on("error", (error) => reportRedisError("publisher", error));

async function publishVideoUpdate(userId, videoId, data) {
  try {
    await publisher.publish("video:updates", JSON.stringify({ userId, videoId, ...data }));
  } catch (error) {
    reportRedisError("publisher", error);
  }
}

module.exports = { publishVideoUpdate, publisher };
