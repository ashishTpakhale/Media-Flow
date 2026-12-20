import { test } from "node:test"
import assert from "node:assert/strict"
import { tokenClaims, validToken, returnPath } from "../src/lib/session.js"
import { processingSnapshot, nextPollDelay } from "../src/page/videoUpload/processingStatus.js"

test("session expiry and protected return routes handle malformed tokens and unsafe targets", () => {
  const claims = { id: "owner", exp: 100 }
  const token = "header." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature"
  assert.deepEqual(tokenClaims(token), claims)
  assert.equal(validToken(token, 99000), token)
  assert.equal(validToken(token, 100000), null)
  assert.equal(validToken("invalid"), null)
  assert.equal(returnPath("/upload?resume=1"), "/upload?resume=1")
  for (const path of ["https://example.invalid", "//example.invalid", "/\\example.invalid", "/signin", null]) {
    assert.equal(returnPath(path), "/")
  }
})

test("authoritative processing snapshots distinguish upload, queue, retry, ready and cancellation", () => {
  assert.equal(processingSnapshot({ status: "UPLOADING", uploadProgress: 100 }).progress, 99)
  assert.deepEqual(processingSnapshot({ status: "PROCESSING", processingStage: "TRANSCODE" }),
    { phase: "processing", progress: 40, active: true, message: "Transcoding to HLS..." })
  assert.equal(processingSnapshot({ status: "PROCESSING", processingStage: "RETRYING" }).active, true)
  assert.equal(processingSnapshot({ status: "PROCESSING_FAILED" }).phase, "failed")
  assert.equal(processingSnapshot({ status: "READY" }).progress, 100)
  assert.equal(processingSnapshot({ status: "CANCELLED" }).active, false)
  assert.equal(nextPollDelay(0), 3000)
  assert.equal(nextPollDelay(20), 15000)
})

test("search history recovers from corrupt storage and deduplicates legacy queries", async () => {
  const { getSearchHistory, addSearchToHistory, deleteSearchFromHistory, clearSearchHistory } =
    await import("../src/page/searches/searchHistory.js")
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  let stored = "invalid JSON"
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => stored,
      setItem: (_key, value) => { stored = value },
      removeItem: () => { stored = null },
    },
  })
  try {
    assert.deepEqual(getSearchHistory(), [])
    stored = JSON.stringify({ query: "wrong shape" })
    assert.deepEqual(getSearchHistory(), [])
    stored = JSON.stringify([null, { query: 7 }, { query: "Video" }, { query: "  " }])
    assert.deepEqual(getSearchHistory(), [{ query: "Video" }])
    assert.deepEqual(addSearchToHistory("  VIDEO  ").map(item => item.query), ["VIDEO"])
    assert.deepEqual(addSearchToHistory("   ").map(item => item.query), ["VIDEO"])
    assert.deepEqual(deleteSearchFromHistory("VIDEO"), [])
    addSearchToHistory("Channel")
    assert.deepEqual(clearSearchHistory(), [])
    assert.deepEqual(getSearchHistory(), [])
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original)
    else delete globalThis.localStorage
  }
})
