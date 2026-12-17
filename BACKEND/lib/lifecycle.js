const { HeadBucketCommand } = require("@aws-sdk/client-s3");
const { timingSafeEqual } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);
const { integer } = require("../config/runtime");

function createLifecycle({ prisma, redis, s3, buckets, ready = () => true, extra = async () => true }) {
  let stopping = false;
  let pending;
  function check() {
    if (stopping) return Promise.resolve(false);
    if (!pending) {
      pending = Promise.all([
        prisma.$queryRaw`SELECT 1`,
        redis.ping(),
        ...buckets.map(Bucket => s3.send(new HeadBucketCommand({ Bucket }), { abortSignal: AbortSignal.timeout(2500) })),
        extra(),
      ]).then(results => !stopping && results.at(-1) !== false && ready()).catch(() => false).finally(() => { pending = undefined; });
    }
    let timer;
    return Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000); })])
      .finally(() => clearTimeout(timer));
  }
  return {
    check,
    stop: () => { stopping = true; },
    install(app) {
      app.get("/health", (req, res) => res.json({ status: "ok" }));
      app.get("/live", (req, res) => res.json({ status: "ok" }));
      app.get("/ready", async (req, res) => {
        const healthy = await check();
        res.set("Cache-Control", "no-store").status(healthy ? 200 : 503).json({ status: healthy ? "ready" : "unavailable" });
      });
    },
  };
}

function mediaToolsReady(binaries) {
  return Promise.all(binaries.map(binary => run(binary, ["-version"], { timeout: 3000, windowsHide: true, maxBuffer: 64 * 1024, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } })))
    .then(() => true, () => false);
}

function installMetrics(app, registry) {
  app.get("/metrics", async (req, res) => {
    const token = process.env.METRICS_TOKEN;
    if (!token) return res.status(404).end();
    const expected = Buffer.from("Bearer " + token);
    const actual = Buffer.from(req.headers.authorization || "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return res.status(401).end();
    try {
      res.set("Cache-Control", "no-store").set("Content-Type", registry.contentType).end(await registry.metrics());
    } catch { res.status(503).end(); }
  });
}

function installShutdown(stop, logger) {
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), integer("SHUTDOWN_TIMEOUT_MS", 30000, 1000, 300000));
    try { await stop(); clearTimeout(deadline); process.exit(0); }
    catch { logger.error("Shutdown incomplete"); clearTimeout(deadline); process.exit(1); }
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return shutdown;
}

module.exports = { createLifecycle, installMetrics, installShutdown, mediaToolsReady };
