/**
 * Verifies that the board card and the quest page show the exact
 * same estimate from src/status.ts eta() across building, second round, waiting for another quest,
 * and too-early cases, while staying silent for guests and closed/paused/stuck quests.
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { eta, usual, type QuestEta, type Usual } from "../../src/status.ts"
import type { Quest } from "../../src/types.ts"
import { QuestCardView as GameBoardCardView } from "../../src/web/game/board.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { QuestCardView as PlainCardView } from "../../src/web/quest.tsx"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualFull = usual(quests, tasks, project.id, { live: !!project.live })
const usualEmpty: Usual = {}
const noopTell = () => true

function renderBoardCard(q: Quest, usualMap: Usual, owner: boolean): string {
  const qTasks = tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(GameBoardCardView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    allQuests: quests,
    usualMap,
    titleOf,
    owner,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
}

function renderPlainCard(q: Quest, usualMap: Usual, owner: boolean): string {
  const qTasks = tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(PlainCardView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    usualMap,
    titleOf,
    owner,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
}

function renderQuestPage(q: Quest, usualMap: Usual, guest: boolean): string {
  const qTasks = tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    quests,
    allTasks: tasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    leaders,
    users: [],
    media: [],
    usualMap,
    titleOf,
    guest,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    tell: noopTell,
  }))
}

function assertEtaInHtml(html: string, expected: QuestEta, label: string) {
  need(html.includes('class="eta-line"'), `${label}: missing EtaLine`)
  need(!/class="eta-line"[^>]*aria-live/.test(html), `${label}: EtaLine must not set aria-live`)
  need(hasText(html, expected.text), `${label}: missing exact eta().text "${expected.text}"`)
  if (expected.stepText) {
    need(hasText(html, expected.stepText), `${label}: missing exact eta().stepText "${expected.stepText}"`)
  }
  if (expected.longer) {
    need(hasText(html, expected.longer), `${label}: missing exact eta().longer "${expected.longer}"`)
    need(html.includes('class="eta-line-mark"'), `${label}: longer reason must include non-colour mark`)
  } else {
    need(!html.includes("Takes longer:") && !html.includes('class="eta-line-mark"'), `${label}: unexplained estimate must have no reason or mark`)
  }
  need(!expected.text.includes("%"), `${label}: eta().text must not contain percentages`)
  if (expected.stepText) need(!expected.stepText.includes("%"), `${label}: eta().stepText must not contain percentages`)
}

// 1. Required cases: building, second round, waiting for another quest, too early.
const secondRound = byKey.judging_round2!
const returned: Quest = {
  ...secondRound,
  state: "working",
  judge: undefined,
  events: secondRound.events!.slice(0, secondRound.events!.findIndex(e => e.what === "back") + 1),
}
need(usualFull.forecast, "placement fixtures need a forecast")
const longRepair = {
  ...usualFull,
  forecast: { ...usualFull.forecast, model: { ...usualFull.forecast.model, repairDurs: Float64Array.of(60) } },
}
const cases: { name: string; q: Quest; usualMap: Usual; expectKnown: boolean; expectLonger?: string }[] = [
  { name: "building", q: byKey.working_tasks!, usualMap: usualFull, expectKnown: true },
  { name: "going", q: byKey.going!, usualMap: usualFull, expectKnown: true },
  { name: "returned", q: returned, usualMap: longRepair, expectKnown: true, expectLonger: "Takes longer: the Angel requested a fix" },
  { name: "second-round", q: secondRound, usualMap: longRepair, expectKnown: true },
  { name: "waiting-for-quest", q: byKey.working_behind!, usualMap: usualFull, expectKnown: true, expectLonger: "Takes longer: it waits for another quest" },
  { name: "too-early", q: byKey.working_tasks!, usualMap: usualEmpty, expectKnown: false },
]

for (const c of cases) {
  const qTasks = tasks.filter(t => t.quest === c.q.id)
  const expected = eta(c.q, qTasks, c.usualMap, { now: NOW, live: !!project.live })
  need(expected !== undefined, `${c.name}: expected eta() result`)
  need(expected.known === c.expectKnown, `${c.name}: expected known=${c.expectKnown}, got ${expected.known} (${expected.text})`)
  if (!c.expectKnown) {
    need(expected.text === "Too early to say", `${c.name}: expected "Too early to say", got "${expected.text}"`)
  }
  need(expected.longer === c.expectLonger, `${c.name}: unexpected explanation ${expected.longer}`)

  const boardHtml = renderBoardCard(c.q, c.usualMap, true)
  const plainHtml = renderPlainCard(c.q, c.usualMap, true)
  const pageHtml = renderQuestPage(c.q, c.usualMap, false)

  assertEtaInHtml(boardHtml, expected, `board[${c.name}]`)
  assertEtaInHtml(plainHtml, expected, `card[${c.name}]`)
  assertEtaInHtml(pageHtml, expected, `questpage[${c.name}]`)
  if (c.name === "going") {
    for (const html of [boardHtml, plainHtml, pageHtml]) {
      need(!html.includes('class="eta-line-step"'), "a duplicate Live line takes space away from the quest")
    }
  }

  // Guests must see NO estimate anywhere.
  const guestBoard = renderBoardCard(c.q, c.usualMap, false)
  const guestPlain = renderPlainCard(c.q, c.usualMap, false)
  const guestPage = renderQuestPage(c.q, c.usualMap, true)
  for (const [where, html] of [["board", guestBoard], ["card", guestPlain], ["questpage", guestPage]] as const) {
    need(!html.includes('class="eta-line"'), `${where}[${c.name},guest]: guest must not see EtaLine`)
    need(!hasText(html, expected.text), `${where}[${c.name},guest]: guest leaked eta().text "${expected.text}"`)
    if (expected.short) need(!hasText(html, expected.short), `${where}[${c.name},guest]: guest leaked eta().short "${expected.short}"`)
  }
}

// 2. Closed, paused, and stuck quests show NO estimate on board card or quest page.
for (const key of ["delivered", "stopped", "stuck_rounds", "paused_working"] as const) {
  const q = byKey[key]!
  const qTasks = tasks.filter(t => t.quest === q.id)
  need(eta(q, qTasks, usualFull, { now: NOW, live: !!project.live }) === undefined, `${key}: eta() must return undefined`)
  need(!renderBoardCard(q, usualFull, true).includes('class="eta-line"'), `board[${key}]: must not render EtaLine`)
  need(!renderPlainCard(q, usualFull, true).includes('class="eta-line"'), `card[${key}]: must not render EtaLine`)
  need(!renderQuestPage(q, usualFull, false).includes('class="eta-line"'), `questpage[${key}]: must not render EtaLine`)
}

console.log("eta-places checks passed (board card and quest page match eta() from src/status.ts).")
