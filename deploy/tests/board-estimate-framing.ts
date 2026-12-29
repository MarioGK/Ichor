/**
 * Targeted regression checks for framing wide upper-bound estimates ("at most ...")
 * on the Quests board as rough estimates rather than hard promises, while keeping
 * midpoint estimates and /eta/seen short-text observation intact.
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { EtaModel, Forecast } from "../../src/eta.ts"
import { eta, type Usual } from "../../src/status.ts"
import type { Leader, Project, Quest, User } from "../../src/types.ts"
import { QuestCardView, QuestsView } from "../../src/web/game/board.tsx"
import { buildSummarySentence, computeBoardTelemetry } from "../../src/web/game/board/model.ts"

const NOW = Date.parse("2026-07-01T12:00:00Z")
const M = 60_000
const EMPTY = new Float64Array(0)

const project: Project = {
  id: "harbor",
  name: "Harbor",
  url: "https://example.invalid/harbor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: "https://harbor.example.invalid/health",
  models: {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/reed:low",
  },
  fallback: "ask",
}

const owner: User = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW - 1000 * M }
const leader: Leader = {
  id: "lead-sable",
  project: project.id,
  name: "Sable",
  field: "Core",
  avatar: 1,
  xp: 200,
  level: 3,
  delivered: 5,
  memory: [],
  skills: [],
  at: NOW - 500 * M,
}

function wideModel(over: Partial<EtaModel> = {}): EtaModel {
  return {
    count: 10,
    fullCount: 10,
    taskDurs: EMPTY,
    repairDurs: EMPTY,
    roleTables: {},
    modelMult: {},
    shortBriefMult: 1,
    medianTaskFiles: 1,
    judgeRoundDurs: Float64Array.of(30, 815),
    shortCheckDurs: EMPTY,
    fromJudgeDurs: Float64Array.of(40, 1140),
    fromJudgeAnyDurs: Float64Array.of(40, 815),
    fromRepairDurs: EMPTY,
    fromRepairFaultDurs: EMPTY,
    fromRepairJoinDurs: EMPTY,
    planDurs: Float64Array.of(4, 6),
    postPlanDurs: Float64Array.of(20, 40),
    totalWorkDurs: Float64Array.of(20, 40),
    checkDurs: EMPTY,
    liveDurs: Float64Array.of(5, 10),
    pExtraSmall: 0.5,
    pExtraMulti: 0.5,
    pExtraByRound: {},
    sizeEntries: [],
    useTaskFeatures: false,
    useElapsed: false,
    useRoundHazard: false,
    ...over,
  }
}

function makeForecast(openQuests: Quest[], over: Partial<EtaModel> = {}): Forecast {
  return {
    project: project.id,
    count: 10,
    chosen: "kept",
    model: wideModel(over),
    openQuests,
    openTasksByQuest: new Map(),
  }
}

const judgingQ: Quest = {
  id: "q-judge-114",
  n: 114,
  project: project.id,
  title: "Verify export ledger",
  goal: "Verify export ledger.",
  state: "judging",
  hero: leader.id,
  round: 1,
  at: NOW - 25 * M,
  plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 3 },
  events: [
    { at: NOW - 25 * M, what: "posted" },
    { at: NOW - 20 * M, what: "planned" },
    { at: NOW - 4 * M, what: "step", step: "test", server: "north" },
  ],
}

const usualWide: Usual = { forecast: makeForecast([judgingQ]), live: true }
const est = eta(judgingQ, [], usualWide, { now: NOW, live: true })
assert.ok(est?.known && est.atMostOnly && est.short?.startsWith("at most "), `expected atMostOnly estimate, got ${JSON.stringify(est)}`)

// 1. Board header frames upper-bound-only forecasts as rough estimates ("est. up to"), never hard promises ("Next live in at most ...").
{
  const telem = computeBoardTelemetry({
    quests: [judgingQ],
    tasksByQuest: new Map(),
    project,
    notes: [],
    usualMap: usualWide,
    agents: [],
    runningQuests: [judgingQ],
    now: NOW,
  })
  assert.ok(telem.nextLive, "telemetry should carry nextLive forecast")
  const amount = est.short!.slice("at most ".length)
  assert.equal(
    buildSummarySentence({ nextLive: telem.nextLive, guest: false }),
    `Next release estimated within ${amount}.`,
    "upper-bound board summary must be framed as an estimate",
  )
  assert.equal((telem.nextLive as { atMostOnly?: boolean }).atMostOnly, true, "nextLive should preserve atMostOnly flag")
  assert.equal(
    buildSummarySentence({ nextLive: { short: "at most 2 h", middle: 120 * M, target: "done", quest: judgingQ }, guest: false }),
    "Next completion estimated within 2 h.",
    "done upper-bound board summary must also be framed as an estimate",
  )
  assert.equal(
    buildSummarySentence({ nextLive: { short: "about 15 min", middle: 15 * M, target: "live", quest: judgingQ }, guest: false }),
    "Next live in about 15 min.",
    "midpoint estimate wording remains unchanged",
  )
}

// 2. Collapsed running card keeps exact short text inside .gb-row-eta (for /eta/seen compatibility)
//    while visibly qualifying upper-only estimates with (est.) and a non-promise title.
{
  const collapsedHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q: judgingQ,
    tasks: [],
    hero: leader,
    project,
    allQuests: [judgingQ],
    usualMap: usualWide,
    owner: true,
    expandable: true,
    defaultExpanded: false,
    tell: () => true,
    now: NOW,
  }))
  const etaMatch = /<span class="gb-row-eta"[^>]*>([^<]+)<\/span>/.exec(collapsedHtml)
  assert.ok(etaMatch, "collapsed running card must render .gb-row-eta")
  assert.equal(etaMatch[1]?.trim(), `· ${est.short}`, ".gb-row-eta text must stay exact for /eta/seen observation")
  assert.ok(collapsedHtml.includes('data-bound="upper"'), "upper-only row estimate must mark data-bound=upper")
  assert.ok(collapsedHtml.includes('class="gb-row-eta-est"'), "upper-only row estimate must show compact (est.) qualifier")
  assert.match(collapsedHtml, /Extra reviews can take longer/i, "upper-only row must explain it is not a promise")

  // Midpoint estimate must NOT add (est.) or data-bound="upper".
  const goingQ: Quest = { ...judgingQ, id: "q-go-115", n: 115, state: "going", pushed: NOW - M }
  const goingUsual: Usual = { forecast: makeForecast([goingQ], { liveDurs: Float64Array.of(6, 10) }), live: true }
  const midHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q: goingQ,
    tasks: [],
    hero: leader,
    project,
    allQuests: [goingQ],
    usualMap: goingUsual,
    owner: true,
    expandable: true,
    defaultExpanded: false,
    tell: () => true,
    now: NOW,
  }))
  assert.ok(!midHtml.includes('class="gb-row-eta-est"'), "midpoint estimate must not add redundant (est.)")
  assert.ok(!midHtml.includes('data-bound="upper"'), "midpoint estimate must not mark upper bound")
}

// 3. Expanded card adds a concise non-promise caveat below EtaLine for upper-only estimates (hidden for guests).
{
  const openHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q: judgingQ,
    tasks: [],
    hero: leader,
    project,
    allQuests: [judgingQ],
    usualMap: usualWide,
    owner: true,
    full: true,
    expandable: false,
    tell: () => true,
    now: NOW,
  }))
  assert.ok(openHtml.includes('class="gb-eta-caveat"'), "expanded card must show upper-estimate caveat")
  assert.match(openHtml, /Estimated from past quests\. Extra reviews can take longer\./, "caveat must be plain and concise")

  const guestHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q: judgingQ,
    tasks: [],
    hero: leader,
    project,
    allQuests: [judgingQ],
    usualMap: usualWide,
    owner: false,
    full: true,
    expandable: false,
    tell: () => true,
    now: NOW,
  }))
  assert.ok(!guestHtml.includes('class="gb-eta-caveat"'), "guest must not see ETA caveat")
}

// 4. Full QuestsView renders the updated non-promise summary line without adding ETA observation attributes.
{
  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    project,
    quests: [judgingQ],
    allQuests: [judgingQ],
    tasks: [],
    leaders: [leader],
    servers: [],
    notes: [],
    suggestions: [],
    users: [owner],
    me: owner,
    chosen: "",
    guest: false,
    connected: true,
    now: NOW,
    tell: () => true,
  }))
  // Without delivered history in allQuests, QuestsView builds usual() from allQuests; verify header does not say "in at most"
  assert.ok(!boardHtml.includes("Next live in at most"), "board must never phrase aggregate forecast as hard 'Next live in at most'")
}

console.log("Board estimate framing regression checks passed.")
