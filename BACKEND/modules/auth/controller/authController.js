const bcrypt = require("bcrypt");
const { randomBytes } = require("node:crypto");
const dummyHash = bcrypt.hashSync(randomBytes(32).toString("hex"), 10);
const emailValid = value => typeof value === "string" && value.trim().length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
const passwordValid = value => typeof value === "string" && Array.from(value).length >= 8 && Buffer.byteLength(value) <= 72;
const jwt = require("jsonwebtoken");
const prisma = require("../../../prisma/client"); 
const { getPublicStorageUrl } = require("../../../config/storageUrl");
const { discoverableVideos } = require("../../video/videoAccess");
const { ownerVideo, videoCard } = require("../../video/videoPresentation");


const registerUser = async (req, res) => {
  try {
    const { email: suppliedEmail, username, password, displayName } = req.body || {};
    const email = typeof suppliedEmail === "string" ? suppliedEmail.trim().toLowerCase() : "";

    if (!emailValid(email) || typeof username !== "string" || !/^[a-zA-Z0-9_.-]{1,64}$/.test(username) ||
      !passwordValid(password) || (displayName !== undefined && (typeof displayName !== "string" || displayName.length > 100))) {
      return res.status(400).json({ message: "Invalid registration details. Password must contain at least eight characters and at most 72 UTF-8 bytes." });
    }

    const existingUser = await prisma.user.findFirst({
      where: {
        OR: [{ email: { equals: email, mode: "insensitive" } }, { username }],
      },
    });

    if (existingUser) {
      return res.status(409).json({
        message: "Registration could not be completed with these details",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const user = await prisma.user.create({
      data: {
        email,
        username,
        passwordHash,
        displayName: displayName || username,
      },
      select: {
        id: true,
        email: true,
        username: true,
        displayName: true,
        isVerified: true,
        createdAt: true,
      },
    });

    return res.status(201).json({
      message: "User registered successfully",
      user,
    });
  } catch (error) {
    if (error.code === "P2002") return res.status(409).json({ message: "Registration could not be completed with these details" });
    console.error("Registration failed");
    return res.status(500).json({
      message: "Internal server error",
    });
  }
};



const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!emailValid(email) || typeof password !== "string" || !password.length || Buffer.byteLength(password) > 72) {
      return res.status(401).json({ message: "Invalid credentials" });
    }
    const exact = email.trim();
    let user = await prisma.user.findUnique({ where: { email: exact } });
    if (!user) {
      const matches = await prisma.user.findMany({ where: { email: { equals: exact, mode: "insensitive" } }, take: 2 });
      if (matches.length === 1) user = matches[0];
    }
    const isPasswordValid = await bcrypt.compare(password, user?.passwordHash || dummyHash);
    if (!user || !isPasswordValid) return res.status(401).json({ message: "Invalid credentials" });

    const token = jwt.sign(
      { id: user.id },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    return res.json({
      message: "Login successful",
      token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
      },
    });
  } catch (error) {
    console.error("Login failed");
    return res.status(500).json({ message: "Internal server error" });
  }
};




const updateUser = async (req, res) => {
  try {
    const { displayName, bio } = req.body || {};
    if ((displayName !== undefined && (typeof displayName !== "string" || displayName.length > 100)) ||
        (bio !== undefined && (typeof bio !== "string" || bio.length > 2000))) {
      return res.status(400).json({ message: "Invalid profile details" });
    }
    const { imageInput, verifyImage } = require("../../video/imagePolicy");
    const { enqueueCleanup, profileMediaKey } = require("../../../queues/mediaCleanup");
    const { randomInt, createHash } = require("node:crypto");
    const { s3 } = require("../../../config/s3");
    const { PutObjectCommand, HeadObjectCommand } = require("@aws-sdk/client-s3");
    const Bucket = process.env.S3_USER_MEDIA_BUCKET || "user-media";
    const id = req.user.id;
    const files = [
      ["avatarUrl", "avatars", req.files?.avatar?.[0]],
      ["channelBanner", "banners", req.files?.banner?.[0]],
    ].filter(([, , file]) => file).map(([field, folder, file]) => ({ field, folder, image: imageInput(file) }));
    // Validate every image before any publicly readable object is created.
    for (const { image } of files) await verifyImage(image);

    const candidates = [];
    const changes = { ...(displayName !== undefined && { displayName }), ...(bio !== undefined && { bio }) };
    for (const { field, folder, image } of files) {
      const extension = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" }[image.type];
      const Key = folder + "/" + id + "-" + Date.now() + randomInt(100000, 1000000) + "." + extension;
      const job = await enqueueCleanup(prisma, id, Key, { kind: "profile", key: Key }, 60000);
      candidates.push({ field, job });
      const ChecksumSHA256 = createHash("sha256").update(image.buffer).digest("base64");
      const put = await s3.send(new PutObjectCommand({ Bucket, Key, Body: image.buffer,
        ContentType: image.type, ChecksumSHA256, IfNoneMatch: "*" }), { abortSignal: AbortSignal.timeout(15000) });
      const head = await s3.send(new HeadObjectCommand({ Bucket, Key, IfMatch: put.ETag,
        ChecksumMode: "ENABLED" }), { abortSignal: AbortSignal.timeout(15000) });
      if (head.ContentLength !== image.buffer.length || !head.ETag || head.ETag !== put.ETag ||
          (head.ChecksumSHA256 && head.ChecksumSHA256 !== ChecksumSHA256)) throw new Error("Image storage verification failed");
      changes[field] = getPublicStorageUrl(Bucket, Key);
    }

    const user = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
      const current = await tx.user.findUnique({ where: { id } });
      if (!current) return null;
      for (const { field, job } of candidates) {
        const reserved = await tx.processingJob.deleteMany({ where: { id: job.id, status: "PENDING",
          dispatchedAt: { gt: new Date() } } });
        if (!reserved.count) throw new Error("Image reservation expired");
        const old = profileMediaKey(id, current[field], Bucket);
        if (old) await enqueueCleanup(tx, id, old, { kind: "profile", key: old });
      }
      return tx.user.update({ where: { id }, data: changes, select: {
        id: true, email: true, username: true, displayName: true, bio: true, avatarUrl: true,
        channelBanner: true, updatedAt: true,
      } });
    });
    if (!user) return res.status(401).json({ message: "Not authorized" });
    return res.json({ message: "User updated successfully", user });
  } catch (error) {
    const { UploadError } = require("../../video/uploadPolicy");
    if (error instanceof UploadError) return res.status(error.status).json({ message: error.message });
    console.error("Profile update failed");
    return res.status(503).json({ message: "Could not update profile" });
  }
};


