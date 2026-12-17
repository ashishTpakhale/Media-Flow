BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX "user_search_vector_gin_idx" ON "User" USING GIN ("searchVector");
CREATE INDEX "video_search_vector_gin_idx" ON "Video" USING GIN ("searchVector");

CREATE INDEX "user_username_trgm_idx" ON "User" USING GIST ("username" gist_trgm_ops);
CREATE INDEX "user_display_name_trgm_idx" ON "User" USING GIST ("displayName" gist_trgm_ops);
CREATE INDEX "video_title_trgm_idx" ON "Video" USING GIST ("title" gist_trgm_ops);

COMMIT;
