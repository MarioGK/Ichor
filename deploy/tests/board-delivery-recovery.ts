/**
 * Rendered-board regression for direct delivery recovery links on failed delivery cards.
 * Scoped to each quest card (<article class="gb-row" data-quest="...">) rather than the Lv section.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project, Quest, User } from "../../src/types.ts"
import { questHref } from "../../src/web/places.ts"
import { NOW, project } from "../made-up.ts"

const {
  QuestCardView,
  QuestsView,
  WorkspaceProgress,
  classifyStuckRecovery,
} = await import("../../src/web/game/board.tsx")

const globalOwner: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW }
const memberUser: User = { id: "member", name: "Member", email: "member@example.invalid", role: "member", at: NOW }
const guestUser: User = { id: "guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: NOW }

function quest(id: string, n: number, extra: Partial<Quest> = {}): Quest {
  return {
    id,
    n,
    project: project.id,
    title: `Quest ${n}`,
    goal: "",
    state: "stuck",
    round: 2,
    at: NOW - 10_000,
    ...extra,
  }
}

function visible(html: string) {
  return html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
}

function extractCard(html: string, questId: string): string {
  const escaped = questId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const openRe = new RegExp(`<article\\b[^>]*\\bdata-quest="${escaped}"[^>]*>`)
  const match = openRe.exec(html)
  assert.ok(match, `Expected quest card article for ${questId}`)
  const start = match.index
  let depth = 0
  const tagRe = /<\/?article\b[^>]*>/g
  tagRe.lastIndex = start
  let tag: RegExpExecArray | null
  while ((tag = tagRe.exec(html))) {
    if (tag[0].startsWith("</article")) {
      depth--
      if (depth === 0) return html.slice(start, tag.index + tag[0].length)
    } else {
      depth++
    }
  }
  assert.fail(`Unclosed <article> for quest card ${questId}`)
}

function extractRecoveryLinks(cardHtml: string): Array<{ href: string; text: string; tag: string }> {
  const links: Array<{ href: string; text: string; tag: string }> = []
  const re = /<a\b([^>]*\bdata-recovery="delivery"[^>]*)>([\s\S]*?)<\/a>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cardHtml))) {
    const attrs = m[1]!
    const hrefMatch = /\bhref="([^"]*)"/.exec(attrs)
    links.push({
      href: hrefMatch?.[1] ?? "",
      text: visible(m[2]!),
      tag: m[0],
    })
  }
  return links
}

function assertOutsideExpansionButton(cardHtml: string, questId: string) {
  const btnRe = /<button\b[^>]*\bclass="[^"]*\bgb-row-main\b[^"]*"[^>]*>[\s\S]*?<\/button>/g
  let m: RegExpExecArray | null
  while ((m = btnRe.exec(cardHtml))) {
    assert.doesNotMatch(
      m[0],
      /data-recovery="delivery"/,
      `Recover delivery link for ${questId} must be outside the expansion button`,
    )
  }
}

function lvRecoveryHref(proj: Project, q: Quest): string {
  const lvHtml = renderToStaticMarkup(createElement(WorkspaceProgress, {
    project: proj,
    quests: [q],
    tasks: [],
    leaders: [],
    owner: true,
    defaultOpen: true,
  }))
  const escaped = q.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const rowRe = new RegExp(`<li\\b[^>]*\\bdata-recovery="delivery"[^>]*\\bdata-quest="${escaped}"[^>]*>([\\s\\S]*?)<\\/li>`)
  const row = rowRe.exec(lvHtml)
  assert.ok(row, `Expected Lv recovery row for ${q.id}`)
  const href = /\bhref="([^"]*)"/.exec(row[1]!)
  assert.ok(href, `Expected Lv recovery href for ${q.id}`)
  return href[1]!
}

function renderBoard(opts: {
  quests: Quest[]
  project?: Project
  projects?: Project[]
  me?: User
  guest?: boolean
  chosen?: string
  initialDoneOpen?: boolean
  tell?: (id: string, what: string, text?: string) => boolean
}) {
  return renderToStaticMarkup(createElement(QuestsView, {
    quests: opts.quests,
    allQuests: opts.quests,
    tasks: [],
    leaders: [],
    notes: [],
    projects: opts.projects ?? (opts.project ? [opts.project] : [project]),
    project: opts.project,
    me: opts.me,
    guest: opts.guest,
    chosen: opts.chosen ?? "",
    initialDoneOpen: opts.initialDoneOpen,
    connected: true,
    now: NOW,
    tell: opts.tell,
  }))
}

function assertSingleCardRecovery(html: string, q: Quest, expectedHref: string, expectExpanded: boolean) {
  const card = extractCard(html, q.id)
  if (expectExpanded) {
    assert.match(card, /\bdata-expanded="true"/, `Expected card ${q.id} to be expanded`)
  } else {
    assert.doesNotMatch(card, /\bdata-expanded="true"/, `Expected card ${q.id} to be collapsed`)
  }
  assertOutsideExpansionButton(card, q.id)
  const links = extractRecoveryLinks(card)
  assert.equal(links.length, 1, `Expected exactly 1 Recover delivery link on card ${q.id}, got ${links.length}`)
  assert.equal(links[0]!.text, "Recover delivery", `Expected accessible label "Recover delivery" on card ${q.id}`)
  assert.equal(links[0]!.href, expectedHref, `Expected scoped href ${expectedHref} on card ${q.id}`)
}

function assertNoCardRecovery(html: string, questId: string, why: string) {
  const card = extractCard(html, questId)
  const links = extractRecoveryLinks(card)
  assert.equal(links.length, 0, `Expected no Recover delivery link on card ${questId} (${why})`)
}

// 1. Eligible delivery stuck causes: send, live, pushed error — collapsed AND expanded, matching Lv href
const sendStuck = quest("q-send", 101, {
  title: "Send delivery failed with a very long title that wraps safely on a 360px phone screen without overflow",
  commit: "abc1234",
  events: [{ what: "stuck", cause: "send", at: NOW - 1000 }],
})
const liveStuck = quest("q-live", 102, {
  title: "Live deploy failed",
  commit: "def5678",
  pushed: 2,
  events: [{ what: "stuck", cause: "live", at: NOW - 900 }],
})
const pushedErrorStuck = quest("q-pushed-err", 103, {
  title: "Pushed error after release",
  commit: "ghi9012",
  pushed: 2,
  events: [{ what: "stuck", cause: "error", at: NOW - 800 }],
})

for (const q of [sendStuck, liveStuck, pushedErrorStuck]) {
  assert.equal(classifyStuckRecovery(q), "delivery", `Expected delivery classification for ${q.id}`)
}

// 2. Ineligible quests: unrelated stuck causes and successful delivery
const roundsStuck = quest("q-rounds", 104, {
  title: "Rounds exhausted",
  commit: "aaa1111",
  events: [{ what: "stuck", cause: "rounds", at: NOW - 700 }],
})
const unpushedErrorStuck = quest("q-unpushed-err", 105, {
  title: "Unpushed error",
  commit: "bbb2222",
  events: [{ what: "stuck", cause: "error", at: NOW - 600 }],
})
const noServerStuck = quest("q-no-server", 106, {
  title: "No server available",
  why: "No server",
})
const deliveredQuest = quest("q-delivered", 107, {
  title: "Shipped cleanly",
  state: "delivered",
  ended: NOW - 5 * 24 * 60 * 60 * 1000,
  pushed: 2,
  events: [{ what: "stuck", cause: "live", at: NOW - 6 * 24 * 60 * 60 * 1000 }],
})

for (const q of [roundsStuck, unpushedErrorStuck, noServerStuck, deliveredQuest]) {
  assert.notEqual(classifyStuckRecovery(q), "delivery", `Expected non-delivery classification for ${q.id}`)
}

const allQuests = [
  sendStuck,
  liveStuck,
  pushedErrorStuck,
  roundsStuck,
  unpushedErrorStuck,
  noServerStuck,
  deliveredQuest,
]

let dispatchedOrders = 0
const boardCollapsed = renderBoard({
  quests: allQuests,
  project,
  me: globalOwner,
  chosen: "",
  initialDoneOpen: true,
  tell: () => {
    dispatchedOrders++
    return true
  },
})
assert.equal(dispatchedOrders, 0, "Rendering delivery recovery links must dispatch no order or approval")

for (const q of [sendStuck, liveStuck, pushedErrorStuck]) {
  const expected = questHref({ at: "w", id: q.project }, q.id)
  assert.equal(lvRecoveryHref(project, q), expected, `Lv destination mismatch for ${q.id}`)
  assertSingleCardRecovery(boardCollapsed, q, expected, false)

  const boardExpanded = renderBoard({
    quests: allQuests,
    project,
    me: globalOwner,
    chosen: q.id,
  })
  assertSingleCardRecovery(boardExpanded, q, expected, true)
}

for (const q of [roundsStuck, unpushedErrorStuck, noServerStuck, deliveredQuest]) {
  assertNoCardRecovery(boardCollapsed, q.id, q.title)
}

// 3. Ineligible workspaces and identities
const archivedProject: Project = { ...project, id: "archived/room", archived: NOW - 100 }
const archivedDelivery = quest("q-archived", 108, {
  project: archivedProject.id,
  title: "Archived delivery failure",
  pushed: 2,
  events: [{ what: "stuck", cause: "live", at: NOW - 500 }],
})
const archivedBoard = renderBoard({
  quests: [archivedDelivery],
  project: archivedProject,
  projects: [archivedProject],
  me: globalOwner,
})
assertNoCardRecovery(archivedBoard, archivedDelivery.id, "archived workspace")

const guestBoard = renderBoard({
  quests: [sendStuck, liveStuck, pushedErrorStuck],
  project,
  me: guestUser,
  guest: true,
})
for (const q of [sendStuck, liveStuck, pushedErrorStuck]) {
  assertNoCardRecovery(guestBoard, q.id, "guest")
}

const memberBoard = renderBoard({
  quests: [sendStuck, liveStuck, pushedErrorStuck],
  project,
  me: memberUser,
})
for (const q of [sendStuck, liveStuck, pushedErrorStuck]) {
  assertNoCardRecovery(memberBoard, q.id, "member")
}

const projectOwnerProject: Project = { ...project, projectOwner: true }
const projectOwnerBoard = renderBoard({
  quests: [sendStuck, liveStuck, pushedErrorStuck],
  project: projectOwnerProject,
  projects: [projectOwnerProject],
  me: memberUser,
})
for (const q of [sendStuck, liveStuck, pushedErrorStuck]) {
  assertNoCardRecovery(projectOwnerBoard, q.id, "project-only owner")
}

const missingIdentityBoard = renderBoard({
  quests: [sendStuck, liveStuck, pushedErrorStuck],
  project,
  me: undefined,
  guest: false,
})
for (const q of [sendStuck, liveStuck, pushedErrorStuck]) {
  assertNoCardRecovery(missingIdentityBoard, q.id, "missing identity")
}

// 4. Two projects with matching quest numbers (#111) resolve to their own scoped destinations
const projectAlpha: Project = { ...project, id: "alpha/west", name: "Alpha" }
const projectBeta: Project = { ...project, id: "beta/east", name: "Beta" }
const alphaQ = quest("q-alpha-111", 111, {
  project: projectAlpha.id,
  title: "Alpha delivery stalled",
  pushed: 2,
  events: [{ what: "stuck", cause: "live", at: NOW - 400 }],
})
const betaQ = quest("q-beta-111", 111, {
  project: projectBeta.id,
  title: "Beta delivery stalled",
  events: [{ what: "stuck", cause: "send", at: NOW - 300 }],
})
const unlistedQ = quest("q-unlisted-111", 111, {
  project: "hidden/other",
  title: "Unlisted project delivery stalled",
  events: [{ what: "stuck", cause: "send", at: NOW - 200 }],
})

const alphaExpected = questHref({ at: "w", id: projectAlpha.id }, alphaQ.id)
const betaExpected = questHref({ at: "w", id: projectBeta.id }, betaQ.id)
assert.notEqual(alphaExpected, betaExpected)
assert.equal(lvRecoveryHref(projectAlpha, alphaQ), alphaExpected)
assert.equal(lvRecoveryHref(projectBeta, betaQ), betaExpected)

const multiBoard = renderBoard({
  quests: [alphaQ, betaQ, unlistedQ],
  projects: [projectAlpha, projectBeta],
  me: globalOwner,
})
assertSingleCardRecovery(multiBoard, alphaQ, alphaExpected, false)
assertSingleCardRecovery(multiBoard, betaQ, betaExpected, false)
assertNoCardRecovery(multiBoard, unlistedQ.id, "inaccessible/unlisted project")

// 5. Direct QuestCardView guard: canAct and supplied href both required
const directHref = questHref({ at: "w", id: project.id }, sendStuck.id)
const directNoOwner = renderToStaticMarkup(createElement(QuestCardView, {
  q: sendStuck,
  tasks: [],
  project,
  owner: false,
  locked: false,
  deliveryRecoveryHref: directHref,
  expandable: true,
  defaultExpanded: false,
  tell: () => true,
  now: NOW,
}))
assert.equal(extractRecoveryLinks(directNoOwner).length, 0, "QuestCardView must hide link when owner=false")

const directLocked = renderToStaticMarkup(createElement(QuestCardView, {
  q: sendStuck,
  tasks: [],
  project,
  owner: true,
  locked: true,
  deliveryRecoveryHref: directHref,
  expandable: true,
  defaultExpanded: false,
  tell: () => true,
  now: NOW,
}))
assert.equal(extractRecoveryLinks(directLocked).length, 0, "QuestCardView must hide link when locked=true")

const directAbsent = renderToStaticMarkup(createElement(QuestCardView, {
  q: sendStuck,
  tasks: [],
  project,
  owner: true,
  locked: false,
  expandable: true,
  defaultExpanded: false,
  tell: () => true,
  now: NOW,
}))
assert.equal(extractRecoveryLinks(directAbsent).length, 0, "QuestCardView must hide link when deliveryRecoveryHref is absent")

const directCollapsed = renderToStaticMarkup(createElement(QuestCardView, {
  q: sendStuck,
  tasks: [],
  project,
  owner: true,
  locked: false,
  deliveryRecoveryHref: directHref,
  expandable: true,
  defaultExpanded: false,
  tell: () => true,
  now: NOW,
}))
assertSingleCardRecovery(directCollapsed, sendStuck, directHref, false)

const directExpanded = renderToStaticMarkup(createElement(QuestCardView, {
  q: sendStuck,
  tasks: [],
  project,
  owner: true,
  locked: false,
  deliveryRecoveryHref: directHref,
  expandable: true,
  defaultExpanded: true,
  tell: () => true,
  now: NOW,
}))
assertSingleCardRecovery(directExpanded, sendStuck, directHref, true)

// 6. Accessibility, touch target, wrapping, and no-order navigation invariants
const cardSrc = readFileSync(new URL("../../src/web/game/board/quest-card.tsx", import.meta.url), "utf8")
const recoveryBlock = /<a\s[^>]*\bdata-recovery="delivery"[\s\S]*?<\/a>/.exec(cardSrc)
assert.ok(recoveryBlock, "Expected native recovery anchor in quest-card.tsx")
assert.doesNotMatch(recoveryBlock[0], /\bonClick=/, "Recovery anchor must not intercept clicks to dispatch orders")

const boardCss = readFileSync(new URL("../../src/web/game/board.css", import.meta.url), "utf8")
assert.match(boardCss, /\.gb-row-recovery-link\s*\{[^}]*min-height:\s*(?:var\(--tap\)|44px)/)
assert.match(boardCss, /\.gb-row-recovery-link\s*\{[^}]*white-space:\s*normal/)
assert.match(boardCss, /\.gb-row-recovery-link\s*\{[^}]*overflow-wrap:\s*anywhere/)
assert.doesNotMatch(boardCss, /prefers-color-scheme:\s*light|color-scheme:\s*light|data-theme=["']?light/)

console.log("Board delivery recovery card link tests passed.")
