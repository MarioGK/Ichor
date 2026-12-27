/** Real Git, Bash and a loopback agent whose listener disappears between deliveries. */
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Ran } from "../../src/servers.ts"

if (!process.env.ICHOR_RECONNECT_ROOT) {
  const root = mkdtempSync("/tmp/ichor-reconnect-")
  try {
    for (const phase of ["outage", "restart"]) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, phase], {
        env: {
          PATH: process.env.PATH!, HOME: root, ICHOR_HOME: join(root, "ichor"),
          T3CODE_HOME: join(root, "t3"), ICHOR_TEST: "1", ICHOR_RECONNECT_ROOT: root,
        },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(child.exitCode, 0, phase)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  process.exit(0)
}

const root = process.env.ICHOR_RECONNECT_ROOT
const repo = join(root, "library.git")
const remote = join(root, "remote")
const gitHome = join(root, "git-host")
const bin = join(root, "bin")
const snapshot = join(root, "accepted.json")
const intent = join(remote, ".ichor/skills.unfinished")
const file = (name: string) => join(remote, ".agents/skills", name, "SKILL.md")
const body = (name: string, version: string) => `---\nname: ${name}\ndescription: Deliver ${version}.\n---\n${version}\n`
const matches = (name: string, version: string) =>
  existsSync(file(name)) && readFileSync(file(name)).equals(Buffer.from(body(name, version)))
for (const dir of [remote, gitHome, bin]) mkdirSync(dir, { recursive: true })

const store = await import("../../src/store.ts")
const { privateTable } = await import("../../src/private-store.ts")
const accepted = privateTable("skills_accepted")
const home = await import("../../src/home.ts")
const skills = await import("../../src/skills.ts")
const { defaults } = await import("../../src/elastic.ts")
const { byAgent } = await import("../../src/servers.ts")
const { showAgent } = await import("../../src/agents/machine-state.ts")
const { wanted } = await import("../../src/agent37.ts")

type Command = { script: string; env: Record<string, string>; input: string }
async function bash(dir: string, cmd: Command): Promise<Ran> {
  const p = Bun.spawn(["bash", "-c", cmd.script], {
    env: { HOME: dir, PATH: `${bin}:${process.env.PATH}`, ...cmd.env },
    stdin: Buffer.from(cmd.input), stdout: "pipe", stderr: "pipe",
  })
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { ok: code === 0, out, err }
}

const calls: number[] = []
const batches: string[] = []
const forbidden: string[] = []
let truncate = false
let failures = 0
let completedScans = 0
let holdScan: (() => Promise<void>) | undefined
// Only execute the exact command currently offered by the in-process agent adapter.
const offered = new Set<string>()
function listen() {
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response("up")
      const wire = await req.text()
      if (!offered.delete(wire)) return new Response("unexpected command", { status: 403 })
      const cmd = JSON.parse(wire) as Command
      if (!cmd.input && holdScan) await holdScan()
      if (cmd.input) batches.push(cmd.input)
      if (truncate && /^INSTALL /m.test(cmd.input)) {
        truncate = false
        cmd.input = cmd.input.slice(0, -12)
      }
      return Response.json(await bash(remote, cmd))
    },
  })
}
let endpoint = listen()
byAgent.run = async (server, script, env, input) => {
  if (server.id === "git") return bash(gitHome, { script, env, input })
  if (server.id !== "peer") {
    forbidden.push(server.id)
    return { ok: false, out: "", err: "unexpected server" }
  }
  calls.push(performance.now())
  const wire = JSON.stringify({ script, env, input })
  offered.add(wire)
  try {
    const res = await fetch(endpoint.url, { method: "POST", body: wire })
    const result = await res.json() as Ran
    if (!result.ok) failures++
    else if (!input) completedScans++
    return result
  } catch (e) {
    failures++
    return { ok: false, out: "", err: String(e) }
  } finally {
    offered.delete(wire)
  }
}

const load = (online: boolean) => ({ online, at: Date.now(), cores: 4, load1: 0, freeGb: 8, totalGb: 16 })
store.save("server", { id: "git", ssh: null, on: true, load: load(true) })
store.save("server", { id: "disabled", ssh: null, on: false, load: load(true) })
store.save("server", { id: "sleep", ssh: null, on: true, load: load(true),
  rented: { instance: "sleeping", state: "asleep", made: Date.now() } })
store.save("server", { id: "peer", ssh: null, on: true, load: load(true),
  rented: { instance: "awake", state: "awake", made: Date.now() }, agent: { joined: Date.now(), connected: true } })
