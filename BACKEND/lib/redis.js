const Redis = require("ioredis");
const { getRedisConnection, reportRedisError } = require("../config/redis");

const redis = new Redis(getRedisConnection("cache"));
redis.on("error", (error) => reportRedisError("cache", error));

module.exports = redis;
