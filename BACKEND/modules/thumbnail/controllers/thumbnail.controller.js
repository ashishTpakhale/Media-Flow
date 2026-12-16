const { PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { s3 } = require("../../../config/s3");
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();
const { videoThumbnail } = require("../../video/videoPresentation");

const updateThumbnail = async (req, res) => {
  try {
    const { videoId } = req.params;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ message: "No file uploaded" });
    }

    //  Step 1 — Find existing video
    const existingVideo = await prisma.video.findUnique({
      where: { id: videoId },
    });

    if (!existingVideo) {
      return res.status(404).json({ message: "Video not found" });
    }

    // Authorization: only the video owner can update the thumbnail
    if (existingVideo.userId !== req.user.id) {
      return res.status(403).json({ message: "Forbidden: Not the video owner" });
    }

    //  Step 2 — Delete old thumbnail if exists
    if (existingVideo.thumbnailUrl) {
      const oldKey = existingVideo.thumbnailUrl.split(
        `${process.env.S3_PROCESSED_BUCKET}/`
      )[1];

      if (oldKey) {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: process.env.S3_PROCESSED_BUCKET,
            Key: oldKey,
          })
        );
      }
    }

    // Step 3 — Upload new thumbnail
    const thumbKey = `thumbnails/${videoId}-${Date.now()}.jpg`;

    await s3.send(
      new PutObjectCommand({
        Bucket: process.env.S3_PROCESSED_BUCKET,
        Key: thumbKey,
        Body: file.buffer,
        ContentType: file.mimetype,
      })
    );

    const { getPublicStorageUrl } = require("../../../config/storageUrl");
    const thumbUrl = getPublicStorageUrl(process.env.S3_PROCESSED_BUCKET, thumbKey);
    await prisma.video.update({
      where: { id: videoId },
      data: { thumbnailUrl: thumbUrl },
    });

    res.json({
      message: "Thumbnail replaced successfully",
      thumbnailUrl: videoThumbnail({ id: videoId, thumbnailUrl: thumbUrl }),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update thumbnail" });
  }
};

module.exports = { updateThumbnail };
