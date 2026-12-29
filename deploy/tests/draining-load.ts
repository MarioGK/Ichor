/** Restart with a connected draining rental, no cached load and no Agent 37 access. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-draining-")
for (const key of ["TS_KEY", "TS_KEY_FILE", "AGENT37_KEY", "AGENT37_KEY_FILE"]) delete process.env[key]
process.env.ICHOR_HOME = home
try {
  const { get, save, show } = await import("../../src/store.ts")
  const { agentsFitOn, byAgent, room, shopFits, watchServers, heardLoad } = await import("../../src/servers.ts")
  const { readableWorker } = await import("../../src/engine/worker-terminal.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const p = save("project", { id: "p", name: "Recovery", url: "https://example.invalid/p.git", branch: "main",
    rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const rental = { instance: "fixture", project: p.id, made: 1, state: "awake" as const, drain: true }
  const agent = { connected: true, joined: 1 }
  const machines: Record<string, Partial<Server>> = {
    drain: {}, missing: {}, offline: {}, asleep: { rented: { ...rental, state: "asleep" } },
    disabled: { rented: { ...rental, drain: undefined } }, disconnected: { agent: { ...agent, connected: false } },
    revoked: { agent: { ...agent, revoked: true } }, owned: { rented: undefined },
  }
  const changes: Record<string, Partial<Server>> = {
    sleep: machines.asleep!, disconnect: machines.disconnected!, revoke: machines.revoked!,
    replace: { rented: { ...rental, instance: "new" } }, rejoin: { agent: { ...agent, joined: 2 } },
    reassign: { rented: { ...rental, project: "other" } }, wake: { rented: { ...rental, made: 2 } },
    resume: { on: true, rented: { ...rental, drain: undefined } },
  }
  for (const id of [...Object.keys(machines), ...Object.keys(changes)])
    show("server", { id, on: false, ssh: null, rented: rental, agent, ...machines[id] })
  const read = (id: string) => get("server", id)!
  assert.equal(readableWorker(read("drain"), p), false)
  const probes: string[] = []
  byAgent.run = async (s, script) => {
    probes.push(s.id)
    if (s.id === "missing") return undefined
    if (changes[s.id]) show("server", { ...s, ...changes[s.id] })
    return { ok: script.includes("@load"), out: "@load 1 4 0 10 1 20\n@mem 4194304 8388608\n@disk 16777216\n@t3 " +
      (s.id === "offline" ? "000" : "200"), err: "" }
  }
  const controller = new AbortController()
  void watchServers(controller.signal)
  await Bun.sleep(20)
  assert.equal(readableWorker(read("drain"), p), true, "the connected draining worker stayed invisible after restart")
  assert.equal(read("drain").on, false)
  assert.equal(agentsFitOn(read("drain")), 0)
  assert.equal(room(read("drain")), 0)
  assert.equal(shopFits(read("drain")), false)
  assert.equal(read("offline").load?.online, false)
  assert.equal(read("missing").load, undefined)
  assert.deepEqual(probes.sort(), ["drain", "offline", "missing", ...Object.keys(changes)].sort())
  for (const id of Object.keys(changes)) assert.equal(read(id).load, undefined, id)
  assert.equal(wanted.size, 0)
  controller.abort()
  // A connected agent can still send a final measurement while model streams drain.
  const { privateTable } = await import("../../src/private-store.ts")
  const cache = privateTable("server_loads")
  show("server", { id: "late", ssh: null, on: true })
  heardLoad("late", { sampledAt: Date.now(), average: 0, cores: 4, ticks: [1, 1, 1, 1], free: 4194304, total: 8388608, disk: 16777216, t3: true })
  assert.equal(cache.get("late"), undefined, "Shutdown must not queue another server_loads write")
  console.log("No cached telemetry after the drain began.")
  console.log("Connected draining worker readable after restart, 0 slots, 0 wakes. Changed identities and unavailable agents stayed protected.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
