const express = require("express");
const { registerUser, loginUser, updateUser, deleteUser, aboutme, getMyUploadedVideos, getChannelDetails } = require("../controller/authController");
const { authMiddleware } = require("../../../middleware/authMiddleware");
const { noStore } = require("../../video/videoAccess");
const { authenticationLimit, freeTierLimit } = require("./authRateLimit");
const upload = require("../../../middleware/upload");


const router = express.Router();
const profileFiles = upload.fields([{ name: "avatar", maxCount: 1 }, { name: "banner", maxCount: 1 }]);
function readProfileFiles(req, res, next) {
  profileFiles(req, res, error => {
    if (!error) return next();
    return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ message: "Invalid profile upload" });
  });
}

// routes/authRoutes.js
router.post("/register", noStore, authenticationLimit("register"), freeTierLimit("register"), registerUser);
router.get("/aboutme", noStore, authMiddleware, aboutme);
router.post("/login", noStore, authenticationLimit("login"), freeTierLimit("login"), loginUser);
router.put(
  "/update",
  noStore,
  authMiddleware,
  authenticationLimit("profile"),
  freeTierLimit("profile"),
  readProfileFiles,
  updateUser
);
router.delete("/delete", noStore, authMiddleware, deleteUser);
router.get("/my-videos", noStore, authMiddleware, getMyUploadedVideos);

router.get("/channel/:channelId", noStore, getChannelDetails);

module.exports = router;
