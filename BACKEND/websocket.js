const { Server } = require("socket.io")
const jwt = require("jsonwebtoken")
const Redis = require("ioredis");
const { getRedisConnection, reportRedisError } = require("./config/redis");

let io

const rawOrigins = process.env.CLIENT_URL || "http://localhost:5173,http://localhost:3000";
const allowedOrigins = rawOrigins.split(",").map((o) => o.trim());

const initializeWebSocket = (server) => {
  io = new Server(server, {
    cors: {
      origin: allowedOrigins.includes("*") ? "*" : allowedOrigins,
      credentials: true,
      methods: ["GET", "POST"],
    },
  })

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token
    if (!token) return next(new Error("Authentication error"))

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET)
      socket.userId = decoded.id
      next()
    } catch (err) {
      next(new Error("Authentication error"))
    }
  })

  io.on("connection", (socket) => {
    console.log(`User connected: ${socket.userId}`)
    socket.join(`user:${socket.userId}`)

    socket.on("disconnect", () => {
      console.log(`User disconnected: ${socket.userId}`)
    })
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
