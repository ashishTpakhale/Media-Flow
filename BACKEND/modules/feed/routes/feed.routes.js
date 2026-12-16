const express = require("express");
const { authMiddleware, optionalAuth } = require("../../../middleware/authMiddleware");
const { getHomeFeed, getTrendingFeed ,getHybridHomeFeed, clearAllHistory, deleteHistoryItem, getWatchHistory } = require("../controller/feed.controller");
const { recordView } = require("../../video/controllers/recordView.controller");
const { noStore, requireVideoAccess } = require("../../video/videoAccess");

const router = express.Router();

// Public home feed (auth optional, but keep it for now)
router.use(noStore);
router.get("/home", optionalAuth, getHomeFeed);
router.post("/:id/view", authMiddleware, requireVideoAccess(), recordView);
router.get("/trending", getTrendingFeed);
router.get("/hybrid", authMiddleware, getHybridHomeFeed);
//history
router.get("/history", authMiddleware, getWatchHistory);

router.delete("/history/:videoId", authMiddleware, deleteHistoryItem);
router.delete("/history", authMiddleware, clearAllHistory);

module.exports = router;
