import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import type { PlanDraft } from "../../src/plan-draft.ts"
import type { Message } from "../../src/types.ts"
import { byKey, project } from "../made-up.ts"
import { script, wish } from "./adaptive-fixtures.ts"

const dir = mkdtempSync("/tmp/ichor-adaptive-")
process.env.HOME = process.env.ICHOR_HOME = process.env.T3CODE_HOME = dir
for (const name of ["TS_KEY", "TS_KEY_FILE", "ICHOR_OWNER"]) delete process.env[name]
try {
  const { save, get, all, newId } = await import("../../src/store.ts")
  const { quickAnswers } = await import("../../src/quick-answer.ts")
  const { readPlanReply } = await import("../../src/god/brainstorm-turn.ts")
  const { parseAsk, allowedAnswer, recordQuestion, setAnswerHandler } = await import("../../src/ask.ts")
  const { planning } = await import("../../src/planning.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
  const { testOwnerSession, ownerAnswer } = await import("../owner-fixture.ts")
  const owner = testOwnerSession()
  const p = save("project", { ...project, members: ["reader"] })
  const other = save("project", { ...project, id: "other" })
  const draft: PlanDraft = { id: newId(), by: owner.id, projects: [p.id], updated: Date.now(), turns: [], version: 0 }
  const results = []
  for (let i = 0; i < 7; i++) {
    const f = script(wish(i))
    const answers = quickAnswers(f.labels)
    const choices = readPlanReply(draft, JSON.stringify({ phase: "ideas", text: "Choose a style.", question: "Which style?",
      choices: f.labels.map(label => ({ label, detail: "A reading style." })) }))?.choices?.map(c => c.label)
    const parts = parseAsk({ ask: [{ question: "Which style?", choices: f.labels }], about: "other" })?.parts[0]?.choices
    console.log(wish(i), "quickAnswers", answers.length, "readPlanReply", choices?.length ?? "rejected", "parseAsk", parts?.length)
    results.push({ labels: f.labels, answers, choices, parts })
  }

  const ask = (to?: string) => save("message", { id: newId(), project: p.id, text: "Which style?", asks: true, from: "god", at: Date.now(), to })
  const reply = (q: Message, text: string, id = newId(), project = p.id) =>
    runWithOwnerSocket(owner, "say", { project, text, replyTo: q.id },
      () => orders.say({ project, text, id, re: { message: q.id } }, owner))
  const target = ask("reader")
  await assert.rejects(reply(target, "Wrong person"))
  const question = ask()
  await assert.rejects(reply(question, "Wrong workspace", newId(), other.id))
  const id = newId()
  const race = await Promise.allSettled([reply(question, "Reading 1", id), reply(question, "Reading 2")])
  assert.deepEqual(race.map(r => r.status), ["fulfilled", "rejected"])
  await reply(question, "Reading 1", id)
  await assert.rejects(reply(question, "Stale answer"))
  assert.deepEqual(all("message").filter(m => m.re?.message === question.id).map(m => m.id), [id])
  assert.equal(get("message", id)?.conversationAnswer?.role, "global-owner")
  assert.equal(get("message", id)?.by, owner.id)

  setAnswerHandler(undefined)
  const q = save("quest", { ...byKey.question_choices!, questions: [] })
  const run = { server: "local", thread: "reader", model: "script", link: "", started: Date.now() }
  const item = recordQuestion(q, { ...parseAsk(script(wish(6)).quest)!, kind: "asked", who: "leader", run }).question
  assert.ok(ownerAnswer(q.id, item.id, "Reading 1").ok)
  assert.ok(!ownerAnswer(q.id, item.id, "Reading 2").ok)
  assert.equal(get("quest", q.id)?.questions?.[0]?.answerActions?.length, 1)
  for (const kind of ["approval", "unread"] as const) {
    const blocked = { kind, about: "other" as const }
    assert.ok(!allowedAnswer(blocked, "Allow").ok)
    assert.ok(allowedAnswer(blocked, "Try again").ok)
  }
  assert.ok(!allowedAnswer({ about: "keys", kind: "asked" }, "Reading 1").ok)
  const request = { action: "send" as const, id: draft.id, version: 0, projects: draft.projects, text: wish(0) }
  const interview = async (d: PlanDraft) => {
    const result = readPlanReply(d, JSON.stringify(script(wish(0)).plan))
    assert.ok(result)
    return result
  }
  await planning(request, owner, interview)
  await assert.rejects(planning(request, owner, interview), /changed/)
  await assert.rejects(planning({ action: "get", id: draft.id }, { id: "reader", owner: false, session: "" }), /unavailable/)
  assert.equal(all("quest").length, 1)
  console.log("Recipient, workspace, competing replies, replay, quest receipt, protected controls and private version checks passed")
  for (const { labels, answers, choices, parts } of results) {
    assert.deepEqual(answers, labels)
    assert.deepEqual(choices, labels)
    assert.deepEqual(parts, labels)
  }

  const path = new URL("../../src/web/question-selection.ts", import.meta.url)
  assert.ok(existsSync(path))
  const { selectionKey, readSelection, saveSelection } = await import(path.href) as typeof import("../../src/web/question-selection.ts")
  const rows = new Map<string, string>()
  Object.assign(globalThis, { sessionStorage: { getItem: (k: string) => rows.get(k), removeItem: (k: string) => rows.delete(k),
    setItem: (k: string, v: string) => rows.set(k, v) } })
  const key = selectionKey("me", "a:b", "q", "1")
  saveSelection(key, ["Blue", "Blue", "Red"])
  for (const k of [selectionKey("you", "a:b", "q", "1"), selectionKey("me", "a", "b:q", "1"),
    selectionKey("me", "a:b", "q", "2"), selectionKey("me", "a:b", "z", "1")]) {
    assert.deepEqual(readSelection(k, ["Blue", "Red"]), [])
  }
  assert.deepEqual(readSelection(key, ["Red"]), ["Red"])
  saveSelection(key, [])
  assert.ok(!rows.has(key))
  rows.set(key, "{")
  assert.deepEqual(readSelection(key, ["Red"]), [])
  console.log("Scoped picks restored only for allowed labels and cleared on confirmation")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
