/** A folded quest, an expanded decision and an older result each have one clear destination. */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say } from "../../src/status.ts"
import type { Quest } from "../../src/types.ts"
import { QuestsView, QuestCardView, questToGlance } from "../../src/web/game/board.tsx"
import { BoardNeedRow } from "../../src/web/game/board/sections.tsx"
import { questHref } from "../../src/web/places.ts"
import { byKey, leaders, NOW, project, tasks } from "../made-up.ts"

const card = (q: Quest, live = project.live, expanded = true) =>
  renderToStaticMarkup(createElement(QuestCardView, {
    q, project: { ...project, live }, tasks: tasks.filter(t => t.quest === q.id),
    expandable: true, defaultExpanded: expanded, owner: true, full: true, tell: () => false, now: NOW,
  }))
const visible = (html: string) => html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")
const count = (text: string, needle: string) => text.split(needle).length - 1

for (const small of [false, true]) {
  const plan = { ...byKey.asking!, small }
  for (const expanded of [false, true]) {
    const html = card(plan, project.live, expanded)
    assert.match(html, />Start</)
    assert.doesNotMatch(visible(html), /\bGo\b/)
    assert.match(html, new RegExp('aria-label="Start quest #' + plan.n + '"'))
  }
}

const delivered = byKey.delivered_1!
const report = { ...delivered, report: { short: "The answer", text: "Report", suggests: [] } }
for (const [q, live, result] of [
  [delivered, project.live, "Live"],
  [delivered, "", "Delivered"],
  [{ ...delivered, ended: undefined }, project.live, "Delivered"],
  [{ ...delivered, broke: { saw: ["Wrong revision"], at: NOW } }, project.live, "Delivered"],
  [{ ...delivered, undo: { state: "taken", at: NOW } }, project.live, "Delivered"],
  [report, project.live, "Answered"],
] satisfies [Quest, string | undefined, string][]) {
  const { glance } = questToGlance(q, [], { project: { ...project, live }, owner: true, now: NOW })
  assert.equal(glance.state, result, "result must match the delivery evidence")
  assert.equal(glance.tone === "done", result === "Live", "only confirmed delivery earns the Live color")
  for (const expanded of [true, false]) {
    const html = card(q, live, expanded)
    assert.ok(html.includes(">" + result + "<"), result + " missing on older card")
    if (result !== "Live") assert.doesNotMatch(visible(html), /\bLive\b|is live\./)
  }
}

for (const [key, expected] of [["push_ask", "Ready to deliver"], ["pushing", "Delivering"]] as const) {
  const q = byKey[key]!
  const html = card(q, "")
  assert.ok(visible(html).includes(expected))
  assert.doesNotMatch(visible(html), /Going live|Ready for live|Go live|\bLive\b/)
}

const failed = byKey.stuck_send!
const recovery = questHref({ at: "w", id: failed.project }, failed.id)
const expandedFailure = renderToStaticMarkup(createElement(QuestCardView, {
  q: failed, project, tasks: [], expandable: true, defaultExpanded: true, owner: true, full: true,
  deliveryRecoveryHref: recovery, tell: () => false, now: NOW,
}))
assert.equal(count(expandedFailure, 'href="' + recovery + '"'), 1, "duplicate route to recovery")
assert.match(expandedFailure, /Recover delivery/)
assert.match(expandedFailure, /Try again/)
assert.match(expandedFailure, /Proof for quest/)

for (const key of ["working_tasks", "asking", "stuck_send", "working_behind", "judging"]) {
  const q = byKey[key]!
  const html = card(q)
  const sentence = say(q, tasks.filter(t => t.quest === q.id), { ask: true, live: true, now: NOW }).now
  assert.equal(count(visible(html), sentence), 1, key + " repeats or loses its status")
  assert.ok(count(html, 'data-main-button=""') <= 1)
}

const question = byKey.question_choices!
const questionHtml = card(question)
assert.equal(count(visible(questionHtml), question.title), 1, "quest title repeated in the question")
assert.equal(count(questionHtml, 'href="#w/' + project.id + '/quest/' + question.id + '"'), 1)
assert.match(questionHtml, /gask-input/)
assert.match(questionHtml, /Proof for quest/)
const failureWithQuestion = card({ ...failed, questions: question.questions })
assert.match(failureWithQuestion, /gask-input/)
assert.ok(visible(failureWithQuestion).includes(say(failed, [], { live: true, now: NOW }).now))

const need = renderToStaticMarkup(createElement(BoardNeedRow, {
  need: { key: "ask", kind: "question", at: NOW, title: "Plan a trip", body: "Where next?", url: "/#inbox/ask", answers: [] },
}))
assert.equal(count(need, "<button"), 1)
assert.match(need, /Answer/)

const waiting = Array.from({ length: 6 }, (_, i) => ({ ...byKey.working_behind!, id: "queue-" + i, n: 100 + i }))
const board = renderToStaticMarkup(createElement(QuestsView, {
  project, quests: [...waiting, byKey.working_tasks!], leaders, tasks, notes: [], chosen: "", now: NOW,
  me: { id: "owner", name: "Owner", email: "", role: "owner", at: NOW },
}))
assert.match(board, /Show all 6/)
assert.doesNotMatch(board, /more waiting for Quest|Open all quests/)
assert.match(board, /Open all to-dos/)
console.log("Board cards keep a single status and destination, proof, one queue disclosure, and accurate Live, Delivered and Answered results.")

// The initial window can contain only today's wins or no remaining local rows.
const { useLiveStore } = await import("../../src/web/live.ts")
const me = { id: "owner", name: "Owner", email: "", role: "owner", at: NOW } as const
useLiveStore.setState({ me, moreQuests: { [project.id]: 7 } })
for (const quests of [[], [byKey.working_tasks!], [delivered]]) {
  const page = renderToStaticMarkup(createElement(QuestsView, {
    project, quests, leaders, tasks, notes: [], chosen: "", now: NOW, me, initialDoneOpen: true,
  }))
  assert.match(visible(page), /Load older quests \(7 more\)/)
}
console.log("Deferred history remains reachable with no loaded older rows.")

const first = question.questions![0]!
const sensitive = { ...first, id: "sensitive", secret: true, about: "keys" as const }
const second = { ...first, id: "second", n: first.n + 1 }
for (const state of ["planning", "asking", "working"] as const) {
  const html = card({ ...question, state, questions: [sensitive, first, second] })
  assert.equal(count(html, "data-reject-quest="), 1, state + " must offer one guarded rejection")
  assert.equal(count(html, 'data-question="'), 3, "every question must stay available")
  assert.ok(html.includes("Settings"))
}
console.log("Protected and ordinary questions stay separate with one guarded rejection.")
