/** New tests, test infrastructure, mutable inputs and uncertain evidence must never be skipped by the edit loop. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Ledger, LASTS, watchPasses } from "../affected-ledger.ts"
import { runAffected } from "../affected.ts"
import type { RunPart } from "../side.ts"

const root = mkdtempSync(join(tmpdir(), "selection-"))
const write = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text) }
const part = (file: string): RunPart => ({ name: file, cmd: [process.execPath, join(root, file)], env: {}, cwd: root })
const passed = (p: RunPart) => ({ name: p.name, ok: true, code: 0, ms: 1 })
const git = (...args: string[]) => {
  const command = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root })
  assert.equal(command.exitCode, 0, command.stderr.toString())
}
try {
  const a = part("deploy/tests/a.ts"), b = part("deploy/tests/b.ts"), types = { ...part("deploy/compiler.ts"), name: "tsc --noEmit" }
  const original = [a, b, types]
  const infrastructure = ["package.json", ".gitignore", "bun.lock", "bun.lockb", "bunfig.toml", "tsconfig.json", "vendor/sdk.tgz", "deploy/check.ts", "deploy/tests.ts",
    "deploy/side.ts", "deploy/writer.ts", "deploy/browser-startup-probe.ts", "deploy/own-tmp.ts", "deploy/affected.ts", "deploy/types.ts", "deploy/compiler.ts", "deploy/file-lock.ts"]
  for (const f of infrastructure) write(f, f === ".gitignore" ? ".cache/\n.env\n" : f === "bunfig.toml" ? "[run]\nbun = true\n" : "{}\n")
  write("src/a.ts", "export const n = 1")
  write("src/b.ts", "export const n = 2")
  write("deploy/tests/_helper.ts", 'export { n } from "../../src/a.ts"')
  write(a.name, 'import { n } from "./_helper.ts"; if (n !== 1) throw new Error("a")')
  write(b.name, 'import { n } from "../../src/b.ts"; if (n !== 2) throw new Error("b")')
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-q", "-m", "initial")
  const chosen = async (parts = original, opts = {}) => (await Ledger.open(root)).choose(parts, opts).filter(c => c.run).map(c => c.part.name)
  const all = original.map(p => p.name)
  assert.deepEqual(await chosen(original, { base: "HEAD" }), all, "a reference alone proves nothing")
  ;(await watchPasses(root, original))(original.map(passed))
  assert.deepEqual(await chosen(), [])
  assert.deepEqual(await chosen(original, { base: "HEAD", now: Date.now() + LASTS + 1 }), all)
  for (const f of infrastructure) {
    const saved = readFileSync(join(root, f), "utf8")
    write(f, saved + "\n")
    assert.deepEqual(await chosen(), all, f)
    write(f, saved)
  }
  write("src/a.ts", "export const n = 3")
  assert.deepEqual(await chosen(), [a.name, types.name])
  git("checkout", "-q", "--", "src/a.ts")
  unlinkSync(join(root, "src/a.ts"))
  assert.deepEqual(await chosen(original, { base: "HEAD" }), [a.name, types.name])
  git("checkout", "-q", "--", "src/a.ts")
  const fresh = part("deploy/tests/new.ts")
  write(fresh.name, 'import "../../src/b.ts"')
  assert.deepEqual(await chosen([...original, fresh]), [types.name, fresh.name])
  unlinkSync(join(root, fresh.name))
  assert.deepEqual(await chosen([{ ...b, env: { FEATURE: "yes" } }, { ...a, cmd: [...a.cmd, "--more"] }]), [b.name, a.name])
  const learn = await watchPasses(root, original)
  write(".env", "TEST=1")
  learn(original.map(passed))
  assert.deepEqual(await chosen(original, { base: "HEAD" }), all)
  unlinkSync(join(root, ".env"))
  ;(await watchPasses(root, [a]))([{ ...passed(a), code: 1 }])
  assert.deepEqual(await chosen([a]), [a.name], "contradictory evidence")
  ;(await watchPasses(root, [a]))([passed(a)])
  const moving = part("deploy/tests/moving.ts")
  write(moving.name, 'await Bun.write("src/appears.ts", "export {}")')
  assert.equal(await runAffected(root, [moving], { jobs: 1 }), 75, "a new file appeared mid-run")
  assert.deepEqual(await chosen([moving]), [moving.name])
  const opaque = part("deploy/tests/runtime.ts")
  write(opaque.name, 'await import(process.env.MODULE!)')
  const reads = part("deploy/tests/read.ts")
  write(reads.name, 'await Bun.file(process.env.INPUT!).text()')
  const throughLink = part("deploy/tests/linked.ts")
  write(throughLink.name, 'await Bun.file("link.txt").text()')
  symlinkSync("src/a.ts", join(root, "link.txt"))
  const dynamic = [opaque, reads, throughLink]
  ;(await watchPasses(root, dynamic))(dynamic.map(passed))
  write("src/a.ts", "export const n = 4")
  assert.deepEqual(await chosen(dynamic), dynamic.map(p => p.name))
  console.log(`The selector noticed all ${infrastructure.length} shared inputs, added tests, removed modules, new files during checks and uncertain results.`)
} finally { rmSync(root, { recursive: true, force: true }) }
