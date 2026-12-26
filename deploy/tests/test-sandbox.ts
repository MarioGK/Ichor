import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ownTmp } from "../own-tmp.ts"
import { runParts, tracker } from "../side.ts"
import { testParts } from "../tests.ts"

const mode = process.argv[2]
if (mode === "probe") {
  const home = process.env.HOME!
  assert.equal(process.env.TMPDIR, home)
  assert.equal(tmpdir(), home)
  assert.equal(process.env.ICHOR_HOME, join(home, "ichor"))
  assert.equal(process.env.T3CODE_HOME, join(home, "t3"))
  assert.equal(process.env.ICHOR_TEST, "1")
  assert.equal(process.env.ICHOR_OWN_TMP, undefined)
  assert.equal(process.env.SANDBOX_SENTINEL, undefined)
  writeFileSync(join(tmpdir(), "child"), "ok")

  const descendant = Bun.spawnSync([process.execPath, "-e", `
    const dir = require("node:os").tmpdir()
    require("node:assert/strict").equal(dir, process.env.HOME)
    require("node:fs").writeFileSync(dir + "/descendant", "ok")
    console.log(dir)
  `])
  assert.equal(descendant.exitCode, 0, descendant.stderr.toString())
  assert.equal(descendant.stdout.toString().trim(), home)
  assert(existsSync(join(home, "descendant")))
  process.exit(Number(process.argv[3]))
} else if (mode === "runner") {
  await ownTmp()
  assert.equal(process.env.ICHOR_OWN_TMP, "fallback")
  const root = process.env.TMPDIR!
  const part = testParts().find(p => p.name === "deploy/tests/test-sandbox.ts")
  assert(part?.mkTmp)
  assert.deepEqual(part.env, { PATH: process.env.PATH, ICHOR_TEST: "1" })

  // Only run the two probes. Record the real directories before runParts removes them.
  const dirs: string[] = []
  const probes = [0, 23].map(code => ({
    ...part,
    name: `sandbox probe ${code}`,
    cmd: [...part.cmd, "probe", String(code)],
    mkTmp: () => {
      const dir = part.mkTmp!()
      dirs.push(dir)
      return dir
    },
  }))
  const results = await runParts(probes, 2, tracker())
  assert.equal(new Set(dirs).size, 2)
  assert(existsSync(root))
  for (const dir of dirs) {
    assert.equal(dirname(dir), root)
    assert(!existsSync(dir), `Sandbox left behind: ${dir}`)
  }
  assert.deepEqual(results.map(r => [r.ok, r.code]), [[true, 0], [false, 23]])
} else {
  // Capture the intentional failure so it never appears as a suite failure.
  const runner = Bun.spawnSync([process.execPath, import.meta.path, "runner"], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ICHOR_OWN_TMP: "skip", SANDBOX_SENTINEL: "private" },
  })
  assert.equal(runner.exitCode, 0, runner.stdout.toString() + runner.stderr.toString())
  assert.match(runner.stderr.toString(), /FAIL sandbox probe 23 \(exit 23,/)
  console.log("Test sandboxes isolate children and descendants and are removed on success and failure.")
}
