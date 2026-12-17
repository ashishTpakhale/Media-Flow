const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const target = process.env.MEDIAFLOW_TEST_POSTGRES_URL;
const skipped = target ? false : "Set MEDIAFLOW_TEST_POSTGRES_URL for a disposable loopback PostgreSQL instance";
const prismaDir = path.resolve(__dirname, "../../prisma");
const migrationsDir = path.join(prismaDir, "migrations");
const migrationNames = fs.readdirSync(migrationsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();

function dbUrl() {
  const url = new URL(target);
  assert.match(url.protocol, /^postgres(?:ql)?:$/);
  assert.ok(["127.0.0.1", "[::1]"].includes(url.hostname) && url.port, "Use an explicit loopback port");
  assert.ok(url.username && url.password && /^\/[a-zA-Z0-9_]+$/.test(url.pathname));
  assert.ok(!url.search && !url.hash, "Use a direct test database URL");
  return url;
}

function psql(url, args) {
  return spawnSync("psql", ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1", ...args], {
    encoding: "utf8", timeout: 15_000,
    env: {
      ...process.env,
      PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
      PGHOSTADDR: url.hostname.replace(/^\[|\]$/g, ""),
      PGPORT: url.port,
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: url.pathname.slice(1),
      PGCONNECT_TIMEOUT: "5",
    },
  });
}

function sql(url, statement) {
  const result = psql(url, ["-c", statement]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().replaceAll("\r\n", "\n");
}

function preflight(url, expectedError) {
  const result = psql(url, ["-f", path.join(prismaDir, "preflight.sql")]);
  assert.ifError(result.error);
  if (expectedError) {
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, expectedError);
    return result.stderr;
  }
  assert.equal(result.status, 0, result.stderr);
}

function createDatabase(t) {
  const admin = dbUrl();
  const name = "mf_migration_" + randomUUID().replaceAll("-", "");
  sql(admin, `CREATE DATABASE "${name}" WITH TEMPLATE template0`);
  t.after(() => sql(admin, `DROP DATABASE "${name}" WITH (FORCE)`));
  const url = new URL(admin);
  url.pathname = "/" + name;
  return url;
}

