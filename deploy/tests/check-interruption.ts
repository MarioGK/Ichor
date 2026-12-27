import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runParts, tracker } from "../side.ts"

const [mode, dir] = process.argv.slice(2)
if (mode === "part") {
  writeFileSync(dir!, "started")
  await Bun.sleep(10_000)
} else if (mode === "SIGTERM" || mode === "SIGINT" || mode === "failure") {
  const track = tracker()
  const parts = ["first", "second", "queued"].map(name => ({
    name,
    cmd: mode === "failure"
      ? [process.execPath, "-e", "process.exit(143)"]
      : [process.execPath, import.meta.path, "part", join(dir!, name)],
    cwd: dir!, env: { PATH: process.env.PATH! },
    mkTmp: () => mkdtempSync(join(dir!, "sandbox-")),
  }))
  if (mode === "failure") {
    const [result] = await runParts(parts.slice(0, 1), 1, track)
    assert(!result!.ok && result!.code === 143)
  } else {
    const running = runParts(parts, 2, track)
    // Only interrupt after both workers started, with a third still queued.
    while (!existsSync(join(dir!, "first")) || !existsSync(join(dir!, "second"))) await Bun.sleep(10)
    process.kill(process.pid, mode)
    await running
    assert.fail("The interrupted suite must never publish a result")
  }
} else {
  for (const signal of ["SIGTERM", "SIGINT", "failure"]) {
    const root = mkdtempSync(join(tmpdir(), "check-interruption-"))
    try {
      const runner = Bun.spawnSync([process.execPath, import.meta.path, signal, root], { timeout: 15_000 })
      const log = runner.stdout.toString() + runner.stderr.toString()
      if (signal === "failure") {
        assert.equal(runner.exitCode, 0, log)
        assert.match(log, /FAIL first \(exit 143,/)
        assert.deepEqual(readdirSync(root), [])
      } else {
        assert.equal(runner.exitCode, signal === "SIGTERM" ? 143 : 130, log)
        assert.match(log, new RegExp(`Interrupted by ${signal}`))
        assert.doesNotMatch(log, /FAIL|PASS/)
        assert.deepEqual(readdirSync(root).sort(), ["first", "second"])
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  console.log("SIGTERM and SIGINT stop the suite without false failures. A lone exit 143 still fails.")
}
