require("dotenv").config();
const prisma = require("./lib/prisma");

// Historical totals can include qualified views whose watch history was erased before
// durable qualification tracking. Report discrepancies without rewriting those totals.
async function reportViewCounts() {
  const [videos, qualified] = await Promise.all([
    prisma.video.findMany({ select: { id: true, views: true } }),
    prisma.qualifiedView.groupBy({ by: ["videoId"], _count: { _all: true } }),
  ]);
  const counts = new Map(qualified.map(row => [row.videoId, row._count._all]));
  const discrepancies = videos.filter(video => video.views !== (counts.get(video.id) || 0)).length;
  console.log({ videos: videos.length, discrepancies });
}

reportViewCounts().catch(() => {
  console.error("View count inspection failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
