BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TYPE "JobType" ADD VALUE 'VIDEO_CLEANUP';

ALTER TABLE "Video"
    ADD COLUMN "processingGeneration" INTEGER NOT NULL DEFAULT 0,
    ADD CONSTRAINT "Video_processingGeneration_check" CHECK ("processingGeneration" >= 0);

ALTER TABLE "ProcessingJob"
    ADD COLUMN "generation" INTEGER,
    ADD COLUMN "dispatchedAt" TIMESTAMP(3),
    ADD COLUMN "leaseToken" TEXT,
    ADD COLUMN "leaseExpiresAt" TIMESTAMP(3),
    ADD CONSTRAINT "ProcessingJob_generation_check" CHECK ("generation" > 0),
    ADD CONSTRAINT "ProcessingJob_lease_check" CHECK (("leaseToken" IS NULL) = ("leaseExpiresAt" IS NULL));

-- Unscoped legacy rows keep NULL. New generations have stable job identities.
CREATE UNIQUE INDEX "ProcessingJob_videoId_jobType_generation_key"
    ON "ProcessingJob" ("videoId", "jobType", "generation");
CREATE INDEX "ProcessingJob_dispatch_idx" ON "ProcessingJob" ("jobType", "status", "dispatchedAt");
CREATE INDEX "ProcessingJob_lease_expiry_idx" ON "ProcessingJob" ("status", "leaseExpiresAt");

COMMIT;
