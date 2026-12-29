/** The locked compiler runs under Bun also through `bun x tsc`, and one compile at a time enters a work tree. Tiny fixtures only. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { admitted, BUSY, bunPath, underBun } from "../compiler.ts"
import { tryLock } from "../file-lock.ts"
import { checkParts } from "../check.ts"

const root = resolve(import.meta.dir, "../.."), home = mkdtempSync(join(tmpdir(), "ichor-compiler-test-"))
// SHIP_FROM names a folder with older ship scripts, to show what they did.
const shipFrom = process.env.SHIP_FROM ?? join(root, "deploy")
const tools = join(home, "tools"), log = join(home, "runtime.log")
const write = (file: string, body: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, body) }
const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []

try {
  // A stand-in that says when Node is asked for, so that this needs no real Node.
  write(join(tools, "node"), `#!/bin/sh\necho node >> "${log}"\nASKED_NODE=1 exec "${process.execPath}" "$@"\n`)
  chmodSync(join(tools, "node"), 0o755)
  symlinkSync(process.execPath, join(tools, "bun"))
  const env = {
    HOME: home, TMPDIR: home, PATH: `${tools}:${process.env.PATH}`, ICHOR_URL: "",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Local", GIT_AUTHOR_EMAIL: "local@example.invalid", GIT_COMMITTER_NAME: "Local", GIT_COMMITTER_EMAIL: "local@example.invalid",
  }
  const run = (cwd: string, cmd: string[], more = {}) => spawnSync(cmd[0]!, cmd.slice(1), { cwd, env: { ...env, ...more }, encoding: "utf8", timeout: 90_000 })

  // 1. Shipping through the real scripts: which runtime compiled?
  const origin = join(home, "origin.git"), work = join(home, "work")
  const git = (...args: string[]) => { const r = run(work, ["git", ...args]); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", origin)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", origin)
  git("commit", "-q", "--allow-empty", "-m", "Seed")
  git("push", "-q", "origin", "main")
  for (const name of ["ship.ts", "ship-check.ts", "compiler.ts", "file-lock.ts"])
    if (existsSync(join(shipFrom, name))) { mkdirSync(join(work, "deploy"), { recursive: true }); copyFileSync(join(shipFrom, name), join(work, "deploy", name)) }
  mkdirSync(join(work, "node_modules/.bin"), { recursive: true })
  symlinkSync(join(root, "node_modules/typescript"), join(work, "node_modules/typescript"))
  symlinkSync("../typescript/bin/tsc", join(work, "node_modules/.bin/tsc"))
  write(join(work, ".gitignore"), "node_modules\n.cache/\n")
  write(join(work, "package.json"), JSON.stringify({ type: "module", scripts: { starts: "true" } }))
  // The ship scripts are left unchecked, so that no type packages are loaded.
  for (const name of readdirSync(join(work, "deploy"))) {
    const file = join(work, "deploy", name)
    writeFileSync(file, "// @ts-nocheck\n" + readFileSync(file, "utf8"))
  }
  write(join(work, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ["ESNext"], target: "ESNext", module: "Preserve",
    moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true }, include: ["src", "deploy"] }))
  write(join(work, "src/main.ts"), "export const value: number = 1\n")
  write(join(work, "deploy/tests/late.ts"), "export const value: number = 1\n")

  const plain = run(work, [process.execPath, "x", "tsc", "--version"])
  assert.equal(plain.status, 0, plain.stderr)
  assert.deepEqual(lines(log), ["node"], "control: a plain bun x tsc asks for Node")
  rmSync(log)

  const shipped = run(work, [process.execPath, "deploy/ship.ts", "Tiny"])
  assert.equal(shipped.status, 0, shipped.stdout + shipped.stderr)
  const record = shipped.stdout.split("\n").filter(l => l.startsWith('{"attempt"')).map(l => JSON.parse(l)).at(-1)
  console.log("ship:", record.command.slice(0, 20), "exit", record.exit, record.outcome, "| Node asked for:", lines(log).length)
  assert.match(record.command, /^bun x tsc --noEmit /)
  assert.equal(record.outcome, "passed")
  assert.equal(git("--git-dir", origin, "rev-parse", "main"), record.sha)
  assert.deepEqual(lines(log), [], "shipping compiled under Node")
  assert.deepEqual(readdirSync(home).filter(f => /^ichor-(bun|ship)-/.test(f)), [], "shipping left temporary folders")

  // 2. A type error keeps its text and exit code through both doors.
  write(join(work, "deploy/tests/late.ts"), 'export const value: number = "late"\n')
  const doors = [run(work, [process.execPath, "x", "tsc", "--noEmit"], { PATH: bunPath(env.PATH) }), run(work, [process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"])]
  for (const r of doors) {
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.match(r.stdout, /^deploy\/tests\/late\.ts\(1,14\): error TS2322/)
  }
  assert.equal(doors[0]!.stdout, doors[1]!.stdout)
  write(join(work, "deploy/tests/late.ts"), "export const value: number = 2\n")
  assert.equal(run(work, [process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"]).status, 0)
  assert.deepEqual(lines(log), [])

  // 3. PATH is put back, also after a failure.
  const before = process.env.PATH
  await assert.rejects(underBun(async () => { assert.notEqual(process.env.PATH, before); throw new Error("no") }), /no/)
  assert.equal(process.env.PATH, before)

  // 4. Several at once: each compiles, never two together in one work tree, and another work tree does not wait.
  const place = (name: string) => {
    const dir = join(home, name)
    write(join(dir, "node_modules/typescript/bin/tsc"), `const fs = require("fs"), say = w => fs.appendFileSync("log", w + "\\n")
say("in"); Bun.sleepSync(Number(process.env.HOLD ?? 300)); say("out"); process.exit(7)\n`)
    return dir
  }
  const start = (cwd: string, more = {}) => Bun.spawn([process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"], { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" })
  const until = async (ok: () => boolean) => { for (const end = Date.now() + 30_000; !ok(); await Bun.sleep(20)) assert(Date.now() < end, "waited too long") }
  const same = place("same")
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => start(same).exited)), [7, 7, 7], "each has its own exit code")
  assert.deepEqual(lines(join(same, "log")), ["in", "out", "in", "out", "in", "out"])
  const one = place("one"), two = place("two"), long = start(one, { HOLD: "60000" })
  await until(() => lines(join(one, "log")).length === 1)
  assert.equal(await start(two).exited, 7, "another work tree is free")

  // 5. When patience ends nothing is compiled, and the message says who holds it and what to do.
  let ran = false
  await assert.rejects(admitted(one, async () => { ran = true }, 200), new RegExp(`Process ${long.pid} .*still holds .*Nothing was compiled.*kill PID`))
  assert.equal(ran, false)
  const late = start(one, { ICHOR_COMPILER_PATIENCE_MS: "200" })
  assert.equal(await late.exited, BUSY)
  assert.match(await new Response(late.stderr).text(), /Nothing was compiled/)
  assert.deepEqual(lines(join(one, "log")), ["in"], "a second compile started after the wait")
  // A killed holder frees the place at once, and its old note keeps nobody out.
  const next = start(one)
  await Bun.sleep(300)
  assert.deepEqual(lines(join(one, "log")), ["in"], "the second waits")
  long.kill("SIGKILL")
  assert.equal(await next.exited, 7)
  assert.match(await new Response(next.stderr).text(), /Waiting for it, then compiling afresh/)
  await assert.rejects(admitted(one, async () => { throw new Error("own failure") }), /own failure/)
  tryLock(join(one, ".cache/compiler.lock"))!.free()

  // A cleared cache folder makes a new lock file: it works again, with one holder.
  rmSync(join(one, ".cache"), { recursive: true })
  const first = tryLock(join(one, ".cache/compiler.lock"))!
  assert.equal(tryLock(join(one, ".cache/compiler.lock")), undefined)
  first.free()

  // The parent of a release compile is killed and its compiler lives on: it still keeps others out until it ends.
  const left = place("left")
  mkdirSync(join(left, "node_modules/.bin"))
  const bin = join(left, "node_modules/typescript/bin/tsc")
  writeFileSync(bin, "#!/usr/bin/env node\n" + readFileSync(bin, "utf8").replace('say("in")', 'say("in"); fs.writeFileSync("pid", String(process.pid))'))
  chmodSync(bin, 0o755)
  symlinkSync("../typescript/bin/tsc", join(left, "node_modules/.bin/tsc"))
  write(join(left, "package.json"), "{}")
  const parent = Bun.spawn([process.execPath, "-e", `import { admitted, underBun } from ${JSON.stringify(join(root, "deploy/compiler.ts"))}
await admitted(process.cwd(), () => underBun(async () => { require("child_process").spawnSync("bun", ["x", "tsc", "--noEmit"]) }))`],
    { cwd: left, env: { ...env, HOLD: "60000" }, stdout: "ignore", stderr: "ignore" })
  await until(() => existsSync(join(left, "pid")) && lines(join(left, "pid"))[0] !== "")
  const orphan = Number(readFileSync(join(left, "pid"), "utf8"))
  try {
    parent.kill("SIGKILL")
    await parent.exited
    process.kill(orphan, 0)
    await assert.rejects(admitted(left, async () => { ran = true }, 300), new RegExp(`Process ${orphan}, .*Nothing was compiled`))
    assert.equal(ran, false)
  } finally { process.kill(orphan, "SIGKILL") }
  assert.equal(await admitted(left, async () => "free", 10_000), "free")
  assert.deepEqual(lines(log), [])

  // 6. The whole check enters by the same door.
  assert.deepEqual(checkParts().find(p => p.name === "tsc --noEmit")!.cmd, [process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"])

  // 7. The check for editing finds a new error with a warm cache, uses its own cache, and refuses to be a proof.
  const types = (more = {}, ...args: string[]) => run(work, [process.execPath, join(root, "deploy/types.ts"), ...args], more)
  assert.equal(types().status, 0)
  const cache = join(work, ".cache/types-while-editing.tsbuildinfo")
  assert(existsSync(cache))
  write(join(work, "src/main.ts"), "export const value: string = 'now text'\n")
  write(join(work, "src/uses.ts"), 'import { value } from "./main.ts"\nexport const n: number = value\n')
  for (const time of ["first", "again from the cache"]) {
    const bad = types()
    // tsc itself says 2 for a new error and 1 for one it repeats from its cache.
    assert(bad.status === 1 || bad.status === 2, time)
    assert.match(bad.stdout, /src\/uses\.ts\(2,14\): error TS2322/, time)
    assert.match(bad.stderr, /Not a release proof/)
  }
  write(join(work, "src/main.ts"), "export const value: number = 3\n")
  assert.equal(types().status, 0, "a change in another file clears the error")
  assert.equal(types({ ICHOR_PROOF: "x" }).status, 2)
  assert.equal(types({}, "--noCheck").status, 2)
  assert(!readFileSync(join(root, "deploy/ship-check.ts"), "utf8").includes("types-while-editing"))
  console.log("The compiler runs under Bun, keeps its diagnostics, and takes turns in a work tree.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
