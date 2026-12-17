-- Preserve one qualifying view per account/video even when watch history is cleared.
CREATE TABLE "QualifiedView" (
    "userId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    CONSTRAINT "QualifiedView_pkey" PRIMARY KEY ("userId", "videoId"),
    CONSTRAINT "QualifiedView_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "QualifiedView_videoId_fkey" FOREIGN KEY ("videoId") REFERENCES "Video"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "QualifiedView_videoId_idx" ON "QualifiedView"("videoId");

-- Backfill known qualified histories without changing historical aggregate counts.
INSERT INTO "QualifiedView" ("userId", "videoId")
SELECT h."userId", h."videoId"
FROM "WatchHistory" h JOIN "Video" v ON v.id = h."videoId"
WHERE h."watchDuration" >= 20
   OR (v.duration > 0 AND h."watchDuration" >= v.duration * 0.3)
ON CONFLICT DO NOTHING;
