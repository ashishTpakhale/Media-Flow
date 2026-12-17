const assert = require("node:assert/strict");
const { test } = require("node:test");
const jwt = require("jsonwebtoken");
const { createAuthMiddleware } = require("../../middleware/authMiddleware");

async function authenticate(authorization, exists = true) {
  const authMiddleware = createAuthMiddleware(async () => exists);
  const req = { headers: { authorization } };
  let status;
  let nextCalls = 0;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json() {},
  };

  await authMiddleware(req, res, () => { nextCalls++; });
  return { status, nextCalls, user: req.user };
}

test("rejects missing or incorrectly formatted authorization", async () => {
  for (const header of [undefined, "Basic example", "Bearer "]) {
    assert.deepEqual(await authenticate(header), { status: 401, nextCalls: 0, user: undefined });
  }
});

test("rejects malformed tokens", async () => {
  assert.deepEqual(await authenticate("Bearer malformed"), {
    status: 401, nextCalls: 0, user: undefined,
  });
});

test("rejects expired tokens", async () => {
  const token = jwt.sign({ id: "test-user" }, process.env.JWT_SECRET, { expiresIn: -1 });
  assert.deepEqual(await authenticate(`Bearer ${token}`), {
    status: 401, nextCalls: 0, user: undefined,
  });
});

test("sets the user and continues once for a valid token", async () => {
  const token = jwt.sign({ id: "test-user" }, process.env.JWT_SECRET, { expiresIn: "1m" });
  assert.deepEqual(await authenticate(`Bearer ${token}`), {
    status: undefined, nextCalls: 1, user: { id: "test-user" },
  });
});

test("rejects an otherwise valid token for a deleted account", async () => {
  const token = jwt.sign({ id: "test-user" }, process.env.JWT_SECRET, { expiresIn: "1m" });
  assert.deepEqual(await authenticate("Bearer " + token, false), { status: 401, nextCalls: 0, user: undefined });
});
