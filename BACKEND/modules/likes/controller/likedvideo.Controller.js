const { PrismaClient } = require("@prisma/client");
const { discoverableVideos, withAccessibleVideo } = require("../../video/videoAccess");
const { videoFields, videoCard } = require("../../video/videoPresentation");
const prisma = new PrismaClient();

const likeVideo = async (req, res) => {
  try {
    const userId = req.user.id;
    const { videoId } = req.params;

    const result = await withAccessibleVideo(prisma, videoId, userId, tx => tx.like.upsert({
      where: {
        userId_videoId: {
          userId,
          videoId,
        },
      },
      update: {},
      create: {
        userId,
        videoId,
      },
    }));
    if (!result) return res.status(404).json({ message: "Video not found" });

    return res.json({ message: "Video liked" });

  } catch (error) {
    console.error("Like error:");
    return res.status(500).json({ message: "Internal server error" });
  }
};

const unlikeVideo = async (req, res) => {
  try {
    const userId = req.user.id;
    const { videoId } = req.params;

    const result = await withAccessibleVideo(prisma, videoId, userId, tx => tx.like.deleteMany({
      where: {
        userId,
        videoId,
      },
    }));
    if (!result) return res.status(404).json({ message: "Video not found" });

    return res.json({ message: "Video unliked" });

  } catch (error) {
    console.error("Unlike error:");
    return res.status(500).json({ message: "Internal server error" });
  }
};

const likedvideos = async (req, res) => {
  try {
    const userId = req.user.id;

    const likes = await prisma.like.findMany({
      where: { userId, video: discoverableVideos() },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: {
        video: { select: videoFields },
      },
    });

    const filteredLikes = likes.map((like) => ({ ...like, video: videoCard(like.video) }));

    return res.json({
      success: true,
      data: filteredLikes,
    });


  } catch (error) {
    console.error("Liked videos error:");
    return res.status(500).json({ message: "Internal server error" });
  }
};


const getVideoLikes = async (req, res) => {
  try {
    const { id: videoId } = req.params;
    const userId = req.user?.id || null; 

    // Total likes
    const totalLikes = await prisma.like.count({
      where: { videoId },
    });

    let likedByUser = false;

    if (userId) {
      const like = await prisma.like.findUnique({
        where: {
          userId_videoId: {
            userId,
            videoId,
          },
        },
      });

      likedByUser = !!like;
    }

    return res.json({
      success: true,
      totalLikes,
      likedByUser,
    });

  } catch (error) {
    console.error("Get likes error:");
    return res.status(500).json({ message: "Internal server error" });
  }
};


module.exports = { likeVideo, unlikeVideo, likedvideos,getVideoLikes };