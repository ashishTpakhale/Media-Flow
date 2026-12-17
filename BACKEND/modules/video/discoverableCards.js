const prisma = require("../../lib/prisma");
const { discoverableVideos } = require("./videoAccess");
const { videoCard, videoFields } = require("./videoPresentation");

async function discoverableCards(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  // Accept legacy cached objects, but use only their IDs. PostgreSQL decides access and payload.
  const ids = candidates.map((item) => typeof item === "string" ? item : item?.id)
    .filter((id) => typeof id === "string");
  if (!ids.length) return [];
  const rows = await prisma.video.findMany({
    where: { id: { in: ids }, ...discoverableVideos() },
    select: videoFields,
  });
  const current = new Map(rows.map((row) => [row.id, videoCard(row)]));
  return ids.map((id) => current.get(id)).filter(Boolean);
}

module.exports = { discoverableCards };
