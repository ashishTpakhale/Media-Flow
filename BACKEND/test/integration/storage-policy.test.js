const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const {
  S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const endpoint = process.env.MEDIAFLOW_TEST_S3_ENDPOINT;

test("local bucket policies protect video objects and preserve signed access", {
  skip: endpoint ? false : "Set MEDIAFLOW_TEST_S3_ENDPOINT for a disposable loopback MinIO instance",
  timeout: 20_000,
}, async () => {
  const url = new URL(endpoint);
  assert.match(url.protocol, /^https?:$/);
  assert.ok(["127.0.0.1", "[::1]"].includes(url.hostname), "Use a literal loopback endpoint");
  assert.equal(url.username + url.password, "");
  const accessKeyId = process.env.MEDIAFLOW_TEST_S3_ACCESS_KEY;
  const secretAccessKey = process.env.MEDIAFLOW_TEST_S3_SECRET_KEY;
  assert.ok(accessKeyId && secretAccessKey, "Supply disposable test credentials explicitly");

  const client = new S3Client({
    endpoint: url.origin,
    region: "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    maxAttempts: 1,
  });
  const key = `policy-verification/${randomUUID()}.txt`;
  const body = "disposable storage policy fixture";
  const policies = [
    { bucket: process.env.S3_RAW_BUCKET || "raw-videos", anonymousStatus: 403 },
    { bucket: process.env.S3_PROCESSED_BUCKET || "processed-videos", anonymousStatus: 403 },
    { bucket: process.env.S3_USER_MEDIA_BUCKET || "user-media", anonymousStatus: 200 },
  ];

  try {
    for (const { bucket, anonymousStatus } of policies) {
      const object = { Bucket: bucket, Key: key };
      const uploadUrl = await getSignedUrl(
        client,
        new PutObjectCommand({ ...object, ContentType: "text/plain" }),
        { expiresIn: 60 },
      );
      const origin = process.env.MEDIAFLOW_TEST_BROWSER_ORIGIN || "http://localhost:5173";
      const preflight = await fetch(uploadUrl, {
        method: "OPTIONS",
        redirect: "error",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "PUT",
          "Access-Control-Request-Headers": "content-type",
        },
      });
      assert.ok(preflight.ok, `Upload preflight for ${bucket}`);
      assert.equal(preflight.headers.get("access-control-allow-origin"), origin);

      try {
        const upload = await fetch(uploadUrl, {
          method: "PUT",
          redirect: "error",
          headers: { Origin: origin, "Content-Type": "text/plain" },
          body,
        });
        await upload.text();
        assert.ok(upload.ok, `Presigned upload for ${bucket}`);
        const anonymous = await fetch(new URL(`/${bucket}/${key}`, url), { redirect: "error" });
        await anonymous.text();
        assert.equal(anonymous.status, anonymousStatus, `Anonymous access for ${bucket}`);

        const signedUrl = await getSignedUrl(client, new GetObjectCommand(object), { expiresIn: 60 });
        const signed = await fetch(signedUrl, { redirect: "error" });
        assert.equal(signed.status, 200, `Signed access for ${bucket}`);
        assert.equal(await signed.text(), body);
      } finally {
        await client.send(new DeleteObjectCommand(object));
      }
    }
  } finally {
    client.destroy();
  }
});
