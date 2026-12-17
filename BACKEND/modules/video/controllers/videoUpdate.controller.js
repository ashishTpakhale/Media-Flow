const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();
const { ownerVideo } = require("../videoPresentation");

const updateVideo = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const {
      title,
      description,
      visibility,
      scheduledAt
    } = req.body || {};
    if (req.body?.thumbnailUrl !== undefined) return res.status(400).json({ message: "Remote thumbnail URLs are disabled" });
    if ((title !== undefined && (typeof title !== "string" || !title.trim() || title.trim().length > 200)) ||
        (description !== undefined && (typeof description !== "string" || description.length > 4000))) {
      return res.status(400).json({ message: "Invalid video metadata" });
    }

    const video = await prisma.video.findUnique({
      where: { id }
    });

    if (!video) {
      return res.status(404).json({
        success: false,
        message: "Video not found"
      });
    }

    if (video.userId !== userId) {
      return res.status(403).json({
        success: false,
        message: "Unauthorized"
      });
    }

    const normalizedVisibility = typeof visibility === "string" ? visibility.toUpperCase() : null;
    if (visibility !== undefined && !["PUBLIC", "UNLISTED", "PRIVATE"].includes(normalizedVisibility)) {
      return res.status(400).json({ success: false, message: "Invalid visibility" });
    }
    const schedule = scheduledAt ? new Date(scheduledAt) : null;
    if (schedule && !Number.isFinite(schedule.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid publish date" });
    }
    const effectiveVisibility = normalizedVisibility || video.visibility;
    const effectiveSchedule = scheduledAt !== undefined ? schedule : video.scheduledAt;
    const publish = video.status === "READY" && !video.publishedAt && effectiveVisibility !== "PRIVATE"
      && (!effectiveSchedule || effectiveSchedule <= new Date()) && (visibility !== undefined || scheduledAt !== undefined);
    const updatedVideo = await prisma.video.updateMany({
      where: { id, userId, updatedAt: video.updatedAt, status: { in: [video.status], notIn: ["CANCELLED", "DELETED"] } },
      data: {
        ...(publish && { publishedAt: new Date() }),
        ...(title !== undefined && { title: title.trim() }),
        ...(description !== undefined && { description }),
        ...(visibility !== undefined && { visibility: normalizedVisibility }),
        ...(scheduledAt !== undefined && {
          scheduledAt: schedule
        })
      }
    });

    if (!updatedVideo.count) return res.status(409).json({ success: false, message: "Video changed. Refresh and try again." });
    const current = await prisma.video.findFirst({ where: { id, userId } });
    if (!current) return res.status(404).json({ success: false, message: "Video not found" });
    return res.json({
      success: true,
      message: "Video updated successfully",
      video: ownerVideo(current)
    });

  } catch (error) {
    console.error("Update video error:");
    return res.status(500).json({
      success: false,
      message: "Internal server error"
    });
  }
};

module.exports = { updateVideo };
