/**
 * Deterministic regression checks for the Quests board delivery forecast summary:
 * - replaces duplicate count sentences with only the earliest valid forecast (or "")
 * - selects the earliest valid running candidate, skipping unknown, conditional, and invalid estimates
 * - preserves "about" / "at most" wording and distinguishes "live" from "done" via shortPresentation.target
 * - omits empty .gb-summary-line markup and collapses .gb-summary-row when no summary or alert exists
 * - restricts the forecast to authorized global owners (hidden from guests and members)
 * - clears stale forecasts when a running quest changes state
 * - keeps genuine owner issue alerts, History, the five filter tabs and counts, search, and non-observation
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { EtaModel, Forecast } from "../../src/eta.ts"
import { eta, usual, type Usual } from "../../src/status.ts"
import type { Happened, Leader, Message, Project, Quest, Task, User } from "../../src/types.ts"
import { QuestsView } from "../../src/web/game/board.tsx"
import { buildSummarySentence, computeBoardTelemetry, type BoardForecast } from "../../src/web/game/board/model.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (!Object.is(actual, expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

function decodeHtml(s: string): string {
  return s
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&")
}

function stripTags(s: string): string {
  return decodeHtml(s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
}

function extractSummaryRow(html: string): string | undefined {
  const m = /<div class="gb-summary-row">([\s\S]*?)<\/div>/.exec(html)
  return m ? m[0] : undefined
}

function extractSummaryLine(html: string): string | undefined {
  const m = /<p class="gb-summary-line">([\s\S]*?)<\/p>/.exec(html)
  return m ? stripTags(m[1]!) : undefined
}

function readTabCount(html: string, group: string): number {
  const re = new RegExp(`data-group="${group}"[^>]*>(?:(?!<\\/button>)[\\s\\S])*?<span class="gb-ftab-n"[^>]*>(?:<[^>]+>)*(\\d+)<`, "i")
  const m = re.exec(html)
  return m ? Number(m[1]) : 0
}

function readTabLabels(html: string): string[] {
  const tabs: string[] = []
  for (const m of html.matchAll(/class="gb-ftab" data-group="([^"]+)"/g)) {
    tabs.push(m[1]!)
  }
  return tabs
}

const M = 60_000
const NOW = Date.parse("2026-06-15T14:00:00Z")
const EMPTY = new Float64Array(0)
const modelLimit: NonNullable<Quest["wants"]> = {
  tier: "party",
  model: "atelier/quill:high",
  models: [{ model: "atelier/spark:medium" }],
}

const liveProject: Project = {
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

const repoOnlyProject: Project = { ...liveProject, live: undefined }
const archivedProject: Project = { ...liveProject, archived: NOW - 60 * M }

const leaders: Leader[] = [
  { id: "lead-a", project: liveProject.id, name: "Sable", field: "Interface", avatar: 1, xp: 100, level: 2, delivered: 2, memory: [], skills: [], at: NOW - 5000 * M },
]

const ownerUser: User = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW - 10_000 * M }
const memberUser: User = { id: "u-member", name: "Member", email: "member@example.invalid", role: "member", at: NOW - 9_000 * M }
const guestUser: User = { id: "u-guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: NOW - 8_000 * M }

function mkQuest(over: Partial<Quest> & { id: string; n: number; state: Quest["state"] }): Quest {
  return {
    project: liveProject.id,
    title: `Quest ${over.n}`,
    goal: `Deliver quest ${over.n}.`,
    round: 1,
    at: NOW - 30 * M,
    plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 3 },
    events: [{ at: NOW - 30 * M, what: "posted" }, { at: NOW - 25 * M, what: "planned" }],
    ...over,
  }
}

function mkTask(over: Partial<Task> & { id: string; quest: string; n: number }): Task {
  return {
    title: `Task ${over.n}`,
    brief: `Complete task ${over.n}.`,
    role: "builder",
    after: [],
    state: "running",
    tries: 1,
    ...over,
  }
}

function controlledModel(over: Partial<EtaModel> = {}): EtaModel {
  return {
    count: 10,
    fullCount: 10,
    taskDurs: EMPTY,
    repairDurs: EMPTY,
    roleTables: {},
    modelMult: {},
    shortBriefMult: 1,
    medianTaskFiles: 1,
    judgeRoundDurs: Float64Array.of(10, 10),
    shortCheckDurs: EMPTY,
    fromJudgeDurs: Float64Array.of(10, 10),
    fromJudgeAnyDurs: EMPTY,
    fromRepairDurs: EMPTY,
    fromRepairFaultDurs: EMPTY,
    fromRepairJoinDurs: EMPTY,
    planDurs: Float64Array.of(4, 6),
    postPlanDurs: Float64Array.of(15, 25),
    totalWorkDurs: Float64Array.of(15, 25),
    checkDurs: EMPTY,
    liveDurs: Float64Array.of(10, 20),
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

function controlledForecast(openQuests: Quest[], over: Partial<EtaModel> = {}): Forecast {
  return {
    project: liveProject.id,
    count: 10,
    chosen: "kept",
    model: controlledModel(over),
    openQuests,
    openTasksByQuest: new Map(),
  }
}

function deliveredHistory(count = 6): { quests: Quest[]; tasks: Task[] } {
  const outQuests: Quest[] = []
  const outTasks: Task[] = []
  for (let i = 1; i <= count; i++) {
    const id = `q-hist-${i}`
    const t0 = NOW - (600 + i * 120) * M
    const t1 = t0 + 2 * M
    const t2 = t1 + 5 * M
    const t3 = t2 + 12 * M
    const t4 = t3 + 3 * M
    const t5 = t4 + 4 * M
    const t6 = t5 + 3 * M
    const events: Happened[] = [
      { at: t0, what: "posted" },
      { at: t0, what: "step", step: "branch" },
      { at: t1, what: "leader", who: "lead-a", server: "north", model: "atelier/quill:high" },
      { at: t2, what: "planned" },
      { at: t2, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
      { at: t3, what: "check", n: 1, server: "north", model: "atelier/reed:low" },
      { at: t4, what: "done", n: 1, server: "north" },
      { at: t4, what: "judge", n: 1, server: "north", model: "atelier/quill:high" },
      { at: t5, what: "passed", n: 1, server: "north", model: "atelier/quill:high" },
      { at: t5, what: "pushing" },
      { at: t6, what: "delivered" },
    ]
    outQuests.push(mkQuest({
      id,
      n: i,
      title: `Delivered ${i}`,
      state: "delivered",
      hero: "lead-a",
      at: t0,
      pushed: t5,
      ended: t6,
      events,
    }))
    outTasks.push(mkTask({
      id: `${id}-1`,
      quest: id,
      n: 1,
      state: "done",
      run: { server: "north", thread: `th-${id}-1`, link: "https://t3.example.invalid/1", model: "atelier/spark:medium", started: t2, ended: t3 },
      check: { server: "north", thread: `th-${id}-1c`, link: "https://t3.example.invalid/1c", model: "atelier/reed:low", started: t3, ended: t4 },
    }))
  }
  return { quests: outQuests, tasks: outTasks }
}

function tasksMap(list: readonly Task[]): Map<string, Task[]> {
  const m = new Map<string, Task[]>()
  for (const t of list) {
    const arr = m.get(t.quest)
    if (arr) arr.push(t)
    else m.set(t.quest, [t])
  }
  return m
}

function renderBoard(opts: {
  project?: Project
  quests: Quest[]
  tasks?: Task[]
  notes?: Message[]
  me?: User
  guest?: boolean
  onHistory?: () => void
}): string {
  return renderToStaticMarkup(createElement(QuestsView, {
    project: opts.project ?? liveProject,
    quests: opts.quests,
    allQuests: opts.quests,
    tasks: opts.tasks ?? [],
    leaders,
    servers: [],
    notes: opts.notes ?? [],
    suggestions: [],
    users: [ownerUser, memberUser, guestUser],
    me: opts.me,
    chosen: "",
    guest: opts.guest ?? false,
    connected: true,
    now: NOW,
    onHistory: opts.onHistory ?? (() => {}),
    tell: () => true,
  }))
}

function assertNoOldCounts(summary: string | undefined, label: string) {
  if (!summary) return
  for (const old of ["need you", "needs you", "running", "waiting", "live today", "for the owner", "nothing for you to do", "All quiet on this board"]) {
    need(!summary.toLowerCase().includes(old.toLowerCase()), `${label}: summary must not repeat count phrase "${old}": ${summary}`)
  }
}

// 1. Multiple running candidates: skips unknown and conditional, picks earliest valid forecast.
{
  const fast = mkQuest({ id: "q-fast", n: 20, state: "going" })
  const slow = mkQuest({ id: "q-slow", n: 21, state: "working" })
  const blockedUnknown = mkQuest({ id: "q-blocked", n: 22, state: "going", behind: [999] })
  const asking = mkQuest({ id: "q-asking", n: 23, state: "asking" })
  const pushAsk = mkQuest({ id: "q-push", n: 24, state: "push?" })
  const limitWait = mkQuest({ id: "q-limit", n: 25, state: "working", wants: modelLimit })
  const ownerWait = mkQuest({
    id: "q-owner-wait",
    n: 26,
    state: "working",
    events: [{ at: NOW - 30 * M, what: "posted" }, { at: NOW - 10 * M, what: "waits", cause: "owner" }],
  })
  const running = [blockedUnknown, asking, pushAsk, limitWait, ownerWait, slow, fast]
  const usualMap: Usual = {
    forecast: controlledForecast(running, { liveDurs: Float64Array.of(6, 10), postPlanDurs: Float64Array.of(30, 50) }),
    live: true,
  }
  const fastEst = eta(fast, [], usualMap, { now: NOW, live: true })
  const slowEst = eta(slow, [], usualMap, { now: NOW, live: true })
  need(fastEst?.known && fastEst.short && fastEst.shortPresentation?.start === "shown", "fast quest must have valid shown estimate")
  need(slowEst?.known && slowEst.middle > fastEst.middle, "slow quest must be later than fast quest")

  const telem = computeBoardTelemetry({
    quests: running,
    tasksByQuest: new Map(),
    servers: [],
    project: liveProject,
    notes: [],
    usualMap,
    agents: [],
    runningQuests: running,
    now: NOW,
  })
  need(telem.nextLive, "telemetry must pick earliest valid running forecast")
  eq(telem.nextLive.quest.id, fast.id, "earliest valid candidate selected")
  eq(telem.nextLive.short, fastEst.short, "shared eta() short text preserved")
  eq(telem.nextLive.target, "live", "live target preserved")
  eq(buildSummarySentence({ nextLive: telem.nextLive, guest: false }), `Next live in ${fastEst.short}.`, "summary sentence uses live wording")
}

// 2. Conditional-only candidates produce no forecast.
{
  const asking = mkQuest({ id: "q-c-ask", n: 30, state: "asking" })
  const pushAsk = mkQuest({ id: "q-c-push", n: 31, state: "push?" })
  const wants = mkQuest({ id: "q-c-wants", n: 32, state: "working", wants: modelLimit })
  const ownerWait = mkQuest({
    id: "q-c-wait",
    n: 33,
    state: "working",
    events: [{ at: NOW - 20 * M, what: "posted" }, { at: NOW - 5 * M, what: "waits", cause: "owner" }],
  })
  const list = [asking, pushAsk, wants, ownerWait]
  const usualMap: Usual = { forecast: controlledForecast(list), live: true }
  const telem = computeBoardTelemetry({
    quests: list,
    tasksByQuest: new Map(),
    servers: [],
    project: liveProject,
    notes: [],
    usualMap,
    agents: [],
    runningQuests: list,
    now: NOW,
  })
  eq(telem.nextLive, undefined, "conditional estimates must never become board forecast")
  eq(buildSummarySentence({ nextLive: telem.nextLive, guest: false }), "", "summary stays empty when only conditional estimates exist")
}

// 3. Done target vs live target, and upper-only ("at most") wording preserved.
{
  const workQ = mkQuest({ id: "q-done-work", n: 40, state: "working" })
  const doneUsual: Usual = { forecast: controlledForecast([workQ], { postPlanDurs: Float64Array.of(10, 20) }), live: false }
  const doneTelem = computeBoardTelemetry({
    quests: [workQ],
    tasksByQuest: new Map(),
    servers: [],
    project: repoOnlyProject,
    notes: [],
    usualMap: doneUsual,
    agents: [],
    runningQuests: [workQ],
    now: NOW,
  })
  need(doneTelem.nextLive, "repo-only project must produce done forecast")
  eq(doneTelem.nextLive.target, "done", "repo-only project target must be done")
  eq(buildSummarySentence({ nextLive: doneTelem.nextLive, guest: false }), `Next done in ${doneTelem.nextLive.short}.`, "summary distinguishes done from live")

  const goingQ = mkQuest({ id: "q-upper", n: 41, state: "going" })
  const upperUsual: Usual = { forecast: controlledForecast([goingQ], { liveDurs: Float64Array.of(1, 118) }), live: true }
  const upperEst = eta(goingQ, [], upperUsual, { now: NOW, live: true })
  need(upperEst?.known && upperEst.atMostOnly && upperEst.short?.startsWith("at most "), "fixture must produce real atMostOnly estimate")
  const upperTelem = computeBoardTelemetry({
    quests: [goingQ],
    tasksByQuest: new Map(),
    servers: [],
    project: liveProject,
    notes: [],
    usualMap: upperUsual,
    agents: [],
    runningQuests: [goingQ],
    now: NOW,
  })
  need(upperTelem.nextLive, "at-most estimate must be accepted")
  eq(upperTelem.nextLive.short, upperEst.short, "at-most short text preserved")
  eq(upperTelem.nextLive.target, "live", "at-most target preserved")
  eq(buildSummarySentence({ nextLive: upperTelem.nextLive, guest: false }), `Next release estimated within ${upperEst.short!.slice("at most ".length)}.`, "summary frames at-most bound as an estimate")
}

// 4. Invalid values, missing history, and archived projects produce no forecast.
{
  const q = mkQuest({ id: "q-invalid", n: 50, state: "going" })
  for (const badMiddle of [NaN, Infinity, -Infinity, 0, -1000]) {
    const bad: BoardForecast = { short: "about 15 min", middle: badMiddle, target: "live", quest: q }
    eq(buildSummarySentence({ nextLive: bad, guest: false }), "", `invalid middle ${String(badMiddle)} must return empty string`)
  }
  for (const badShort of ["", "   ", " about 15 min", "about 15 min ", "Too early to say", "about 0 min", "about 1 h 0", "about 1 h 60", "about 65 min", "about 15 min after your Go"]) {
    const bad: BoardForecast = { short: badShort, middle: 15 * M, target: "live", quest: q }
    eq(buildSummarySentence({ nextLive: bad, guest: false }), "", `invalid short ${JSON.stringify(badShort)} must return empty string`)
  }
  const badTarget = { short: "about 15 min", middle: 15 * M, target: "later" as unknown as BoardForecast["target"], quest: q }
  eq(buildSummarySentence({ nextLive: badTarget, guest: false }), "", "invalid target must return empty string")
  const validForecast: BoardForecast = { short: "about 1 h 5", middle: 65 * M, target: "live", quest: q }
  eq(buildSummarySentence({ nextLive: validForecast, guest: true }), "", "guest must never get forecast sentence")
  eq(buildSummarySentence({ nextLive: validForecast, guest: false }), "Next live in about 1 h 5.", "hour-and-minute wording preserved")
  eq(buildSummarySentence({ nextLive: { short: "at most 2 h", middle: 120 * M, target: "done", quest: q }, guest: false }), "Next completion estimated within 2 h.", "done upper-bound hour wording framed as an estimate")

  const badDurs = [NaN, Infinity, -Infinity, 0, -1]
  for (const d of badDurs) {
    const badUsual: Usual = { forecast: controlledForecast([q], { liveDurs: Float64Array.of(d) }), live: true }
    const telem = computeBoardTelemetry({
      quests: [q],
      tasksByQuest: new Map(),
      servers: [],
      project: liveProject,
      notes: [],
      usualMap: badUsual,
      agents: [],
      runningQuests: [q],
      now: NOW,
    })
    eq(telem.nextLive, undefined, `invalid liveDurs ${String(d)} must produce no forecast`)
  }

  for (const emptyUsual of [undefined, {} as Usual]) {
    const telem = computeBoardTelemetry({
      quests: [q],
      tasksByQuest: new Map(),
      servers: [],
      project: liveProject,
      notes: [],
      usualMap: emptyUsual,
      agents: [],
      runningQuests: [q],
      now: NOW,
    })
    eq(telem.nextLive, undefined, "missing history must produce no forecast")
  }

  const archUsual: Usual = { forecast: controlledForecast([q]), live: true }
  const archTelem = computeBoardTelemetry({
    quests: [q],
    tasksByQuest: new Map(),
    servers: [],
    project: archivedProject,
    notes: [],
    usualMap: archUsual,
    agents: [],
    runningQuests: [q],
    now: NOW,
  })
  eq(archTelem.nextLive, undefined, "archived project must produce no forecast")
}

// 5. Real SSR board rendering: owner vs member vs guest, live vs done, missing history, empty board, alerts, and state change.
{
  const hist = deliveredHistory(6)
  const runQ = mkQuest({ id: "q-run", n: 60, state: "working", hero: "lead-a" })
  const waitQ = mkQuest({ id: "q-wait", n: 61, state: "working", behind: [60], hero: "lead-a" })
  const runTasks = [mkTask({ id: "q-run-1", quest: runQ.id, n: 1, state: "running" })]
  const allQuests = [...hist.quests, runQ, waitQ]
  const allTasks = [...hist.tasks, ...runTasks]

  const liveUsual = usual(allQuests, allTasks, liveProject.id, { live: true })
  const liveEst = eta(runQ, runTasks, liveUsual, { now: NOW, live: true })
  need(liveEst?.known && liveEst.short && liveEst.shortPresentation?.start === "shown", "history fixture must yield a real live estimate")

  const ownerLiveHtml = renderBoard({ project: liveProject, quests: allQuests, tasks: allTasks, me: ownerUser, guest: false })
  const ownerSummary = extractSummaryLine(ownerLiveHtml)
  eq(ownerSummary, `Next live in ${liveEst.short}.`, "owner board shows exact live forecast")
  assertNoOldCounts(ownerSummary, "owner live board")
  const ownerRow = extractSummaryRow(ownerLiveHtml) ?? ""
  need(!ownerRow.includes("data-eta-seen") && !ownerRow.includes("data-eta-form") && !ownerRow.includes("data-eta-quest"),
    "aggregate board summary must never carry ETA observation attributes")
  need(ownerLiveHtml.includes("gb-history-link") || ownerLiveHtml.includes("History"), "History control preserved")
  eq(readTabLabels(ownerLiveHtml).join(","), "all,you,run,wait,done", "all five filter tabs preserved in order")
  eq(readTabCount(ownerLiveHtml, "all"), allQuests.length, "All tab count preserved")
  eq(readTabCount(ownerLiveHtml, "run"), 1, "Running tab count preserved")
  eq(readTabCount(ownerLiveHtml, "wait"), 1, "Waiting tab count preserved")
  eq(readTabCount(ownerLiveHtml, "done"), hist.quests.length, "Done tab count preserved")
  need(ownerLiveHtml.includes('class="gb-search"'), "search input preserved")

  const doneUsual = usual(allQuests, allTasks, repoOnlyProject.id, { live: false })
  const doneEst = eta(runQ, runTasks, doneUsual, { now: NOW, live: false })
  need(doneEst?.known && doneEst.short, "history fixture must yield a real done estimate")
  const ownerDoneHtml = renderBoard({ project: repoOnlyProject, quests: allQuests, tasks: allTasks, me: ownerUser, guest: false })
  eq(extractSummaryLine(ownerDoneHtml), `Next done in ${doneEst.short}.`, "repo-only board shows exact done forecast")

  // Member sees no forecast even when guest is false.
  const memberHtml = renderBoard({ project: liveProject, quests: allQuests, tasks: allTasks, me: memberUser, guest: false })
  eq(extractSummaryLine(memberHtml), undefined, "member must not see forecast paragraph")
  eq(extractSummaryRow(memberHtml), undefined, "member summary row collapses when no alert exists")
  eq(readTabLabels(memberHtml).join(","), "all,you,run,wait,done", "member keeps all five filter tabs")

  // Guest sees no forecast, no telemetry, no summary row.
  const guestHtml = renderBoard({ project: liveProject, quests: allQuests, tasks: allTasks, me: guestUser, guest: true })
  eq(extractSummaryLine(guestHtml), undefined, "guest must not see forecast paragraph")
  eq(extractSummaryRow(guestHtml), undefined, "guest summary row collapses")
  need(!guestHtml.includes("gb-alert-inline"), "guest sees no owner alert")

  // Missing history: no summary line, collapsed summary row.
  const noHistHtml = renderBoard({ project: liveProject, quests: [runQ], tasks: runTasks, me: ownerUser, guest: false })
  eq(extractSummaryLine(noHistHtml), undefined, "missing history omits summary paragraph")
  eq(extractSummaryRow(noHistHtml), undefined, "missing history collapses summary row without alert")

  // Empty board: no summary line, no summary row, no "All quiet on this board."
  const emptyHtml = renderBoard({ project: liveProject, quests: [], tasks: [], me: ownerUser, guest: false })
  eq(extractSummaryLine(emptyHtml), undefined, "empty board omits summary paragraph")
  eq(extractSummaryRow(emptyHtml), undefined, "empty board collapses summary row")
  need(!emptyHtml.includes("All quiet on this board"), "empty board drops old duplicate sentence")
  need(emptyHtml.includes("The board is empty"), "empty board state preserved")

  // Genuine owner issue with no forecast keeps alert button and omits empty summary paragraph.
  const stuckQ = mkQuest({ id: "q-stuck", n: 62, state: "stuck", why: "Check failed twice." })
  const failedNote: Message = { id: "m-fail", project: liveProject.id, from: "you", text: "Help", at: NOW - 10 * M, note: "open", state: "failed" }
  const alertOnlyHtml = renderBoard({
    project: liveProject,
    quests: [stuckQ],
    tasks: [],
    notes: [failedNote],
    me: ownerUser,
    guest: false,
  })
  eq(extractSummaryLine(alertOnlyHtml), undefined, "alert-only row omits empty summary paragraph")
  const alertRow = extractSummaryRow(alertOnlyHtml) ?? ""
  need(alertRow.includes("gb-alert-inline") && alertRow.includes("1 stuck, 1 note unanswered"), "genuine owner issue alert preserved")

  // Stale forecast removal after state change: running quest becomes paused/stuck/delivered/asking.
  for (const nextState of ["paused", "stuck", "delivered", "asking"] as const) {
    const changed = {
      ...runQ,
      state: nextState,
      ...(nextState === "delivered" ? { ended: NOW - M, pushed: NOW - 2 * M } : {}),
    }
    const changedQuests = [...hist.quests, changed]
    const telem = computeBoardTelemetry({
      quests: changedQuests,
      tasksByQuest: tasksMap([...hist.tasks, ...runTasks]),
      servers: [],
      project: liveProject,
      notes: [],
      usualMap: liveUsual,
      now: NOW,
    })
    eq(telem.nextLive, undefined, `forecast clears after running quest becomes ${nextState}`)
    const html = renderBoard({ project: liveProject, quests: changedQuests, tasks: [...hist.tasks, ...runTasks], me: ownerUser, guest: false })
    eq(extractSummaryLine(html), undefined, `rendered summary line clears after state change to ${nextState}`)
  }
}

console.log("Board delivery summary checks passed.")
