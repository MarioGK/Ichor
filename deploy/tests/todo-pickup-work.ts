import { deepStrictEqual, equal, ok } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Run } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-todo-pickup-work-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  const { apply } = await import("../../src/god.ts")
  const { all, get, save, savePeople } = await import("../../src/store.ts")
  const { setOwnerTodo, todosDue } = await import("../legacy-todos.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { docsFor, view } = await import("../../src/shared.ts")
  const { post } = await import("../../src/quests.ts")
  save("user", { id: "owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  save("user", { id: "guest", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
  const member = { id: "guest", owner: false, session: "guest" }
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const now = Date.now()
  const title = "Correct the account label"
  const goal = "Fix the spelling of Account in the navigation bar."
  let n = 0
  function fixture() {
    const p = save("project", {
      id: `pickup-${++n}`, name: `Pickup ${n}`, url: "https://example.invalid/project.git",
      branch: "main", rule: "any", servers: [], push: "ask", models,
    })
    savePeople(p.id, [member.id], [])
    const marker = `PRIVATE_PICKUP_${n}_END`
    const item = setOwnerTodo({ project: p.id, text: `${title} (${marker})` }, now)
    const m = todosDue(now + 1).find(w => w.todo?.id === item.id)
    ok(m, "an undated owner request must wake the idle God")
    equal(m.todo?.why, "now")
    const due = get("todo", item.id)!
    equal(due.pickup, true)
    equal(due.due?.note, m.id)
    const run: Run = { started: now + 2, thread: p.id, server: "local", link: "", model: models.god }
    const id = m.id
    const answer = {
      notes: [{ id, became: "quest" }],
      quests: [{ title, goal, notes: [id], small: true }],
      todo: [{ id: item.id, do: "done" }],
    }
    const quests = () => all("quest").filter(q => q.project === p.id)
    const current = () => get("todo", item.id)!
    function linked(qid: string) {
      equal(quests().length, 1)
      equal(current().state, "open")
      deepStrictEqual(current().when, { with: qid })
      equal(current().due, undefined)
      equal(current().pickup, undefined)
      equal(get("message", id)?.became?.quest, qid)
      ok(view(member, "quest", get("quest", qid)!))
      ok(!view(member, "message", get("message", id)!))
      ok(!JSON.stringify(docsFor(member)).includes(marker))
    }
    function blocked() {
      equal(current().state, "open")
      equal(current().due, undefined)
      equal(current().pickup, undefined)
      equal(current().when, undefined)
      equal(get("message", id)?.note, "done")
      const question = all("message").find(r => r.project === p.id && r.asks && r.todoOnly)
      ok(question?.text)
      ok(!view(member, "message", question))
      equal(todosDue(now + 10).some(w => w.todo?.id === item.id), false)
    }
    return { p, item, m, id, due, run, answer, quests, current, linked, blocked, marker }
  }

  {
    const { p, m, run, answer, quests, linked, marker, due, current } = fixture()
    deepStrictEqual(apply(p, [m], answer, run, now + 3), [])
    const q = quests()[0]!
    equal(q.state, "working")
    ok(q.notes?.includes(m.id) && q.words?.some(w => w.includes(marker)))
    const tasks = () => all("task").filter(t => t.quest === q.id)
    deepStrictEqual(tasks().map(t => [t.role, t.state, t.brief]), [["builder", "waiting", goal]])
    linked(q.id)
    apply(p, [m], answer, run, now + 4)
    linked(q.id)
    // Restore only the pre-closure documents, leaving the posted work intact.
    save("todo", due)
    save("message", m)
    apply(p, [m], { ...answer, quests: [{ title: "A completely different retry", goal: "Try again" }] }, run, now + 5)
    linked(q.id)
    equal(tasks().length, 1)
    save("todo", due)
    todosDue(now + 6)
    linked(q.id)
    // A closed wake can also survive without its due pointer.
    save("todo", { ...due, due: undefined })
    todosDue(now + 6)
    linked(q.id)
    save("quest", { ...get("quest", q.id)!, state: "delivered", ended: now + 7 })
    todosDue(now + 8)
    equal(current().state, "done")
    console.log("One waiting builder survived replay and scan recovery. Delivery settled the private to-do.")
  }

  for (const became of ["same", "steer"]) {
    const { p, m, id, run, linked, due, answer } = fixture()
    const q = post(p, { title, goal })
    apply(p, [m], { notes: [{ id, became, quest: q.n }] }, run, now + 3)
    linked(q.id)
    if (became === "steer") {
      save("todo", due)
      save("message", m)
      apply(p, [m], answer, run, now + 4)
      linked(q.id)
      equal(get("quest", q.id)?.better?.length, 1)
    }
  }

  {
    const { p, m, run, answer, quests, blocked } = fixture()
    post(p, { title, goal })
    const held = applyStep(p, [m], answer, run, true, now + 3)
    equal(held.follow?.kind, "near")
    equal(quests().length, 1)
    applyStep(p, [m], {
      ...answer, notes: [{ id: m.id, became: "quest", why: "Please do it again." }],
    }, { ...run, turn: held.turn }, true, now + 4)
    equal(quests().length, 1)
    blocked()
  }

  {
    const { p, m, id, run, answer, linked } = fixture()
    const q = post(p, { title: "Earlier title", goal: "An earlier request" })
    apply(p, [m], answer, { ...run, turn: {
      notes: [id], started: run.started, reads: 1, saveRetries: 0, refused: [],
      done: { quests: [{ n: q.n, notes: [id], title: q.title }] },
    } }, now + 3)
    linked(q.id)
  }

  // A "same" link lives on the note alone. Replaying a changed model
  // response must respect it even if the note was reopened during recovery.
  for (const note of ["open", "done"] as const) {
    const { p, m, run, answer, linked } = fixture()
    const q = post(p, { title: "Update navigation", goal: "Polish the menu" })
    save("message", { ...m, note, became: { kind: "same", quest: q.id } })
    apply(p, [m], answer, run, now + 3)
    linked(q.id)
  }

  {
    const { p, m, run, answer, blocked, quests, current, due } = fixture()
    const foreign = post(fixture().p, { title, goal })
    // A stored outcome from another workspace invalidates the whole turn, even on replay.
    const invalid = save("message", { ...m, note: "done", became: { kind: "quest", quest: foreign.id } })
    const messages = all("message").filter(r => r.project === p.id)
    equal(applyStep(p, [m], answer, run, false, now + 3).unhandled, true)
    deepStrictEqual(current(), due)
    deepStrictEqual(all("message").filter(r => r.project === p.id), messages)
    ok(!view(member, "message", invalid))
    equal(quests().length, 0)
    // A valid wake proposing a number with no local match must still ask the owner privately.
    save("message", m)
    apply(p, [m], { notes: [{ id: m.id, became: "same", quest: foreign.n }] }, run, now + 4)
    blocked()
    equal(quests().length, 0)
    deepStrictEqual(get("quest", foreign.id), foreign)
    console.log("A foreign outcome rejected the replay. A missing local target kept the pickup open with a private question.")
  }

  {
    const { p, m, run, answer, blocked, quests, marker } = fixture()
    const question = save("message", {
      id: `reply-${m.id}-${run.started}`, project: p.id, from: "god", at: now + 3,
      text: `Which menu should I change for ${marker}?`, asks: true, todoOnly: true,
    })
    apply(p, [m], answer, { ...run, started: now + 4 }, now + 5)
    equal(quests().length, 0)
    blocked()
    deepStrictEqual(all("message").filter(r => r.project === p.id && r.asks), [question])
    equal(get("message", m.id)?.became?.why, question.text)
  }

  for (const state of ["push?", "stopped"] as const) {
    const { p, m, id, run, quests, blocked } = fixture()
    const q = save("quest", { ...post(p, { title, goal }), state })
    const decision = state === "push?"
    apply(p, [m], {
      notes: [{ id, became: decision ? "steer" : "same", quest: q.n }],
      steer: decision ? [{ quest: q.n, do: "push", note: id }] : [],
    }, run, now + 3)
    equal(get("quest", q.id)?.state, state)
    equal(quests().length, 1)
    blocked()
  }

  {
    const { p, m, id, item, run, quests, blocked } = fixture()
    apply(p, [m], { reply: "Got it.", notes: [{ id, became: "answer" }], todo: [{ id: item.id, do: "done" }] }, run, now + 3)
    equal(quests().length, 0)
    blocked()
  }
  {
    const { p, m, item, run, answer, quests, current } = fixture()
    const edited = setOwnerTodo({ id: item.id, text: "Review the new icon", when: { at: now + 60_000 } }, now + 3)
    apply(p, [m], answer, run, now + 4)
    equal(quests().length, 0)
    deepStrictEqual(current(), edited)
  }
  {
    const { p, m, run, answer, current, quests } = fixture()
    const other = fixture()
    apply(other.p, [m], answer, run, now + 3)
    equal(other.quests().length, 0)
    equal(current().due?.note, m.id)
    const edited = setOwnerTodo({ id: current().id, text: "Replace the spelling request" }, now + 4)
    apply(p, [m], answer, run, now + 5)
    equal(quests().length, 0)
    deepStrictEqual(current(), edited)
  }
  console.log("Existing work reused. Ambiguity, stopped work, approval and acknowledgement stayed open. Owner edits won.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
