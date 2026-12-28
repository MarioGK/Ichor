/** Two socket replacements during a real rental update must not reopen dispatch. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentSocketData } from "../../src/agents/machine-state.ts"

const home = mkdtempSync("/tmp/ichor-rental-update-")
process.env.ICHOR_HOME = home
process.env.ICHOR_EMPTY = process.env.ICHOR_TEST = "1"
process.env.ICHOR_AGENT_PING_MS = "1000"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const served = join(home, "served.ts")
process.env.ICHOR_AGENT_PROGRAM = served
const { get, save } = await import("../../src/store.ts")
const { conns, keysTable, program, pending } = await import("../../src/agents/machine-state.ts")
const { onOpen, onMessage, onClose } = await import("../../src/agents/machine-socket.ts")
const { runOnAgent, stop } = await import("../../src/agents/machine.ts")
const id = "a37-123abc"
const server = save("server", { id, on: true, ssh: null, agent: { only: true, joined: Date.now() },
  rented: { instance: "fixture", made: Date.now(), project: "p", state: "awake" } })
keysTable.set(id, { server: id, hash: "fixture", joined: Date.now() })
const hellos: boolean[] = []
const announced: boolean[] = []
let downloads = 0, updates = 0
const listener = Bun.serve<AgentSocketData>({
  hostname: "127.0.0.1", port: 0,
  fetch(req, s) {
    if (new URL(req.url).pathname === "/agent/program") {
      downloads++
      return new Response(Buffer.from(program().bytes), { headers: { "x-ichor-sha256": program().sha } })
    }
    if (!s.upgrade(req, { data: { kind: "agent", server: id, keyHash: "fixture", ip: "127.0.0.1" } })) return new Response(null, { status: 400 })
  },
  websocket: { open: onOpen, close: onClose, message(ws, data) {
    const msg = JSON.parse(String(data))
    // The previously installed version does not include an update flag on reconnect.
    if (msg.t === "hello" && hellos.length === 2) {
      delete msg.updating
      data = JSON.stringify(msg)
    }
    onMessage(ws, data)
    if (msg.t === "updating") updates++
    if (msg.t === "hello") {
      hellos.push(conns.get(id)!.updating)
      announced.push(msg.updating === true)
    }
  } },
})
async function until(what: string, ok: () => boolean) {
  const end = performance.now() + 10_000
  while (!ok()) {
    assert.ok(performance.now() < end, what)
    await Bun.sleep(20)
  }
}
const dir = join(home, ".ichor/agent")
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, "config.json"), JSON.stringify({ server: id, origin: `http://127.0.0.1:${listener.port}` }))
writeFileSync(join(dir, "key"), "fixture")
// Shorten only the update grace period in the temporary first release.
const original = readFileSync(join(import.meta.dir, "../../src/agent.ts"), "utf8")
const first = original.replace("const UPDATE_DRAIN_MS = 10 * 60_000", "const UPDATE_DRAIN_MS = 1200")
assert.notEqual(first, original)
const installed = join(home, "agent.ts")
writeFileSync(installed, first)
writeFileSync(served, first)
const keep = Bun.spawn([process.execPath, installed, "keep"], {
  cwd: home, stdout: "ignore", stderr: "inherit", detached: true,
  env: { HOME: home, PATH: process.env.PATH, ICHOR_AGENT_PING_MS: "1000", ICHOR_AGENT_RETRY_MS: "100" },
})
const count = join(home, "calls")
const release = join(home, "release")
try {
  await until("initial connection", () => hellos.length === 1)
  const install = conns.get(id)!.install
  const active = runOnAgent(server, 'echo first >> "$COUNT"; until [ -f "$RELEASE" ]; do sleep 0.1; done; echo done',
    { COUNT: count, RELEASE: release }, "", 20_000)
  await until("first command started", () => existsSync(count))
  writeFileSync(served, original + "\n// intermediate release")
  conns.get(id)!.ws.terminate()
  await until("drain never started", () => updates === 1 && !!conns.get(id)?.updating)
  const next = runOnAgent(server, 'echo second >> "$COUNT"; echo ready', { COUNT: count }, "", 12_000)
  writeFileSync(served, original)
  const target = program().sha
  for (const n of [3, 4]) {
    conns.get(id)!.ws.terminate()
    await until("draining reconnect", () => hellos.length === n)
    assert.ok(conns.get(id)?.updating, "reconnect reopened a draining agent")
  }
  assert.deepEqual(hellos, [false, true, true, true], "update must block dispatch before welcome")
  assert.deepEqual(announced, [false, false, false, true])
  await Bun.sleep(1600)
  await until("missing heartbeat during update", () => get("server", id)?.agent?.metrics?.supervised === false)
  assert.equal(downloads, 0, "an active command outlived the update grace period")
  assert.equal(readFileSync(count, "utf8"), "first\n")
  assert.equal(pending.size, 1)
  writeFileSync(release, "")
  assert.equal((await active)?.out.trim(), "done")
  assert.equal((await next)?.out.trim(), "ready")
  assert.equal(downloads, 1)
  assert.equal(conns.get(id)?.version, target)
  assert.equal(conns.get(id)?.install, install)
  assert.equal(readFileSync(count, "utf8"), "first\nsecond\n")
  assert.equal(pending.size, 0)
  assert.equal(keep.exitCode, null)
  await until("missing watchdog on replacement", () => get("server", id)?.agent?.metrics?.supervised === true)
  console.log("Two reconnects preserved the update drain. The long command finished once, then the new version ran the queued command once.")
} finally {
  writeFileSync(release, "")
  try { process.kill(-keep.pid, "SIGKILL") } catch {}
  await keep.exited
  stop()
  await listener.stop(true)
  rmSync(home, { recursive: true, force: true })
}
