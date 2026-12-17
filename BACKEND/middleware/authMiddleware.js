const jwt = require("jsonwebtoken");
const prisma = require("../lib/prisma");

function readBearerUser(req) {
  const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || "")?.[1];
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    if (typeof decoded.id !== "string" || !decoded.id || !Number.isFinite(decoded.exp)) return null;
    return { id: decoded.id, expiresAt: decoded.exp };
  } catch {
    return null;
  }
}

function createAuthMiddleware(findUser) {
  return async (req, res, next) => {
    const user = readBearerUser(req);
    if (!user) return res.status(401).json({ message: "Not authorized" });
    try {
      if (!await findUser(user.id)) return res.status(401).json({ message: "Not authorized" });
      req.user = { id: user.id };
      next();
    } catch {
      return res.status(503).json({ message: "Authentication temporarily unavailable" });
    }
  };
}

const authMiddleware = createAuthMiddleware(id => prisma.user.findUnique({
  where: { id }, select: { id: true },
}));

function optionalAuth(req, res, next) {
  const user = readBearerUser(req);
  if (user) req.user = user;
  next();
}

module.exports = { authMiddleware, optionalAuth, createAuthMiddleware };
