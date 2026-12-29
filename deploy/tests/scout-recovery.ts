/** Only the original scout with independent evidence may return to the queue. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-scout-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const clock = Date.now
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { clearProbeBackoffs, workerSlot, recoverWorker } = await import("../../src/engine/worker-start.ts")
  const { hash } = await import("../../src/engine/kept.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const { titles } = await import("../../src/t3.ts")
  let now = clock()
  Date.now = () => now
  const model = "antigravity/gemini-4-neon"
  const p = save("project", { id: "p", name: "Test", url: "https://example.invalid/test", branch: "main",
    servers: [], rule: "any", push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const load = { at: now, online: true, cores: 8, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 }
  const agent = { joined: now - 5000, connected: true }
  const s = save("server", { id: "delta", on: true, ssh: "delta.invalid", load, agent })
  const q: Kept = { id: "q", project: p.id, n: 89, state: "working", title: "Review", goal: "Read", round: 1, starts: 2, at: now - 1000 }
  save("quest", q)
  const t: KeptTask = { id: "scout", quest: q.id, n: 3, state: "waiting", title: "Research", role: "scout", brief: "Read", after: [], tries: 0 }
  const done = save("task", { ...t, n: 1, id: "other", role: "builder", state: "done", commit: "abc" })
  const branch = "ichor/q89-3-" + hash("2 ").slice(0,5)
  const read = () => get("task", t.id) as KeptTask
  // The clock moves by hand here, so the pause between lookups is over at each check.
  const check = () => { clearProbeBackoffs(); return recoverWorker(p, q, read().workerStart!, read()) }
  let calls = 0, remote = true, lost = false, checkout = "a", race = false, ambiguous = false
  byAgent.run = async (host, script) => {
    if (script.includes("thread list")) return { ok: true, out: ambiguous ? "{}" : "[]", err: "" }
    if (script.includes("@absent")) return { ok: true, out: "@ready\n" + (remote ? "@absent" : ""), err: "" }
    if (script.includes("@unclaimed")) {
      calls++
      if (race) save("task", { ...read(), workerStart: { ...read().workerStart!, token: "replacement" } } as KeptTask)
      return { ok: true, out: "@unclaimed " + checkout.repeat(64), err: "", lost }
    }
    throw Error("Unexpected command on " + host.id)
  }
  async function setup(task=t, host: Server=s) {
    save("task", task)
    await workerSlot(p,q,task).submission({ server: host.id, title: titles.party(q,task), branch,
      base: "origin/ichor/q89", model, had: 0 }, () => true).beforeSubmit()
    const record = read().workerStart!
    now = parseInt(record.token.slice(0,12),16) + 900_000
    save("server", { ...host, load: { ...load, at: now } })
    return record
  }
  const initial = await setup()
  await check()
  assert.equal(read().workerStart, initial)
  now += 20_000
  await check()
  assert.equal(read().workerStart, undefined)
  assert.equal(read().workerRepairs?.count, 1)
  assert.equal(read().tries, 0)
  assert.equal(read().workerRepairs?.scoutQueuedAt, now)
  assert.equal(get("task", done.id), done)
  assert.equal(calls, 2)
  console.log("Two independent checks released one missing scout, retaining completed work and tries.")
  const another = await setup(read())
  await check(); now += 30_000; await check()
  assert.equal(read().workerStart, another)
  for (const patch of [{ role: "builder" as const }, { files: ["file"] }, { tries: 1 }, { parked: { thread: "a", branch: "b" } }]) {
    const saved = await setup({ ...t, ...patch })
    await check(); now += 30_000; await check()
    assert.equal(read().workerStart, saved)
  }
  assert.equal(calls, 2)
  const saved = await setup()
  now -= 895_000
  await check()
  assert.equal(calls, 2)
  now += 895_000
  await check()
  now += 20_000; lost = true; await check()
  lost = false; now += 70_000; await check()
  assert.equal(read().workerStart, saved)
  remote = false; now += 20_000; await check()
  remote = true; now += 70_000; await check()
  checkout = "b"; now += 20_000; await check()
  assert.equal(read().workerStart, saved)
  ambiguous = true; now += 20_000; await check()
  ambiguous = false; now += 70_000; await check()
  assert.equal(read().workerStart, saved)
  race = true; now += 20_000; await check()
  assert.equal(read().workerStart?.token, "replacement")
  race = false
  const rental: Server = { ...s, id: "a37-123abc", ssh: null, rented: { project: p.id, state: "awake", instance: "instance", made: 1 } }
  save("server", rental)
  await setup(t, rental)
  await check(); now += 20_000; await check()
  assert.equal(read().workerStart, undefined)
  assert.equal(read().workerRepairs?.count, 1)
  const asleep = await setup(t, rental)
  save("server", { ...rental, rented: { ...rental.rented!, state: "asleep" } })
  const before = calls
  await check(); now += 20_000; await check()
  assert.equal(calls, before)
  assert.equal(read().workerStart, asleep)
  assert.ok(!wanted.has("instance"))
  console.log("Second attempts, writers, saved work, lost or changed evidence and sleeping rentals stayed protected.")
} finally {
  Date.now = clock
  rmSync(home, { recursive: true, force: true })
}
