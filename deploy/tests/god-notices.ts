import { deepStrictEqual, equal, ok, throws } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Run } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-god-notices-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  const god = await import("../../src/god.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { all, get, save, listen } = await import("../../src/store.ts")
  const { habitsDue } = await import("../../src/habits.ts")
  const { todosDue } = await import("../../src/todos.ts")
  const { view, resolveReply } = await import("../../src/shared.ts")
  const { shown } = await import("../../src/saying.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  const now = Date.now()
  const owner = { id: "owner", owner: true, session: "a" }
  const member = { id: "member", owner: false, session: "b" }
  const guest = { id: "guest", owner: false, session: "c" }
  for (const me of [owner, member, guest]) {
    save("user", { id: me.id, name: me.id, email: me.id + "@test.invalid", role: me.owner ? "owner" : "guest", at: 1 })
  }
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const p = save("project", { id: "garden", name: "Garden", members: [member.id], models,
    rule: "any", servers: [], push: "ask", branch: "main", url: "https://example.invalid/garden.git" })
  const other = save("project", { ...p, id: "pond", name: "Pond" })
  const q = save("quest", { id: "local", project: p.id, n: 7, title: "Mint", goal: "Grow mint", state: "working", round: 1, at: now })
  save("quest", { ...q, project: other.id, n: 8, id: "foreign" })
  const run: Run = { server: "local", thread: p.id, link: "t3://test/garden", model: models.god, started: now }
  const retry = { ...run, started: now + 12345 }
  const notices = () => all("message").filter(m => m.notice)
  const replies = (m: Message) => all("message").filter(r => r.id.startsWith(`reply-${m.id}-`))
  const needs = () => openNeeds({ projects: [p], quests: [q], messages: all("message"), users: all("user") })
  let seq = 0
  function due(pickup = false) {
    const id = "water-" + ++seq
    save("todo", { id, project: p.id, text: "Check the soil", state: "open", order: seq, at: now, changed: now,
      ...(pickup ? { by: "you", pickup: true } as const : { by: "god", when: { now: true } } as const) })
    const m = todosDue(now).find(m => m.todo?.id === id)
    ok(m)
    return m
  }

  for (const kind of ["message", "progress", "warning", "request"]) {
    const m = due()
    const pending = get("todo", m.todo!.id)!
    // A notice settles this wake without proving that anyone checked the soil.
    const checkSettlement = () => {
      const current = get("todo", pending.id)
      equal(current?.state, "open")
      equal(current?.due, undefined)
      equal(current?.when, undefined)
    }
    const request = kind === "request"
    const notice = { kind, text: `Private soil ${kind} token=abc123456`, quest: 7,
      to: member.id, project: other.id, order: "delete", asks: !request, question: "approve" }
    equal(shown(JSON.stringify({ notice })), "")
    const changes: string[] = []
    const off = listen(c => {
      if (c.kind === "message" && "doc" in c) {
        if (c.doc.notice) changes.push("notice")
        if (c.doc.id === m.id && c.doc.note === "done") changes.push("close")
      }
    })
    const answer = { notice, reply: "Duplicate public text", asks: !request, answers: ["Water mint", "Water mint", 3, "Wait"],
      steer: [{ do: "delete", note: m.id, quest: 7 }], tell: [{ god: other.name, text: "Do not send" }] }
    deepStrictEqual(god.apply(p, [m], answer, run), [])
    off()
    deepStrictEqual(changes, ["notice", "close"])
    const [r] = replies(m)
    ok(r)
    deepStrictEqual(r.notice, { kind, quest: q.id })
    equal(r.text, `Private soil ${kind} token=(hidden)`)
    equal(r.from, "god")
    equal(r.project, p.id)
    equal(r.ownerOnly, true)
    equal(r.todoOnly, true)
    equal(r.quest, undefined)
    equal(r.to, undefined)
    equal(r.question, undefined)
    equal(r.asks, request)
    deepStrictEqual(r.answers, request ? ["Water mint", "Wait"] : undefined)
    equal(get("message", m.id)?.became?.kind, "answer")
    checkSettlement()
    equal(view(owner, "message", r)?.text, r.text)
    for (const reader of [member, guest]) {
      equal(view(reader, "message", r), undefined)
      throws(() => resolveReply(reader, { message: r.id }, p.id))
    }
    // Restore exactly the documents present after saving the reply but before closing.
    save("todo", pending)
    save("message", m)
    deepStrictEqual(god.apply(p, [m], { reply: "Changed retry" }, retry), [])
    checkSettlement()
    equal(get("message", m.id)?.note, "done")
    // After a crash between close and settlement, the scanner consumes the same wake.
    save("todo", pending)
    todosDue(now + 1)
    checkSettlement()
    god.apply(p, [m], answer, retry)
    deepStrictEqual(replies(m), [r])
  }
  equal(notices().length, 4)
  equal(all("message").some(m => m.text === "Duplicate public text" || m.project === other.id), false)
  deepStrictEqual(get("quest", q.id), q)
  const ask = notices().find(m => m.asks)!
  const need = needs().find(n => n.message === ask.id)
  deepStrictEqual(need?.answers.map(a => [a.do, a.text]), [["say", "Water mint"], ["say", "Wait"]])
  const response = god.wish(p, { by: owner.id, text: "Water mint", at: ask.at + 1, re: resolveReply(owner, { message: ask.id }, p.id) })
  equal(view(member, "message", response), undefined)
  equal(needs().some(n => n.message === ask.id), false)
  const human = god.wish(p, { by: member.id, text: "What's growing?" })
  ok(view(member, "message", human))
  const context = (m: Message) => god.buildTurn(p, [m], "", { on: false, skills: [] }, undefined).message
  ok(context(response).includes("Private soil"))
  ok(!context(human).includes("Private soil"))

  const wake = due()
  const valid = { kind: "warning", text: "Dry soil" }
  for (const notice of [null, [valid], {}, { ...valid, kind: "approve" }, { ...valid, text: " " },
    { ...valid, text: "a".repeat(8001) }, ...[0, -1, 1.5, "7", 8, 99, null].map(quest => ({ ...valid, quest }))]) {
    god.apply(p, [wake], { notice }, run)
    equal(get("message", wake.id)?.note, "open")
  }
  god.apply(p, [wake], { notice: valid, notes: [{ id: human.id, became: "answer" }] }, run)
  const forged = { ...human, todo: wake.todo, by: undefined }
  for (const notes of [[forged], [{ ...wake, by: member.id }], [wake, human], [{ ...wake, id: "missing" }], [response]]) {
    god.apply(p, notes, { notice: valid }, run)
  }
  god.apply(other, [wake], { notice: valid }, run)
  save("project", { ...p, archived: now })
  god.apply(p, [wake], { notice: valid }, run)
  save("project", p)
  const t = get("todo", wake.todo!.id)!
  save("todo", { ...t, touched: now + 1 })
  god.apply(p, [wake], { notice: valid }, run)
  save("todo", { ...t, due: { ...t.due!, note: "replaced" } })
  god.apply(p, [wake], { notice: valid }, retry)
  equal(notices().length, 4)
  equal(get("message", wake.id)?.note, "open")
  equal(get("message", human.id)?.note, "open")
  save("todo", t)
  const refused = applyStep(p, [wake], { notice: valid, save: [{}] }, run, true)
  equal(refused.follow?.kind, "save-refused")
  equal(replies(wake).length, 0)
  const step = applyStep(p, [wake], { notice: valid, read: ["notes.md"] }, run, true)
  ok(step.follow)
  equal(replies(wake).length, 0)
  const final = applyStep(p, [wake], { notice: valid }, { ...retry, turn: { ...step.turn, follow: step.follow } }, true)
  deepStrictEqual(final.left, [])
  deepStrictEqual(replies(wake)[0]?.notice, { kind: "warning" })

  const pickup = due(true)
  god.apply(p, [pickup], { notice: valid, asks: true, reply: "Which bed?" }, run)
  equal(replies(pickup)[0]?.notice, undefined)
  equal(replies(pickup)[0]?.asks, true)
  equal(get("todo", pickup.todo!.id)?.state, "open")

  const habit = save("habit", { id: "daily", text: "Inspect the beds", project: p.id, by: owner.id,
    at: now - 1, on: true, next: now, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "12:00" } })
  const first = habitsDue(now)[0]!
  god.apply(p, [first], { notice: valid }, run)
  const second = habitsDue(get("habit", habit.id)!.next!)[0]!
  ok(second && second.id !== first.id)
  god.apply(p, [first], { reply: "Repeated" }, retry)
  god.apply(p, [second], { notice: valid }, retry)
  for (const m of [first, second]) {
    equal(replies(m).length, 1)
    const r = replies(m)[0]!
    equal(r.notice?.kind, "warning")
    equal(r.todoOnly, undefined)
    equal(r.ownerOnly, true)
    equal(view(member, "message", r), undefined)
    ok(!JSON.stringify(view(member, "message", get("message", m.id)!)).includes(valid.text))
  }
  const fake = god.wish(p, { by: owner.id, habit: habit.id, text: habit.text })
  god.apply(p, [fake], { notice: valid }, run)
  equal(get("message", fake.id)?.note, "open")
  const { applyWakeAnswer, wakeNoteId } = await import("../../src/stuck.ts")
  const stuck = save("quest", { ...q, state: "stuck", help: { n: 1, state: "looking", total: 0, reasons: [] } })
  const recovery = save("message", { id: wakeNoteId(stuck.id, 1), from: "you", note: "open", project: p.id,
    text: "Check the stalled quest", at: now, wake: { quest: stuck.id, n: 1 } })
  const invalidFix = { reply: "No fix", notice: valid }
  equal(applyWakeAnswer(p, recovery, invalidFix).ok, false)
  equal(get("message", recovery.id)?.note, "open")
  equal(notices().length, 7)
  console.log("Private automatic notices, request answers, validation, pickup, interruption and occurrence replay passed.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
