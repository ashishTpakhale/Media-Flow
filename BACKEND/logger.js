const winston = require("winston");

const transports = [new winston.transports.Console()];
if (process.env.NODE_ENV !== "production") {
  transports.push(
    new winston.transports.File({ filename: "logs/error.log", level: "error", maxsize: 5 * 1024 ** 2, maxFiles: 3 }),
    new winston.transports.File({ filename: "logs/combined.log", maxsize: 5 * 1024 ** 2, maxFiles: 3 }),
  );
}

module.exports = winston.createLogger({
  level: "info",
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports,
});