function online(up: boolean) {
  store.show("server", { ...store.get("server", "peer")!, load: load(up) })
}
async function disconnect(stale = false) {
  const address = endpoint.url
  await endpoint.stop(true)
  await assert.rejects(fetch(address), "loopback socket still reachable")
  showAgent("peer", { connected: false })
  if (!stale) online(false)
}
function reconnect(stale = false) {
  endpoint = listen()
  const start = performance.now()
  for (let i = 0; i < 8; i++) {
    if (!stale) online(true)
    else showAgent("peer", { connected: true, seen: Date.now() })
  }
  return start
}
function installs() {
  return batches.flatMap(batch => batch.split("\n").filter(line => line.startsWith("INSTALL ")).map(line => {
    const [, name, hash, , , payload] = line.split(" ")
    return { name, hash, bytes: Buffer.byteLength(payload!, "base64") }
  }))
}
async function until(label: string, predicate: () => boolean, timeout = 15_000) {
  const deadline = performance.now() + timeout
  while (!predicate()) {
    assert(performance.now() < deadline, `Timed out: ${label}, calls=${calls.length}, failures=${failures}`)
    await Bun.sleep(10)
  }
}
async function library() {
  store.save("settings", { id: "main", rent: { ...defaults }, home: repo })
  await home.refresh()
  assert.equal(home.status().state, "ok")
}
async function write(version: string, ...names: string[]) {
  const result = await home.save(names.map(name => ({
    op: "write" as const, path: `skills/${name}/SKILL.md`, text: body(name, version),
  })), "Change library skills", "the owner")
  assert(result.ok && result.pushed, JSON.stringify(result))
}
function accept(name: string) {
  const hash = skills.text(name)!.hash
  assert(skills.accept(name, hash).ok, name)
  return hash
}
function verified(name: string, hash: string) {
  return skills.view().skills.find(s => s.name === name)?.on.some(o =>
    o.server === "peer" && o.ours && o.hash === hash) === true
}
const held = 300_000
function start(tickMs = held) {
  Object.assign(skills.skillsTiming, { tickMs, fullMs: held, quickMs: held })
  const stop = new AbortController()
  const running = skills.skillsLoop(stop.signal)
  return async () => { stop.abort(); await running }
}

