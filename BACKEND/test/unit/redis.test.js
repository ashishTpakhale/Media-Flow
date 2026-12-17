const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const { getRedisConnection, reportRedisError } = require("../../config/redis");

test("all Redis clients use the same URL, ACL credentials and database", () => {
  const env = {
    REDIS_URL: "redis://fixture:sample%40password@[::1]:6380/2",
    REDIS_HOST: "unused.example.invalid",
    REDIS_PORT: "6379",
  };
  for (const role of ["worker", "queue", "subscriber", "publisher", "cache"]) {
    const { host, port, username, password, db, tls } = getRedisConnection(role, env);
    assert.deepEqual({ host, port, username, password, db, tls }, {
      host: "::1", port: 6380, username: "fixture", password: "sample@password", db: 2, tls: undefined,
    });
  }
});

test("host mode uses the configured credentials and defaults to the local Redis endpoint", () => {
  assert.equal(getRedisConnection("cache", {}).host, "127.0.0.1");
  const { host, port, username, password, db, tls } = getRedisConnection("queue", {
    REDIS_HOST: "redis.internal",
    REDIS_PORT: "6381",
    REDIS_USERNAME: "fixture",
    REDIS_PASSWORD: "fixture-value",
    REDIS_DB: "1",
  });
  assert.deepEqual({ host, port, username, password, db, tls }, {
    host: "redis.internal", port: 6381, username: "fixture", password: "fixture-value", db: 1, tls: undefined,
  });
});

test("TLS verifies the peer and uses the endpoint hostname for SNI", () => {
  const urlOptions = getRedisConnection("worker", {
    REDIS_URL: "rediss://redis.example.invalid",
    REDIS_TLS: "false",
  });
  assert.deepEqual(urlOptions.tls, {
    rejectUnauthorized: true,
    servername: "redis.example.invalid",
  });
  const hostOptions = getRedisConnection("cache", { REDIS_HOST: "127.0.0.1", REDIS_TLS: "true" });
  assert.deepEqual(hostOptions.tls, { rejectUnauthorized: true });
});

test("loads a configured CA only for TLS and reports file errors without details", (t) => {
  t.mock.method(fs, "readFileSync", (path) => {
    if (path !== "fixture-ca.pem") throw new Error("sensitive path");
    return Buffer.from("fixture CA");
  });
  assert.deepEqual(getRedisConnection("worker", {
    REDIS_URL: "rediss://redis.example.invalid",
    REDIS_CA_FILE: "fixture-ca.pem",
  }).tls.ca, Buffer.from("fixture CA"));
  assert.throws(() => getRedisConnection("queue", {
    REDIS_URL: "rediss://redis.example.invalid",
    REDIS_CA_FILE: "private-path",
  }), { message: "Could not read REDIS_CA_FILE" });
  assert.throws(() => getRedisConnection("queue", {
    REDIS_CA_FILE: "fixture-ca.pem",
  }), /requires Redis TLS/);
});

test("rejects invalid or conflicting Redis settings without including the supplied value", () => {
  for (const env of [
    { REDIS_URL: "https://fixture:secret@redis.example.invalid" },
    { REDIS_URL: "redis://fixture:secret@redis.example.invalid/invalid" },
    { REDIS_URL: "redis://fixture:%z@redis.example.invalid" },
    { REDIS_URL: "redis://fixture:secret@redis.example.invalid", REDIS_TLS: "true" },
    { REDIS_HOST: "redis://fixture:secret@redis.example.invalid" },
    { REDIS_PORT: "6379oops" },
    { REDIS_PORT: "0" },
    { REDIS_DB: "-1" },
  ]) {
    assert.throws(() => getRedisConnection("queue", env), (error) => {
      assert.match(error.message, /REDIS_/);
      assert.doesNotMatch(error.message, /secret|redis\.example\.invalid/);
      return true;
    });
  }
});

test("long-lived Redis clients reconnect while cache and publication calls fail promptly", () => {
  assert.equal(getRedisConnection("worker", {}).maxRetriesPerRequest, null);
  assert.equal(getRedisConnection("subscriber", {}).maxRetriesPerRequest, null);
  assert.equal(getRedisConnection("queue", {}).maxRetriesPerRequest, 1);
  assert.equal(getRedisConnection("publisher", {}).enableOfflineQueue, false);
  assert.equal(getRedisConnection("cache", {}).enableOfflineQueue, false);
});

test("Redis diagnostics emit a known error code without printing the message or command", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  reportRedisError("publisher", { code: "ECONNREFUSED", message: "fixture secret" });
  reportRedisError("cache", {
    code: "sensitive-value",
    command: { name: "auth", args: ["fixture secret"] },
  });
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ["[redis:publisher] ECONNREFUSED"],
    ["[redis:cache] operation failed"],
  ]);
});
