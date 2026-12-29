/** Local and ship compilation run strictly under Bun (never Node or a fake node shim), taking turns per work tree. Tiny fixtures only. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { admitted, BUSY, runShipCommand } from "../compiler.ts"
import { tryLock } from "../file-lock.ts"
import { checkParts } from "../check.ts"

const root = resolve(import.meta.dir, "../.."), home = mkdtempSync(join(tmpdir(), "ichor-compiler-test-"))
const shipFrom = process.env.SHIP_FROM ?? join(root, "deploy")
const tools = join(home, "tools"), log = join(home, "runtime.log")
const write = (file: string, body: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, body) }
const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []

try {
  // A trap that records whenever `node` is asked for, so we prove Bun handles all compilation without Node.
  write(join(tools, "node"), `#!/bin/sh\necho node >> "${log}"\nASKED_NODE=1 exec "${process.execPath}" "$@"\n`)
  chmodSync(join(tools, "node"), 0o755)
  symlinkSync(process.execPath, join(tools, "bun"))
  const env = {
    HOME: home, TMPDIR: home, PATH: `${tools}:${process.env.PATH}`, ICHOR_URL: "",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Local", GIT_AUTHOR_EMAIL: "local@example.invalid", GIT_COMMITTER_NAME: "Local", GIT_COMMITTER_EMAIL: "local@example.invalid",
  }
  const run = (cwd: string, cmd: string[], more: Record<string, string> = {}) =>
    spawnSync(cmd[0]!, cmd.slice(1), { cwd, env: { ...env, ...more }, encoding: "utf8", timeout: 90_000 })

  // 0. Static check: bunfig.toml enables Bun for `bun run`, and deploy/compiler.ts uses no Node or fake node bin.
  const bunfig = readFileSync(join(root, "bunfig.toml"), "utf8")
  assert.match(bunfig, /\[run\][\s\S]*?\bbun\s*=\s*true\b/)
  const compilerSrc = readFileSync(join(root, "deploy/compiler.ts"), "utf8")
  assert.doesNotMatch(compilerSrc, /realNode|runUnderNode|chooseRuntime|bunPath|ichor-bun-/)

  // 1. Run the real ship verifier on a disposable repository with no remotes.
  const work = join(home, "work")
  const git = (...args: string[]) => { const r = run(work, ["git", ...args]); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  mkdirSync(work)
  git("init", "-q", "-b", "main")
  for (const name of ["ship-check.ts", "compiler.ts", "file-lock.ts"])
    if (existsSync(join(shipFrom, name))) { mkdirSync(join(work, "deploy"), { recursive: true }); copyFileSync(join(shipFrom, name), join(work, "deploy", name)) }
  mkdirSync(join(work, "node_modules/.bin"), { recursive: true })
  symlinkSync(join(root, "node_modules/typescript"), join(work, "node_modules/typescript"))
  symlinkSync("../typescript/bin/tsc", join(work, "node_modules/.bin/tsc"))
  write(join(work, ".gitignore"), "node_modules\n.cache/\n")
  write(join(work, "package.json"), JSON.stringify({ type: "module", scripts: { starts: "true" } }))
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
  assert.deepEqual(lines(log), ["node"], "control: a bare bun x tsc asks for Node")
  rmSync(log)

  git("add", "-A")
  git("commit", "-q", "-m", "Tiny")
  const shipped = run(work, [process.execPath, "-e", 'import { checkedCommit } from "./deploy/ship-check.ts"; await checkedCommit()'])
  assert.equal(shipped.status, 0, shipped.stdout + shipped.stderr)
  const record = shipped.stdout.split("\n").filter(l => l.startsWith('{"attempt"')).map(l => JSON.parse(l)).at(-1)
  console.log("ship:", record.command.slice(0, 20), "exit", record.exit, record.outcome, "| Node asked for:", lines(log).length)
  assert.match(record.command, /^bun x tsc --noEmit /)
  assert.equal(record.outcome, "passed")
  assert.equal(git("rev-parse", "HEAD"), record.sha)
  assert.deepEqual(lines(log), [], "direct ship compiles strictly under Bun via bun run --bun without calling Node")
  assert.deepEqual(readdirSync(home).filter(f => /^ichor-(bun|ship)-/.test(f)), [], "shipping left temporary folders")

  // 1b. Direct ship works with no `node` executable anywhere on PATH.
  const gitBin = Bun.which("git")
  assert(gitBin, "git must exist")
  const noNodeBin = join(home, "no-node-bin")
  mkdirSync(noNodeBin, { recursive: true })
  symlinkSync(gitBin, join(noNodeBin, "git"))
  symlinkSync("/bin/sh", join(noNodeBin, "sh"))
  symlinkSync("/usr/bin/env", join(noNodeBin, "env"))
  const shippedNoNode = run(work, [process.execPath, "-e", 'import { checkedCommit } from "./deploy/ship-check.ts"; await checkedCommit()'], {
    PATH: `${noNodeBin}:${dirname(gitBin)}`,
  })
  assert.equal(shippedNoNode.status, 0, shippedNoNode.stdout + shippedNoNode.stderr)
  assert.deepEqual(lines(log), [], "no-Node PATH ship still never invokes Node")

  // 2. A type error keeps its exact text and exit code through both Bun doors.
  write(join(work, "deploy/tests/late.ts"), 'export const value: number = "late"\n')
  const doors = [
    run(work, [process.execPath, "--bun", "x", "tsc", "--noEmit"]),
    run(work, [process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"]),
  ]
  for (const r of doors) {
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.match(r.stdout, /^deploy\/tests\/late\.ts\(1,14\): error TS2322/)
  }
  assert.equal(doors[0]!.stdout, doors[1]!.stdout)
  write(join(work, "deploy/tests/late.ts"), "export const value: number = 2\n")
  assert.equal(run(work, [process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"]).status, 0)
  assert.deepEqual(lines(log), [], "type checks never invoke Node")

  // 3. Same-process nested admitted() fails fast instead of self-deadlocking.
  await admitted(work, async () => {
    await assert.rejects(admitted(work, async () => "nested", 500), /Nested compiler lock/)
  })

  // 4. Several at once: each compiles, never two together in one work tree, and another work tree does not wait.
  const place = (name: string) => {
    const dir = join(home, name)
    write(join(dir, "node_modules/typescript/bin/tsc"), `const fs = require("fs"), say = w => fs.appendFileSync("log", w + "\\n")
say("in"); Bun.sleepSync(Number(process.env.HOLD ?? 300)); say("out"); process.exit(7)\n`)
    return dir
  }
  const start = (cwd: string, more: Record<string, string> = {}) =>
    Bun.spawn([process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"], { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" })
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

  // 5b. Orphan protection: if the parent of runShipCommand is SIGKILLed while compiling,
  // the --running child keeps compiler.running locked until its tsc ends.
  const left = place("left")
  mkdirSync(join(left, "deploy"), { recursive: true })
  copyFileSync(join(root, "deploy/compiler.ts"), join(left, "deploy/compiler.ts"))
  copyFileSync(join(root, "deploy/file-lock.ts"), join(left, "deploy/file-lock.ts"))
  mkdirSync(join(left, "node_modules/.bin"))
  const bin = join(left, "node_modules/typescript/bin/tsc")
  writeFileSync(bin, "#!/usr/bin/env node\n" + readFileSync(bin, "utf8").replace('say("in")', 'say("in"); fs.writeFileSync("pid", String(process.pid))'))
  chmodSync(bin, 0o755)
  symlinkSync("../typescript/bin/tsc", join(left, "node_modules/.bin/tsc"))
  write(join(left, "package.json"), "{}")
  const parent = Bun.spawn([process.execPath, "-e", `import { admitted, runShipCommand } from "./deploy/compiler.ts"
await admitted(process.cwd(), runningLock => runShipCommand(process.cwd(), ["x", "tsc", "--noEmit"], { runningLock }))`],
    { cwd: left, env: { ...env, HOLD: "60000" }, stdout: "ignore", stderr: "ignore" })
  await until(() => existsSync(join(left, "pid")) && lines(join(left, "pid"))[0] !== undefined)
  const orphan = Number(readFileSync(join(left, "pid"), "utf8"))
  try {
    parent.kill("SIGKILL")
    await parent.exited
    process.kill(orphan, 0)
    await assert.rejects(admitted(left, async () => { ran = true }, 300), /Nothing was compiled/)
    assert.equal(ran, false)
  } finally { try { process.kill(orphan, "SIGKILL") } catch {} }
  assert.equal(await admitted(left, async () => "free", 10_000), "free")

  // 5c. Timeout in runShipCommand kills the whole process group (no leaked tsc child).
  rmSync(join(left, "pid"), { force: true })
  const timedOut = await admitted(left, async runningLock => {
    const prevHold = process.env.HOLD
    process.env.HOLD = "60000"
    try { return await runShipCommand(left, ["x", "tsc", "--noEmit"], { runningLock, timeoutMs: 800 }) }
    finally { if (prevHold === undefined) delete process.env.HOLD; else process.env.HOLD = prevHold }
  })
  assert.equal(timedOut.status, null)
  assert.equal(timedOut.signal, "SIGKILL")
  assert.match(String(timedOut.error), /timed out/i)
  if (existsSync(join(left, "pid"))) {
    const killedPid = Number(readFileSync(join(left, "pid"), "utf8"))
    await Bun.sleep(100)
    assert.throws(() => process.kill(killedPid, 0), "timed-out ship tsc child must not survive")
  }
  assert.deepEqual(lines(log), [])

  // 6. The whole check enters by the same door.
  assert.deepEqual(checkParts().find(p => p.name === "tsc --noEmit")!.cmd, [process.execPath, join(root, "deploy/compiler.ts"), "--noEmit"])

  // 7. The check for editing seeds cold (Bun), checks warm (Bun), finds a new error, uses its own cache, and refuses to be a proof.
  const types = (more: Record<string, string> = {}, ...args: string[]) => run(work, [process.execPath, join(root, "deploy/types.ts"), ...args], more)
  assert.equal(types().status, 0)
  assert.deepEqual(lines(log), [], "cold editing seed runs strictly under Bun")
  const cache = join(work, ".cache/types-while-editing.tsbuildinfo")
  assert(existsSync(cache))
  write(join(work, "src/main.ts"), "export const value: string = 'now text'\n")
  write(join(work, "src/uses.ts"), 'import { value } from "./main.ts"\nexport const n: number = value\n')
  for (const time of ["first", "again from the cache"]) {
    const bad = types()
    assert(bad.status === 1 || bad.status === 2, time)
    assert.match(bad.stdout, /src\/uses\.ts\(2,14\): error TS2322/, time)
    assert.match(bad.stderr, /Not a release proof/)
  }
  assert.deepEqual(lines(log), [], "warm incremental editing checks run strictly under Bun")
  write(join(work, "src/main.ts"), "export const value: number = 3\n")
  assert.equal(types().status, 0, "a change in another file clears the error")
  assert.equal(types({ ICHOR_PROOF: "x" }).status, 2)
  assert.equal(types({}, "--noCheck").status, 2)
  assert(!readFileSync(join(root, "deploy/ship-check.ts"), "utf8").includes("types-while-editing"))
  console.log("Local and ship compilation run strictly under Bun without Node or fake shims, preserving diagnostics and per-worktree locks.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
