const fs = require("node:fs");
const { isIP } = require("node:net");

const knownErrorCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function integerSetting(value, name, { min, max }) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} has an invalid numeric value`);
  }
  return number;
}

function parseRedisUrl(value) {
  try {
    const url = new URL(value);
    if (
      !["redis:", "rediss:"].includes(url.protocol)
      || !url.hostname || url.search || url.hash || !/^(\/\d*)?$/.test(url.pathname)
    ) {
      throw new Error();
    }
    return {
      host: url.hostname,
      port: url.port || "6379",
      db: url.pathname.slice(1) || "0",
      username: decodeURIComponent(url.username) || undefined,
      password: decodeURIComponent(url.password) || undefined,
      secure: url.protocol === "rediss:",
    };
  } catch {
    throw new Error("REDIS_URL must be a redis:// or rediss:// URL with an optional database number");
  }
}

function getRedisConnection(role, env = process.env) {
  const tlsSetting = env.REDIS_TLS || "false";
  if (tlsSetting !== "true" && tlsSetting !== "false") {
    throw new Error("REDIS_TLS must be true or false");
  }

  const settings = env.REDIS_URL ? parseRedisUrl(env.REDIS_URL) : {
    host: env.REDIS_HOST || "127.0.0.1",
    port: env.REDIS_PORT || "6379",
    db: env.REDIS_DB || "0",
    username: env.REDIS_USERNAME || undefined,
    password: env.REDIS_PASSWORD || undefined,
    secure: tlsSetting === "true",
  };
  if (env.REDIS_URL && tlsSetting === "true" && !settings.secure) {
    throw new Error("REDIS_URL must use rediss:// when REDIS_TLS is true");
  }

  const host = settings.host.replace(/^\[(.+)\]$/, "$1");
  const ip = isIP(host);
  if (!ip && !/^[a-zA-Z0-9_.-]+$/.test(host)) {
    throw new Error("REDIS_HOST must be a hostname or IP address");
  }

  const longLived = role === "worker" || role === "subscriber";
  const options = {
    host,
    port: integerSetting(settings.port, "REDIS_PORT", { min: 1, max: 65535 }),
    db: integerSetting(settings.db, "REDIS_DB", { min: 0, max: 2147483647 }),
    username: settings.username,
    password: settings.password,
    connectTimeout: 5000,
    maxRetriesPerRequest: longLived ? null : 1,
    enableOfflineQueue: longLived || role === "queue",
  };

  if (settings.secure) {
    options.tls = { rejectUnauthorized: true };
    if (!ip) options.tls.servername = host;
  }
  if (env.REDIS_CA_FILE) {
    if (!options.tls) throw new Error("REDIS_CA_FILE requires Redis TLS");
    try {
      options.tls.ca = fs.readFileSync(env.REDIS_CA_FILE);
    } catch {
      throw new Error("Could not read REDIS_CA_FILE");
    }
  }
  return options;
}

function reportRedisError(role, error) {
  const code = knownErrorCodes.has(error?.code) ? error.code : "operation failed";
  console.warn(`[redis:${role}] ${code}`);
}

module.exports = { getRedisConnection, reportRedisError };
