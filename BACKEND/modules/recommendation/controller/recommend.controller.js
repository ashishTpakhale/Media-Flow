const { getRelatedVideos } = require("../services/recommendation.service");
const { discoverableCards } = require("../../video/discoverableCards");

const getWatchRecommendations = async (req, res) => {
  try {
    const { id: videoId } = req.params;

    const videos = await getRelatedVideos({
      videoId,
      limit: 10,
    });

    res.json({ videos: await discoverableCards(videos) });
  } catch (err) {
    console.error("Watch recommendations error:", err);
    res.status(500).json({ message: "Failed to load recommendations" });
  }
};

module.exports = { getWatchRecommendations };
