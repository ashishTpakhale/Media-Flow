const path = require("node:path");
const { spawnSync } = require("node:child_process");

const backend = path.resolve(__dirname, "../..");
const env = { NODE_ENV: "test" };

// Keep Windows runtime paths available without passing application configuration.
for (const name of ["SystemRoot", "WINDIR"]) {
  if (process.env[name]) env[name] = process.env[name];
}

const result = spawnSync(process.execPath, [
  "--require", "./test/unit/setup.cjs",
  "--test", "test/unit/*.test.js",
], { cwd: backend, env, stdio: "inherit" });

if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
