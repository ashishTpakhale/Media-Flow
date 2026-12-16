const assert = require("node:assert/strict");
const { test } = require("node:test");
const jwt = require("jsonwebtoken");
const { authMiddleware } = require("../../middleware/authMiddleware");

function authenticate(authorization) {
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

  authMiddleware(req, res, () => { nextCalls++; });
  return { status, nextCalls, user: req.user };
}

test("rejects missing or incorrectly formatted authorization", () => {
  for (const header of [undefined, "Basic example", "Bearer "]) {
    assert.deepEqual(authenticate(header), { status: 401, nextCalls: 0, user: undefined });
  }
});

test("rejects malformed tokens", () => {
  assert.deepEqual(authenticate("Bearer malformed"), {
    status: 401, nextCalls: 0, user: undefined,
  });
});

test("rejects expired tokens", () => {
  const token = jwt.sign({ id: "test-user" }, process.env.JWT_SECRET, { expiresIn: -1 });
  assert.deepEqual(authenticate(`Bearer ${token}`), {
    status: 401, nextCalls: 0, user: undefined,
  });
});

test("sets the user and continues once for a valid token", () => {
  const token = jwt.sign({ id: "test-user" }, process.env.JWT_SECRET, { expiresIn: "1m" });
  assert.deepEqual(authenticate(`Bearer ${token}`), {
    status: undefined, nextCalls: 1, user: { id: "test-user" },
  });
});
