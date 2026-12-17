const prisma = require("../../../lib/prisma");
const { retireVideo } = require("../../../queues/mediaCleanup");
const { videoQueue } = require("../../../queues/videoQueue");
const { processingJobId } = require("../../../queues/processingJobs");
const { emitVideoUpdate } = require("../../../websocket");

async function cancelVideo(req, res) {
  const { id } = req.params;
  const userId = req.user.id;
  try {
    const video = await prisma.$transaction(tx => retireVideo(tx, id, userId, false));
    if (video === null) return res.status(404).json({ message: "Video not found" });
    if (!video) return res.status(409).json({ message: "Cannot cancel video now" });
    const jobId = video.processingGeneration ? processingJobId(id, video.processingGeneration) : id;
    void videoQueue.remove(jobId).catch(() => {});
    emitVideoUpdate(userId, id, { status: "CANCELLED" });
    return res.json({ message: "Video cancelled", status: "CANCELLED" });
  } catch {
    return res.status(503).json({ message: "Could not cancel the upload. Try again." });
  }
}

module.exports = { cancelVideo };
