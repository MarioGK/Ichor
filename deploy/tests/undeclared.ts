/** deploy/undeclared.ts catches a const used above its declaration (TS2448) and ignores everything else. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "ichor-undeclared-"))
const script = join(import.meta.dir, "../undeclared.ts")
const cwd = join(import.meta.dir, "../..")

let bad = 0
const ok = (what: string, yes: unknown, more = "") => {
  console.log(`${yes ? "ok  " : "FAIL"} ${what}${!yes && more ? `: ${more}` : ""}`)
  if (!yes) bad++
}

function run(name: string, code: string) {
  const dir = join(root, name)
  mkdirSync(dir)
  writeFileSync(join(dir, "a.ts"), code)
  const r = Bun.spawnSync([process.execPath, script, dir], { cwd, stdout: "pipe", stderr: "pipe" })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

try {
  const usedBefore = run("before", [
    "function check() {",
    "  if (done.length) return false",
    "  const done = [1]",
    "  return true",
    "}",
    "",
  ].join("\n"))
  ok(
    "reports a const used above its declaration on line 2",
    usedBefore.code === 1 && usedBefore.err.includes("a.ts:2") && usedBefore.err.includes("'done' used before its declaration"),
    `exit ${usedBefore.code}, stderr: ${usedBefore.err.trim() || "(empty)"}`,
  )

  const ignored = run("other", [
    'import { missing } from "./does-not-exist.ts"',
    "export const later = () => value",
    "const value = 1",
    "export const wrong: string = 3",
    "",
  ].join("\n"))
  ok(
    "ignores a missing import, a later arrow read, and other type errors",
    ignored.code === 0,
    `exit ${ignored.code}, stderr: ${ignored.err.trim() || "(empty)"}`,
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
process.exit(bad ? 1 : 0)
