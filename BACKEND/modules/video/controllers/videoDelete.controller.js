const prisma = require("../../../lib/prisma");
const { retireVideo } = require("../../../queues/mediaCleanup");

async function deleteVideo(req, res) {
  try {
    const video = await prisma.$transaction(tx => retireVideo(tx, req.params.id, req.user.id, true));
    if (!video) return res.status(404).json({ message: "Video not found" });
    return res.json({ message: "Video deleted. Associated assets are scheduled for cleanup." });
  } catch {
    return res.status(503).json({ message: "Could not delete video. Try again." });
  }
}

module.exports = { deleteVideo };
