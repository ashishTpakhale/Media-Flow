const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFile, stat } = require("node:fs/promises");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const { uploadMetadata, withUploadFile, spoolUpload, MAX_UPLOAD_BYTES } = require("../../modules/video/uploadPolicy");

test("upload metadata chooses an allowed media type and rejects unsafe names and sizes", () => {
  const valid = { title: "Video", originalName: "My video.MP4", fileSize: String(MAX_UPLOAD_BYTES) };
  assert.equal(uploadMetadata(valid).mime, "video/mp4");
  assert.equal(uploadMetadata(valid).bytes, MAX_UPLOAD_BYTES);
  for (const originalName of ["../clip.mp4", "nested\\clip.mp4", "clip\u0000.mp4"]) {
    assert.throws(() => uploadMetadata({ ...valid, originalName }), { status: 400 });
  }
  assert.throws(() => uploadMetadata({ ...valid, mimeType: "video/webm" }), { status: 415 });
  assert.throws(() => uploadMetadata({ ...valid, fileSize: String(MAX_UPLOAD_BYTES + 1) }), { status: 413 });
});

test("upload spooling leaves the temp file bounded when a streamed body overruns", async () => {
  await withUploadFile(async (file) => {
    const body = Readable.from([Buffer.from("123"), Buffer.from("456")]);
    await assert.rejects(spoolUpload(body, file, 4), { status: 413 });
    assert.ok((await stat(file)).size <= 4);
  });
});

test("upload spooling hashes the exact stored bytes and rejects a short stream", async () => {
  const source = Buffer.from("media");
  await withUploadFile(async (file) => {
    const checksum = await spoolUpload(Readable.from([source]), file, source.length);
    assert.deepEqual(await readFile(file), source);
    assert.equal(checksum, createHash("sha256").update(source).digest("base64"));
  });
  await withUploadFile(async (file) => {
    await assert.rejects(spoolUpload(Readable.from([source]), file, source.length + 1), { status: 422 });
  });
});

test("media verification bounds concurrent temporary work and releases reservations", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const active = Array.from({ length: 4 }, () => withUploadFile(() => pending));
  try {
    await assert.rejects(withUploadFile(() => {}), { status: 503 });
  } finally {
    release();
    await Promise.all(active);
  }
  assert.equal(await withUploadFile(() => "available"), "available");
});

test("free-tier mode caps media resources and upload sizes without reducing standard limits", () => {
  const { mediaLimits } = require("../../config/runtime");
  assert.equal(mediaLimits({}).maxDuration, 14400);
  const limits = mediaLimits({ FREE_TIER_MODE: "true", WORKER_CONCURRENCY: "8", FFMPEG_THREADS: "16" });
  assert.deepEqual(limits, {
    concurrency: 1, threads: 1, maxDuration: 300,
    outputBytes: 256 * 1024 ** 2, encodeTimeout: 600000, jobTimeout: 900000,
  });
  assert.throws(() => mediaLimits({ FREE_TIER_MODE: "invalid" }), /FREE_TIER_MODE/);
  const previous = process.env.FREE_TIER_MODE;
  try {
    process.env.FREE_TIER_MODE = "true";
    const size = 100 * 1024 ** 2;
    const metadata = { title: "Demo", originalName: "video.mp4", fileSize: size };
    assert.equal(uploadMetadata(metadata).bytes, size);
    assert.throws(() => uploadMetadata({ ...metadata, fileSize: size + 1 }), { status: 413 });
  } finally {
    if (previous === undefined) delete process.env.FREE_TIER_MODE;
    else process.env.FREE_TIER_MODE = previous;
  }
});
