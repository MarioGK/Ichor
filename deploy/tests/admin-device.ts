import assert from "node:assert/strict"
import { existsSync } from "node:fs"

assert.ok(existsSync("src/admin/device.ts"), "Missing originating-device writers")
const run = Bun.spawnSync([process.execPath, "deploy/tests/admin-writers.ts", "device"],
  { stdout: "inherit", stderr: "inherit" })
const quiet = Bun.spawnSync([process.execPath, "deploy/tests/admin-quiet-device.ts"],
  { stdout: "inherit", stderr: "inherit" })
assert.equal(run.exitCode, 0, "Device preference execution and readback failed")
assert.equal(quiet.exitCode, 0, "Paired quiet-hour execution and recovery failed")
