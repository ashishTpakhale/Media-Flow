-- Run with psql on the target schema before applying pending migrations.
BEGIN READ ONLY;

DO $preflight$
DECLARE
    blockers TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF to_regclass('"Video"') IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_enum
        WHERE enumtypid = to_regtype('"VideoStatus"') AND enumlabel = 'FAILED'
    ) THEN
        IF EXISTS (SELECT 1 FROM "Video" WHERE status = 'FAILED') THEN
            blockers := array_append(blockers,
                'Legacy FAILED videos require an explicit status mapping before the January enum migration.');
        END IF;
    END IF;

    IF to_regclass('"WatchHistory"') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = to_regclass('"WatchHistory_userId_videoId_key"')
          AND indisunique AND indisvalid
    ) THEN
        IF EXISTS (
            SELECT 1 FROM "WatchHistory"
            GROUP BY "userId", "videoId" HAVING count(*) > 1
        ) THEN
            blockers := array_append(blockers,
                'Duplicate watch-history pairs require reconciliation before the January unique-index migration.');
        END IF;
    END IF;

    IF to_regclass('_prisma_migrations') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1 FROM "_prisma_migrations"
            WHERE finished_at IS NULL AND rolled_back_at IS NULL
        ) THEN
            blockers := array_append(blockers,
                'An incomplete Prisma migration requires review and recovery before deployment.');
        END IF;

        IF EXISTS (
            SELECT 1 FROM "_prisma_migrations"
            WHERE migration_name = '20260315000000_populate_and_index_search_vectors'
              AND finished_at IS NOT NULL AND rolled_back_at IS NULL
        ) AND NOT EXISTS (
            SELECT 1 FROM "_prisma_migrations"
            WHERE migration_name = '20261012101809_sync_schema'
              AND finished_at IS NOT NULL AND rolled_back_at IS NULL
        ) AND (
            to_regclass('user_search_vector_gin_idx') IS NULL OR
            to_regclass('video_search_vector_gin_idx') IS NULL
        ) THEN
            blockers := array_append(blockers,
                'The October migration expects both original search indexes. Restore the missing index definitions before rerunning it.');
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        IF to_regprocedure('similarity(text,text)') IS NULL THEN
            blockers := array_append(blockers,
                'pg_trgm is installed but is not visible on the migration role search path.');
        END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm') THEN
        blockers := array_append(blockers,
            'pg_trgm is unavailable on this PostgreSQL server. Provision it before deploying the search migration.');
    ELSIF NOT has_database_privilege(current_database(), 'CREATE') THEN
        blockers := array_append(blockers,
            'The migration role cannot install pg_trgm. Ask the database administrator to provision it.');
    END IF;

    IF cardinality(blockers) > 0 THEN
        RAISE EXCEPTION USING
            MESSAGE = 'Migration preflight blocked',
            DETAIL = array_to_string(blockers, E'\n');
    END IF;
END;
$preflight$;

COMMIT;
