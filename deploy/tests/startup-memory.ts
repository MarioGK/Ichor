/** Exercise live load ingestion and admission with a private store and a controlled clock. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-startup-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
const realNow = Date.now
try {
  const { get, save, show } = await import("../../src/store.ts")
  const { agentsFitOn, agentCapacity, crowd, heardLoad, place, reserve, restoreLoads, room, shopFits, wave } = await import("../../src/servers.ts")
  const { pressure } = await import("../../src/spread.ts")
  const base = 1_800_000_000_000
  let now = base
  Date.now = () => now
  const p = save("project", { id: "p", name: "Memory", url: "https://example.invalid/p.git", branch: "main",
    rule: "only", servers: ["west"], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const q = save("quest", { id: "q", n: 1, project: p.id, title: "Memory", goal: "Memory", state: "working", at: now, round: 1 })
  const run = (server: string, thread: string): Run => ({ server, thread, model: "m", link: "", started: now })
  const first = run("west", "one")
  const task = (n: number, r: Run) => save("task", { id: String(n), n, quest: q.id, title: "Memory", brief: "Memory",
    state: "running", tries: 1, after: [], run: r })
  task(1, first)
  task(2, run("east", "one"))
  const machine = (id: string) => show("server", { id, on: true, ssh: null })
  machine("west")
  machine("east")
  const west = () => get("server", "west")!
  const gb = 1048576
  const raw = (free = 2.5) => ({ sampledAt: now, average: 0, cores: 8, ticks: [0, 10, 0, 20],
    free: free * gb, total: 8 * gb, disk: 12 * gb, t3: true })
  const report = (free = 2.5) => heardLoad("west", raw(free))
  const fits = (slots: number, workshop: boolean) => {
    assert.equal(agentsFitOn(west()), slots)
    assert.equal(agentCapacity(p).slots, slots)
    assert.equal(room(west()) > 0, slots > 0)
    assert.equal("id" in place(p, q.id, undefined, undefined, true), slots > 0)
    assert.equal(shopFits(west()), workshop)
  }
  fits(0, false)
  now += 2_000
  report()
  fits(0, true)
  now += 2_000
  report()
  fits(0, true)
  const cpu = pressure(west()).cpu
  now += 6_000
  fits(0, true) // elapsed time alone cannot confirm the run
  report()
  assert.equal(agentsFitOn(west()), 1, "10s: measured 2.5 GB leaves one slot above the 1.6 GB margin")
  fits(1, true)
  assert.equal(pressure(west()).cpu, cpu)
  assert.equal(pressure(west()).memory, 1 - (2.5 - 0.6) / 8)
  task(3, first)
  assert.deepEqual(crowd("west", q.id), { agents: 1, siblings: 1, fresh: 1, memoryPending: 0 })
  heardLoad("east", raw())
  assert.equal(crowd("east").memoryPending, 1)

  const second = run("west", "two")
  task(4, second)
  fits(0, true)
  assert.equal(pressure(west()).memory, 1 - (2.5 - 1.2) / 8)
  now += 2_000
  report(2.1)
  fits(0, false)
  assert.equal(crowd("west").memoryPending, 1)
  now += 8_000
  report(2.1)
  fits(0, true)
  assert.equal(crowd("west").memoryPending, 0)
  now += 2_000
  report(1.5)
  fits(0, false)
  now += 2_000
  report(6)
  fits(7, true)

  const holds = Array.from({ length: 7 }, () => reserve("west", "[Q1] build"))
  const waves = await Promise.all(holds.slice(0, 6).map(() => wave("west")))
  let began = false
  const queued = wave("west").then(done => { began = true; return done })
  now += 61_000
  report(6)
  now += 2_000
  report(6)
  await Promise.resolve()
  assert.equal(began, false)
  assert.deepEqual(crowd("west", q.id), { agents: 9, siblings: 9, fresh: 7, memoryPending: 7 })
  fits(0, true)
  holds[0]!() // failed launch
  holds[0]!()
  waves[0]!()
  const finish = await queued
  fits(1, true)
  finish()
  for (const done of waves.slice(1)) done()
  for (const release of holds.slice(1)) release()
  fits(7, true)

  task(5, run("west", "three"))
  now += 11_000
  report()
  fits(0, true)
  now += 1_000
  report()
  fits(0, true)
  now += 2_000
  report()
  fits(1, true)
  machine("west")
  restoreLoads()
  fits(0, true) // cached load is usable, but no live evidence survives
  now += 2_000
  report()
  fits(0, true)
  now += 2_000
  report()
  fits(1, true)
  now += 13_000
  fits(0, true)
  const legacy = () => heardLoad("west", { ...raw(), sampledAt: undefined })
  legacy()
  now += 2_000
  legacy()
  fits(0, true)
  now += 27_000
  fits(1, true) // full 60-second fallback
  now += 33_000
  fits(0, false)

  task(6, run("west", "four"))
  now += 10_000
  report(1)
  const stamp = now
  now += 2_000
  for (const sampledAt of [stamp, stamp - 1, now - 61_000, now - 6_000, now + 1, NaN]) {
    heardLoad("west", { ...raw(7), sampledAt })
    fits(0, false)
  }
  now += 2_000
  report()
  fits(0, true)
  for (const bad of [{ free: NaN }, { free: Infinity }, { free: 9 * gb }, { total: 0 }, { cores: 0 },
    { disk: NaN }, { disk: 7 * gb }, { average: NaN }, { ticks: [NaN] }, { t3: false }]) {
    now += 2_000
    heardLoad("west", { ...raw(7), ...bad })
    fits(0, false)
  }
  now += 2_000
  report()
  fits(0, true)
  now -= 1_000
  fits(0, false)
  console.log("Startup memory: measured slot at 10s, staggered runs, seven holds, cache, fallback and invalid reports passed")
} finally {
  Date.now = realNow
  rmSync(home, { recursive: true, force: true })
}