const aboutme = async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        email: true,
        username: true,
        displayName: true,
        bio: true,
        avatarUrl: true,
        channelBanner: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.json({
      success: true,
      data: user,
    });
  } catch (error) {
    console.error("AboutMe Error:");
    return res.status(500).json({ message: "Internal server error" });
  }
};


const deleteUser = async (req, res) => {
  try {
    const { retireVideo, enqueueCleanup } = require("../../../queues/mediaCleanup");
    await prisma.$transaction(async tx => {
      const id = req.user.id;
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id } });
      if (!user) return;
      const videos = await tx.video.findMany({ where: { userId: id }, select: { id: true }, orderBy: { id: "asc" } });
      for (const video of videos) await retireVideo(tx, video.id, id, true);
      await enqueueCleanup(tx, id, "account", { kind: "account" });
      await tx.user.delete({ where: { id } });
    }, { timeout: 60000 });

    return res.json({
      message: "User deleted successfully",
    });
  } catch (error) {
    return res.status(503).json({ message: "Could not delete account. Try again." });
  }
};
const getMyUploadedVideos = async (req, res) => {
  try {
    const userId = req.user.id; // from auth middleware

    const videos = await prisma.video.findMany({
      where: {
        userId: userId, 
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    return res.status(200).json({
      success: true,
      count: videos.length,
      videos: videos.map(ownerVideo),
    });
  } catch (error) {
    console.error("Fetch user videos error:");
    res.status(500).json({
      success: false,
      message: "Error fetching uploaded videos",
    });
  }
};

const getChannelDetails = async (req, res) => {
  try {
    const { channelId } = req.params;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 30));
    const skip = (page - 1) * limit;

    // 1️ Run parallel queries: channel info with DB counts, total view aggregation, and paginated videos
    const [channel, totalViewsResult, videos] = await Promise.all([
      prisma.user.findUnique({
        where: { id: channelId },
        select: {
          id: true,
          displayName: true,
          username: true,
          avatarUrl: true,
          channelBanner: true,
          bio: true,
          createdAt: true,
          _count: {
            select: {
              subscribers: true,
              videos: {
                where: discoverableVideos(),
              },
            },
          },
        },
      }),
      prisma.video.aggregate({
        where: {
          userId: channelId,
          ...discoverableVideos(),
        },
        _sum: {
          views: true,
        },
      }),
      prisma.video.findMany({
        where: {
          userId: channelId,
          ...discoverableVideos(),
        },
        select: {
          id: true,
          title: true,
          thumbnailUrl: true,
          views: true,
          visibility: true,
          createdAt: true,
          duration: true,
        },
        orderBy: {
          createdAt: "desc",
        },
        skip,
        take: limit,
      }),
    ]);

    if (!channel) {
      return res.status(404).json({
        success: false,
        message: "Channel not found",
      });
    }

    const subscriberCount = channel._count.subscribers;
    const totalVideos = channel._count.videos;
    const totalViews = totalViewsResult._sum.views || 0;

    return res.json({
      success: true,
      channel: {
        id: channel.id,
        name: channel.displayName || channel.username,
        username: channel.username,
        avatar: channel.avatarUrl,
        banner: channel.channelBanner,
        bio: channel.bio,
        joinedAt: channel.createdAt,
        subscriberCount,
        totalVideos,
        totalViews,
      },
      videos: videos.map(videoCard),
      pagination: {
        page,
        limit,
        hasMore: videos.length === limit,
      },
    });

  } catch (error) {
    console.error("Channel details error:");
    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};


module.exports={registerUser,loginUser,updateUser,deleteUser,aboutme,getMyUploadedVideos,getChannelDetails};