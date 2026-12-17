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
