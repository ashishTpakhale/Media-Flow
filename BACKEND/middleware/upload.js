const multer = require("multer");
const { MAX_THUMBNAIL_BYTES } = require("../modules/video/uploadPolicy");

module.exports = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_THUMBNAIL_BYTES, files: 2, fields: 2, parts: 5, fieldSize: 16 * 1024 },
});
