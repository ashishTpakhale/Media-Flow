const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { assets, download, execute, upload } = require("../../queues/workerMedia");

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "media-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("worker rejects interrupted, truncated and checksum-mismatched streams", async (t) => {
  const dir = await directory(t);
  async function* interrupted() {
    yield Buffer.from("a");
    throw new Error("interrupted");
  }
  for (const [name, stream, message] of [
    ["broken", interrupted(), /interrupted/],
    ["short", [Buffer.from("a")], /shorter/],
    ["digest", [Buffer.from("ab")], /checksum/],
  ]) {
    await assert.rejects(download({ Body: Readable.from(stream), ContentLength: 2 },
      path.join(dir, name), 2, "wrong", new AbortController().signal), message);
  }
});

test("media subprocess errors and enforced deadlines reject", async (t) => {
  const dir = await directory(t);
  const signal = new AbortController().signal;
  await assert.rejects(execute(process.execPath, ["-e", "process.exit(2)"], dir, signal), { code: 2 });
  await assert.rejects(execute(process.execPath, ["-e", "setInterval(()=>{},1000)"], dir, signal, 100),
    (error) => error.killed || error.signal === "SIGKILL");
});

test("HLS publication rejects missing, empty, malformed and nonlocal assets", async (t) => {
  const dir = await directory(t);
  const put = (name, body) => fs.writeFile(path.join(dir, name), body);
  await put("master.m3u8", "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nstream_0.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nstream_1.m3u8\n");
  const variant = (name) => "#EXTM3U\n#EXTINF:2,\n" + name + "\n#EXT-X-ENDLIST\n";
  for (const ref of ["../x.ts", "https://example.invalid/x.ts", "#EXT-X-MAP:URI=\"init.mp4\"", ""]) {
    await put("stream_0.m3u8", variant(ref));
    await assert.rejects(assets(dir, 2, null), /Unsafe|Invalid|Incomplete/);
  }
  await put("stream_0.m3u8", variant("stream_0_000.ts"));
  await assert.rejects(assets(dir, 2, null), { code: "ENOENT" });
  await put("stream_0_000.ts", "");
  await assert.rejects(assets(dir, 2, null), /Invalid asset/);
  await put("stream_0_000.ts", "garbage");
  await assert.rejects(assets(dir, 2, null), /MPEG-TS/);
});

test("partial storage failure stops before master publication", async (t) => {
  const dir = await directory(t);
  const files = ["segment.ts", "variant.m3u8", "master.m3u8"];
  for (const file of files) await fs.writeFile(path.join(dir, file), "x");
  const calls = [];
  const client = { async send(command) {
    calls.push(command.input.Key);
    if (command.input.Key === "variant.m3u8") throw new Error("storage outage");
    return { ETag: "etag", ContentLength: 1 };
  } };
  await assert.rejects(upload(client, "bucket", dir, "", files, new AbortController().signal), /storage outage/);
  assert.deepEqual(calls, ["segment.ts", "segment.ts", "variant.m3u8"]);
});
