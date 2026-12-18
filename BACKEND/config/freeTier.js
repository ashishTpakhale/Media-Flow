function freeTierEnabled(env = process.env) {
  const value = env.FREE_TIER_MODE || "false";
  if (!["true", "false"].includes(value)) throw new Error("FREE_TIER_MODE must be true or false");
  return value === "true";
}

const FREE_TIER_UPLOAD_BYTES = 100 * 1024 ** 2;
const FREE_TIER_VIDEO_LIMIT = 30;
const FREE_TIER_OWNER_VIDEO_LIMIT = 5;
const FREE_TIER_MEDIA_LIMITS = {
  concurrency: 1,
  threads: 1,
  maxDuration: 300,
  outputBytes: 256 * 1024 ** 2,
  encodeTimeout: 10 * 60_000,
  jobTimeout: 15 * 60_000,
};

module.exports = { freeTierEnabled, FREE_TIER_UPLOAD_BYTES, FREE_TIER_VIDEO_LIMIT, FREE_TIER_OWNER_VIDEO_LIMIT, FREE_TIER_MEDIA_LIMITS };
