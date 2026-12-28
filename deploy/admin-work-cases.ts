import assert from "node:assert/strict"
import type { Change } from "../src/capabilities/types.ts"
import type { Quest } from "../src/types.ts"
import type { AdminCase, AdminFixture } from "./admin-fixture.ts"

async function unavailable(f: AdminFixture, x: Change) {
  const plan = await f.preview(x)
  assert.equal(plan.status, "blocked")
  assert.ok(!plan.previewId, "A denied target received a usable preview")
}

async function execute(f: AdminFixture, x: Change) {
  const receipt = await f.execute(x)
  assert.equal(receipt.status, "verified", x.id)
  assert.equal(receipt.items[0]?.status, "verified", x.id)
  assert.ok(!JSON.stringify(receipt).includes(f.canary))
}

function move(what: string, initial: Partial<Quest>, verify: (q: Quest, f: AdminFixture) => void): AdminCase {
  const id = "move." + what
  return { id, async run(f) {
    const before = f.save("quest", { ...f.quest, ...initial })
    const elsewhere = f.read("quest", "q1")
    assert.equal(elsewhere.n, before.n)
    assert.notEqual(elsewhere.project, before.project)
    const value = what === "model" ? f.project.models.party : true
    await unavailable(f, { id, value, target: elsewhere.id })
    assert.deepEqual(f.read("quest", before.id), before)
    if (what === "pause") {
      const plan = await f.preview({ id, value, target: before.id })
      assert.ok(plan.previewId)
      const manual = f.save("quest", { ...before, goal: "Keep this manual edit" })
      assert.notEqual((await f.confirm(plan.previewId)).status, "verified")
      assert.deepEqual(f.read("quest", before.id), manual)
    }
    await execute(f, { id, value, target: before.id })
    const after = f.read("quest", before.id)
    assert.deepEqual(f.read("quest", elsewhere.id), elsewhere)
    assert.ok(after.events?.some(e => e.decision?.action === what && e.decision.actor.id === f.owner.id))
    if (what === "pause") assert.equal(after.goal, "Keep this manual edit")
    verify(after, f)
  } }
}

export const actionCases: AdminCase[] = [
  move("pause", { state: "asking" }, q => {
    assert.equal(q.state, "paused")
    assert.equal(q.before, "asking")
  }),
  move("resume", { state: "paused", before: "asking", clock: undefined }, q => {
    assert.equal(q.state, "asking")
    assert.equal(q.before, undefined)
    assert.ok(q.clock && q.clock.from >= q.at)
  }),
  move("again", { state: "stopped" }, q => {
    assert.ok(["posted", "planning"].includes(q.state))
    assert.equal(q.outcomeId, undefined)
  }),
  move("first", { state: "posted" }, q => assert.ok(q.first)),
  move("anyway", { state: "posted" }, q => assert.equal(q.anyway, true)),
  move("model", { state: "working", wants: { tier: "party", model: "waiting", models: [] } }, (q, f) => {
    assert.equal(q.instead?.party, f.project.models.party)
    assert.equal(q.wants, undefined)
  }),
  move("later", { state: "delivered", findings: [{ n: 1, open: true, rounds: [1], weight: "later", text: "Check labels" }] }, (q, f) => {
    assert.ok(q.laterQuest)
    assert.equal(q.findings?.[0]?.quest, q.laterQuest)
    const created = f.store.all("quest").filter(o => o.project === q.project && o.id !== q.id)
    assert.equal(created.length, 1)
    assert.equal(created[0]?.n, q.laterQuest)
  }),
]

export const workCases: AdminCase[] = [
  { id: "setting.god.routines.night", async run(f) {
    const other = f.read("project", "foreign")
    // A legacy workspace can have no explicit Angel. Editing care must leave it alone.
    const models = { ...f.project.models, judge: "" }
    f.save("project", { ...f.project, models })
    assert.notEqual(f.project.care, false)
    await execute(f, { id: "setting.god.routines.night", value: false })
    assert.equal(f.read("project", f.project.id).care, false)
    assert.deepEqual(f.read("project", f.project.id).models, models)
    assert.deepEqual(f.read("project", "foreign"), other)
  } },
  { id: "order.schedule", async run(f) {
    const { setSchedule } = await import("../src/schedules.ts")
    const before = setSchedule({ id: "memory", on: false, tz: "UTC" })
    const when = { days: [2, 4], at: "07:43" }
    await execute(f, { id: "order.schedule", value: { id: before.id, when } })
    const after = f.read("schedule", before.id)
    assert.deepEqual(after.when, when)
    assert.equal(after.on, false)
    assert.equal(after.next, undefined)
    await execute(f, { id: "order.schedule", value: { id: before.id, on: true } })
    assert.ok(f.read("schedule", before.id).next)
    await execute(f, { id: "order.schedule", value: { id: before.id, on: false } })
    const paused = f.read("schedule", before.id)
    assert.equal(paused.next, undefined)
    assert.deepEqual(paused.when, when)
    const { apply, wish } = await import("../src/god.ts")
    const send = (text: string) => {
      const note = wish(f.project, { text, by: f.owner.id })
      apply(f.project, [note], { reply: "Reviewed.", notes: [{ id: note.id, became: "answer" }],
        schedule: [{ name: "memory", on: true }] }, { ...f.run, thread: note.id })
    }
    send("Pause the memory schedule.")
    assert.deepEqual(f.read("schedule", before.id), paused)
    send("Enable the memory schedule.")
    assert.equal(f.read("schedule", before.id).on, true)
  } },
  { id: "order.habit", async run(f) {
    const h = f.save("habit", { ...f.habit, tidyOnly: true })
    await unavailable(f, { id: "order.habit", value: { id: h.id, tidyOnly: false } })
    const when = { days: [5], at: "11:30" }
    await execute(f, { id: "order.habit", value: { id: h.id, on: true, when } })
    const after = f.read("habit", h.id)
    assert.deepEqual(after.when, when)
    assert.ok(after.on && after.next && after.next > f.now)
    assert.equal(after.by, h.by)
    assert.equal(after.text, h.text)
    assert.equal(after.tidyOnly, true)
  } },
  { id: "order.todo", async run(f) {
    const t = f.todo
    const change = { id: "order.todo", value: { id: t.id, changed: t.changed, when: { after: f.quest.id } } }
    await unavailable(f, { ...change, value: { ...change.value, when: { after: "q1" } } })
    await unavailable(f, { ...change, value: { ...change.value, changed: t.changed - 1 } })
    assert.deepEqual(f.read("todo", t.id), t)
    await execute(f, change)
    const after = f.read("todo", t.id)
    assert.deepEqual(after.when, change.value.when)
    assert.ok(after.changed > t.changed)
    assert.equal(after.text, t.text)
    await unavailable(f, { ...change, value: { ...change.value, when: null } })
    assert.deepEqual(f.read("todo", t.id), after)
    const { todoScope, todoReview } = await import("../src/god/todo-review.ts")
    assert.equal(todoScope(f.project, [f.note]), "private")
    assert.equal(todoScope(f.project, [f.note, { ...f.note, by: f.member.id }]), "none")
    assert.equal(todoReview("none", [f.note], {}, undefined, {}, false), undefined)
    const { apply, wish } = await import("../src/god.ts")
    const text = "Follow up with the printer"
    const note = wish(f.project, { text, by: f.owner.id })
    apply(f.project, [note], { reply: "Saved.", notes: [{ id: note.id, became: "answer" }],
      todo: [{ text }] }, { ...f.run, thread: note.id })
    assert.ok(f.store.all("todo").some(item => item.project === t.project && item.text === text && item.state === "open"))
  } },
]
