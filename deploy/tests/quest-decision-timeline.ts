/**
 * Focused unit and SSR rendered-markup checks for quest decision attribution in the timeline
 * (src/quest-timeline.ts and src/web/game/quest/sections.tsx):
 * - Global owner, project Owner, and Member saved display names, distinct role labels, actions,
 *   and deterministic readable server date/time in UTC.
 * - Distinct wording for rejected, stopped, requested changes, recovery approval, release approval,
 *   publication, and delivery.
 * - One visible entry per accepted decision without duplicating matching milestones, while never
 *   collapsing release approval into publication or deployment.
 * - Neutral wording for unknown/legacy/automatic events: no second-person "You" claims, no raw IDs
 *   as names, and no inferred historic roles.
 * - Preserved reasons, citations (matchesTimeline), ordering, partial-history notice, and
 *   restricted guest view hiding Developer details.
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { buildTimeline, matchesTimeline } from "../../src/quest-timeline.ts"
import type { Happened, Leader, Quest, Task, User } from "../../src/types.ts"
import { QuestPageView, synthQuestAgents, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
import { leaders, NOW, project, titleOf } from "../made-up.ts"

const M = 60_000
const T0 = Date.UTC(2026, 5, 15, 14, 5, 0)
const min = (n: number) => T0 + n * M
const LONG_NAME = "Alexandrina Bartholomew-Kensington of Northbridge-Upon-Severn"

const leaderById = new Map(leaders.map((l: Leader) => [l.id, l]))
const olive: User = { id: "u-olive", name: "Olive", email: "olive@example.invalid", role: "owner", at: T0 }
const nora: User = { id: "u-nora", name: "Nora", email: "nora@example.invalid", role: "member", at: T0 }
const rawOnlyUser: User = { id: "u-opaque-99182", name: "", email: "", role: "member", at: T0 }

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = 0
  while ((idx = haystack.indexOf(needle, idx)) >= 0) {
    count++
    idx += needle.length
  }
  return count
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function renderTimeline(q: Quest, over: Partial<QuestPageViewProps> = {}): string {
  const qTasks = over.tasks ?? []
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project: { ...project, owners: [nora.id] },
    leaders,
    users: [olive, nora, rawOnlyUser],
    media: [],
    usualMap: {},
    titleOf,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    target: "timeline",
    now: NOW,
    tell: () => true,
    agents: synthQuestAgents(q, qTasks),
    ...over,
  }))
}

// 1. Complete active/delivered timeline with all three roles, long name, milestone deduplication,
//    and distinct approval vs publication vs delivery.
{
  const events: Happened[] = [
    { at: min(0), what: "posted" },
    { at: min(1), what: "planned" },
    {
      at: min(2),
      what: "go",
      decision: { actor: { id: "u-olive", name: "Olive", role: "global" }, action: "go" },
    },
    // Duplicate decision + milestone at the exact same timestamp must collapse to one entry.
    {
      at: min(3),
      what: "added",
      why: "Tighten spacing on small phones.",
    },
    {
      at: min(3),
      what: "decision",
      decision: { actor: { id: "u-nora", name: "Nora", role: "project" }, action: "change" },
    },
    {
      at: min(4),
      what: "decision",
      why: "Verified build output manually before retry.",
      decision: { actor: { id: "u-member", name: LONG_NAME, role: "member" }, action: "approveMissingVerdict" },
    },
    // Release approval (`push`) must remain distinct from publication (`pushing`) and deployment (`delivered`).
    {
      at: min(5),
      what: "decision",
      decision: { actor: { id: "u-olive", name: "Olive", role: "global" }, action: "push" },
    },
    { at: min(6), what: "pushing" },
    { at: min(7), what: "delivered" },
  ]

  const quest: Quest = {
    id: "q-dec-1",
    n: 97,
    project: project.id,
    title: "Show decision history",
    goal: "Show who approved each decision.",
    state: "delivered",
    round: 1,
    at: min(0),
    ended: min(7),
    commit: "abc1234",
    events,
  }

  const timeline = buildTimeline(quest, [] as Task[], leaders, [olive, nora, rawOnlyUser])
  assert.equal(timeline.legacy, false)
  assert.equal(timeline.partial, false)

  // Expect 8 items total: posted, planned, go, added+change(merged), recovery, push, pushing, delivered.
  assert.equal(timeline.items.length, 8, `Expected 8 timeline items, got ${timeline.items.length}`)

  const goItem = timeline.items.find(i => i.at === min(2))
  assert.ok(goItem?.decision, "Plan approval should carry decision metadata")
  assert.equal(goItem.decision.name, "Olive")
  assert.equal(goItem.decision.role, "Global owner")
  assert.equal(goItem.decision.roleKey, "global-owner")
  assert.equal(goItem.decision.action, "Approved the plan")
  // The comparison base lacks this export. Check timeline behavior before loading it.
  const { formatServerTime } = await import("../../src/quest-timeline.ts")
  assert.equal(goItem.decision.timeLabel, formatServerTime(min(2)))

  const changeItems = timeline.items.filter(i => i.at === min(3))
  assert.equal(changeItems.length, 1, "Matching decision and milestone at the same timestamp must produce one entry")
  assert.equal(changeItems[0]!.decision?.name, "Nora")
  assert.equal(changeItems[0]!.decision?.role, "Project Owner")
  assert.equal(changeItems[0]!.decision?.roleKey, "project-owner")
  assert.equal(changeItems[0]!.decision?.action, "Requested changes")
  assert.equal(changeItems[0]!.why, "Tighten spacing on small phones.", "Milestone reason must be preserved when collapsed")

  const recoveryItem = timeline.items.find(i => i.at === min(4))
  assert.ok(recoveryItem?.decision)
  assert.equal(recoveryItem.decision.name, LONG_NAME)
  assert.equal(recoveryItem.decision.role, "Member")
  assert.equal(recoveryItem.decision.roleKey, "member")
  assert.equal(recoveryItem.decision.action, "Approved recovery without a verdict")

  const pushItem = timeline.items.find(i => i.at === min(5))
  const publishingItem = timeline.items.find(i => i.at === min(6))
  const deployedItem = timeline.items.find(i => i.at === min(7))
  assert.equal(pushItem?.decision?.action, "Approved release")
  assert.equal(publishingItem?.text, "Publishing update")
  assert.equal(publishingItem?.decision, undefined)
  assert.equal(deployedItem?.text, "Delivered")
  assert.equal(deployedItem?.decision, undefined)

  // Citations must match decision name, role, action, server time, and preserved reason.
  assert.equal(matchesTimeline("Olive Global owner Approved the plan", quest, [], leaders, [olive, nora]), true)
  assert.equal(matchesTimeline(formatServerTime(min(3)), quest, [], leaders, [olive, nora]), true)
  assert.equal(matchesTimeline("Tighten spacing on small phones.", quest, [], leaders, [olive, nora]), true)
  assert.equal(matchesTimeline(LONG_NAME, quest, [], leaders, [olive, nora]), true)

  // SSR rendered markup checks: each accepted decision rendered once, roles and times visible.
  const html = renderTimeline(quest)
  assert.ok(html.includes('data-decision-action="go"'))
  assert.ok(html.includes('data-decision-action="change"'))
  assert.ok(html.includes('data-decision-action="approveMissingVerdict"'))
  assert.ok(html.includes('data-decision-action="push"'))
  assert.equal(countOccurrences(html, "Approved the plan"), 1)
  assert.equal(countOccurrences(html, "Requested changes"), 1)
  assert.equal(countOccurrences(html, "Approved recovery without a verdict"), 1)
  assert.equal(countOccurrences(html, "Approved release"), 1)
  assert.equal(countOccurrences(html, "Publishing update"), 1)
  assert.equal(countOccurrences(html, '<p class="gq-tl-what">Delivered</p>'), 1)
  assert.equal(countOccurrences(html, "Global owner"), 2)
  assert.equal(countOccurrences(html, "Project Owner"), 1)
  assert.equal(countOccurrences(html, "Member"), 1)
  assert.ok(html.includes(escapeHtml(LONG_NAME)), "Long display name must appear in rendered markup")
  assert.ok(html.includes(formatServerTime(min(2))), "Readable server UTC time must appear in rendered markup")
  assert.ok(!html.includes("u-olive") && !html.includes("u-nora") && !html.includes("u-member"), "Raw user IDs must not appear")
  assert.ok(!/\bjudge\b|\bjudging\b/i.test(html.replace(/<[^>]*>/g, " ")), "Visible wording must say Angel, not judge")

  // Guest/restricted view must not expose Developer details or decision timeline.
  const guestHtml = renderTimeline(quest, { guest: true, me: undefined })
  assert.ok(!guestHtml.includes("gq-timeline"), "Guest view must not render timeline")
  assert.ok(!guestHtml.includes(escapeHtml(LONG_NAME)), "Guest view must not leak actor display names")
}

// 2. Rejected vs stopped distinction, partial history, unknown/automatic neutrality,
//    and never deriving names from raw IDs or inferring historic roles.
{
  const events: Happened[] = [
    { at: min(10), what: "go" },
    { at: min(11), what: "added", who: rawOnlyUser.id, why: "Legacy note without saved name." },
    { at: min(12), what: "waits", cause: "owner", why: "Needs approval." },
    { at: min(13), what: "decision", why: "No actor attached." },
    {
      at: min(14),
      what: "stopped",
      decision: { actor: { id: "u-olive", name: "Olive", role: "global" }, action: "reject" },
      why: "Out of scope for this release.",
    },
    {
      at: min(15),
      what: "stopped",
      decision: { actor: { id: "u-nora", name: "Nora", role: "project" }, action: "stop" },
      why: "Paused work manually.",
    },
    // Unknown role string must not be guessed/inferred as historic role.
    {
      at: min(16),
      what: "decision",
      decision: {
        actor: {
          id: "u-nora", name: "Nora",
          // @ts-expect-error Simulate an unrecognized role in stored history.
          role: "unknown-legacy",
        },
        action: "pause",
      },
    },
  ]

  const quest: Quest = {
    id: "q-dec-2",
    n: 98,
    project: project.id,
    title: "Rejection and neutrality",
    goal: "Check unknown and rejected states.",
    state: "stopped",
    round: 1,
    at: min(0),
    ended: min(16),
    events,
  }

  const timeline = buildTimeline(quest, [], leaders, [olive, nora, rawOnlyUser])
  assert.equal(timeline.partial, true, "Timeline not starting with posted must stay marked partial")

  const legacyGo = timeline.items.find(i => i.at === min(10))
  assert.equal(legacyGo?.text, "Plan started")
  assert.equal(legacyGo?.decision, undefined)

  const rawAdded = timeline.items.find(i => i.at === min(11))
  assert.equal(rawAdded?.text, "Note added")
  assert.ok(!rawAdded?.text.includes(rawOnlyUser.id), "Must never derive name from raw ID")

  const waitsOwner = timeline.items.find(i => i.at === min(12))
  assert.equal(waitsOwner?.text, "Waiting for an owner")

  const unknownDecision = timeline.items.find(i => i.at === min(13))
  assert.equal(unknownDecision?.text, "Decision recorded")
  assert.equal(unknownDecision?.decision, undefined)

  const rejected = timeline.items.find(i => i.at === min(14))
  assert.equal(rejected?.decision?.action, "Rejected the quest")
  assert.equal(rejected?.decision?.rawAction, "reject")

  const stopped = timeline.items.find(i => i.at === min(15))
  assert.equal(stopped?.decision?.action, "Stopped the quest")
  assert.equal(stopped?.decision?.rawAction, "stop")

  const unknownRole = timeline.items.find(i => i.at === min(16))
  assert.equal(unknownRole?.decision?.name, "Nora")
  assert.equal(unknownRole?.decision?.role, undefined, "Must not infer historic role from current project owners")

  const html = renderTimeline(quest)
  assert.ok(html.includes("gq-partial-note"), "Partial history notice must remain visible")
  assert.ok(!html.includes("You gave the Go"), "Must remove misleading second-person Go claim")
  assert.ok(!html.includes("You added a note"), "Must remove misleading second-person note claim")
  assert.ok(!html.includes("Waiting for you"), "Must remove misleading second-person wait claim")
  assert.ok(!html.includes(rawOnlyUser.id), "Raw ID must never leak into rendered markup")
  // Active layouts each render a full timeline, plus a separate recent milestones list.
  const histories = html.match(/<ol class="gq-timeline"[^>]*>[\s\S]*?<\/ol>/g)
  assert.ok(histories?.length)
  for (const history of histories) {
    assert.equal(countOccurrences(history, "Rejected the quest"), 1)
    assert.equal(countOccurrences(history, "Stopped the quest"), 1)
  }
}

console.log("OK: quest decision timeline unit and rendered-markup checks passed.")