async function outage() {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root })
    assert.equal(r.exitCode, 0, r.stderr.toString())
  }
  git("init", "-b", "main", "seed")
  git("-C", "seed", "-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "Start")
  git("clone", "--bare", "seed", repo)
  await library()
  await write("initial", "sample")
  const initial = accept("sample")
  await skills.bring(store.get("server", "peer")!)
  assert(verified("sample", initial))

  const samples: { round: number; dispatchMs: number; installedMs: number; records: ReturnType<typeof installs> }[] = []
  const tick = 3000
  for (const round of [1, 2, 3]) {
    await disconnect()
    calls.length = batches.length = 0
    await write(`missed-${round}`, "sample")
    accept("sample")
    const version = `latest-${round}`
    await write(version, "sample")
    const hash = accept("sample")
    await write(`waiting-${round}`, "sample")
    const stop = start(tick)
    await Bun.sleep(500)
    assert.equal(calls.length, 0)
    const t = reconnect()
    await until(version, () => matches("sample", version))
    const installedMs = Math.round(performance.now() - t)
    await until("verified manifest", () => verified("sample", hash))
    await stop()
    const records = installs()
    assert.deepEqual(records.map(r => r.hash), [hash])
    assert(records[0]!.bytes > 0)
    samples.push({ round, dispatchMs: Math.round(calls[0]! - t), installedMs, records })
  }
  const median = (key: "dispatchMs" | "installedMs") => samples.map(s => s[key]).sort((a, b) => a - b)[1]
  console.log("Reconnect samples (ms), tick", tick, JSON.stringify(samples))
  console.log("Medians (ms)", JSON.stringify({ dispatchMs: median("dispatchMs"), installedMs: median("installedMs") }))

  await disconnect()
  calls.length = batches.length = 0
  let stop = start()
  reconnect()
  await until("reconnect must dispatch without a periodic tick", () => calls.length > 0, 4000)
  await until("current inventory", () => skills.view().servers.some(s => s.id === "peer" && s.online && !!s.at))
  await Bun.sleep(150)
  assert.equal(calls.length, 1, "duplicate online reports caused another scan")
  assert.equal(batches.length, 0)
  await disconnect()
  reconnect()
  await until("second current inventory", () => calls.length >= 2 &&
    skills.view().servers.some(s => s.id === "peer" && s.online))
  assert.equal(calls.length, 2)
  assert.equal(batches.length, 0)
  console.log("Current reconnects", calls.length, "INSTALL records", installs().length,
    "payload bytes", installs().reduce((sum, r) => sum + r.bytes, 0))

  await disconnect()
  await write("original", "edited", "retired")
  accept("edited")
  const retired = accept("retired")
  reconnect()
  await until("initial targeted skills", () => verified("retired", retired))
  await disconnect()
  writeFileSync(file("edited"), "local edit")
  mkdirSync(join(remote, ".agents/skills/foreign"))
  writeFileSync(file("foreign"), "foreign")
  writeFileSync(join(remote, ".agents/.skill-lock.json"), JSON.stringify({ skills: { locked: { source: "other" } } }))
  await write("changed", "edited", "foreign", "locked", "sample")
  for (const name of ["edited", "foreign", "locked"]) accept(name)
  const latest = accept("sample")
  const removed = await home.save([{ op: "remove", path: "skills/retired/SKILL.md" }], "Withdraw shared skill", "the owner")
  assert(removed.ok && removed.pushed)
  batches.length = 0
  reconnect()
  await until("latest targets", () => verified("sample", latest))
  assert.deepEqual(installs().map(r => r.hash), [latest])
  assert.equal(readFileSync(file("edited"), "utf8"), "local edit")
  assert.equal(readFileSync(file("foreign"), "utf8"), "foreign")
  assert(!existsSync(file("locked")) && !existsSync(file("retired")))

  // A decision made during the reconnect inventory must supersede the previous one.
  await disconnect()
  await write("superseded", "sample")
  accept("sample")
  await write("while-busy", "sample")
  let release!: () => void
  showAgent("peer", { connected: true })
  const gate = new Promise<void>(resolve => { release = resolve })
  const scansBefore = completedScans
  let heldScan = false
  holdScan = async () => { heldScan = true; await gate }
  batches.length = 0
  reconnect()
  await until("inventory in flight", () => heldScan)
  const newer = accept("sample")
  holdScan = undefined
  release()
  await until("decision during inventory", () => verified("sample", newer))
  // Wait for the queued follow-up inventory before physically dropping the transport.
  await until("queued decision drained", () => completedScans >= scansBefore + 3)
  assert.deepEqual(installs().map(r => r.hash), [newer])
  await disconnect(true)
  const before = failures
  await write("stale-load", "sample")
  const stale = accept("sample")
  await until("failed scan while load still online", () => failures > before)
  reconnect(true)
  await until("agent welcome bypasses backoff", () => verified("sample", stale), 4500)
  await stop()

  await disconnect()
  await write("retry", "sample")
  const retry = accept("sample")
  truncate = true
  batches.length = 0
  stop = start(250)
  reconnect()
  await until("truncated transfer", () => !truncate && failures > before + 1)
  assert(matches("sample", "stale-load"))
  await until("automatic retry", () => verified("sample", retry))
  assert.deepEqual(installs().map(r => r.hash), [retry, retry])
  await stop()

  // Kill the installer after moving a fresh folder but before creating its first link.
  await disconnect()
  await write("whole", "torn")
  accept("torn")
  await write("waiting", "torn")
  const realLn = Bun.which("ln")
  assert(realLn, "ln must be on PATH")
  writeFileSync(join(bin, "ln"), `#!/usr/bin/env bash
if [[ "$HOME" == "${remote}" ]]; then
  rm -f "$0"
  kill -9 "$PPID"
  exit 137
fi
exec "${realLn}" "$@"
`, { mode: 0o755 })
  const count = failures
  stop = start()
  reconnect()
  await until("interrupted link", () => failures > count && existsSync(intent))
  await stop()
  assert(!existsSync(join(bin, "ln")), "The one-shot link interruption did not run")
  assert(matches("torn", "whole"))
  // With no TerraScale credentials the private store is memory-only. Persist its exact rows across processes.
  writeFileSync(snapshot, JSON.stringify(accepted.entries()))
}

async function restart() {
  for (const [key, row] of JSON.parse(readFileSync(snapshot, "utf8"))) accepted.set(key, row)
  const hash = String(accepted.get("torn")!.hash)
  const stop = start()
  await until("server scanned before library", () => skills.view().servers.some(s => s.id === "peer" && !!s.at))
  assert(existsSync(intent))
  await library()
  await until("late library restores interrupted installation", () => verified("torn", hash))
  assert(!existsSync(intent) && matches("torn", "whole"))
  assert(matches("sample", "retry"))
  assert(batches[0]?.includes(`RECOVER torn ${hash} `))
  assert(batches[0]?.includes(`PRE sample ${accepted.get("sample")!.hash} `))
  assert.deepEqual(installs(), [], "already transferred bytes sent again")
  await stop()
  console.log("Restart recovered accepted bytes, INSTALL records", installs().length)
}

try {
  if (process.argv[2] === "restart") await restart()
  else await outage()
  assert.deepEqual(forbidden, [])
  assert(!wanted.has("sleeping"))
  console.log("Disabled or sleeping calls", forbidden.length, "sleeping rental requested", wanted.has("sleeping"))
} finally {
  await endpoint.stop(true)
}
