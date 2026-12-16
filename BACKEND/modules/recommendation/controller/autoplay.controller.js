const { discoverableCards } = require("../../video/discoverableCards");
const { getNextAutoplayVideo } = require("../services/videoAutoplay.service");

const getAutoplayNext = async (req, res) => {
  try {
    const { id: videoId } = req.params;
    const userId = req.user.id;

    const nextVideo = await getNextAutoplayVideo({
      videoId,
      userId,
    });

    if (!nextVideo) {
      return res.json({ next: null });
    }

    const [current] = await discoverableCards([nextVideo]);
    res.json({ next: current ? { ...current, autoplayReason: nextVideo.autoplayReason } : null });
  } catch (err) {
    console.error("Autoplay error:", err);
    res.status(500).json({ message: "Autoplay failed" });
  }
};

module.exports = { getAutoplayNext };
