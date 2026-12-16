const jwt = require("jsonwebtoken");

function readBearerUser(req) {
  const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || "")?.[1];
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    if (typeof decoded.id !== "string" || !decoded.id) return null;
    return { id: decoded.id, expiresAt: decoded.exp };
  } catch {
    return null;
  }
}

function authMiddleware(req, res, next) {
  const user = readBearerUser(req);
  if (!user) return res.status(401).json({ message: "Not authorized" });
  req.user = { id: user.id };
  next();
}

function optionalAuth(req, res, next) {
  const user = readBearerUser(req);
  if (user) req.user = user;
  next();
}

module.exports = { authMiddleware, optionalAuth };
