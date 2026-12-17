const Redis = require("ioredis");
const { createHmac } = require("node:crypto");
const { ipKeyGenerator } = require("express-rate-limit");
const { getRedisConnection, reportRedisError } = require("../../../config/redis");

// Increment every applicable window atomically. The expiry is set only on its first hit.
const script = [
  "local wait = 0",
  "for i = 1, #KEYS do",
  "  local count = redis.call('INCR', KEYS[i])",
  "  local ttl = redis.call('PTTL', KEYS[i])",
  "  if count == 1 or ttl < 0 then redis.call('PEXPIRE', KEYS[i], ARGV[2*i]); ttl = tonumber(ARGV[2*i]) end",
  "  if count > tonumber(ARGV[2*i-1]) and ttl > wait then wait = ttl end",
  "end",
  "return wait",
].join("\n");

let client;
function authRedis() {
  if (!client) {
    client = new Redis({ ...getRedisConnection("auth"), commandTimeout: 3000 });
    client.on("error", error => reportRedisError("auth", error));
  }
  return client;
}

function key(scope, value) {
  return "mediaflow:auth:" + scope + ":" +
    createHmac("sha256", process.env.JWT_SECRET).update(value).digest("hex");
}

const MIN = 60_000;
function limitsFor(action, req) {
  const ip = ipKeyGenerator(req.ip || req.socket.remoteAddress);
  if (action === "register") return [[key("register-ip", ip), 5, 60 * MIN]];
  if (action === "profile") return [[key("profile-user", req.user.id), 10, 15 * MIN]];
  const windows = [[key("login-ip", ip), 30, 15 * MIN]];
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : "";
  if (email) windows.push([key("login-pair", ip + "\0" + email), 10, 15 * MIN],
    [key("login-account", email), 50, 15 * MIN]);
  return windows;
}

function authenticationLimit(action) {
  const redis = authRedis();
  return async (req, res, next) => {
    try {
      const windows = limitsFor(action, req);
      const wait = Number(await redis.eval(script, windows.length,
        ...windows.map(([name]) => name), ...windows.flatMap(([, limit, ms]) => [limit, ms])));
      if (wait > 0) {
        res.set("Retry-After", String(Math.max(1, Math.ceil(wait / 1000))));
        return res.status(429).json({ message: "Too many requests. Try again later." });
      }
      next();
    } catch (error) {
      reportRedisError("auth-limit", error);
      return res.status(503).json({ message: "Authentication temporarily unavailable" });
    }
  };
}

module.exports = { authenticationLimit, limitsFor, authRedisReady: () => client?.status === "ready", closeAuthRedis: () => client?.disconnect() };
