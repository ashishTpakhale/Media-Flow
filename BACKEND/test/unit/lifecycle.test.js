const assert = require("node:assert/strict");
const { test } = require("node:test");
const { validateRuntime, mediaLimits } = require("../../config/runtime");
const { createLifecycle } = require("../../lib/lifecycle");

test("runtime configuration rejects malformed secrets, origins and resource limits", () => {
  const env = { NODE_ENV: "production", DATABASE_URL: "postgresql://fixture@localhost/db",
    S3_ENDPOINT: "https://storage.example.invalid", S3_REGION: "local", S3_ACCESS_KEY: "fixture",
    S3_SECRET_KEY: "fixture", S3_RAW_BUCKET: "raw", S3_PROCESSED_BUCKET: "processed",
    JWT_SECRET: "a".repeat(32), CLIENT_URL: "https://frontend.example.invalid" };
  assert.doesNotThrow(() => validateRuntime("api", env));
  assert.throws(() => validateRuntime("api", { ...env, JWT_SECRET: "short" }), /JWT_SECRET/);
  assert.throws(() => validateRuntime("api", { ...env, CLIENT_URL: "*" }), /CLIENT_URL/);
  assert.throws(() => validateRuntime("worker", { ...env, WORKER_CONCURRENCY: "999" }), /WORKER_CONCURRENCY/);
  assert.equal(mediaLimits({ FFMPEG_THREADS: "3" }).threads, 3);
});

test("all modules reuse the same database client", () => {
  assert.equal(require("../../prisma/client"), require("../../lib/prisma"));
});

test("readiness fails closed and stops accepting traffic during shutdown", async () => {
  let working = true;
  const lifecycle = createLifecycle({
    prisma: { $queryRaw: async () => { if (!working) throw new Error("fixture failure"); } },
    redis: { ping: async () => "PONG" }, s3: { send: async () => {} }, buckets: ["raw"],
  });
  assert.equal(await lifecycle.check(), true);
  working = false;
  assert.equal(await lifecycle.check(), false);
  working = true;
  lifecycle.stop();
  assert.equal(await lifecycle.check(), false);
});

test("shutdown awaits asynchronous cleanup and exits successfully", async () => {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const lifecyclePath = require.resolve("../../lib/lifecycle");
  const code = `const { installShutdown } = require(${JSON.stringify(lifecyclePath)});
    installShutdown(async () => { await new Promise(resolve => setTimeout(resolve, 20)); console.log("drained"); }, console);
    process.emit("SIGTERM");`;
  const result = await promisify(execFile)(process.execPath, ["-e", code], { timeout: 5000 });
  assert.match(result.stdout, /drained/);
});
