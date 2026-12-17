const prisma = require("../../../lib/prisma");
const { withAccessibleVideo } = require("../videoAccess");

const MIN_VIEW_SECONDS = 20;
const MIN_VIEW_PERCENT = 0.3;
const MAX_WATCH_SECONDS = 4 * 3600;

async function recordView(req, res) {
  const videoId = req.params.id;
  const userId = req.user.id;
  const { watchDuration } = req.body || {};
  if (typeof watchDuration !== "number" || !Number.isFinite(watchDuration) ||
      watchDuration < 0 || watchDuration > MAX_WATCH_SECONDS) {
    return res.status(400).json({ message: "Invalid watch duration" });
  }
  try {
    const result = await withAccessibleVideo(prisma, videoId, userId, async (tx, video) => {
      const duration = Math.floor(Math.min(watchDuration, video.duration > 0 ? video.duration : MAX_WATCH_SECONDS));
      const qualifies = duration >= MIN_VIEW_SECONDS || (video.duration > 0 && duration >= video.duration * MIN_VIEW_PERCENT);
      const where = { userId_videoId: { userId, videoId } };
      const history = await tx.watchHistory.findUnique({ where });
      const longest = Math.max(history?.watchDuration ?? 0, duration);
      const completed = Boolean(history?.completed || (video.duration > 0 && longest >= video.duration));
      await tx.watchHistory.upsert({ where,
        create: { userId, videoId, watchDuration: longest, completed },
        update: { watchDuration: longest, completed, watchedAt: new Date() },
      });
      let viewCounted = false;
      let viewCount = video.views;
      if (qualifies) {
        const inserted = await tx.qualifiedView.createMany({ data: [{ userId, videoId }], skipDuplicates: true });
        if (inserted.count) {
          viewCounted = true;
          const updated = await tx.video.update({ where: { id: videoId }, data: { views: { increment: 1 } },
            select: { views: true } });
          viewCount = updated.views;
        }
      }
      return { viewCounted, viewCount };
    });
    if (!result) return res.status(404).json({ message: "Video not found" });
    return res.json({ message: result.viewCounted ? "View counted / progress saved" : "Watch progress recorded", ...result });
  } catch {
    console.error("View recording failed");
    return res.status(500).json({ message: "Server error" });
  }
}

module.exports = { recordView };
