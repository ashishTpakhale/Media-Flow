    const express = require("express");
    const searchController = require("../controller/search.controller");
    const { noStore } = require("../../video/videoAccess");
    const { optionalAuth } = require("../../../middleware/authMiddleware");

    const router = express.Router();

    router.get("/", noStore, optionalAuth, searchController.search);

    module.exports = router;
