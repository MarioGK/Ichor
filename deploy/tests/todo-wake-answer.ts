import { deepStrictEqual, equal, ok } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Run, Todo } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-todo-wake-answer-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  const god = await import("../../src/god.ts")
  const { get, save, all } = await import("../../src/store.ts")
  const { todosDue } = await import("../../src/todos.ts")
  const owner = save("user", { id: "owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const now = Date.UTC(2026, 5, 1, 12)
  let n = 0

  type Kind = NonNullable<Message["became"]>["kind"]
  function turn(label: string, { old = false, sharedTag = false } = {}) {
    const project = save("project", {
      id: `p-${++n}`, name: `Lantern ${n}`, url: "https://example.invalid/lantern.git", branch: "main",
      rule: "any", servers: [], push: "ask", models,
    })
    const at = old ? now - 3 * 86_400_000 : now
    const todo = save("todo", {
      id: `td-${n}`, project: project.id, text: "Check the invoices", by: "god", state: "open",
      when: old ? undefined : { now: true }, order: 1, at, changed: at,
    })
    const wake = todosDue(now).find(m => m.todo?.id === todo.id)
    ok(wake, label)
    equal(wake.todo?.why, old ? "old" : "now", label)
    const due = get("todo", todo.id)!.due
    equal(due?.note, wake.id, label)
    const id = wake.id.slice(-6)
    const otherTag = sharedTag ? id : id === "abcdef" ? "123456" : "abcdef"
    const other = god.wish(project, {
      id: `other-${n}-${otherTag}`,
      text: "How is the garden?", by: owner.id, at: now,
    })
    const notes = [wake, other]
    const run: Run = { server: "local", thread: project.id, link: `t3://test/${n}`, model: models.god, started: now }

    function check(answer: Parameters<typeof god.apply>[2], wakeKind?: Kind, state: Todo["state"] = "open", otherKind?: Kind) {
      const left = god.apply(project, notes, answer, run, now + 1000)
      const kinds = [wakeKind, otherKind]
      deepStrictEqual(left.map(m => m.id), notes.filter((_, i) => !kinds[i]).map(m => m.id), label)
      for (const [i, note] of notes.entries()) {
        const saved = get("message", note.id)!
        equal(saved.note, kinds[i] ? "done" : "open", label)
        equal(saved.became?.kind, kinds[i], label)
      }
      const current = get("todo", todo.id)!
      equal(current.state, state, label)
      deepStrictEqual(current.due, wakeKind ? undefined : due, label)
      if (state === "open" && wakeKind && wakeKind !== "quest" && wakeKind !== "steer") equal(current.when, undefined, label)
      return current
    }
    return { id, wake, other, todo, project, check }
  }

  const reply = "The invoices are correct."
  const text = "Water the lemon tree"
  const action = (note: string) => [{ note, text }]
  {
    const { id, check } = turn("as answer with reply")
    check({ notes: [{ id, as: "answer" }], reply }, "answer", "open")
  }
  {
    const { id, check, project } = turn("to-do alone supports only the named answer")
    check({ notes: [{ id, as: "answer" }], todo: action(id) }, "answer", "open")
    ok(all("todo").some(t => t.project === project.id && t.text === text))
  }
  {
    const { other, check } = turn("ordinary answer leaves wake due")
    check({ notes: [{ id: other.id.slice(-6), as: "answer" }], reply: "It is green." }, undefined, "open", "answer")
  }
  {
    const { id, check } = turn("no evidence")
    check({ notes: [{ id, as: "answer" }] })
  }
  {
    const { id, check } = turn("question keeps the to-do open")
    check({ notes: [{ id, as: "answer" }], asks: true, reply: "Which month?" }, "answer")
  }
  {
    const { id, check } = turn("old wake stays open without date", { old: true })
    equal(check({ notes: [{ id, as: "answer" }], reply }, "answer").asked, now)
  }
  {
    const { id, check, todo } = turn("explicit drop wins over automatic completion")
    check({ notes: [{ id, as: "answer" }], todo: [{ note: id, id: todo.id, do: "drop" }] }, "answer", "dropped")
  }

  for (const fields of [
    { as: "unknown" }, { as: "dropped", why: "No longer needed" }, { as: "same", quest: 8 },
    { act: "answer" }, { become: "answer" }, { as: "Answer" }, { as: " answer " },
    { as: "answer: yes" }, { as: ["answer"] }, { as: true }, { became: ["answer"] },
    ...[null, undefined, false, "", "unknown", ["answer"]].map(became => ({ became, as: "answer" })),
  ]) {
    const { id, check } = turn(`invalid outcome ${JSON.stringify(fields)}`)
    check({ notes: [{ id, ...fields }], reply, todo: action(id) })
  }
  {
    const { id, check, project } = turn("real note outside the turn")
    const foreign = god.wish(project, { id: id === "fedcba" ? "654321" : "fedcba", text: "Another wish", at: now })
    check({ notes: [{ id: foreign.id, as: "answer" }], reply, todo: action(id) })
    equal(get("message", foreign.id)?.note, "open")
  }
  {
    const { wake, project, check } = turn("foreign full ID shares the wake tag")
    const id = (wake.id.startsWith("0") ? "1" : "0") + wake.id.slice(1)
    god.wish(project, { id, text: "Another wish", at: now })
    check({ notes: [{ id, as: "answer" }], reply, todo: action(wake.id) })
    equal(get("message", id)?.note, "open")
  }
  {
    const { id, other, check } = turn("combined tags identify neither note even with a to-do action")
    check({ notes: [{ id: `${id},${other.id.slice(-6)}`, became: "answer" }], reply, todo: action(id) })
  }
  {
    const { wake, check } = turn("exact full wake ID")
    check({ notes: [{ id: wake.id, as: "answer" }], reply }, "answer", "open")
  }
  {
    const { id, check } = turn("bracketed wake tag")
    check({ notes: [{ id: `[${id}]`, became: "answer" }], reply }, "answer", "open")
  }
  for (const outcome of [{ as: "answer" }, { became: "answer" }]) {
    const { id, check, project, other } = turn("foreign full id sharing the wake tag")
    const foreign = god.wish(project, { id: `0123456789abcdef01${id}`, text: "Another wish", at: now })
    check({ notes: [{ id: foreign.id, ...outcome }], reply })
    check({ notes: [{ id: foreign.id, ...outcome }], reply, todo: action(id) })
    equal(get("message", foreign.id)?.note, "open")
    const combined = `${id},${other.id.slice(-6)}`
    check({ notes: [{ id: combined, ...outcome }], reply })
    check({ notes: [{ id: combined, ...outcome }], reply, todo: action(id) })
    check({ notes: [{ id: `[${id}]`, ...outcome }], reply }, "answer", "open")

    const shared = turn("only a full id distinguishes notes with the same tag", { sharedTag: true })
    shared.check({ notes: [{ id: shared.id, ...outcome }], reply })
    shared.check({ notes: [{ id: `[${shared.id}]`, ...outcome }], reply })
    shared.check({ notes: [{ id: shared.wake.id, ...outcome }], reply }, "answer", "open")
  }
  for (const notes of [[{ as: "answer" }], [null], ["answer"], { as: "answer" }]) {
    const { id, check, project } = turn(`invalid notes ${JSON.stringify(notes)}`)
    check({ notes, reply, todo: action(id) })
    ok(all("todo").some(t => t.project === project.id && t.text === text))
  }
  {
    const { check, project } = turn("a to-do without a source cannot answer either note")
    check({ todo: [{ text }] })
    ok(!all("todo").some(t => t.project === project.id && t.text === text))
  }
  for (const notes of [undefined, []]) {
    const { id, check, project } = turn("an add alone cannot answer both notes")
    check({ todo: action(id), notes })
    ok(all("todo").some(t => t.project === project.id && t.text === text))
  }

  for (const became of ["answer", " answer: handled "]) {
    const { id, check } = turn(became)
    check({ notes: [{ id, became, as: "dropped" }], reply }, "answer", "open")
  }
  {
    const { id, check } = turn("canonical dropped takes precedence")
    const why = "No longer needed"
    equal(check({ notes: [{ id, became: "dropped", as: "answer", why }], reply }, "dropped", "dropped").closed, why)
  }
  {
    const { id, check, project } = turn("quest ties the open to-do to the new work")
    const current = check({
      notes: [{ id, became: "quest" }],
      quests: [{ title: "Audit invoices", goal: "Verify the totals", notes: [id] }],
    }, "quest")
    const quest = all("quest").find(q => q.project === project.id)
    ok(quest)
    deepStrictEqual(current.when, { with: quest.id })
  }
  for (const became of ["same", "steer"] as const) {
    const { id, check, project } = turn(became)
    const q = save("quest", {
      id: `q-${n}`, project: project.id, n: 8, title: "Invoices", goal: "Review invoices", state: "working", round: 1, at: now,
    })
    const current = check({ notes: [{ id, became, quest: q.n, as: "answer" }], reply }, became, "open")
    if (became === "steer") deepStrictEqual(current.when, { with: q.id })
  }
  console.log("To-do wake answers, note scope and canonical outcomes passed.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
