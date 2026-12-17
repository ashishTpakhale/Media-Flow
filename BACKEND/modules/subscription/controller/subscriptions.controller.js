
const { PrismaClient } = require("@prisma/client");
const { videoCard, videoFields } = require("../../video/videoPresentation");
const { withAccessibleVideo, discoverableVideos } = require("../../video/videoAccess");
const prisma = new PrismaClient();

//send the video id to get the exact video from which the user subscribed
const subscribeChannel = async (req, res) => {
  try {
    const subscriberId = req.user.id;
    const { channelId } = req.params;
    const { videoId } = req.body || {};
    if (subscriberId === channelId) return res.status(400).json({ message: "Cannot subscribe to yourself" });
    if (videoId !== undefined && videoId !== null && (typeof videoId !== "string" || !videoId || videoId.length > 128)) {
      return res.status(400).json({ message: "Invalid video attribution" });
    }
    const create = async (tx, attribution) => {
      if (!await tx.user.findUnique({ where: { id: channelId }, select: { id: true } })) return false;
      await tx.subscription.upsert({
        where: { subscriberId_channelId: { subscriberId, channelId } },
        update: {},
        create: { subscriberId, channelId, subscribedFromVideoId: attribution },
      });
      return true;
    };
    const result = videoId
      ? await withAccessibleVideo(prisma, videoId, subscriberId, (tx, video) =>
          video.userId === channelId ? create(tx, video.id) : false)
      : await prisma.$transaction(tx => create(tx, null));
    if (!result) return res.status(404).json({ message: "Video or channel not found" });

    res.json({ message: "Subscribed successfully" });

  } catch (error) {
    console.error("Subscribe error:");
    res.status(500).json({ message: "Internal server error" });
  }
};

const unsubscribeChannel = async (req, res) => {
  try {
    const subscriberId = req.user.id;
    const { channelId } = req.params;

    await prisma.subscription.deleteMany({
      where: {
        subscriberId,
        channelId,
      },
    });

    res.json({ message: "Unsubscribed successfully" });

  } catch (error) {

    console.error("Unsubscribe error:");
    res.status(500).json({ message: "Internal server error" });
  }
};
const getSubscribedChannels = async (req, res) => {
  try {
    const userId = req.user.id;

    const subscriptions = await prisma.subscription.findMany({
      where: { subscriberId: userId },
      select: { id: true, channelId: true, notifications: true, createdAt: true,
        channel: {
          select: {
            id: true,
            username: true,
            displayName: true,
            avatarUrl: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    res.json({
      success: true,
      data: subscriptions,
    });

  } catch (error) {
    console.error("Fetch subscriptions error:");
    res.status(500).json({ message: "Internal server error" });
  }
};
const getSubscriberCount = async (req, res) => {
  try {
    const { channelId } = req.params;

    const count = await prisma.subscription.count({
      where: { channelId },
    });

    res.json({ subscribers: count });

  } catch (error) {
    console.error("Subscriber count error:");
    res.status(500).json({ message: "Internal server error" });
  }
};
const checkSubscription = async (req, res) => {
  try {
    const userId = req.user.id;
    const { channelId } = req.params;

    const sub = await prisma.subscription.findUnique({
      where: {
        subscriberId_channelId: {
          subscriberId: userId,
          channelId,
        },
      },
    });

    res.json({ subscribed: !!sub });

  } catch (error) {
    console.error("Check subscription error:");
    res.status(500).json({ message: "Internal server error" });
  }
};

const getSubscribedVideos = async (req, res) => {
  try {
    const userId = req.user.id;

    // 1️ Get all subscribed channel IDs
    const subscriptions = await prisma.subscription.findMany({
      where: { subscriberId: userId },
      select: { channelId: true },
    });

    const channelIds = subscriptions.map(s => s.channelId);

    if (!channelIds.length) {
      return res.json({
        success: true,
        videos: [],
      });
    }

    // 2️ Fetch videos from those channels
    const videos = await prisma.video.findMany({
      where: {
        userId: { in: channelIds },
        ...discoverableVideos(),
      },
      orderBy: { createdAt: "desc" },
      select: videoFields,
    });

    return res.json({
      success: true,
      videos: videos.map(videoCard),
    });

  } catch (error) {
    console.error("Subscribed videos error:");
    return res.status(500).json({ message: "Internal server error" });
  }
};


module.exports = {
  subscribeChannel,
  unsubscribeChannel,
    getSubscribedChannels,
    getSubscriberCount,
    checkSubscription,
    getSubscribedVideos,
};
