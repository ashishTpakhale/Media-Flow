const prisma = require("../../lib/prisma");

const scheduledWhere = () => ({
  OR: [{ scheduledAt: null }, { scheduledAt: { lte: new Date() } }],
});

function discoverableVideos() {
  return { status: "READY", visibility: "PUBLIC", ...scheduledWhere() };
}

function accessibleVideos(userId, ownerPreview = false) {
  const shared = {
    status: "READY",
    visibility: { in: ["PUBLIC", "UNLISTED"] },
    ...scheduledWhere(),
  };
  if (!userId) return shared;
  return {
    OR: [shared, {
      userId,
      status: ownerPreview ? { notIn: ["CANCELLED", "DELETED"] } : "READY",
    }],
  };
}

// Serialize access-sensitive writes with visibility changes and deletion.
async function withAccessibleVideo(db, videoId, userId, action) {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Video" WHERE id = ${videoId} FOR UPDATE`;
    const video = await tx.video.findFirst({ where: { id: videoId, ...accessibleVideos(userId) } });
    if (!video) return null;
    return action(tx, video);
  });
}

function noStore(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  next();
}

function requireVideoAccess(parameter = "id") {
  return async (req, res, next) => {
    try {
      const video = await prisma.video.findFirst({
        where: { id: req.params[parameter], ...accessibleVideos(req.user?.id) },
        select: { id: true, userId: true },
      });
      if (!video) return res.status(404).json({ message: "Video not found" });
      req.accessibleVideo = video;
      next();
    } catch (error) {
      next(error);
    }
  };
}

module.exports = { accessibleVideos, discoverableVideos, withAccessibleVideo, noStore, requireVideoAccess };
