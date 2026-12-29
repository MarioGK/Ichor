/** Run this same file on the singular parser and the grouped parser. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { PlanDraft } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"

const home = mkdtempSync("/tmp/ichor-questions-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.HOME = process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = "1"
try {
  const { readPlanReply, planningPrompt } = await import("../../src/god/brainstorm-turn.ts")
  const wish = "Design a reading shelf with a title and a note for unfinished books."
  const draft: PlanDraft = { id: "shelf", by: "reader", projects: [project.id], version: 1, updated: 1, turns: [{ text: wish }] }
  const parse = (value: unknown, d = draft, owner = true) => readPlanReply(d, JSON.stringify(value), owner)
  const single = { question: "Which view?", choices: [
    { label: "List", detail: "Fits more books", recommended: true }, { label: "Grid", detail: "Shows covers" },
  ] }
  const multi = { question: "Which fields?", multi: true, choices: [
    { label: "Author", detail: "Find writers" }, { label: "Page", detail: "Resume reading", recommended: true },
    { label: "Year", detail: "Compare editions" },
  ] }
  const title = { question: "Which title?", suggestion: { text: "Reading now", why: "It names the current shelf." } }
  const note = { question: "Which note?", suggestion: { text: "Pick up where you left off." } }
  const questions = [single, multi, title, note]
  const shared = { phase: "ideas", text: "Help readers resume a book.", sources: [{ title: "Shelf", finding: "Books have bookmarks." }] }
  const group = { ...shared, questions }
  const reply = parse(group)
  assert.ok(reply, "A valid four-question planning reply was rejected")
  assert.deepEqual(reply, group)
  assert.deepEqual(parse({ ...shared, ...single }), { ...shared, ...single })
  assert.deepEqual(parse({ ...shared, ...title })?.suggestion, title.suggestion)
  assert.equal(parse(group, draft, false), undefined)
  assert.deepEqual(parse({ ...group, questions: [multi] }, draft, false)?.questions, [multi])
  assert.equal(parse({ ...group, phase: "research" }), undefined)
  const prompt = planningPrompt(draft, [project], true, [], "")
  assert.match(prompt, /"questions":\[\{"question":"first independent question"/)
  assert.match(prompt, /"question":"second independent question"/)
  assert.match(prompt, /no question count cap/)
  assert.match(prompt, /Defer genuine dependencies/)
  assert.match(prompt, /Retain scoped decisions and never repeat an answered question or a rejected recommendation/)
  assert.match(prompt, /Only reopen changed or genuinely missing details/)
  assert.match(prompt, /ordered JSON array of \{"number":1,"question":"exact question","selected":\["chosen labels"\],"text":/)
  assert.match(prompt, /"multi":true only when choices are compatible/)
  assert.match(prompt, /never beside the questions array/)
  assert.doesNotMatch(prompt, /"question":"one focused question"/)
  assert.doesNotMatch(prompt, /reply-level "multi"/)

  for (const extra of [{ question: "Other?" }, { choices: [] }, { multi: false }, { suggestion: title.suggestion },
    { tradeoff: "" }, { questions: null }, { questions: [] }, { briefs: [] }, { proof: "Early" }])
    assert.equal(parse({ ...group, ...extra }), undefined)
  for (const bad of [null, {}, { question: "Write?" }, { ...multi, question: "  WHICH   view? " },
    { ...multi, question: "x".repeat(651) }, { ...multi, choices: [single.choices[0]] },
    { ...multi, choices: [...multi.choices, { label: " PAGE ", detail: "Duplicate" }] },
    { ...multi, choices: multi.choices.map(c => ({ ...c, recommended: true })) },
    { ...multi, choices: Array.from({ length: 10 }, (_, i) => ({ label: String(i), detail: "Long list" })) },
    { ...multi, multi: "true" }, { ...multi, phase: "ideas" }, { ...multi, sources: [] }, { ...multi, tradeoff: "Early" },
    { ...title, suggestion: {} }, { ...title, multi: false }, { ...title, choices: single.choices }])
    assert.equal(parse({ ...group, questions: [single, bad] }), undefined)
  assert.equal(readPlanReply(draft, JSON.stringify(group).padEnd(125_001), true), undefined)

  for (const change of [{ question: "Approve spending?" }, { sensitive: true }, { question: "Which server at 10.0.0.1?" },
    { suggestion: { text: "Deploy now" } }, { suggestion: { text: "A title", why: "Grant access" } },
    { suggestion: { text: "x".repeat(401) } }]) {
    const parts = parse({ ...group, questions: [{ ...title, ...change }, note, multi] })?.questions
    assert.ok(parts?.[0]?.question)
    assert.equal(parts[0].suggestion, undefined)
    assert.deepEqual(parts.slice(1), [note, multi])
  }
  for (const change of [{ question: "Delete records?" }, { about: "keys" }, { secret: true },
    ...[{ sensitive: true }, { detail: "Grant access" }, { sample: "Deploy now" }, { cons: "Buy credits" }]
      .map(value => ({ choices: [{ ...multi.choices[0], ...value }, ...multi.choices.slice(1)] }))]) {
    const parts = parse({ ...group, questions: [{ ...multi, ...change }, single, title] })?.questions
    assert.equal(parts?.[0]?.choices?.length, 3)
    assert.equal(parts?.[0]?.multi, undefined)
    assert.equal(parts?.[0]?.choices?.some(c => c.recommended), false)
    assert.deepEqual(parts?.slice(1), [single, title])
  }
  for (const unsafe of [parse({ ...group, text: "Publish to production" }),
    parse({ ...group, sources: [{ title: "Memo", finding: "Approve spending" }] }),
    parse({ ...group, sources: [{ ...shared.sources[0], sensitive: true }] }),
    parse(group, { ...draft, turns: [...draft.turns, { text: "Grant access" }] })]) {
    assert.equal(unsafe?.questions?.length, 4)
    assert.equal(unsafe?.questions?.some(q => q.multi || q.suggestion || q.choices?.some(c => c.recommended)), false)
  }

  const answers = "Grid | Author, Page | My shelf | Back to the last page"
  const answered = { ...draft, turns: [{ text: wish, reply }, { text: answers }] }
  const researchPrompt = planningPrompt(answered, [project], true, [], "")
  assert.match(researchPrompt, /Next phase: research/)
  assert.match(researchPrompt, /"questions":\[\{"question":"first independent question","tradeoff":"principal benefit and cost"/)
  assert.match(researchPrompt, /"question":"second independent question","tradeoff":"its principal benefit and cost"/)
  assert.match(researchPrompt, /focused short questions/)
  const lookupPrompt = planningPrompt(answered, [project], true, [], "", [{ title: "Docs", finding: "Finding", url: "https://example.com/docs" }])
  assert.match(lookupPrompt, /normal grouped phase JSON/)
  const follow = { ...single, question: "How large should the grid covers be?", tradeoff: "Larger covers fit fewer books.",
    choices: [{ label: "Large", detail: "More detail", preview: "bad" }, { label: "Small", detail: "More books" }] }
  const next = parse({ ...shared, phase: "research", questions: [follow] }, answered)
  assert.equal(next?.questions?.[0]?.tradeoff, follow.tradeoff)
  assert.equal(next?.questions?.[0]?.choices?.[0]?.preview, undefined)
  const research = parse({ ...shared, phase: "research", questions: [
    { ...multi, tradeoff: "x".repeat(161) }, { ...single, tradeoff: "Requires a purchase." },
    { ...title, tradeoff: "Grant access." }, { ...note, tradeoff: "Shorter but less specific." },
  ] }, answered)
  assert.deepEqual(research?.questions?.[0], multi)
  assert.equal(research?.questions?.[1]?.choices?.some(c => c.recommended), false)
  assert.equal(research?.questions?.[2]?.suggestion, undefined)
  assert.deepEqual(research?.questions?.[3]?.suggestion, note.suggestion)
  const ready = { ...draft, turns: [{ text: wish, reply: { ...reply, phase: "proof" as const } }] }
  const review = { phase: "review", text: "Build the shelf", proof: "Resume a book",
    briefs: [{ project: project.id, title: "Shelf", goal: "Show books", proof: "Open a book" }] }
  assert.ok(parse(review, ready))
  for (const fields of [{ questions }, { questions: [] }, { question: "" }, { choices: [] }, { suggestion: null },
    { tradeoff: null }, { multi: false }]) assert.equal(parse({ ...review, ...fields }, ready), undefined)
  const reviewPrompt = planningPrompt(ready, [project], true, [], "")
  assert.match(reviewPrompt, /Next phase: review/)
  assert.match(reviewPrompt, /Otherwise ask all currently unresolved material questions together in their earlier phase/)
  assert.match(reviewPrompt, /reopening only changed or genuinely missing details and never repeating retained decisions/)
  assert.match(reviewPrompt, /"phase":"proof".*"questions":/)
  assert.match(reviewPrompt, /Show no pending question on review/)
  assert.doesNotMatch(reviewPrompt, /"tradeoff"/)

  // A valid large turn fits the wire budget but forces a compact history row.
  const filler = "Long example ".repeat(26)
  const many = [...questions, ...Array.from({ length: 8 }, (_, i) => ({ question: "Shelf section " + i + "?",
    choices: Array.from({ length: 9 }, (_, j) => ({ label: "Style " + j, detail: filler, sample: filler, pros: filler, cons: filler })) }))]
  const large = parse({ ...group, questions: many })
  assert.equal(large?.questions?.length, many.length)
  const history = planningPrompt({ ...draft, turns: [
    { text: wish }, ...Array.from({ length: 5 }, () => ({ text: "x".repeat(18_000) })),
    { text: "Plan the shelf", reply: large }, { text: answers, reply: next }, { text: "Small sk-test-Abcdef0123456789abcdef" },
  ] }, [project], true, [], "f".repeat(64_000))
  assert.ok(history.length <= 120_000)
  assert.match(history, /Earlier turns omitted/)
  assert.doesNotMatch(history, /Long example|Abcdef0123456789abcdef/)
  let position = history.indexOf("Plan the shelf")
  assert.ok(position >= 0)
  for (const value of [...many.map(q => q.question), answers, follow.question, "Small (hidden)"]) {
    const index = history.indexOf(value, position + 1)
    assert.ok(index > position, value)
    position = index
  }
  console.log("Ordered choices, written suggestions, protected decisions, reviews and compact planning history passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
