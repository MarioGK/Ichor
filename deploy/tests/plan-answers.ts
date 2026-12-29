import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { PlanDecision, PlanReply } from "../../src/plan-draft.ts"
import { planQuestions } from "../../src/plan-questions.ts"
import { acceptedAnswers, answerKey, formatPlanAnswers, type PlanAnswer } from "../../src/web/game/plan-answers.ts"
import { project } from "../made-up.ts"

const questions: PlanDecision[] = [
  { question: "Which view?", choices: [{ label: "List", detail: "Scan rows", recommended: true }, { label: "Grid", detail: "See covers" }] },
  { question: "Which columns?", multi: true, choices: [{ label: "Title", detail: "Book", recommended: true }, { label: "Year", detail: "Date" }] },
  { question: "Heading?", suggestion: { text: "My shelf" } },
  { question: "What order?", suggestion: { text: "Newest first" } },
]
const answers: PlanAnswer[] = [
  { selected: ["Grid"], text: "" },
  { selected: ["Year", "Title"], text: "Keep both." },
  { selected: [], text: "My shelf" },
  { selected: [], text: "  A–Z, then\n\"year\"!  " },
]
answers[2]!.text = "Our shelf"
const text = formatPlanAnswers(questions, answers)
assert.deepEqual(JSON.parse(text), [
  { number: 1, question: "Which view?", selected: ["Grid"], text: "" },
  { number: 2, question: "Which columns?", selected: ["Title", "Year"], text: "Keep both." },
  { number: 3, question: "Heading?", selected: [], text: "Our shelf" },
  { number: 4, question: "What order?", selected: [], text: "  A–Z, then\n\"year\"!  " },
])
assert.deepEqual(answers[1]!.selected, ["Year", "Title"])
for (const selected of [[], ["List", "List"], ["List", "Grid"], ["Title"]]) {
  assert.throws(() => formatPlanAnswers(questions, [{ selected, text: " " }, ...answers.slice(1)]))
}
assert.throws(() => formatPlanAnswers(questions, answers.slice(1)))
assert.throws(() => formatPlanAnswers(questions, [...answers, answers[0]!]))
assert.throws(() => formatPlanAnswers(questions.toReversed(), answers))
const legacy: PlanReply = { phase: "ideas", text: "One detail", question: "How wide?" }
const singleton: PlanReply = { phase: "ideas", text: legacy.text, questions: [{ question: legacy.question! }] }
assert.deepEqual(planQuestions(singleton), planQuestions(legacy))

const dir = mkdtempSync("/tmp/ichor-plan-answers-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = "1"
try {
  const { all, save } = await import("../../src/store.ts")
  const { planning } = await import("../../src/planning.ts")
  const { orders } = await import("../../src/orders/brainstorm.ts")
  const me = { id: "owner", owner: true, session: "" }
  const workspace = save("project", { ...project, members: ["peer"] })
  const file = save("media", { id: "sample", name: "example.txt", type: "text/plain", size: 8, at: 1, by: me.id })
  const id = "b".repeat(24)
  const send = { action: "send" as const, id, projects: [workspace.id], version: 0, text: "Plan a bookshelf" }
  const get = { action: "get" as const, id }
  const group: PlanReply = { phase: "ideas", text: "Choose a layout", questions }
  await planning(send, me, async () => group)
  await Bun.sleep(1)
  const plan = await planning(get, me)
  const key = answerKey(plan)
  const version = plan.version
  const media = [file.id]
  const draft = { version, turn: plan.turns.length, questions, answers, submitted: { text, media } }
  assert.equal(answerKey(await planning(get, me)), key)
  assert.notEqual(answerKey({ ...plan, by: "peer" }), key)
  assert.notEqual(answerKey({ ...plan, id: "a".repeat(24) }), key)
  assert.notEqual(answerKey({ ...plan, version: version + 1 }), key)
  assert.notEqual(answerKey({ ...plan, turns: [{ text: send.text, reply: { ...group, questions: questions.toReversed() } }] }), key)
  assert(!acceptedAnswers(plan, key, draft))
  const reply = { ...send, version, text, media }
  await assert.rejects(orders.brainstorm({ ...reply, ticket: "long", text: "x".repeat(20_001) }, me))
  assert.deepEqual(await planning(get, me), plan)
  const next = Promise.withResolvers<PlanReply>()
  const attempts = await Promise.allSettled([0, 1].map(() => planning(reply, me, () => next.promise)))
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1)
  const receipt = await planning(get, me)
  assert(acceptedAnswers(receipt, key, draft))
  assert(!acceptedAnswers(receipt, key, { ...draft, answers: [...answers.slice(0, 3), { text: "Changed", selected: [] }] }))
  assert(!acceptedAnswers(receipt, key, { ...draft, submitted: { text, media: [] } }))
  assert(!acceptedAnswers(receipt, key, { ...draft, submitted: { text: "other", media } }))
  next.resolve({ ...singleton, questions: [{ question: "How many covers per grid row?" }] })
  await Bun.sleep(1)
  const saved = await planning(get, me)
  assert(acceptedAnswers(saved, key, JSON.parse(JSON.stringify(draft))))
  assert.deepEqual(saved.turns.map(t => t.text), [send.text, text])
  assert.deepEqual(saved.turns[1]?.media, media)
  await assert.rejects(planning(reply, me), /changed/)
  await assert.rejects(planning(get, { ...me, id: "peer", owner: false }), /unavailable/)
  await planning({ ...send, version: saved.version, text: "Four" }, me, async () => legacy)
  await Bun.sleep(1)
  const last = await planning(get, me)
  assert.deepEqual(last.turns.at(-1), { text: "Four", reply: legacy })
  assert.equal(all("quest").length + all("message").length, 0)
  console.log("Four decisions, one ordered private reply and one file. Duplicate rejected, plain follow-up preserved, zero launches.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
