import { deepStrictEqual, equal, match, ok } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Todo } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-todo-pickup-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  await import("../../src/god.ts")
  const { all, get, save, remove } = await import("../../src/store.ts")
  const { post } = await import("../../src/quests.ts")
  const { ownerOnlyMessage } = await import("../../src/member-privacy.ts")
  const { applyGodTodos, buildTodoState, clearHeardTodoNews, OLD_MS, setOwnerTodo, todoClock, todosDue, todoWakeId } =
    await import("../../src/todos.ts")
  let now = Date.UTC(2026, 11, 26, 12)
  todoClock.now = () => now
  const p = save("project", {
    id: "pickup", name: "Pickup", url: "https://example.invalid/project.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" },
  })
  const project = p.id
  const current = (t: Todo) => get("todo", t.id)!
  const wakeId = (t: Todo) => todoWakeId(t.id, `pickup:${t.id}`)
  const first = setOwnerTodo({ project, text: "Fix account spelling" })
  const second = setOwnerTodo({ project, text: "Review navigation", when: null })
  const top = setOwnerTodo({ id: second.id, top: true })
  const duplicate = setOwnerTodo({ project, text: "Fix account spelling!" })
  equal(duplicate.id, first.id)
  clearHeardTodoNews(project, buildTodoState(p, "UTC").heardNews)
  const wakes = todosDue()
  deepStrictEqual(wakes.map(m => m.id), [wakeId(top), wakeId(first)])
  for (const t of [top, first]) {
    const m = get("message", wakeId(t))!
    deepStrictEqual(m.todo, { id: t.id, why: "now" })
    ok(ownerOnlyMessage(m))
    match(m.text, /existing quest/)
    match(m.text, /approvals/)
    equal(current(t).order, t.order)
    equal(current(t).pickup, true)
    equal(current(t).due?.note, m.id)
  }
  deepStrictEqual(todosDue(), [])
  console.log("Two undated requests woke once in displayed order after owner news cleared.")

  // Reload serialized documents in reverse order, then interrupt each side of the note write.
  for (const kind of ["todo", "message"] as const) {
    const docs = all(kind)
    for (const d of docs) remove(kind, d.id)
    for (const d of docs.reverse()) save(kind, JSON.parse(JSON.stringify(d)))
  }
  now++
  deepStrictEqual(todosDue(), [])
  save("todo", top)
  remove("message", wakeId(first))
  deepStrictEqual(todosDue().map(m => m.id), [wakeId(first)])
  equal(current(top).due?.note, wakeId(top))
  equal(current(first).due?.note, wakeId(first))
  setOwnerTodo({ id: first.id, text: "Fix profile spelling" })
  deepStrictEqual(todosDue(), [])
  match(get("message", wakeId(first))!.text, /Fix profile spelling/)
  const failed = save("message", { ...get("message", wakeId(first))!, state: "failed", missed: 3 })
  setOwnerTodo({ id: first.id, top: true })
  deepStrictEqual(todosDue(), [])
  deepStrictEqual(get("message", failed.id), failed)
  equal(current(first).pickup, true)

  const q = post(p, { title: top.text, goal: top.text, notes: [wakeId(top)] })
  save("message", { ...failed, state: undefined, note: "done", became: { kind: "answer", why: "Which account?" } })
  deepStrictEqual(todosDue(), [])
  equal(get("message", wakeId(top))?.became?.quest, q.id)
  deepStrictEqual(current(top).when, { with: q.id })
  equal(current(top).pickup, undefined)
  equal(current(first).state, "open")
  equal(current(first).pickup, undefined)
  equal(current(first).due, undefined)
  setOwnerTodo({ id: first.id, top: true })
  now += OLD_MS + 1
  deepStrictEqual(todosDue(), [])
  console.log("Reload, interrupted writes, failed note, quest handoff and settled question preserved one attempt.")

  const legacy = save("todo", {
    id: "legacy", project, by: "you", text: "Legacy", state: "open", at: now, changed: now, order: 10,
  })
  equal(setOwnerTodo({ project, text: "Legacy!" }).pickup, undefined)
  applyGodTodos(p, [{ text: "Follow up" }], {
    notes: [failed], firstNote: failed, turnStarted: now, inWakeTurn: false,
    newQuests: [], doneTodos: [], noteOf: () => undefined, tz: "UTC",
  })
  const follow = all("todo").find(t => t.by === "god")!
  ok(follow)
  equal(follow.pickup, undefined)
  const after = setOwnerTodo({ project, text: "After navigation", when: { after: q.id } })
  const at = now + 60_000
  const dated = setOwnerTodo({ project, text: "Later", when: { at } })
  deepStrictEqual(todosDue(), [])
  const cancel = setOwnerTodo({ project, text: "Cancel" })
  const move = setOwnerTodo({ project, text: "Move" })
  const repeat = setOwnerTodo({ project, text: "Repeat" })
  equal(todosDue().length, 3)
  setOwnerTodo({ id: cancel.id, state: "dropped" })
  setOwnerTodo({ id: move.id, when: { at } })
  setOwnerTodo({ project, text: repeat.text, when: { after: q.id } })
  for (const t of [cancel, move, repeat]) {
    equal(current(t).pickup, undefined)
    equal(current(t).due, undefined)
    equal(get("message", wakeId(t))?.note, "done")
  }
  deepStrictEqual(todosDue(), [])
  now = at
  deepStrictEqual(todosDue().map(m => m.todo?.id), [dated.id, move.id])
  save("quest", { ...q, state: "delivered", ended: now })
  deepStrictEqual(todosDue().map(m => m.todo?.id), [after.id, repeat.id])
  equal(current(top).state, "done")
  now += OLD_MS
  deepStrictEqual(todosDue().map(m => m.todo?.id), [legacy.id, follow.id])
  console.log("Cancellation, rescheduling, delivery, legacy entries and God follow-ups respected their triggers.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
