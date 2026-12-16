const { discoverableVideos } = require("../modules/video/videoAccess");
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

/**
 * Phase 3 — Trending Videos
 * Global popularity (no user context)
 */
const getTrendingVideos = async () => {
  const videos = await prisma.video.findMany({
    where: {
      ...discoverableVideos(),
    },
    orderBy: [
      { views: "desc" },       // popularity
      { createdAt: "desc" },   // freshness
    ],
    take: 50,
    include: {
      user: {
        select: {
          id: true,
          username: true,
          avatarUrl: true,
        },
      },
    },
  });

  //  (BigInt → Number)
  return videos.map((v) => ({
    ...v,
    views: Number(v.views),
    fileSize: v.fileSize ? Number(v.fileSize) : null,
  }));
};

module.exports = { getTrendingVideos };
