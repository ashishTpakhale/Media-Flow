const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Socket } = require("node:net");
const { validateSafeUrl, isPrivateIp } = require("../../lib/ssrfValidator");
const queryParser = require("../../queryParser");
const { getPublicStorageUrl } = require("../../config/storageUrl");

test("classifies loopback addresses as private", () => {
  assert.equal(isPrivateIp("127.0.0.1"), true);
});

test("classifies IPv4 link-local addresses as private", () => {
  assert.equal(isPrivateIp("169.254.169.254"), true);
});

test("classifies RFC 1918 addresses as private", () => {
  for (const address of ["10.0.0.1", "192.168.1.1", "172.20.0.1"]) {
    assert.equal(isPrivateIp(address), true);
  }
});

test("does not mark public IPv4 addresses as private", () => {
  for (const address of ["8.8.8.8", "1.1.1.1"]) {
    assert.equal(isPrivateIp(address), false);
  }
});

test("rejects unsupported thumbnail URL schemes", async () => {
  for (const url of ["file:///example.jpg", "gopher://example.invalid/image"]) {
    await assert.rejects(validateSafeUrl(url), /Unsupported protocol/);
  }
});

test("rejects localhost thumbnail URLs", async () => {
  await assert.rejects(validateSafeUrl("http://localhost:8000/test.jpg"), /local domains/);
});

test("handles empty and punctuation-only search queries", () => {
  for (const query of ["", "??? !!! @@@"]) {
    const parsed = queryParser.parse(query);
    assert.equal(parsed.normalizedQuery, "");
    assert.deepEqual(parsed.tokens, []);
    assert.deepEqual(parsed.significantTokens, []);
  }
});

test("normalizes search terms with punctuation and operators", () => {
  const parsed = queryParser.parse("node.js & react (tutorial) | 2026");
  assert.deepEqual(parsed.tokens, ["node", "js", "react", "tutorial", "2026"]);
});

test("formats object keys against the configured storage endpoint", () => {
  assert.equal(
    getPublicStorageUrl("processed-videos", "thumbnails/example.jpg"),
    "http://127.0.0.1:1/processed-videos/thumbnails/example.jpg",
  );
});

test("preserves absolute storage URLs", () => {
  const url = "https://storage.example.invalid/image.jpg";
  assert.equal(getPublicStorageUrl("processed-videos", url), url);
});

test("loads the profile upload middleware and its S3 client", () => {
  const upload = require("../../middleware/upload");
  const { s3 } = require("../../config/s3");
  assert.equal(typeof upload.fields, "function");
  assert.equal(typeof s3.send, "function");
});

test("runs without application service configuration or outbound sockets", () => {
  assert.equal(process.env.DATABASE_URL, undefined);
  assert.equal(process.env.REDIS_URL, undefined);
  assert.equal(process.env.AWS_PROFILE, undefined);
  const socket = new Socket();
  assert.throws(() => socket.connect(1, "127.0.0.1"), /Socket connections are disabled/);
});

test("public storage URLs normalize trailing endpoint slashes", () => {
  const previous = process.env.S3_ENDPOINT;
  try {
    process.env.S3_ENDPOINT = "http://127.0.0.1:1/";
    assert.equal(getPublicStorageUrl("user-media", "avatars/example.png"),
      "http://127.0.0.1:1/user-media/avatars/example.png");
  } finally {
    process.env.S3_ENDPOINT = previous;
  }
});
