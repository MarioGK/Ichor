/** Runs every deploy/tests/*.ts (skipping _* helpers) side by side in its own process with throwaway TMPDIR, HOME, ICHOR_HOME, T3CODE_HOME and no TS_KEY. */
import { existsSync, mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { limit, runParts, tracker, type RunPart } from "./side.ts"
import { ownTmp } from "./own-tmp.ts"
import { refuseInWriter } from "./writer.ts"

const root = join(import.meta.dir, "..")
const dir = join(import.meta.dir, "tests")

export function testParts(): RunPart[] {
  const files = existsSync(dir)
    ? readdirSync(dir).filter(f => f.endsWith(".ts") && !f.startsWith("_")).sort()
    : []
  return files.map(file => ({
    name: `deploy/tests/${file}`,
    cmd: [process.execPath, join(dir, file)],
    cwd: root,
    env: { PATH: process.env.PATH!, ICHOR_TEST: "1" },
    mkTmp: () => mkdtempSync(join(tmpdir(), "ichor-test-")),
  }))
}

if (import.meta.main) {
  refuseInWriter(root)
  await ownTmp()
  const parts = testParts()
  if (!parts.length) {
    console.log("No tests in deploy/tests/.")
    process.exit(0)
  }
  const jobs = limit(2)
  const started = Date.now()
  const results = await runParts(parts, jobs, tracker())
  const failed = results.filter(r => !r.ok)
  if (failed.length) {
    console.error(`${failed.length} of ${parts.length} test files failed: ${failed.map(r => r.name).join(", ")}`)
    process.exit(1)
  }
  console.log(`All ${parts.length} test files passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${jobs} parallel).`)
}
