const Redis = require("ioredis");
const { createHmac } = require("node:crypto");
const { ipKeyGenerator } = require("express-rate-limit");
const { freeTierEnabled } = require("../../../config/freeTier");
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

const quotaScript = [
  "local wait = 0",
  "for i = 1, #KEYS do",
  "  local count = tonumber(redis.call('GET', KEYS[i]) or '0')",
  "  if count >= tonumber(ARGV[2*i-1]) then",
  "    local ttl = redis.call('PTTL', KEYS[i])",
  "    if ttl < 0 then return -1 end",
  "    if math.max(1, ttl) > wait then wait = math.max(1, ttl) end",
  "  end",
  "end",
  "if wait > 0 then return wait end",
  "for i = 1, #KEYS do",
  "  local count = redis.call('INCR', KEYS[i])",
  "  if count == 1 then redis.call('PEXPIRE', KEYS[i], ARGV[2*i]) end",
  "end",
  "return 0",
].join("\n");

const DAY = 24 * 60 * MIN;
const demoActions = {
  register: [3, 20],
  login: [60, 1000],
  upload: [2, 10],
  transfer: [8, 40],
  retry: [2, 10],
  profile: [3, 30],
  thumbnail: [3, 30],
  media: [1500, 6000],
};

function freeTierLimit(action) {
  if (!freeTierEnabled()) return (req, res, next) => next();
  const [perClient, global] = demoActions[action];
  const redis = authRedis();
  return async (req, res, next) => {
    const ip = ipKeyGenerator(req.ip || req.socket.remoteAddress);
    const clientIdentity = req.user?.id ? "user:" + req.user.id : "ip:" + ip;
    const windows = [[key("demo-" + action + "-client", clientIdentity), perClient, DAY],
      [key("demo-" + action + "-global", "all"), global, DAY]];
    if (action === "media") windows.push([key("demo-media-minute", clientIdentity), 180, MIN]);
    try {
      const wait = Number(await redis.eval(quotaScript, windows.length,
        ...windows.map(([name]) => name), ...windows.flatMap(([, limit, ms]) => [limit, ms])));
      if (!Number.isFinite(wait) || wait < 0) throw new Error("Quota unavailable");
      if (wait > 0) {
        res.set("Retry-After", String(Math.max(1, Math.ceil(wait / 1000))));
        return res.status(429).json({ message: "Demo usage limit reached. Try again later." });
      }
      next();
    } catch (error) {
      reportRedisError("demo-limit", error);
      return res.status(503).json({ message: "Demo usage temporarily unavailable." });
    }
  };
}

module.exports = { authenticationLimit, freeTierLimit, limitsFor, authRedisReady: () => client?.status === "ready", closeAuthRedis: () => client?.disconnect() };
