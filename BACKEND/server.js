require("dotenv").config();

const express = require("express");
const http = require("http");
const { timingSafeEqual } = require("node:crypto");
const cors = require("cors");
const cron = require("node-cron");
const axios = require("axios");
const rateLimit = require("express-rate-limit");
const promClient = require("prom-client");
const { Pushgateway } = promClient;
const logger = require("./logger");
const { startProcessingDispatcher } = require("./queues/processingDispatcher");

const { initializeWebSocket } = require("./websocket");
const authRoutes = require("./modules/auth/routes/authRoutes");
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
if (!process.env.JWT_SECRET || (process.env.NODE_ENV === "production" &&
    Buffer.byteLength(process.env.JWT_SECRET) < 32)) throw new Error("A sufficiently long JWT_SECRET is required");
const app = express();
const proxyHops = process.env.TRUST_PROXY_HOPS || "0";
if (!/^[0-5]$/.test(proxyHops)) throw new Error("TRUST_PROXY_HOPS must be between 0 and 5");
app.set("trust proxy", Number(proxyHops));
app.use((req, res, next) => {
  if (proxyHops === "0") delete req.headers["x-forwarded-for"];
  next();
});
const server = http.createServer(app);

// ── Rate limiting ─────────────────────────────────────
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10000,
  message: { error: "Too many requests" },
});

const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 1000,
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

// ── Health check ──────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "ok", uptime: process.uptime(), timestamp: new Date() });
});

// ── Prometheus metrics endpoint ───────────────────────
app.get("/metrics", async (req, res, next) => {
  const configured = process.env.METRICS_TOKEN;
  if (!configured) return res.status(404).end();
  const expected = Buffer.from("Bearer " + configured);
  const supplied = Buffer.from(req.headers.authorization || "");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.status(401).end();
  try {
    res.set("Content-Type", promClient.register.contentType);
    res.end(await promClient.register.metrics());
  } catch (error) { next(error); }
});

// ── Error handling ────────────────────────────────────
app.use((err, req, res, next) => {
  if (res.headersSent) return res.destroy();
  const status = [400, 403, 413, 415, 422, 429, 503].includes(err.status) ? err.status : 500;
  logger.error({ event: "request_failed", method: req.method, route: String(req.route?.path || "unmatched"), status });
  res.status(status).json({ message: status === 413 ? "Request too large" : status === 403 ? "Request denied" : status === 400 ? "Invalid request" : "Request could not be completed" });
});

const PORT = process.env.PORT || 8000;

server.listen(PORT, () => {
  logger.info(`Server running on port ${PORT}`);
  startProcessingDispatcher();
});

// ── Self ping ─────────────────────────────────────────
cron.schedule("*/14 * * * *", async () => {
  try {
    await axios.get(`${process.env.BACKEND_URL}/health`);
    logger.info("Backend self-ping ok");
  } catch (err) {
    logger.warn("Backend self-ping failed");
  }
});

// ── Grafana push (only if URL is set) ─────────────────
// change this:
if (process.env.GRAFANA_PUSH_URL) {
  const gateway = new Pushgateway(process.env.GRAFANA_PUSH_URL);
  setInterval(async () => {
    try {
      await gateway.pushAdd({ jobName: "yt-backend" });
    } catch (err) {
      logger.warn("Metrics push failed");
    }
  }, 15000);
}