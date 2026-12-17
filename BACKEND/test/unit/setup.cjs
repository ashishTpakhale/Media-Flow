const { randomBytes } = require("node:crypto");
const { Socket } = require("node:net");

process.env.JWT_SECRET = randomBytes(32).toString("hex");
process.env.S3_ENDPOINT = "http://127.0.0.1:1";
process.env.S3_REGION = "us-east-1";
process.env.S3_ACCESS_KEY = "test-only";
process.env.S3_SECRET_KEY = "test-only";

Socket.prototype.connect = function rejectNetworkConnection() {
  throw new Error("Socket connections are disabled in backend unit tests");
};
