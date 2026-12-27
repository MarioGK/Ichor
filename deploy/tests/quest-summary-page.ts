/**
 * SSR regression checks for QuestSummary on QuestPageView:
 * - active, blocked, approval (push?), delivered, report-only, disconnected and restricted cases
 * - visible summary content outside closed <details> folds
 * - dynamic updates when tasks/proof change without stale caching
 * - no duplicated claims (wish vs title, blocker/progress vs why banner)
 * - preserved primary actions, GoLiveCard, Try it, ReportView, QuestionCard and Proof/Changes tabs
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Proof, Quest, Task } from "../../src/types.ts"
import { QuestPageView, synthQuestAgents, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
import { leaders, NOW, project, titleOf } from "../made-up.ts"

const leaderById = new Map(leaders.map(l => [l.id, l]))
const noopTell = () => true

function renderPage(q: Quest, over: Partial<QuestPageViewProps> = {}): string {
  const qTasks = over.tasks ?? []
  const agents = over.agents ?? synthQuestAgents(q, qTasks)
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    leaders,
    users: [],
    media: [],
    usualMap: {},
    titleOf,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    connected: true,
    tell: noopTell,
    agents,
    ...over,
  }))
}

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replace(/\s+/g, " ")
    .trim()
}

function summaryRegion(html: string, label: string): string {
  const m = html.match(/<section[^>]*class="gq-summary"[^>]*aria-label="Quest summary"[^>]*>([\s\S]*?)<\/section>/)
  assert.ok(m, `${label}: missing accessible Quest summary region`)
  return m[0]!
}

function assertOutsideClosedFolds(html: string, region: string, label: string) {
  const idx = html.indexOf(region)
  assert.ok(idx >= 0, `${label}: Quest summary region not found`)
  const stack: boolean[] = []
  for (const m of html.slice(0, idx).matchAll(/<(\/?)details\b([^>]*)>/g)) {
    if (m[1] === "/") stack.pop()
    else stack.push(/\bopen(?:=|[\s>])/.test(m[2]!))
  }
  assert.ok(!stack.some(open => !open), `${label}: Quest summary must not sit inside a closed <details> fold`)
}

function field(region: string, name: string): string | undefined {
  const re = new RegExp(`<div[^>]*data-field="${name}"[^>]*>[\\s\\S]*?<dd[^>]*>([\\s\\S]*?)<\\/dd>`)
  const m = region.match(re)
  return m ? plainText(m[1]!) : undefined
}

function assertNoJudge(region: string, label: string) {
  assert.doesNotMatch(plainText(region), /\bjudge\b|\bjudging\b/i, `${label}: visible wording must say Angel, not judge`)
}

const okPage: Proof = { id: "page", state: "ok", what: { page: "/drafts" }, status: 200 }
const badPage: Proof = { id: "page", state: "bad", what: { page: "/drafts" }, status: 500 }

const baseQuest: Quest = {
  id: "q-sum-1",
  n: 22,
  project: project.id,
  at: NOW - 20 * 60_000,
  round: 1,
  state: "working",
  hero: "lead-sable",
  title: "Keep drafts safe",
  wish: "Save unfinished drafts automatically.",
  goal: "Save unfinished drafts automatically.",
}

const task1: Task = {
  id: "t-sum-1",
  quest: baseQuest.id,
  n: 1,
  title: "Store draft text",
  brief: "Persist draft text across reloads.",
  after: [],
  state: "done",
  tries: 1,
  result: "Draft text stays after reload.",
  prove: [okPage.what],
  proofs: [okPage],
}

const task2: Task = {
  id: "t-sum-2",
  quest: baseQuest.id,
  n: 2,
  title: "Keep subject line",
  brief: "Persist the draft subject.",
  after: [task1.n],
  state: "running",
  tries: 1,
}

// 1. Active quest: outside folds, progress != verified, tabs preserved, updates immediately on re-render.
{
  const html = renderPage(baseQuest, { tasks: [task1, task2] })
  const region = summaryRegion(html, "active")
  assertOutsideClosedFolds(html, region, "active")
  assertNoJudge(region, "active")
  assert.equal(field(region, "wish"), "Save unfinished drafts automatically.")
  assert.match(field(region, "changed") ?? "", /Task finished · Draft text stays after reload/)
  assert.equal(field(region, "progress"), "In progress · 1 of 2 tasks done")
  assert.equal(field(region, "proof"), "Proof incomplete.")
  assert.equal(field(region, "remaining"), "Keep subject line")
  assert.ok(html.includes('data-tab="proof"') && html.includes('data-tab="changes"'), "active: Proof and Changes tabs preserved")

  // Verify live update when task 2 finishes and proof completes.
  const updatedHtml = renderPage(
    { ...baseQuest, asked: [{ of: 1, there: true, what: "Drafts persist", saw: "Saved on reload.", proofs: ["page"] }], proofs: [okPage] },
    { tasks: [task1, { ...task2, state: "done", result: "Subject line saved too.", prove: [okPage.what], proofs: [okPage] }] },
  )
  const updated = summaryRegion(updatedHtml, "active-updated")
  assert.equal(field(updated, "progress"), "In progress · 2 of 2 tasks done")
  assert.match(field(updated, "changed") ?? "", /Subject line saved too/)
  assert.equal(field(updated, "proof"), "1 of 1 verified.")
}

// 2. Blocked quest (open secret question + stuck reason without duplicate banner).
{
  const askedQuest: Quest = {
    ...baseQuest,
    questions: [{
      id: "q-open-1", n: 1, who: "task", server: "", thread: "", at: NOW - 5 * 60_000,
      kind: "asked", about: "other", state: "open", secret: true,
      parts: [{ text: "Private question body", choices: ["Yes", "No"] }],
    }],
  }
  const html = renderPage(askedQuest, { tasks: [task1, task2] })
  const region = summaryRegion(html, "blocked-question")
  assertOutsideClosedFolds(html, region, "blocked-question")
  assertNoJudge(region, "blocked-question")
  assert.equal(field(region, "blocker"), "A question needs an answer.")
  assert.equal(field(region, "next"), "Open the question and answer it.")
  assert.doesNotMatch(plainText(region), /Private question body/)
  assert.ok(html.includes("Private question body") || html.includes("Open"), "blocked-question: QuestionCard action preserved")

  const stuckQuest: Quest = { ...baseQuest, state: "stuck", why: "The preview server stopped answering." }
  const stuckHtml = renderPage(stuckQuest, { tasks: [task1, { ...task2, state: "stuck" }] })
  const stuckRegion = summaryRegion(stuckHtml, "blocked-stuck")
  assertOutsideClosedFolds(stuckHtml, stuckRegion, "blocked-stuck")
  assert.equal(field(stuckRegion, "blocker"), "The preview server stopped answering.")
  const whyBanner = stuckHtml.match(/<p[^>]*class="gq-why-banner"[^>]*>([\s\S]*?)<\/p>/)
  if (whyBanner) {
    assert.notEqual(plainText(whyBanner[1]!), field(stuckRegion, "blocker"), "blocked-stuck: why banner must not duplicate summary blocker")
  }
}

// 3. Approval (push?): summary visible alongside GoLiveCard, controls and evidence tabs preserved.
{
  const approvalQuest: Quest = {
    ...baseQuest,
    state: "push?",
    customers: "Drafts stay after a reload.",
    built: "Drafts stay after a reload.",
    asked: [{ of: 1, there: true, what: "Drafts persist", saw: "Verified on page.", proofs: ["page"] }],
    proofs: [okPage],
  }
  const html = renderPage(approvalQuest, { tasks: [task1] })
  const region = summaryRegion(html, "approval")
  assertOutsideClosedFolds(html, region, "approval")
  assertNoJudge(region, "approval")
  assert.equal(field(region, "blocker"), "Release approval needed.")
  assert.match(field(region, "changed") ?? "", /^Prepared · Drafts stay after a reload/)
  assert.equal(field(region, "proof"), "1 of 1 verified.")
  assert.match(field(region, "next") ?? "", /Review the proof/)
  assert.ok(html.includes('data-golive-card="true"'), "approval: GoLiveCard preserved")
  assert.ok(html.includes('data-move="change"'), "approval: Change something action preserved")
  assert.ok(html.includes('data-move="stop"'), "approval: Stop action preserved")
  assert.ok(html.includes('data-tab="proof"') && html.includes('data-tab="changes"'), "approval: Proof and Changes tabs preserved")

  const failedHtml = renderPage({ ...approvalQuest, proofs: [badPage] }, { tasks: [task1] })
  const failedRegion = summaryRegion(failedHtml, "approval-failed")
  assert.equal(field(failedRegion, "blocker"), "A check failed.")
  assert.match(field(failedRegion, "proof") ?? "", /failed/i)
  assert.doesNotMatch(field(failedRegion, "next") ?? "", /approving/i)
}

// 4. Delivered quest: summary outside closed folds, VictoryHero, Try it and tabs preserved.
{
  const deliveredQuest: Quest = {
    ...baseQuest,
    state: "delivered",
    ended: NOW - 60_000,
    built: "Drafts stay after a reload.",
    customers: "Drafts stay after a reload.",
    look: "https://lantern.example.invalid/drafts",
    rest: { quest: 18, what: ["Add folders"] },
    asked: [{ of: 1, there: true, what: "Drafts persist", saw: "Saved on reload.", proofs: ["page"] }],
    proofs: [okPage],
  }
  const html = renderPage(deliveredQuest, { tasks: [task1] })
  const region = summaryRegion(html, "delivered")
  assertOutsideClosedFolds(html, region, "delivered")
  assertNoJudge(region, "delivered")
  assert.match(field(region, "changed") ?? "", /^Delivered · Drafts stay after a reload/)
  assert.equal(field(region, "proof"), "1 of 1 verified.")
  assert.equal(field(region, "remaining"), "Follow-up in quest 18.")
  assert.equal(field(region, "next"), "Follow quest 18.")
  assert.ok(html.includes('class="jf-v-new"'), "delivered: VictoryHero result preserved")
  assert.ok(html.includes("Try it") && html.includes("https://lantern.example.invalid/drafts"), "delivered: Try it link preserved")
  assert.ok(html.includes("Parts, plan &amp; history"), "delivered: Parts, plan & history fold preserved")
  assert.ok(html.includes('data-tab="proof"') && html.includes('data-tab="changes"'), "delivered: Proof and Changes tabs preserved")
}

// 5. Report-only quest: summary outside closed folds inside .gq-report, ReportView preserved, never says live/verified.
{
  const reportQuest: Quest = {
    ...baseQuest,
    state: "delivered",
    ended: NOW - 60_000,
    report: { short: "Drafts expire after a week.", text: "Full research report details.", suggests: [] },
  }
  const html = renderPage(reportQuest, { tasks: [] })
  const region = summaryRegion(html, "report")
  assertOutsideClosedFolds(html, region, "report")
  assertNoJudge(region, "report")
  assert.equal(field(region, "changed"), "Report delivered. · Drafts expire after a week.")
  assert.doesNotMatch(plainText(region), /\blive\b|\bverified\b/i)
  assert.ok(html.includes("Full research report details."), "report: ReportView body preserved")
}

// 6. Disconnected: shows Last known and Reconnect guidance.
{
  const html = renderPage(baseQuest, { tasks: [task1, task2], connected: false })
  const region = summaryRegion(html, "disconnected")
  assertOutsideClosedFolds(html, region, "disconnected")
  assert.ok(region.includes('data-connected="false"'), "disconnected: data-connected=false set")
  assert.match(field(region, "progress") ?? "", /^Last known/)
  assert.equal(field(region, "next"), "Reconnect for the latest update.")
}

// 7. Restricted views (guest and member with may: []): no private prose leaked, no owner tabs for guest.
{
  const privateQuest: Quest = {
    ...baseQuest,
    wish: "Private owner wish",
    goal: "Private owner goal",
    why: "Private delay reason",
    better: [{ at: NOW - 2 * 60_000, text: "Private amendment", words: "Private original words" }],
    questions: [{
      id: "q-priv-1", n: 1, who: "task", server: "", thread: "", at: NOW - 60_000,
      kind: "asked", about: "keys", state: "open", secret: true,
      parts: [{ text: "Private question", choices: [] }],
    }],
  }
  for (const [label, over] of [
    ["guest", { guest: true, tasks: [{ ...task1, result: "Private task result" }] }],
    ["member-restricted", { tasks: [{ ...task1, result: "Private task result" }] }],
  ] satisfies [string, Partial<QuestPageViewProps>][]) {
    const q = label === "member-restricted" ? { ...privateQuest, may: [] as NonNullable<Quest["may"]> } : privateQuest
    const html = renderPage(q, over)
    const region = summaryRegion(html, label)
    assertOutsideClosedFolds(html, region, label)
    assert.doesNotMatch(plainText(region), /Private owner|Private delay|Private amendment|Private original|Private question|Private task result/)
    assert.equal(field(region, "next"), "Waiting for the owner.")
    if (label === "guest") assert.ok(!html.includes('role="tablist"'), "guest: owner tabs hidden")
  }
}

// 8. Wish identical to heading title is omitted inside Quest summary to avoid verbatim repetition.
{
  const sameWishQuest: Quest = { ...baseQuest, wish: undefined, goal: "Fix mobile header", title: "Fix mobile header" }
  const html = renderPage(sameWishQuest, { tasks: [] })
  const region = summaryRegion(html, "dedupe-wish")
  assert.equal(field(region, "wish"), undefined, "dedupe-wish: wish matching title must not repeat inside Quest summary")
  assert.equal(field(region, "proof"), "No checks recorded.")
}

console.log("Quest summary page checks passed for active, blocked, approval, delivered, report, disconnected and restricted cases.")
