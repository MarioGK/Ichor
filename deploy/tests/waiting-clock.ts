/** A partial plan can return to the Leader and have to wait for other quests. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-waiting-clock-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const realNow = Date.now
try {
  const { keepHour, autoCut } = await import("../../src/quests.ts")
  const { get, save, all, saveDeadline } = await import("../../src/store.ts")
  const { planning, planBlockers } = await import("../../src/engine/planning.ts")
  const { admitLine } = await import("../../src/engine/line.ts")
  const { HOUR, spent, nextHour } = await import("../../src/clock.ts")
  const at = 1_800_000_000_000, minute = 60_000
  let now = at
  Date.now = () => now
  const p = save("project", { id: "p", name: "Fixture", url: "", branch: "main", servers: [], rule: "any", push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const make = (n: number, fields: Partial<Kept> = {}): Kept => save("quest", {
    id: "q" + n, n, project: p.id, title: "Fixture", goal: "Finish the task", at, round: 1,
    state: "planning", clock: { from: at }, ...fields,
  } as Kept)
  const read = (q: Kept) => get("quest", q.id) as Kept
  const set = (q: Kept, fields: Partial<Kept>) => save("quest", { ...read(q), ...fields } as Kept) as Kept
  const task = (q: Kept, n: number, state: KeptTask["state"], fields: Partial<KeptTask> = {}) => save("task", {
    id: q.id + "-" + n, n, quest: q.id, state, title: "Part", brief: "Task", role: "builder", after: [],
    tries: state === "done" ? 1 : 0, ...fields,
  } as KeptTask)
  const tick = (q: Kept, elapsed: number) => {
    now = at + elapsed
    keepHour(p, read(q))
    return read(q)
  }

  // Elapsed times of the incident. Two finished tasks, one failed part,
  // then a Leader's waits-only response naming two prerequisites.
  const first = make(102), second = make(111)
  const after = [first.n, second.n], blockedAt = 1_681_792, cutAt = 3_600_418, stuckAt = 7_201_221
  const q = make(112, { began: at + 176_495, ready: at + 176_451, after, replanned: "One part needs another attempt.",
    events: [{ what: "planned", at: at + 176_451 }, { what: "done", n: 1, at: at + 1_164_469 },
      { what: "done", n: 2, at: at + 1_564_657 }, { what: "leader", at: at + 1_572_890 }] })
  const parts = [task(q, 1, "done"), task(q, 2, "done"), task(q, 3, "stuck", { tries: 2 })]
  now = at + blockedAt
  await planning(p, q)
  assert.deepEqual(read(q).behind, after)
  const before = read(q)
  const one = tick(q, cutAt)
  console.log("First deadline", JSON.stringify({ state: one.state, activeMs: spent(one), again: one.clock?.again ?? 0,
    cuts: one.events?.filter(e => e.step === "cut").length, tasks: parts.map(t => get("task", t.id)?.state) }))
  assert.equal(one.clock?.again, undefined, "A prerequisite wait must not consume the first hour or force another plan")
  assert.equal(spent(one), blockedAt)
  assert.equal(one.replanned, before.replanned)
  assert.deepEqual(one.events, before.events)
  save("quest", JSON.parse(JSON.stringify(one)))
  const two = tick(q, stuckAt)
  console.log("Second deadline after reload", JSON.stringify({ state: two.state, activeMs: spent(two), again: two.clock?.again ?? 0 }))
  assert.equal(two.state, "planning")
  assert.equal(spent(two), blockedAt)
  assert.equal(two.clock?.from, at)
  assert.deepEqual(parts.map(t => get("task", t.id)), parts)
  assert.equal(all("quest").length, 3)
  assert.equal(keepHour(p, two), false, "An unchanged wait must not write on every tick")

  set(first, { state: "delivered", ended: now })
  await planning(p, read(q))
  assert.deepEqual(read(q).behind, [second.n])
  assert.equal(spent(tick(q, stuckAt + minute)), blockedAt)
  set(second, { state: "delivered", ended: now })
  assert.equal(planBlockers(read(q)).length, 0)
  const resumedAt = now - at
  const resumed = tick(q, resumedAt)
  assert.equal(spent(resumed), blockedAt)
  assert.equal(spent(tick(q, resumedAt + minute)), blockedAt + minute)
  assert.equal(tick(q, resumedAt + HOUR.all - blockedAt - 1).clock?.again, undefined)
  assert.equal(tick(q, resumedAt + HOUR.all - blockedAt).clock?.again, 1, "The normal deadline still applies")
  console.log("One delivery kept the hold. Both deliveries resumed the remaining budget. Expiry at exactly 60 active minutes.")

  const blocker = make(200)
  const queued = make(201, { state: "working", began: at + 1, resuming: true, after: [blocker.n], clock: { from: at, again: 1, last: true } })
  const completed = task(queued, 1, "done")
  task(queued, 2, "waiting")
  now = at + 12 * minute
  admitLine()
  assert.deepEqual(read(queued).behind, [blocker.n])
  now += 2 * HOUR.all
  assert.equal(spent(read(queued)), 12 * minute, "A returning quest skips keepHour while waiting in line")
  set(blocker, { state: "delivered", ended: now })
  admitLine()
  assert.equal(read(queued).wait?.cause, "room", "The fixture has no workers")
  assert.equal(spent(read(queued), now + 3 * minute), 15 * minute, "A capacity wait counts again")
  set(queued, { anyway: true })
  admitLine()
  assert.equal(read(queued).resuming, undefined)
  assert.equal(read(queued).clock?.again, 1)
  assert.equal(read(queued).clock?.last, true)
  assert.deepEqual(get("task", completed.id), completed)
  assert.equal(tick(queued, 3 * HOUR.all).state, "stuck", "A second active hour must still end the quest")
  console.log("Admission wait, capacity change, existing retry limits and saved sibling passed.")

  // A dependency was saved, but the wait message hasn't been written yet.
  const prerequisite = make(300)
  const prior = { at: at + 35 * minute, zone: "UTC" }
  const recovering = make(301, { after: [300], replanned: "Repair the remaining work",
    clock: { from: at, last: true, owner: [{ from: at + minute, to: at + 3 * minute }] } })
  saveDeadline(recovering.id, 0, prior)
  task(recovering, 1, "done")
  task(recovering, 2, "stuck")
  assert.equal(spent(tick(recovering, 20 * minute)), 18 * minute)
  assert.equal(spent(tick(recovering, 90 * minute)), 18 * minute)
  assert.deepEqual(read(recovering).deadline, prior, "A saved wall-clock deadline must not move")
  assert.equal(read(recovering).clock?.last, true)
  assert.equal(read(recovering).state, "planning")
  const paused = set(recovering, { events: [{ what: "paused", at: at + 40 * minute }, { what: "resumed", at: at + 70 * minute }] })
  set(prerequisite, { state: "delivered", ended: now })
  const released = tick(paused, 90 * minute)
  assert.equal(spent(released, now + minute), 19 * minute, "Overlapping holds count only once")
  assert.deepEqual(nextHour(released.clock, now), { from: now, last: true })
  set(prerequisite, { state: "working", ended: undefined })
  tick(paused, 95 * minute)
  assert.equal(spent(tick(paused, 200 * minute)), 23 * minute, "A second prerequisite leaves earlier active work charged")
  set(recovering, { anyway: true })
  assert.equal(spent(tick(recovering, 200 * minute), now + minute), 24 * minute)
  console.log("Wait saved before its message, overlapping pauses, repeat waits, override, deadline and retry preservation passed.")

  const legacy = make(302, { after: [300], behind: [300], clock: { from: at, held: true, again: 1 },
    events: [{ what: "waits", cause: "quest", at: at + 17 * minute }] })
  assert.equal(spent(tick(legacy, 200 * minute)), 17 * minute, "Recover the old wait's start without granting a fresh hour")
  set(legacy, { events: [] })
  assert.equal(spent(tick(legacy, 210 * minute)), 17 * minute, "Event trimming cannot erase a persisted hold")
  set(prerequisite, { state: "delivered", ended: now })
  assert.equal(spent(tick(legacy, 210 * minute), now + minute), 18 * minute)
  assert.equal(read(legacy).clock?.again, 1)
  assert.equal(read(legacy).clock?.from, at)
  const stopped = make(303, { state: "stopped" })
  const waitingForOwner = make(304, { after: [stopped.n] })
  tick(waitingForOwner, 5 * minute)
  assert.equal(spent(tick(waitingForOwner, 3 * HOUR.all)), 5 * minute, "A stopped explicit prerequisite still blocks planning")
  set(stopped, { pushed: now })
  assert.equal(spent(tick(waitingForOwner, 3 * HOUR.all), now + minute), 6 * minute)
  console.log("Legacy hold, clipped event history and stopped prerequisite gates passed.")

  // A label, an old event or a same-number quest elsewhere cannot grant extra time.
  make(300, { project: "elsewhere", id: "other-workspace", state: "working" })
  for (const state of ["planning", "working"] as const) {
    const stale = make(state === "planning" ? 310 : 311, { state, after: [300], behind: [300],
      events: [{ what: "waits", cause: "quest", at: at + minute }] })
    task(stale, 1, "waiting")
    assert.equal(tick(stale, HOUR.all).clock?.again, 1, state + " must not freeze on a delivered or unrelated quest")
  }
  const active = make(320, { state: "working", after: [310], behind: [310], began: at + minute })
  const run = { started: at + minute, thread: "builder", link: "", model: "fixture", server: "fixture" }
  const live = task(active, 1, "running", { run })
  const activeResult = tick(active, 2 * HOUR.all)
  assert.equal(spent(activeResult), 2 * HOUR.all)
  assert.equal(activeResult.state, "working")
  assert.deepEqual(get("task", live.id), live)
  const workingLeader = make(321, { after: [310], behind: [310], leader: run })
  assert.equal(spent(tick(workingLeader, 25 * minute)), 25 * minute)
  console.log("Stale waits, workspace isolation and active work passed.")

  const partial = make(330, { state: "working", resuming: true, behind: [310], after: [310], began: at + minute })
  task(partial, 1, "done")
  task(partial, 2, "waiting")
  const count = all("quest").length
  autoCut.on = true
  try {
    const held = tick(partial, HOUR.cut + minute)
    assert.equal(held.rest, undefined)
    assert.equal(all("quest").length, count, "A dependency hold cannot spawn a follow-up")
    assert.equal(tick(partial, 2 * HOUR.all).state, "working")
    assert.equal(read(partial).clock?.again, undefined)
  } finally { autoCut.on = false }
  console.log("An opted-in automatic cut stays off during a real hold.")
} finally {
  Date.now = realNow
  rmSync(home, { recursive: true, force: true })
}
