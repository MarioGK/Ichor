/** A bad download must not strand an awake rental after the quarantine expires. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentSocketData } from "../../src/agents/machine-state.ts"

const home = mkdtempSync("/tmp/ichor-rental-refresh-")
process.env.ICHOR_HOME = home
process.env.ICHOR_EMPTY = process.env.ICHOR_TEST = "1"
process.env.ICHOR_AGENT_PING_MS = "1000"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const served = join(home, "served.ts")
process.env.ICHOR_AGENT_PROGRAM = served
const { get, save } = await import("../../src/store.ts")
const { conns, keysTable, program, pending } = await import("../../src/agents/machine-state.ts")
const { downloadRetry, refreshIdleRental } = await import("../../src/agents/machine-refresh.ts")
const { onOpen, onMessage, onClose } = await import("../../src/agents/machine-socket.ts")
const { runOnAgent, stop } = await import("../../src/agents/machine.ts")
const id = "a37-123abc"
const server = save("server", { id, on: true, ssh: null, agent: { only: true, joined: Date.now() },
  rented: { instance: "fixture", made: Date.now(), project: "p", state: "awake" } })
keysTable.set(id, { server: id, hash: "fixture", joined: Date.now() })
let downloads = 0
const listener = Bun.serve<AgentSocketData>({
  hostname: "127.0.0.1", port: 0,
  fetch(req, s) {
    if (new URL(req.url).pathname === "/agent/program") {
      downloads++
      return new Response(downloads === 1 ? "wrong bytes" : Buffer.from(program().bytes), { headers: { "x-ichor-sha256": program().sha } })
    }
    if (!s.upgrade(req, { data: { kind: "agent", server: id, keyHash: "fixture", ip: "127.0.0.1" } })) return new Response(null, { status: 400 })
  },
  websocket: { open: onOpen, close: onClose, message: onMessage },
})
async function until(what: string, ok: () => boolean) {
  const end = performance.now() + 7_000
  while (!ok()) {
    assert.ok(performance.now() < end, what)
    await Bun.sleep(20)
  }
}
const dir = join(home, ".ichor/agent")
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, "config.json"), JSON.stringify({ server: id, origin: `http://127.0.0.1:${listener.port}` }))
writeFileSync(join(dir, "key"), "fixture")
// Shorten only the download quarantine in the temporary first release.
const original = readFileSync(join(import.meta.dir, "../../src/agent.ts"), "utf8")
const first = original.replace("const BAD_TTL_MS = 10 * 60_000", "const BAD_TTL_MS = 1200")
assert.notEqual(first, original)
const installed = join(home, "agent.ts")
writeFileSync(installed, first)
writeFileSync(served, original)
const keep = Bun.spawn([process.execPath, installed, "keep"], {
  cwd: home, stdout: "ignore", stderr: "inherit", detached: true,
  env: { HOME: home, PATH: process.env.PATH, ICHOR_AGENT_PING_MS: "1000", ICHOR_AGENT_RETRY_MS: "100" },
})
const release = join(home, "release")
const count = join(home, "calls")
try {
  const target = program().sha
  await until("agent did not report bad bytes", () => !!get("server", id)?.agent?.why?.includes("hash"))
  const initial = conns.get(id)!
  assert.ok(initial.retryUpdateAt && initial.retryUpdateAt > Date.now() + 9 * 60_000)
  initial.ws.terminate()
  await until("quarantine lost on hello", () => conns.get(id) !== initial && !!conns.get(id)?.retryUpdateAt)
  const old = conns.get(id)!
  const install = old.install
  assert.ok(!existsSync(join(dir, "versions", target + ".ts")))
  assert.equal(downloads, 1)
  await Bun.sleep(1600)
  assert.equal(conns.get(id), old)
  const idle = { ...get("server", id)!.agent!.metrics!, supervised: true, running: 0, sending: 0, receiving: 0, roundTripMs: 1 }
  let closes = 0
  const guard: typeof old = { ...old, retryUpdateAt: 1, ws: { close() { closes++ } } as typeof old.ws }
  for (const metrics of [undefined, { ...idle, supervised: false }, { ...idle, roundTripMs: 5000 },
    { ...idle, receiving: 1 }, { ...idle, sending: 1 }, { ...idle, running: 1 }]) {
    refreshIdleRental(guard, metrics)
    assert.equal(guard.updating, false)
  }
  refreshIdleRental({ ...guard, server: "not-a-rental" }, idle)
  assert.equal(closes, 0)
  downloadRetry(guard, target, "Agent failed to start.")
  assert.equal(guard.retryUpdateAt, undefined)
  downloadRetry(guard, target, "Ichor refused agent download (HTTP 503).")
  assert.ok(guard.retryUpdateAt)
  const active = runOnAgent(server, 'echo once >> "$COUNT"; until [ -f "$RELEASE" ]; do sleep 0.1; done; echo done',
    { COUNT: count, RELEASE: release }, "", 20_000)
  await until("first command started", () => existsSync(count))
  // Advance only the server's retry deadline. The real agent has already waited out its test quarantine.
  assert.ok(old.retryUpdateAt && old.retryUpdateAt > Date.now() + 9 * 60_000)
  old.retryUpdateAt = Date.now()
  refreshIdleRental({ ...old, retryUpdateAt: 1 }, idle)
  assert.equal(old.ws.readyState, WebSocket.OPEN, "a pending command must veto an idle report")
  await until("no busy heartbeat", () => get("server", id)?.agent?.metrics?.running === 1)
  assert.equal(conns.get(id), old)
  assert.equal(downloads, 1)
  writeFileSync(release, "")
  assert.equal((await active)?.out.trim(), "done")
  await until("idle rental stayed outdated after quarantine", () => conns.get(id)?.version === target)
  assert.equal(downloads, 2)
  assert.equal(conns.get(id)?.install, install)
  assert.equal(keep.exitCode, null)
  assert.equal(readFileSync(count, "utf8"), "once\n")
  assert.equal(pending.size, 0)
  assert.equal((await runOnAgent(server, "echo ready", {}, "", 5_000))?.out.trim(), "ready")
  console.log("Wrong bytes were rejected. One busy command finished once. The idle rental verified the second download and answered on the same installation.")
} finally {
  writeFileSync(release, "")
  try { process.kill(-keep.pid, "SIGKILL") } catch {}
  await keep.exited
  stop()
  await listener.stop(true)
  rmSync(home, { recursive: true, force: true })
}
