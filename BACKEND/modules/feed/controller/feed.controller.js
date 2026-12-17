const { PrismaClient } = require("@prisma/client");
const { getTrendingVideos } = require("../services/feed.service");
const { getHybridFeed } = require("../../recommendation/services/hybridRank.service");

const prisma = new PrismaClient();
const PAGE_SIZE = 10;

const { discoverableVideos } = require("../../video/videoAccess");
const { videoCard, videoFields } = require("../../video/videoPresentation");
const { discoverableCards } = require("../../video/discoverableCards");

function decodeCursor(cursor) {
  if (cursor === undefined) return null;
  if (typeof cursor !== "string" || cursor.length > 512 || !/^[a-zA-Z0-9_-]+$/.test(cursor)) throw new Error("Invalid feed cursor");
  const tuple = JSON.parse(Buffer.from(cursor, "base64url").toString());
  if (!Array.isArray(tuple) || tuple.length !== 2) throw new Error("Invalid feed cursor");
  const [createdAt, id] = tuple;
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== createdAt || typeof id !== "string" || !id || id.length > 128) {
    throw new Error("Invalid feed cursor");
  }
  return { date, id };
}

function encodeCursor(last, field) {
  return Buffer.from(JSON.stringify([last[field].toISOString(), last.id])).toString("base64url");
}

function beforeCursor(anchor, field) {
  return anchor ? { OR: [
    { [field]: { lt: anchor.date } },
    { [field]: anchor.date, id: { lt: anchor.id } },
  ] } : {};
}

const getHomeFeed = async (req, res) => {
  try {
    let anchor;
    try { anchor = decodeCursor(req.query.cursor); }
    catch { return res.status(400).json({ message: "Invalid feed cursor" }); }

    const videos = await prisma.video.findMany({
      where: {
        AND: [discoverableVideos(), beforeCursor(anchor, "createdAt")],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PAGE_SIZE + 1,
      select: videoFields,
    });

    let nextCursor = null;
    if (videos.length > PAGE_SIZE) {
      videos.pop();
      const last = videos.at(-1);
      nextCursor = encodeCursor(last, "createdAt");
    }

    res.json({
      videos: videos.map(videoCard),
      nextCursor,
    });
  } catch (err) {
    console.error("Home feed error:", err);
    res.status(500).json({ message: "Failed to load feed" });
  }
};

const getTrendingFeed = async (req, res) => {
  try {
    const videos = await getTrendingVideos();

    res.json({
      videos: await discoverableCards(videos),
    });
  } catch (err) {
    console.error("Trending feed error:", err);
    res.status(500).json({ message: "Failed to load trending feed" });
  }
};

const getHybridHomeFeed = async (req, res) => {
  try {
    const userId = req.user.id;
    const videos = await getHybridFeed(userId);

    res.json({ videos: await discoverableCards(videos) });
  } catch (err) {
    console.error("Hybrid feed error:", err);
    res.status(500).json({ message: "Failed to load hybrid feed" });
  }
};



const deleteHistoryItem = async (req, res) => {
  try {
    const userId = req.user.id;
    const { videoId } = req.params;

    await prisma.watchHistory.deleteMany({
      where: {
        userId,
        videoId,
      },
    });

    return res.json({ message: "History item deleted" });
  } catch (error) {
    console.error("Delete history error:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
const clearAllHistory = async (req, res) => {
  try {
    const userId = req.user.id;

    await prisma.watchHistory.deleteMany({
      where: { userId },
    });

    return res.json({ message: "All history cleared" });
  } catch (error) {
    console.error("Clear history error:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
const getWatchHistory = async (req, res) => {
  try {
    const userId = req.user.id;

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
    let anchor;
    try { anchor = decodeCursor(req.query.cursor); }
    catch { return res.status(400).json({ message: "Invalid feed cursor" }); }
    const skip = anchor ? 0 : (page - 1) * limit;

    const historyEntries = await prisma.watchHistory.findMany({
      where: {
        userId,
        video: discoverableVideos(),
        ...beforeCursor(anchor, "watchedAt"),
      },
      orderBy: [{ watchedAt: "desc" }, { id: "desc" }],
      skip,
      take: limit + 1,
      include: {
        video: { select: videoFields },
      },
    });

    const hasMore = historyEntries.length > limit;
    if (hasMore) historyEntries.pop();
    const nextCursor = hasMore ? encodeCursor(historyEntries.at(-1), "watchedAt") : null;
    const formatted = historyEntries.map((entry) => ({
      ...entry,
      video: entry.video ? videoCard(entry.video) : null,
    }));

    return res.json({
      success: true,
      page,
      limit,
      nextCursor,
      data: formatted,
    });


  } catch (error) {
    console.error("History Feed Error:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};



module.exports = { getHomeFeed, getTrendingFeed ,getHybridHomeFeed,getWatchHistory,deleteHistoryItem,clearAllHistory};
