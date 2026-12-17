const express = require("express");
const multer = require("multer");
const { authMiddleware } = require("../../../middleware/authMiddleware");
const { MAX_THUMBNAIL_BYTES } = require("../../video/uploadPolicy");
const { updateThumbnail, deleteThumbnail } = require("../controllers/thumbnail.controller");
const router = express.Router();
const upload = multer({ limits: { fileSize: MAX_THUMBNAIL_BYTES, files: 1, fields: 2, parts: 3, fieldSize: 16 * 1024 } });

router.put("/thumbnail/:videoId", authMiddleware, (req, res, next) => {
  upload.single("thumbnail")(req, res, err => {
    if (err) return res.status(400).json({ message: "Invalid thumbnail upload" });
    next();
  });
}, updateThumbnail);
router.delete("/thumbnail/:videoId", authMiddleware, deleteThumbnail);

module.exports = router;
