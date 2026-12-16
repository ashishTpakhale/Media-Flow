BEGIN;
SET LOCAL lock_timeout = '5s';

-- A direct upload records the full file as one logical chunk.
ALTER TABLE "UploadSession" ALTER COLUMN "chunkSize" TYPE BIGINT;

COMMIT;
