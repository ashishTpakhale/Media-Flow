import { SOCKET_URL } from "../../config/config"
import { getSessionToken } from "./session"
import { io } from "socket.io-client"



export const socket = io(SOCKET_URL, {
  autoConnect: false,          // 🔴 IMPORTANT: prevent early connect
  transports: ["polling", "websocket"],
})

/**
 * Connect socket with JWT
 * Call this AFTER token exists
 */
export const connectSocket = () => {
  const token = getSessionToken()
  if (!token) {
    console.warn("Socket not connected: token missing")
    return
  }

  // attach token BEFORE connecting
  socket.auth = { token }

  if (!socket.connected) {
    socket.connect()
    console.log("Socket connecting with token...")
  }
}

/**
 * Disconnect socket safely
 */
export const disconnectSocket = () => { socket.disconnect() }