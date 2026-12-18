require("dotenv").config();
const { validateRuntime, integer } = require("./config/runtime");
const { freeTierEnabled } = require("./config/freeTier");
validateRuntime("api");

const express = require("express");
const http = require("http");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const promClient = require("prom-client");
const logger = require("./logger");
const prisma = require("./lib/prisma");
const redis = require("./lib/redis");
const { s3 } = require("./config/s3");
const { createLifecycle, installMetrics, installShutdown, mediaToolsReady } = require("./lib/lifecycle");
const { videoQueue } = require("./queues/videoQueue");
const { startProcessingDispatcher } = require("./queues/processingDispatcher");

const { initializeWebSocket, closeWebSocket, websocketReady } = require("./websocket");
const authRoutes = require("./modules/auth/routes/authRoutes");
const { authRedisReady, closeAuthRedis } = require("./modules/auth/routes/authRateLimit");
const videoRoutes = require("./modules/video/routes/video.routes");
const subscriptionRoutes = require("./modules/subscription/routes/subscription.routes");
const feedRoutes = require("./modules/feed/routes/feed.routes");
const recommendationRoutes = require("./modules/recommendation/routes/recommendation.routes");

// ── Prometheus metrics ────────────────────────────────
const apiRequestDuration = new promClient.Histogram({
  name: "api_request_duration_seconds",
  help: "Duration of API requests in seconds",
  labelNames: ["method", "route", "status"],
  buckets: [0.05, 0.1, 0.3, 0.5, 1, 2, 5],
});
const app = express();
const proxyHops = process.env.TRUST_PROXY_HOPS || "0";
if (!/^[0-5]$/.test(proxyHops)) throw new Error("TRUST_PROXY_HOPS must be between 0 and 5");
app.set("trust proxy", Number(proxyHops));
app.use((req, res, next) => {
  if (proxyHops === "0") delete req.headers["x-forwarded-for"];
  next();
});
const server = http.createServer(app);
const toolsReady = mediaToolsReady([process.env.FFPROBE_PATH || "ffprobe"]);
const lifecycle = createLifecycle({ prisma, redis, s3, buckets: [process.env.S3_RAW_BUCKET, process.env.S3_PROCESSED_BUCKET, process.env.S3_USER_MEDIA_BUCKET || "user-media"], ready: () => websocketReady() && authRedisReady(), extra: () => toolsReady });
server.requestTimeout = integer("HTTP_REQUEST_TIMEOUT_MS", 1800000, 1000, 7200000);
server.headersTimeout = integer("HTTP_HEADERS_TIMEOUT_MS", 60000, 1000, 300000);

// ── Rate limiting ─────────────────────────────────────
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: freeTierEnabled() ? 600 : 10000,
  message: { error: "Too many requests" },
});

const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: freeTierEnabled() ? 120 : 1000,
  message: { error: "Upload limit reached" },
});

const rawOrigins = process.env.CLIENT_URL || "http://localhost:5173,http://localhost:3000";
const allowedOrigins = rawOrigins.split(",").map((o) => o.trim());
if (process.env.NODE_ENV === "production" && allowedOrigins.includes("*")) throw new Error("Explicit client origins are required in production");

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(Object.assign(new Error("Origin denied"), { status: 403 }));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use("/api", limiter);
app.use("/api/videos/upload", uploadLimiter);
app.use(express.json({ limit: "100kb" }));

// ── Request duration metrics ──────────────────────────
app.use((req, res, next) => {
  const end = apiRequestDuration.startTimer();

  res.on("finish", () => {
    end({
      method: req.method,
      route: String(req.route?.path || "unmatched"),
      status: res.statusCode,
    });
  });

  next();
});

// ── Request logging ───────────────────────────────────
app.use((req, res, next) => {
  res.on("finish", () => logger.info({ method: req.method, route: String(req.route?.path || "unmatched"), status: res.statusCode }));
  next();
});

// Initialize WebSocket
initializeWebSocket(server);

// Routes
app.use("/api", authRoutes);
app.use("/api/videos", videoRoutes);
app.use("/api/feed", feedRoutes);
app.use("/api", subscriptionRoutes);
app.use("/api/search", require("./modules/search/routes/search.routes"));
app.use("/api", recommendationRoutes);
app.use("/api", require("./modules/thumbnail/routes/thumbnail.routes"));
app.use("/api/analytics", require("./modules/analytics/routes/analytics.routes"));

lifecycle.install(app);
installMetrics(app, promClient.register);

// ── Error handling ────────────────────────────────────
app.use((err, req, res, next) => {
  if (res.headersSent) return res.destroy();
  const status = [400, 403, 413, 415, 422, 429, 503].includes(err.status) ? err.status : 500;
  logger.error({ event: "request_failed", method: req.method, route: String(req.route?.path || "unmatched"), status });
  res.status(status).json({ message: status === 413 ? "Request too large" : status === 403 ? "Request denied" : status === 400 ? "Invalid request" : "Request could not be completed" });
});

const PORT = integer("PORT", 8000, process.env.NODE_ENV === "test" ? 0 : 1, 65535);

let stopDispatcher;
let metricsPush;
let pushing;
if (process.env.GRAFANA_PUSH_URL) {
  const gateway = new promClient.Pushgateway(process.env.GRAFANA_PUSH_URL, { timeout: 5000 });
  metricsPush = setInterval(() => {
    if (pushing) return;
    pushing = gateway.pushAdd({ jobName: "yt-backend" }).catch(() => logger.warn("Metrics push failed"))
      .finally(() => { pushing = undefined; });
  }, 15000);
  metricsPush.unref();
}
server.listen(PORT, () => {
  logger.info("API listening");
  stopDispatcher = startProcessingDispatcher();
});

installShutdown(async () => {
  lifecycle.stop();
  clearInterval(metricsPush);
  await Promise.all([closeWebSocket(), stopDispatcher?.(), pushing]);
  await videoQueue.close();
  closeAuthRedis();
  require("./redis/publisher").publisher.disconnect();
  redis.disconnect();
  s3.destroy();
  await prisma.$disconnect();
}, logger);
