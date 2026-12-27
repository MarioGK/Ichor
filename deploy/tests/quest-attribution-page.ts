/**
 * SSR regression checks and reusable fixtures for QuestAttributionList and
 * attribution rendering in quest Details (active, authorized member, delivered):
 * - distinct role labels, exact semantic <time> elements, visible names and ordering
 * - same person with multiple roles, repeated refinements, equal timestamps, many rows
 * - long names, hidden identities, blank names and invalid timestamps
 * - empty-state omission for both the list and the What was asked section
 * - preserved amendment text, original wording, citations and no duplicate author labels
 * - no duplicate React key warnings
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Quest, QuestAttribution, User } from "../../src/types.ts"
import { QuestPageView, synthQuestAgents, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
import { leaders, NOW, project, titleOf } from "../made-up.ts"

const leaderById = new Map(leaders.map(l => [l.id, l]))
const noopTell = () => true

const EQUAL_AT = Date.UTC(2026, 11, 27, 14, 15, 0)
const EARLIER_AT = EQUAL_AT - 2 * 60 * 60_000
const LATER_AT = EQUAL_AT + 45 * 60_000

const LONG_NAME = "Alexandria Bartholomew-Montgomery-Fitzgerald the Third of Lantern Works"
const HIDDEN_ID = "u-hidden-private"

export const ATTRIBUTION_FIXTURE_USERS: User[] = [
  { id: "u-owner", name: "Ada Lovelace", email: "ada@example.invalid", role: "owner", at: EARLIER_AT },
  { id: "u-long", name: LONG_NAME, email: "alex@example.invalid", role: "member", at: EARLIER_AT },
  { id: "u-member", name: "Grace Hopper", email: "grace@example.invalid", role: "member", at: EARLIER_AT },
  { id: "u-blank", name: "   ", email: "blank@example.invalid", role: "member", at: EARLIER_AT },
]

export const ATTRIBUTION_FIXTURE_ROWS: QuestAttribution[] = [
  { role: "requester", by: "u-owner", at: EARLIER_AT },
  { role: "creator", by: "u-owner", at: EQUAL_AT },
  { role: "contributor", by: "u-owner", at: EQUAL_AT },
  { role: "contributor", by: "u-long", at: EQUAL_AT },
  { role: "contributor", by: "u-member", at: LATER_AT },
  { role: "contributor", by: "u-long", at: LATER_AT },
  { role: "contributor", by: HIDDEN_ID, at: LATER_AT },
  { role: "contributor", by: "u-blank", at: LATER_AT },
  { role: "contributor", by: "u-member", at: Number.NaN },
  { role: "contributor", by: "u-member", at: LATER_AT + 60_000 },
]

const EXPECTED_VISIBLE_ROWS: { role: QuestAttribution["role"]; label: string; name: string; at: number }[] = [
  { role: "requester", label: "Requested by", name: "Ada Lovelace", at: EARLIER_AT },
  { role: "creator", label: "Created by", name: "Ada Lovelace", at: EQUAL_AT },
  { role: "contributor", label: "Contributed by", name: "Ada Lovelace", at: EQUAL_AT },
  { role: "contributor", label: "Contributed by", name: LONG_NAME, at: EQUAL_AT },
  { role: "contributor", label: "Contributed by", name: "Grace Hopper", at: LATER_AT },
  { role: "contributor", label: "Contributed by", name: LONG_NAME, at: LATER_AT },
  { role: "contributor", label: "Contributed by", name: "Grace Hopper", at: LATER_AT + 60_000 },
]

function renderCheckingKeys(render: () => string, label: string): string {
  const errors: string[] = []
  const orig = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "))
  }
  try {
    return render()
  } finally {
    console.error = orig
    const keyErrors = errors.filter(e => /same key|duplicate key|unique "key"/i.test(e))
    assert.deepEqual(keyErrors, [], `${label}: unexpected React key warnings: ${keyErrors.join(" | ")}`)
  }
}

function renderPage(q: Quest, over: Partial<QuestPageViewProps> = {}, label = "page"): string {
  const qTasks = over.tasks ?? []
  const agents = over.agents ?? synthQuestAgents(q, qTasks)
  return renderCheckingKeys(
    () =>
      renderToStaticMarkup(createElement(QuestPageView, {
        q,
        tasks: qTasks,
        hero: q.hero ? leaderById.get(q.hero) : undefined,
        project,
        leaders,
        users: ATTRIBUTION_FIXTURE_USERS,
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
      })),
    label,
  )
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

function parseAttributionRows(html: string): { role: string; roleLabel: string; name: string; dateTime: string; timeText: string }[] {
  const listMatch = html.match(/<ul[^>]*class="gq-attrib"[^>]*aria-label="Attribution"[^>]*>([\s\S]*?)<\/ul>/)
  assert.ok(listMatch, "expected semantic <ul class='gq-attrib' aria-label='Attribution'>")
  const rows: { role: string; roleLabel: string; name: string; dateTime: string; timeText: string }[] = []
  for (const m of listMatch[1]!.matchAll(/<li[^>]*data-role="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g)) {
    const body = m[2]!
    const roleMatch = body.match(/<span[^>]*class="gq-attrib-role"[^>]*>([\s\S]*?)<\/span>/)
    const nameMatch = body.match(/<span[^>]*class="gq-attrib-name"[^>]*>([\s\S]*?)<\/span>/)
    const timeMatch = body.match(/<time[^>]*datetime="([^"]+)"[^>]*>([\s\S]*?)<\/time>/i)
    assert.ok(roleMatch && nameMatch && timeMatch, `malformed attribution row: ${body}`)
    rows.push({
      role: m[1]!,
      roleLabel: plainText(roleMatch[1]!),
      name: plainText(nameMatch[1]!),
      dateTime: timeMatch[1]!,
      timeText: plainText(timeMatch[2]!),
    })
  }
  return rows
}

function assertExpectedRows(html: string, label: string) {
  const rows = parseAttributionRows(html)
  assert.equal(rows.length, EXPECTED_VISIBLE_ROWS.length, `${label}: row count mismatch`)
  for (let i = 0; i < EXPECTED_VISIBLE_ROWS.length; i++) {
    const want = EXPECTED_VISIBLE_ROWS[i]!
    const got = rows[i]!
    assert.equal(got.role, want.role, `${label}[${i}]: role`)
    assert.equal(got.roleLabel, want.label, `${label}[${i}]: role label`)
    assert.equal(got.name, want.name, `${label}[${i}]: visible name`)
    assert.equal(got.dateTime, new Date(want.at).toISOString(), `${label}[${i}]: ISO dateTime`)
    assert.equal(got.timeText, formatAttributionTime(want.at), `${label}[${i}]: formatted local date/time`)
  }
  assert.doesNotMatch(html, new RegExp(HIDDEN_ID), `${label}: hidden user id must not leak`)
  assert.doesNotMatch(plainText(html), /\bjudge\b|\bjudging\b/i, `${label}: visible wording must say Angel, not judge`)
}

function askedRegion(html: string, label: string): string {
  const m = html.match(/<section\b([^>]*data-target="asked"[^>]*)>([\s\S]*?)<\/section>/)
  assert.ok(m, `${label}: missing What was asked section`)
  assert.match(m[1]!, /\baria-label="What was asked"/, `${label}: missing accessible label on What was asked`)
  assert.match(m[1]!, /\bclass="[^"]*gq-asked[^"]*"/, `${label}: missing gq-asked class`)
  return m[0]!
}

const baseQuest: Quest = {
  id: "q-attrib-93",
  n: 93,
  project: project.id,
  at: EARLIER_AT,
  round: 1,
  state: "working",
  hero: "lead-sable",
  title: "Show verified human attribution in quest Details",
  wish: "Original wish: show who requested and updated the quest.",
  goal: "Original wish: show who requested and updated the quest.",
  words: ["First wording from the requester", "Follow-up wording from a refinement"],
  better: [
    { at: EQUAL_AT, text: "Include repeated refinements.", words: "Keep every refinement visible.", by: "u-long" },
    { at: EQUAL_AT, text: "Keep long names readable.", words: "Wrap without clipping on phones.", by: "u-member" },
  ],
  attribution: ATTRIBUTION_FIXTURE_ROWS,
}

// Exercise Details before importing the standalone component, which is absent on the old checkout.
const activeAsked = askedRegion(renderPage(baseQuest, {}, "active-details"), "active-details")
assert.ok(activeAsked.includes('data-target="attribution"'), "active-details: attribution container present")
const { formatAttributionTime, QuestAttributionList } = await import("../../src/web/game/quest/attribution.tsx")

// 1. Standalone QuestAttributionList: minimal Pick<User, "id" | "name">[], no quest dependency.
{
  const minimalUsers: readonly Pick<User, "id" | "name">[] = [
    { id: "u-owner", name: "Ada Lovelace" },
    { id: "u-long", name: LONG_NAME },
    { id: "u-member", name: "Grace Hopper" },
    { id: "u-blank", name: "   " },
  ]
  const html = renderCheckingKeys(
    () => renderToStaticMarkup(createElement(QuestAttributionList, { rows: ATTRIBUTION_FIXTURE_ROWS, users: minimalUsers })),
    "standalone-list",
  )
  assertExpectedRows(html, "standalone-list")

  // Empty, undefined and unresolved-only lists render nothing.
  for (const [label, rows] of [
    ["undefined", undefined],
    ["empty", []],
    ["hidden-only", [{ role: "requester", by: HIDDEN_ID, at: EQUAL_AT }]],
    ["blank-only", [{ role: "creator", by: "u-blank", at: EQUAL_AT }]],
    ["invalid-time", [{ role: "contributor", by: "u-owner", at: Number.NaN }]],
  ] as const) {
    const emptyHtml = renderToStaticMarkup(createElement(QuestAttributionList, { rows, users: minimalUsers }))
    assert.equal(emptyHtml, "", `standalone-empty-${label}: expected empty markup`)
  }
}

// 2. Active quest Details: attribution visible, amendments/original wording/citations preserved, no duplicate author label.
{
  const asked = activeAsked
  assertExpectedRows(asked, "active-details")
  assert.ok(asked.includes('data-target="better"'), "active-details: amendments preserved")
  assert.ok(asked.includes("Include repeated refinements."), "active-details: first amendment text preserved")
  assert.ok(asked.includes("Keep long names readable."), "active-details: second amendment text preserved")
  assert.ok(asked.includes("Keep every refinement visible."), "active-details: amendment quote preserved")
  assert.ok(asked.includes("Wrap without clipping on phones."), "active-details: second amendment quote preserved")
  assert.ok(asked.includes("Original wish: show who requested and updated the quest."), "active-details: original wording preserved")
  assert.ok(asked.includes("First wording from the requester"), "active-details: original words preserved")
  assert.ok(asked.includes("data-cite="), "active-details: citation attributes preserved")

  const betterPart = asked.match(/<div[^>]*data-target="better"[^>]*>([\s\S]*?)<h3>The wish before<\/h3>/)?.[1] ?? ""
  assert.ok(betterPart, "active-details: better block found")
  assert.ok(!betterPart.includes(LONG_NAME), "active-details: contributor name must not duplicate inside better block")
  assert.ok(!betterPart.includes("Grace Hopper"), "active-details: contributor name must not duplicate inside better block")
}

// 3. Authorized member sees attribution independently of owner-only Developer details.
{
  const memberQuest: Quest = { ...baseQuest, may: ["say"] }
  const html = renderPage(memberQuest, { guest: false }, "member-details")
  const asked = askedRegion(html, "member-details")
  assertExpectedRows(asked, "member-details")
}

// 4. Delivered quest Details: attribution visible inside What was asked when Parts, plan & history is open.
{
  const deliveredQuest: Quest = {
    ...baseQuest,
    state: "delivered",
    ended: LATER_AT + 120_000,
    built: "Attribution is now shown in Details.",
  }
  const html = renderPage(deliveredQuest, { target: "asked" }, "delivered-details")
  const asked = askedRegion(html, "delivered-details")
  assertExpectedRows(asked, "delivered-details")
  assert.ok(asked.includes('data-target="better"'), "delivered-details: amendments preserved")
  assert.ok(asked.includes("Include repeated refinements."), "delivered-details: amendment text preserved")
  assert.ok(asked.includes("Original wish: show who requested and updated the quest."), "delivered-details: original wording preserved")
  assert.ok(asked.includes("data-cite="), "delivered-details: citation attributes preserved")

  const betterPart = asked.match(/<div[^>]*data-target="better"[^>]*>([\s\S]*?)<h3>The wish before<\/h3>/)?.[1] ?? ""
  assert.ok(betterPart && !betterPart.includes(LONG_NAME), "delivered-details: no duplicate contributor name in better block")
}

// 5. Empty or hidden-only attribution omits the attribution block; empty asked section is omitted entirely.
{
  const hiddenOnlyHtml = renderPage({
    ...baseQuest,
    attribution: [{ role: "requester", by: HIDDEN_ID, at: EQUAL_AT }],
  }, {}, "hidden-only-details")
  const asked = askedRegion(hiddenOnlyHtml, "hidden-only-details")
  assert.ok(!asked.includes('data-target="attribution"'), "hidden-only-details: attribution block omitted")
  assert.ok(!asked.includes('class="gq-attrib"'), "hidden-only-details: attribution list omitted")
  assert.ok(asked.includes("Include repeated refinements."), "hidden-only-details: amendments remain")
  // Fallback author label remains on better block when attribution has no visible contributor entry.
  assert.ok(asked.includes("Grace Hopper"), "hidden-only-details: unattributed better author label preserved")

  const emptySectionHtml = renderPage({
    ...baseQuest,
    goal: "",
    wish: undefined,
    words: undefined,
    media: undefined,
    better: undefined,
    attribution: [],
  }, {}, "empty-asked-section")
  assert.ok(!emptySectionHtml.includes('data-target="asked"'), "empty-asked-section: empty What was asked section omitted")
}

console.log("Quest attribution page SSR checks passed.")
