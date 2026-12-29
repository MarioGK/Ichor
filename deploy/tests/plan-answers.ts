/** Real private writes and prompt history. Only the interview responses are scripted. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { PlanDecision, PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { formatPlanAnswers } from "../../src/web/game/plan-answers.ts"
import { project } from "../made-up.ts"

const dir = mkdtempSync("/tmp/ichor-plan-answers-")
process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, listen, save } = await import("../../src/store.ts")
  const { planning } = await import("../../src/planning.ts")
  const { orders } = await import("../../src/orders/brainstorm.ts")
  const { planningPrompt, readPlanReply } = await import("../../src/god/brainstorm-turn.ts")
  const { planLaunched } = await import("../../src/engine/plan-launch.ts")
  const owner = { id: "reader", owner: true, session: "" }
  const member = { ...owner, id: "writer", owner: false }
  const peer = { ...member, id: "peer" }
  const a = save("project", { ...project, members: [member.id, peer.id] })
  const b = save("project", { ...project, id: "second", name: "Second" })
  const file = save("media", { id: "sample", name: "books.txt", type: "text/plain", size: 12, by: owner.id, at: 1 })
  const writes: string[] = []
  const stop = listen(change => writes.push(change.kind))
  const local = "a".repeat(24), grand = "b".repeat(24), memberId = "c".repeat(24)
  const get = (id: string, me = owner) => planning({ action: "get", id }, me)
  async function settled(id: string, me = owner) {
    for (let i = 0; i < 100; i++) {
      const d = await get(id, me)
      if (!d.busy) {
        assert.ifError(d.error)
        return d
      }
      await Bun.sleep(5)
    }
    throw new Error("Interview fixture did not finish")
  }
  const choice = (label: string, detail: string) => ({ label, detail })
  const view = { question: 'Which "view", first?', choices: [
    choice("Compact", "More rows"), { ...choice("Cards", "Larger covers"), recommended: true },
  ] }
  const fields = { question: "Which tags?\nPick several.", multi: true, choices: [
    choice("Compact", "Short books"), choice("Notes", "Annotations"), { ...choice("A, B", "Both series"), recommended: true },
  ] }
  const written = ["Reading now", "Back to the last page", "Newest first", "Pick a book"].map((text, i) => ({
    question: ["Which heading?", "Which note?", "Which order?", "Which hint?"][i]!, suggestion: { text },
  }))
  const group = { phase: "ideas", text: "Design a reading shelf.", questions: [view, fields, ...written.slice(0, 2)] }
  const parse = (d: PlanDraft, value: unknown, author = owner) => {
    const reply = readPlanReply(d, JSON.stringify(value), author.owner)
    assert.ok(reply, "Invalid interview fixture")
    return reply
  }
  const send = { action: "send" as const, version: 0, projects: [a.id], text: "Design a bookshelf" }
  await planning({ ...send, id: memberId }, member, async d => {
    assert.equal(readPlanReply(d, JSON.stringify(group), false), undefined)
    return parse(d, { ...group, questions: [view, { ...fields, question: "Approve spending?" }] }, member)
  })
  const protectedParts = (await settled(memberId, member)).turns[0]!.reply!.questions!
  assert.deepEqual(protectedParts[0], view)
  assert.equal(protectedParts[1]!.multi, undefined)
  assert.equal(protectedParts[1]!.choices?.some(c => c.recommended), false)
  await assert.rejects(get(memberId, owner), /unavailable/)
  await assert.rejects(get(memberId, peer), /unavailable/)
  await planning({ ...send, id: local }, owner, async d => {
    const restricted = parse(d, { ...group, questions: [written[0], { ...written[1], question: "Delete records?" }] })
    assert.deepEqual(restricted.questions?.[0], written[0])
    assert.equal(restricted.questions?.[1]?.suggestion, undefined)
    return parse(d, { ...group, questions: written })
  })
  const localQuestions = await settled(local)
  const suggestions = localQuestions.turns[0]!.reply!.questions!
  assert.deepEqual(suggestions, written)
  const words = suggestions.map(q => ({ selected: [], text: q.suggestion!.text }))
  const localText = formatPlanAnswers(suggestions, words)
  const localRows = written.map((q, i) => ({
    number: i + 1, question: q.question, selected: [], text: q.suggestion.text,
  }))
  assert.deepEqual(JSON.parse(localText), localRows)
  await planning({ ...send, id: local, version: localQuestions.version, text: localText }, owner, async d => {
    assert.deepEqual(JSON.parse(d.turns[1]!.text), localRows)
    return parse(d, { phase: "research", text: "Compare views.", ...view })
  })
  const savedLocal = await settled(local)
  assert.equal(savedLocal.turns.length, 2)
  assert.equal(savedLocal.turns[1]!.text, localText)

  const opening = { ...send, id: grand, projects: [a.id, b.id] }
  await planning(opening, owner, async d => parse(d, group))
  const asked = await settled(grand)
  const questions: PlanDecision[] = asked.turns[0]!.reply!.questions!
  assert.deepEqual(questions, group.questions)
  const answers = [
    { selected: ["Cards"], text: "Only for fiction." }, { selected: ["A, B", "Compact"], text: "" },
    { selected: [], text: written[0]!.suggestion.text }, { selected: [], text: written[1]!.suggestion.text },
  ]
  assert.throws(() => formatPlanAnswers([], []))
  assert.throws(() => formatPlanAnswers(questions, answers.slice(1)))
  assert.throws(() => formatPlanAnswers(questions, [...answers, answers[0]!]))
  for (const selected of [[], ["Notes"], ["Cards", "Cards"], ["Compact", "Cards"]]) {
    assert.throws(() => formatPlanAnswers(questions, [{ selected, text: "  " }, ...answers.slice(1)]))
  }
  assert.throws(() => formatPlanAnswers(questions, [...answers.slice(0, 3), { selected: ["Cards"], text: "" }]))
  const before = formatPlanAnswers(questions, answers)
  answers[2]!.text = 'My "shelf": fiction, essays\nVolume II'
  const text = formatPlanAnswers(questions, answers)
  assert.notEqual(text, before)
  const expected = [
    { number: 1, question: view.question, selected: ["Cards"], text: "Only for fiction." },
    { number: 2, question: fields.question, selected: ["Compact", "A, B"], text: "" },
    { number: 3, question: "Which heading?", selected: [], text: 'My "shelf": fiction, essays\nVolume II' },
    { number: 4, question: "Which note?", selected: [], text: "Back to the last page" },
  ]
  assert.deepEqual(JSON.parse(text), expected)
  const request = { ...opening, version: asked.version, text, media: [file.id] }
  await assert.rejects(planning(request, peer), /unavailable/)
  await assert.rejects(get(grand, peer), /unavailable/)
  await assert.rejects(planning({ ...request, media: ["missing"] }, owner), /own files/)
  const oversized = formatPlanAnswers(questions, [...answers.slice(0, 3), { selected: [], text: "x".repeat(20_000) }])
  await assert.rejects(orders.brainstorm({ ...request, ticket: "check", text: oversized }, owner), /too long/)
  await assert.rejects(planning({ ...request, text: " ", media: [] }, owner), /Write a wish/)
  await assert.rejects(planning({ action: "start", id: grand, version: asked.version }, owner), /Finish reviewing/)
  assert.deepEqual(await get(grand), asked)

  const pending = Promise.withResolvers<PlanReply>()
  const received: PlanDraft[] = []
  const interview = async (d: PlanDraft) => {
    received.push(d)
    return pending.promise
  }
  // Drop the successful acknowledgement. A simultaneous stale edit and a replay must both lose.
  await Promise.all([
    planning(request, owner, interview),
    assert.rejects(planning({ ...request, text: before }, owner, interview), /changed/),
    assert.rejects(planning(request, owner, interview), /changed/),
  ])
  const busy = await get(grand)
  assert.ok(busy.busy)
  await assert.rejects(planning({ ...request, version: busy.version }, owner, interview), /Wait/)
  assert.equal(received.length, 1)
  const accepted = received[0]!.turns
  assert.equal(accepted.length, 2)
  assert.deepEqual(accepted[1]!.media, [file.id])
  assert.deepEqual(JSON.parse(accepted[1]!.text), expected)
  const follow = { phase: "research", text: "Cards need cover sizes.", question: "How large should card covers be?",
    choices: [choice("Large", "Larger images"), choice("Small", "More rows")] }
  const legacy = parse(busy, follow)
  assert.equal(legacy.question, follow.question)
  assert.equal(legacy.questions, undefined)
  pending.resolve(legacy)
  const answered = await settled(grand)
  await assert.rejects(planning(request, owner, interview), /changed/)
  assert.equal(received.length, 1)
  assert.deepEqual(answered.turns, [asked.turns[0], { text, media: [file.id], reply: legacy }])
  assert.deepEqual(await get(local), savedLocal)
  assert.deepEqual(await planning({ action: "list" }, peer), [])
  assert.deepEqual(await planning({ action: "resume" }, peer), [])
  assert.doesNotMatch(JSON.stringify(await planning({ action: "list" }, owner)), /Volume II|card covers|Reading now/)

  // Force the original question row into compact form, retaining the actual received answer and legacy follow-up.
  const compact = structuredClone(answered)
  compact.turns[0]!.reply!.text = "Earlier reasoning ".repeat(6000)
  compact.turns.push({ text: "Small" })
  const prompt = planningPrompt(compact, [a, b], true, [], "f".repeat(64000))
  const history = prompt.split("Conversation in order:\n")[1]!.split("\nAttached evidence")[0]!.trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(history[1].questions, expected.map(row => row.question))
  assert.deepEqual(JSON.parse(history[2].user), expected)
  assert.equal(history[2].reply.question, follow.question)
  assert.equal(history[3].user, "Small")
  assert.doesNotMatch(prompt, /Earlier reasoning/)

  let current = answered
  for (const [answer, reply] of [
    ["Small", { ...follow, phase: "doubts", question: "What if a cover is missing?", choices: [choice("Title", "Use text"), choice("Blank", "Leave space")] }],
    ["Title", { ...follow, phase: "proof", question: "Which sample size?" }],
    ["start", { phase: "review", text: "Review the bookshelf", proof: "Compare both shelves",
      briefs: [a, b].map(p => ({ project: p.id, title: "Shelf", goal: "Show books", proof: "Inspect covers", after: [] })) }],
  ] as const) {
    await planning({ ...opening, version: current.version, text: answer }, owner, async d => {
      assert.deepEqual(JSON.parse(d.turns[1]!.text), expected)
      return parse(d, reply)
    })
    current = await settled(grand)
  }
  assert.equal(current.turns.filter(t => t.text === text).length, 1)
  assert.ok(current.scopeKey)
  const start = { action: "start" as const, id: grand, version: current.version, scopeKey: current.scopeKey }
  await assert.rejects(planning(start, peer), /unavailable/)
  await assert.rejects(planning({ ...start, version: answered.version }, owner), /changed/)
  await assert.rejects(planning({ ...start, scopeKey: "stale" }, owner), /changed/)
  assert.equal(planLaunched(grand), undefined)
  stop()
  assert.deepEqual(writes, [])
  assert.equal(all("quest").length + all("message").length, 0)
  console.log("Scripted interview, no model. Suggestions", suggestions.length, "accepted replies", received.length,
    "exact mappings 1–4, displayed selection order, corrected text, media and compact history. Shared writes", writes.length)
  const started = await planning(start, owner)
  assert.equal(started.quests?.length, 2)
  assert.deepEqual((await planning(start, owner)).quests, started.quests)
  assert.equal(all("quest").length, 2)
  assert.doesNotMatch(JSON.stringify([all("quest"), all("message")]), /Volume II|card covers|Reading now/)
  console.log("Versioned Start and retry. Reviewed quests", all("quest").length)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
