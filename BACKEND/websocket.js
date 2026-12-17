const { Server } = require("socket.io")
const jwt = require("jsonwebtoken")
const prisma = require("./lib/prisma")
const Redis = require("ioredis");
const { getRedisConnection, reportRedisError } = require("./config/redis");

let io

const rawOrigins = process.env.CLIENT_URL || "http://localhost:5173,http://localhost:3000";
const allowedOrigins = rawOrigins.split(",").map((o) => o.trim());

const initializeWebSocket = (server) => {
  io = new Server(server, {
    allowRequest: (req, callback) => callback(null, !req.headers.origin || allowedOrigins.includes("*") || allowedOrigins.includes(req.headers.origin)),
    cors: {
      origin: allowedOrigins.includes("*") ? "*" : allowedOrigins,
      credentials: true,
      methods: ["GET", "POST"],
    },
  })

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token
    if (!token) return next(new Error("Authentication error"))

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] })
      if (typeof decoded.id !== "string" || !Number.isFinite(decoded.exp) || !await prisma.user.findUnique({ where: { id: decoded.id }, select: { id: true } })) throw new Error()
      socket.userId = decoded.id
      socket.expiresAt = decoded.exp * 1000
      next()
    } catch (err) {
      next(new Error("Authentication error"))
    }
  })

  io.on("connection", (socket) => {
    socket.join(`user:${socket.userId}`)
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, socket.expiresAt - Date.now()))
    socket.on("disconnect", () => clearTimeout(timer))
  })

  return io
}

const emitToUser = (userId, event, data) => {
  if (!io) return
  io.to(`user:${userId}`).emit(event, data)
}

const emitVideoUpdate = (userId, videoId, data) => {
  emitToUser(userId, "video:update", { videoId, ...data })
}

module.exports = {
  initializeWebSocket,
  emitToUser,
  emitVideoUpdate,
  closeWebSocket: () => { subscriber.disconnect(); return new Promise(resolve => io ? io.close(resolve) : resolve()); },
  websocketReady: () => subscriber.status === "ready",
}
const subscriber = new Redis(getRedisConnection("subscriber"));
subscriber.on("error", (error) => reportRedisError("subscriber", error));
subscriber.subscribe("video:updates").catch((error) => reportRedisError("subscriber", error));

subscriber.on("message", (channel, message) => {
  try {
    const data = JSON.parse(message);
    if (typeof data?.userId === "string" && typeof data.videoId === "string") {
      emitToUser(data.userId, "video:update", data);
    }
  } catch {
    console.warn("[redis:subscriber] ignored invalid update");
  }
});
