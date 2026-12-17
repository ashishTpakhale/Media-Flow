require("dotenv").config();
const prisma = require("../lib/prisma");
const { s3 } = require("../config/s3");
const { recoverCleanup } = require("../queues/mediaCleanup");

// Optional one-pass entry point for the same durable cleanup used by the API.
recoverCleanup(prisma, s3)
  .catch(() => {
    console.error("Media cleanup could not run");
    process.exitCode = 1;
  })
  .finally(async () => {
    s3.destroy();
    await prisma.$disconnect();
  });
