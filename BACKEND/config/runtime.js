const { getRedisConnection } = require("./redis");
const { freeTierEnabled, FREE_TIER_MEDIA_LIMITS } = require("./freeTier");

function integer(name, fallback, min, max, env = process.env) {
  const value = env[name] || String(fallback);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    throw new Error(name + " has an invalid numeric value");
  }
  return Number(value);
}

function url(name, protocols, env, optional = false) {
  if (optional && !env[name]) return;
  try {
    const value = new URL(env[name]);
    if (!protocols.includes(value.protocol) || !value.hostname) throw new Error();
    return value;
  } catch { throw new Error(name + " must be a valid URL"); }
}

function validateRuntime(role, env = process.env) {
  freeTierEnabled(env);
  url("DATABASE_URL", ["postgres:", "postgresql:"], env);
  url("S3_ENDPOINT", ["http:", "https:"], env);
  for (const name of ["S3_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_RAW_BUCKET", "S3_PROCESSED_BUCKET"]) {
    if (!env[name]?.trim()) throw new Error(name + " is required");
  }
  const buckets = [env.S3_RAW_BUCKET, env.S3_PROCESSED_BUCKET, env.S3_USER_MEDIA_BUCKET || "user-media"];
  if (new Set(buckets).size !== 3) throw new Error("Storage buckets must be distinct");
  getRedisConnection("cache", env);
  if (role === "api") {
    if (!env.JWT_SECRET || (env.NODE_ENV === "production" && Buffer.byteLength(env.JWT_SECRET) < 32)) {
      throw new Error("A sufficiently long JWT_SECRET is required");
    }
    integer("TRUST_PROXY_HOPS", 0, 0, 5, env);
    if (env.NODE_ENV === "production" && !env.CLIENT_URL) throw new Error("CLIENT_URL is required");
    url("GRAFANA_PUSH_URL", env.NODE_ENV === "production" ? ["https:"] : ["http:", "https:"], env, true);
    for (const origin of (env.CLIENT_URL || "http://localhost:5173,http://localhost:3000").split(",")) {
      if (origin.trim() === "*" && env.NODE_ENV !== "production") continue;
      try {
        const parsed = new URL(origin.trim());
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin.trim()) throw new Error();
      } catch { throw new Error("CLIENT_URL must contain explicit HTTP origins"); }
    }
  }
  integer("SHUTDOWN_TIMEOUT_MS", 30000, 1000, 300000, env);
  integer(role === "api" ? "PORT" : "WORKER_PORT", role === "api" ? 8000 : 3001, env.NODE_ENV === "test" ? 0 : 1, 65535, env);
  if (role === "worker") mediaLimits(env);
  else {
    integer("HTTP_REQUEST_TIMEOUT_MS", 1800000, 1000, 7200000, env);
    integer("HTTP_HEADERS_TIMEOUT_MS", 60000, 1000, 300000, env);
  }
}

function mediaLimits(env = process.env) {
  const limits = {
    concurrency: integer("WORKER_CONCURRENCY", 1, 1, 8, env),
    threads: integer("FFMPEG_THREADS", 2, 1, 16, env),
    maxDuration: integer("MAX_VIDEO_DURATION_SECONDS", 14400, 1, 14400, env),
    outputBytes: integer("MAX_TRANSCODE_OUTPUT_BYTES", 8 * 1024 ** 3, 1024 ** 2, 32 * 1024 ** 3, env),
    encodeTimeout: integer("FFMPEG_TIMEOUT_MS", 7200000, 1000, 10800000, env),
    jobTimeout: integer("PROCESSING_TIMEOUT_MS", 10800000, 1000, 14400000, env),
  };
  if (freeTierEnabled(env)) {
    for (const [name, maximum] of Object.entries(FREE_TIER_MEDIA_LIMITS)) limits[name] = Math.min(limits[name], maximum);
  }
  return limits;
}

module.exports = { integer, validateRuntime, mediaLimits };
