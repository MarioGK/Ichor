import { deepStrictEqual, equal, ok } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-todo-progress-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  const god = await import("../../src/god.ts")
  const { save, get, all, listen } = await import("../../src/store.ts")
  const { applyGodTodos, todosDue, setOwnerTodo, clearHeardTodoNews } = await import("../../src/todos.ts")
  const owner = save("user", { id: "owner", name: "Alex", email: "a@test.invalid", role: "owner", at: 1 })
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const workspace = (id: string) => save("project", { id, name: id, url: "https://example.invalid/test.git",
    branch: "main", rule: "any", servers: [], push: "ask", models })
  const p = workspace("progress")
  let now = Date.UTC(2026, 5, 1, 12)
  const note = (text: string, project = p) => god.wish(project, { text, by: owner.id, at: ++now })
  const apply = (m: Message, todo: unknown[], project: Project = p) => applyGodTodos(project, todo, {
    notes: [m], firstNote: m, turnStarted: m.at, now: ++now, tz: "UTC", noteOf: () => m,
    inWakeTurn: !!m.todo, wakeTodoId: m.todo?.id, doneTodos: [], newQuests: [],
  })
  const rows = () => all("todo").filter(t => t.project === p.id)
  const find = (text: string) => rows().find(t => t.text === text)!
  const wishes = workspace("wishes")
  const original = note("Build a dashboard", wishes)
  const incoming = () => all("todo").filter(t => t.project === wishes.id && t.state === "open")
  deepStrictEqual(incoming().map(t => [t.from, t.text]), [[original.id, original.text]], "visible on arrival")
  const id = incoming()[0]!.id
  const run = { server: "local", thread: wishes.id, link: "t3://test/wishes", model: models.god, started: ++now }
  god.buildTurn(wishes, [original], "", { on: false, skills: [] }, undefined)
  equal(get("todo", id)?.state, "open")
  const clarify = { reply: "Which metrics?", asks: true, notes: [{ id: original.id, became: "answer" }] }
  god.apply(wishes, [original], clarify, run, ++now)
  god.wish(wishes, { id: original.id, text: original.text, by: owner.id })
  todosDue(++now)
  deepStrictEqual(incoming().map(t => t.id), [id], "clarification and replay keep the same entry")
  const question = all("message").find(m => m.project === wishes.id && m.asks)!
  const detail = god.wish(wishes, { text: "Show daily sales", by: owner.id, at: ++now,
    re: { message: question.id, from: "god", text: question.text } })
  god.apply(wishes, [detail], {
    reply: "Started.", notes: [{ id: detail.id, became: "quest" }],
    quests: [{ title: "Sales dashboard", goal: "Show daily sales", notes: [detail.id] }],
  }, { ...run, started: ++now }, ++now)
  ok(all("quest").some(q => q.notes?.includes(detail.id)))
  deepStrictEqual(incoming(), [], "the clarification's quest takes over the original wish")
  console.log("Owner wish visible on arrival, during processing and clarification, removed on posting.")

  const lookup = note("Explain the report", wishes)
  god.apply(wishes, [lookup], {
    reply: "Which report?", asks: true, notes: [{ id: lookup.id, became: "answer" }],
  }, { ...run, started: ++now }, ++now)
  const prompt = get("message", get("message", lookup.id)!.became!.replyId!)!
  const choice = god.wish(wishes, { text: "Daily sales", by: owner.id, at: ++now,
    re: { message: prompt.id, from: "god", text: prompt.text } })
  deepStrictEqual(incoming().map(t => t.from).sort(), [lookup.id, choice.id].sort(), "both pending until answered")
  god.apply(wishes, [choice], {
    reply: "It totals sales by day.", notes: [{ id: choice.id, became: "answer" }],
  }, { ...run, started: ++now }, ++now)
  equal(get("message", get("message", choice.id)!.became!.replyId!)?.text, "It totals sales by day.")
  deepStrictEqual(incoming(), [], "a direct answer after clarification clears the original wish and reply")

  const q = save("quest", { id: "ship", n: 1, project: p.id, title: "Ship", state: "stuck", goal: "ship", round: 1, at: now })
  const start = note("Ship and then check logs")
  const entries = [{ text: "Ship", when: "with 1" }, { text: "Check logs", when: "after 1" }]
  equal(apply(start, entries).lines.length, 2)
  equal(apply(start, entries).lines.length, 0)
  const status = note("Any progress?")
  equal(apply(status, [{ id: find("Ship").id, do: "done", why: "delivered" },
    { text: "Check logs", do: "done", why: "checked" }]).lines.length, 0)
  equal(todosDue(++now).length, 0)
  save("quest", { ...q, state: "stopped", ended: ++now })
  const stopped = todosDue(++now)
  equal(stopped.length, 2)
  for (const m of stopped) save("message", { ...m, note: "done", became: { kind: "steer", quest: q.id } })
  equal(todosDue(++now).length, 0)
  equal(todosDue(++now).length, 0)
  deepStrictEqual(find("Ship").when, { with: q.id })
  deepStrictEqual(find("Check logs").when, { after: q.id })
  save("quest", { ...q, state: "delivered", ended: ++now })
  const live = apply(note("Status now?"), [])
  deepStrictEqual(live.lines.map(l => l.what).sort(), ["done", "due"])
  equal(find("Ship").state, "done")
  equal(find("Check logs").due?.why, "live")
  equal(apply(status, []).lines.length, 0)
  equal(todosDue(++now).length, 0)
  const wake = get("message", find("Check logs").due!.note!)!
  save("message", { ...wake, note: "done", became: { kind: "answer" } })
  save("message", { id: `reply-${wake.id}-${now}`, project: p.id, from: "god", text: "Done.", at: ++now })
  todosDue(++now)
  equal(find("Check logs").state, "open")
  equal(apply(note("Done: Check logs"), [{ text: "Check logs", do: "done" }]).applied, 1)
  equal(find("Check logs").closed, "Confirmed by the owner")

  const foreign = workspace("foreign")
  save("quest", { ...q, id: "elsewhere", project: foreign.id, state: "delivered", title: "Private title" })
  save("todo", { id: "missing", project: p.id, text: "Missing", state: "open", by: "god",
    order: 3, when: { with: "elsewhere" }, at: now, changed: now })
  deepStrictEqual(todosDue(++now), [], "a foreign quest is not a missing local quest")
  equal(find("Missing").due, undefined)
  save("todo", { ...find("Missing"), when: { with: "absent" } })
  const missing = todosDue(++now)
  equal(missing.length, 1)
  ok(!missing[0]!.text.includes("Private title"))
  equal(find("Missing").state, "open")

  const dated = note("Review twice")
  const times = ["2026-06-02 10:00", "2026-06-03 10:00"].map(when => ({ text: "Review", when }))
  apply(dated, times)
  equal(apply(dated, times).lines.length, 0)
  equal(rows().filter(t => t.text === "Review").length, 2)
  const first = find("Review")
  const edited = setOwnerTodo({ id: first.id, text: "Review production", when: { at: now + 600_000 } }, ++now)
  equal(apply(dated, times).lines.length, 0, "replay cannot recreate the pre-edit item")
  equal(rows().filter(t => t.text === "Review").length, 1)
  for (const when of [null, "after 999", "now", "2026-02-30 10:00", "2026-06-04 10:00", "with 1"]) {
    apply(note("Status?"), [{ id: edited.id, text: "Old title", when }, { text: edited.text, when }])
    deepStrictEqual(get("todo", edited.id), edited)
  }
  setOwnerTodo({ id: edited.id, state: "dropped" }, ++now)
  apply(dated, [{ id: edited.id, do: "keep" }, { text: edited.text }])
  equal(find(edited.text).state, "dropped")

  const remind = note("Remind me to call Sam")
  apply(remind, [{ text: remind.text, when: "now" }])
  const [alarm] = todosDue(++now)
  ok(alarm)
  save("message", { ...alarm, note: "done", became: { kind: "answer" } })
  save("message", { id: `reply-${alarm.id}-${now}`, project: p.id, from: "god", todoOnly: true,
    text: "Reminder: Call Sam!", at: ++now })
  equal(todosDue(++now).length, 0)
  equal(find(remind.text).state, "done")
  equal(todosDue(++now).length, 0)
  equal(all("message").filter(m => m.todos?.some(l => l.what === "done" && l.text === remind.text)).length, 1)

  const repeat = note("Check the backup")
  apply(repeat, [{ text: repeat.text, when: "now" }])
  const [check] = todosDue(++now)
  ok(check)
  god.apply(p, [check], {
    reply: "I checked it.", notes: [{ id: check.id, became: "answer" }],
    todo: [{ id: check.todo!.id, do: "done", why: "success" }],
  }, { server: "local", thread: p.id, link: "t3://test/progress", model: models.god, started: now }, ++now)
  equal(find(repeat.text).state, "open")
  equal(find(repeat.text).due, undefined)
  apply(repeat, [{ text: repeat.text, when: "now" }])
  equal(todosDue(++now).length, 0, "replayed answer does not wake twice")
  const confirmation = note("Mark Check the backup done")
  equal(apply(confirmation, [{ id: check.todo!.id, do: "done" }]).applied, 1)
  equal(find(repeat.text).state, "done")

  // A wish must be visible before the quest exists. Posting transfers only
  // that wish, without a misleading completion line for undelivered work.
  const requestId = "print-button-request"
  const events: string[] = []
  let staged = ""
  const stop = listen(c => {
    if ("gone" in c) {
      if (c.kind === "todo" && c.gone === staged) events.push("removed")
    } else if (c.kind === "todo" && c.doc.from === requestId && !staged) {
      staged = c.doc.id
      events.push(c.doc.state)
    } else if (c.kind === "quest" && c.doc.notes?.includes(requestId) && !events.includes("posted")) {
      events.push("posted")
    }
  })
  const request = god.wish(wishes, { id: requestId, text: "Add a print button and send instructions later", by: owner.id, at: ++now })
  deepStrictEqual(events, ["open"])
  god.apply(wishes, [request], {
    reply: "Started the print button.",
    notes: [{ id: request.id, became: "quest" }],
    quests: [{ title: "Add print button", goal: "Print from the toolbar", notes: [request.id] }],
    todo: [{ note: request.id, text: "Add print button" }, { note: request.id, text: "Send instructions later" }],
  }, { server: "local", thread: wishes.id, link: "t3://test/wishes", model: models.god, started: now }, ++now)
  stop()
  deepStrictEqual(events, ["open", "posted", "removed"])
  equal(get("todo", staged), undefined)
  deepStrictEqual(all("todo").filter(t => t.from === request.id).map(t => t.text), ["Send instructions later"])
  ok(!all("message").some(m => m.todos?.some(l => l.text === "Add print button")))

  const held = note("Build a new menu", wishes)
  const pending = all("todo").filter(t => t.from === held.id)
  equal(pending.length, 1)
  todosDue(++now)
  equal(get("todo", pending[0]!.id)?.state, "open")
  save("quest", { ...q, project: wishes.id, id: "menu", n: 50, state: "posted", title: "Menu", notes: [held.id] })
  todosDue(++now)
  equal(get("todo", pending[0]!.id), undefined, "recover a crash after posting and before handoff")
  equal(todosDue(++now).length, 0)

  const full = workspace("full")
  const batch = note("Record all", full)
  const long = "Review ".repeat(30) + "except staging"
  const secret = ["sk_live", "1234567890abcdef"].join("_")
  const many = [...Array.from({ length: 34 }, (_, i) => ({ text: `Work ${i}` })), { text: long }, { text: `Hide ${secret}` }]
  apply(batch, many, full)
  equal(all("todo").filter(t => t.project === full.id).length, 20)
  const missed = get("project", full.id)!.todoMissed!
  equal(missed.length, 16)
  ok(missed.includes(long) && missed.includes("Work 20") && missed.includes("Work 33"))
  clearHeardTodoNews(full.id, undefined, missed)
  apply(batch, many, full)
  const notices = all("message").filter(m => m.project === full.id && m.id.startsWith("todo-limit-"))
  equal(notices.length, 16)
  ok(notices.every(m => m.todoOnly && !m.text.includes(secret)))
  ok(notices.some(m => m.text.includes(long)))
  console.log("To-do progress, wake recovery, owner edits, conflicting dates and private overflow passed.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
