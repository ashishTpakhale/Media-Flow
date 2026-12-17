// routes/analytics.routes.js
const router = require("express").Router()
const { noStore } = require("../../video/videoAccess")
const { authMiddleware } = require("../../../middleware/authMiddleware")
const { getSingleVideoAnalytics } = require("../controller/videoAnalytics.controller")

router.get("/video/:videoId", noStore, authMiddleware, getSingleVideoAnalytics)

module.exports = router