function deploy(t, url, through) {
  const tempParent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tempParent, "mediaflow-migrations-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), tempParent);
    fs.rmSync(dir, { recursive: true });
  });
  const selected = through ? migrationNames.slice(0, migrationNames.indexOf(through) + 1) : migrationNames;
  assert.ok(selected.length);
  const schema = path.join(dir, "schema.prisma");
  const targetMigrations = path.join(dir, "migrations");
  fs.copyFileSync(path.join(prismaDir, "schema.prisma"), schema);
  fs.mkdirSync(targetMigrations);
  fs.copyFileSync(path.join(migrationsDir, "migration_lock.toml"), path.join(targetMigrations, "migration_lock.toml"));
  for (const name of selected) {
    fs.mkdirSync(path.join(targetMigrations, name));
    fs.copyFileSync(path.join(migrationsDir, name, "migration.sql"), path.join(targetMigrations, name, "migration.sql"));
  }
  const result = spawnSync(process.execPath, [require.resolve("prisma"), "migrate", "deploy", "--schema", schema], {
    cwd: dir, encoding: "utf8", timeout: 45_000,
    env: { ...process.env, DATABASE_URL: url.href, CHECKPOINT_DISABLE: "1" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function verifyHistory(url) {
  const history = sql(url, `
    SELECT migration_name || ' ' || checksum FROM "_prisma_migrations"
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name
  `);
  assert.equal(history, migrationNames.map((name) => {
    const bytes = fs.readFileSync(path.join(migrationsDir, name, "migration.sql"));
    return name + " " + createHash("sha256").update(bytes).digest("hex");
  }).join("\n"), "Prisma migration records must match the checked-in SQL");
}

test("fresh database replays immutable migration history", { skip: skipped }, (t) => {
  const url = createDatabase(t);
  preflight(url);
  deploy(t, url);
  preflight(url);
  verifyHistory(url);
});

test("legacy upgrade detects blockers and preserves representative application data", { skip: skipped }, (t) => {
  const url = createDatabase(t);
  deploy(t, url, "20260115174320_add_upload_progress");
  sql(url, `
    INSERT INTO "User" (id, email, username, "passwordHash", "updatedAt") VALUES
      ('owner', 'owner@example.invalid', 'owner', 'fixture', now()),
      ('viewer', 'viewer@example.invalid', 'viewer', 'fixture', now());
    INSERT INTO "Video" (id, title, "fileSize", status, "userId", "updatedAt")
      VALUES ('video', 'Legacy media', 2147483647, 'FAILED', 'owner', now());
    INSERT INTO "UploadSession" (id, "videoId", "totalChunks", "chunkSize", "totalSize", "updatedAt")
      VALUES ('session', 'video', 1, 2147483647, 2147483647, now());
    INSERT INTO "Comment" (id, content, "userId", "videoId", "updatedAt")
      VALUES ('comment', 'Fixture comment', 'viewer', 'video', now());
    INSERT INTO "Like" (id, "userId", "videoId") VALUES ('like', 'viewer', 'video');
    INSERT INTO "Subscription" (id, "subscriberId", "channelId") VALUES ('sub', 'viewer', 'owner');
    INSERT INTO "WatchHistory" (id, "userId", "videoId", "watchDuration", completed) VALUES
      ('history-kept', 'viewer', 'video', 25, true), ('history-duplicate', 'viewer', 'video', 10, false);
    INSERT INTO "ProcessingJob" (id, "videoId", "jobType", "updatedAt") VALUES
      ('legacy-job-1', 'video', 'VIDEO_TRANSCODE', now()), ('legacy-job-2', 'video', 'VIDEO_TRANSCODE', now());
  `);
  const blockers = preflight(url, /Legacy FAILED videos/);
  assert.match(blockers, /Duplicate watch-history pairs/);
  assert.equal(sql(url, `SELECT status::text FROM "Video" WHERE id = 'video'`), "FAILED");
  assert.equal(sql(url, `SELECT count(*) FROM "WatchHistory"`), "2");

  // Resolve this fixture's known processing failure and redundant watch row explicitly.
  sql(url, `ALTER TYPE "VideoStatus" ADD VALUE 'PROCESSING_FAILED'`);
  sql(url, `
    UPDATE "Video" SET status = 'PROCESSING_FAILED' WHERE id = 'video';
    DELETE FROM "WatchHistory" WHERE id = 'history-duplicate';
  `);
  preflight(url);
  deploy(t, url);
  verifyHistory(url);
  assert.equal(sql(url, `SELECT status || ':' || "fileSize" FROM "Video" WHERE id = 'video'`), "PROCESSING_FAILED:2147483647");
  assert.equal(sql(url, `SELECT count(*) FROM "User"`), "2");
  assert.equal(sql(url, `SELECT content FROM "Comment" WHERE id = 'comment'`), "Fixture comment");
  assert.equal(sql(url, `SELECT "videoId" FROM "Like" WHERE id = 'like'`), "video");
  assert.equal(sql(url, `SELECT "channelId" FROM "Subscription" WHERE id = 'sub'`), "owner");
  assert.equal(sql(url, `SELECT "watchDuration" FROM "WatchHistory" WHERE id = 'history-kept' AND completed`), "25");
  assert.equal(sql(url, `SELECT "chunkSize" FROM "UploadSession" WHERE id = 'session'`), "2147483647");
  assert.equal(sql(url, `SELECT count(*) FROM "ProcessingJob" WHERE "videoId" = 'video'`), "2");
  assert.equal(sql(url, `SELECT count(*) FROM "ProcessingJob" WHERE "videoId" = 'video' AND generation IS NULL`), "2");
});

test("preflight detects missing indexes before the historical October migration", { skip: skipped }, (t) => {
  const url = createDatabase(t);
  deploy(t, url, "20260315000000_populate_and_index_search_vectors");
  preflight(url);
  sql(url, "DROP INDEX user_search_vector_gin_idx");
  preflight(url, /October migration expects both original search indexes/);
  sql(url, `CREATE INDEX user_search_vector_gin_idx ON "User" USING GIN ("searchVector")`);
  preflight(url);
  deploy(t, url);
  verifyHistory(url);
});

test("upgrading the released schema restores searchable vectors and trigram indexes", { skip: skipped }, (t) => {
  const url = createDatabase(t);
  deploy(t, url, "20261012101809_sync_schema");
  sql(url, `
    INSERT INTO "User" (id, email, username, bio, "passwordHash", "updatedAt")
      VALUES ('owner', 'owner@example.invalid', 'cinematography', 'Optical diopters', 'fixture', now());
    INSERT INTO "Video" (id, title, status, visibility, "userId", "updatedAt")
      VALUES ('video', 'Cinematography guide', 'READY', 'PUBLIC', 'owner', now());
  `);
  assert.equal(sql(url, "SELECT to_regclass('video_search_vector_gin_idx') IS NULL"), "t");

  preflight(url);
  deploy(t, url);
  verifyHistory(url);
  assert.equal(sql(url, `
    SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND (
      (indexname IN ('video_search_vector_gin_idx', 'user_search_vector_gin_idx')
        AND indexdef LIKE '%USING gin ("searchVector")%')
      OR (indexname IN ('video_title_trgm_idx', 'user_username_trgm_idx', 'user_display_name_trgm_idx')
        AND indexdef LIKE '%USING gist%gist_trgm_ops%')
    )
  `), "5");
  assert.equal(sql(url, `SELECT id FROM "User" WHERE "searchVector" @@ plainto_tsquery('english', 'diopter')`), "owner");
  sql(url, `UPDATE "Video" SET title = 'Anamorphic cinematography' WHERE id = 'video'`);
  assert.equal(sql(url, `SELECT id FROM "Video" WHERE "searchVector" @@ plainto_tsquery('english', 'anamorphic')`), "video");
  assert.equal(sql(url, `
    SELECT id FROM "User" WHERE similarity(username, 'cinematograpy') > 0.3
    ORDER BY username <-> 'cinematograpy' LIMIT 1
  `), "owner");
  assert.match(sql(url, `
    SET enable_seqscan = off;
    EXPLAIN (COSTS OFF) SELECT id FROM "Video"
    WHERE similarity(title, 'anamorpic') > 0.3 AND status = 'READY' AND visibility = 'PUBLIC'
    ORDER BY title <-> 'anamorpic' LIMIT 2000
  `), /video_title_trgm_idx/);
});

test("upload initialization persists a 5 GiB session and keeps chunk responses numeric", { skip: skipped }, async (t) => {
  const db = createDatabase(t);
  deploy(t, db);
  sql(db, `
    INSERT INTO "User" (id, email, username, "passwordHash", "updatedAt")
      VALUES ('owner', 'owner@example.invalid', 'owner', 'fixture', now());
    INSERT INTO "Video" (id, title, "userId", "updatedAt")
      VALUES ('chunked', 'Multipart fixture', 'owner', now());
  `);
  const settings = {
    DATABASE_URL: db.href,
    S3_ENDPOINT: "http://127.0.0.1:1",
    S3_REGION: "us-east-1",
    S3_ACCESS_KEY: "test-only",
    S3_SECRET_KEY: "test-only",
    S3_RAW_BUCKET: "raw-videos",
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const { createUpload } = require("../../modules/video/controllers/upload");
  const { initChunkSession } = require("../../modules/video/controllers/chunkUpload.controller");
  async function request(controller, body) {
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.data = JSON.parse(JSON.stringify(value)); },
    };
    await controller({ user: { id: "owner" }, body }, response);
    return response;
  }

  const maxBytes = String(5 * 1024 ** 3);
  const upload = await request(createUpload, {
    title: "Large file fixture", originalName: "fixture.mp4", mimeType: "video/mp4", fileSize: maxBytes,
  });
  assert.equal(upload.statusCode, 200, "Single-file upload initialization should accept 5 GiB");
  assert.match(upload.data.uploadUrl, /^http:\/\/127\.0\.0\.1:1\//);
  assert.equal(sql(db, `
    SELECT "chunkSize" || ':' || "totalSize" FROM "UploadSession" s
    JOIN "Video" v ON v.id = s."videoId" WHERE v.title = 'Large file fixture'
  `), maxBytes + ":" + maxBytes);
  const oversized = await request(createUpload, {
    title: "Oversized file fixture", originalName: "fixture.mp4",
    mimeType: "video/mp4", fileSize: String(Number(maxBytes) + 1),
  });
  assert.equal(oversized.statusCode, 413);

  const chunkSession = await request(initChunkSession, {
    videoId: "chunked", totalChunks: 2, chunkSize: 5 * 1024 ** 2, totalSize: 10 * 1024 ** 2,
  });
  assert.equal(chunkSession.statusCode, 200);
  assert.equal(chunkSession.data.chunkSize, 5 * 1024 ** 2);
  const oversizedPart = await request(initChunkSession, {
    videoId: "chunked", totalChunks: 2, chunkSize: 2147483648, totalSize: 4294967296,
  });
  assert.equal(oversizedPart.statusCode, 400);
});

test("processing generations are unique and cleanup work survives video deletion", { skip: skipped }, (t) => {
  const url = createDatabase(t);
  deploy(t, url);
  sql(url, `
    INSERT INTO "User" (id, email, username, "passwordHash", "updatedAt")
      VALUES ('owner', 'owner@example.invalid', 'owner', 'fixture', now());
    INSERT INTO "Video" (id, title, "userId", "updatedAt") VALUES ('video', 'Fixture video', 'owner', now());
  `);
  assert.equal(sql(url, `SELECT "processingGeneration" FROM "Video" WHERE id = 'video'`), "0");
  sql(url, `
    UPDATE "Video" SET "processingGeneration" = 1 WHERE id = 'video';
    INSERT INTO "ProcessingJob" (id, "videoId", "jobType", generation, "updatedAt")
      VALUES ('first', 'video', 'VIDEO_TRANSCODE', 1, now());
  `);
  const duplicate = psql(url, ["-c", `
    INSERT INTO "ProcessingJob" (id, "videoId", "jobType", generation, "updatedAt")
      VALUES ('duplicate', 'video', 'VIDEO_TRANSCODE', 1, now());
  `]);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /ProcessingJob_videoId_jobType_generation_key/);
  const reserved = psql(url, ["-c", `UPDATE "ProcessingJob" SET generation = 0 WHERE id = 'first'`]);
  assert.equal(reserved.status, 1);
  assert.match(reserved.stderr, /ProcessingJob_generation_check/);

  sql(url, `
    UPDATE "ProcessingJob" SET "dispatchedAt" = now(), "leaseToken" = 'fixture-lease',
      "leaseExpiresAt" = now() + interval '1 minute' WHERE id = 'first';
    UPDATE "Video" SET "processingGeneration" = 2 WHERE id = 'video';
    INSERT INTO "ProcessingJob" (id, "videoId", "jobType", generation, metadata, "updatedAt")
      VALUES ('retry', 'video', 'VIDEO_TRANSCODE', 2, NULL, now()),
             ('cleanup', 'video', 'VIDEO_CLEANUP', 2, '{"rawKey":"fixture-key"}', now());
    DELETE FROM "Video" WHERE id = 'video';
  `);
  assert.equal(sql(url, `SELECT count(*) FROM "ProcessingJob" WHERE "videoId" = 'video'`), "3");
  assert.equal(sql(url, `
    SELECT metadata->>'rawKey' FROM "ProcessingJob" WHERE id = 'cleanup' AND "dispatchedAt" IS NULL
  `), "fixture-key");
  assert.equal(sql(url, `
    SELECT "leaseToken" FROM "ProcessingJob" WHERE id = 'first' AND "leaseExpiresAt" > now()
  `), "fixture-lease");
});

test("qualification migration preserves historical counters and backfills qualifying histories", { skip: skipped }, t => {
  const url = createDatabase(t);
  deploy(t, url, "20261216092000_add_processing_lifecycle");
  sql(url, `
    INSERT INTO "User" (id, email, username, "passwordHash", "updatedAt") VALUES
      ('owner', 'owner@example.invalid', 'owner', 'fixture', now()),
      ('viewer', 'viewer@example.invalid', 'viewer', 'fixture', now()),
      ('short', 'short@example.invalid', 'short', 'fixture', now());
    INSERT INTO "Video" (id, title, status, duration, views, "userId", "updatedAt")
      VALUES ('video', 'Historical', 'READY', 100, 5, 'owner', now());
    INSERT INTO "WatchHistory" (id, "userId", "videoId", "watchDuration", completed) VALUES
      ('qualified', 'viewer', 'video', 25, false), ('not-qualified', 'short', 'video', 5, false);
  `);
  deploy(t, url);
  verifyHistory(url);
  assert.equal(sql(url, 'SELECT "userId" FROM "QualifiedView"'), "viewer");
  assert.equal(sql(url, 'SELECT views FROM "Video"'), "5");
  sql(url, 'DELETE FROM "WatchHistory"');
  assert.equal(sql(url, 'SELECT count(*) FROM "QualifiedView"'), "1");
  sql(url, 'DELETE FROM "Video"');
  assert.equal(sql(url, 'SELECT count(*) FROM "QualifiedView"'), "0");
});
