const express = require("express");
const { optionalAuth } = require("../../../middleware/authMiddleware");
const { noStore, requireVideoAccess } = require("../../video/videoAccess");
const { getRelated } = require("../controller/recommendation.controller");

const router = express.Router();

router.get("/videos/:id/related", noStore, optionalAuth, requireVideoAccess(), getRelated);

module.exports = router;
