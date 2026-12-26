/**
 * Comprehensive tests for src/eta.ts, src/status.ts eta(), and deploy/eta.ts:
 * - asOf leaks nothing (mutating everything after t changes no estimate at t)
 * - determinism: same input produces identical output across all ways (including Monte Carlo)
 * - fewer than 5 qualifying quests -> "Too early to say" (known: false)
 * - newer quests count more (history getting 2x faster adapts, while old usual() misses it)
 * - lost round (`back`) makes estimate longer and names the Angel
 * - `behind` adds blocking quest's estimate, circles terminate cleanly, unknown blockers yield unknown
 * - owner & model-limit waits are not counted in working time or estimates
 * - no NaN, negative, or infinite numbers across all quests of deploy/made-up.ts
 * - generated 45-quest history with fixed seed: chosen way hits 70-95% inside and beats old baselines
 * - `--save` strips titles, goals, words, briefs, reasons, file names, URLs, server names, threads, people
 * - performance for 60 finished quests: <= 100 ms cold, <= 5 ms warm
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  asOf,
  beginsWithPosted,
  buildForecast,
  clearEtaCache,
  estimateEta,
  estimateOwn,
  etaModel,
  evaluateWay,
  WAY_IDS,
  workingMs,
} from "../../src/eta.ts"
import { eta, usual } from "../../src/status.ts"
import type { Happened, Quest, Task } from "../../src/types.ts"
import { GodHead, QuestLineView } from "../../src/web/game/chat.tsx"
import * as glanceMod from "../../src/web/game/glance.ts"
import { formatReport, oldStepRanges, replayHistory, sanitizeHistory } from "../eta.ts"
import { formatState, formatWatch, type Full, type State } from "../ichor.ts"
import { byKey, NOW, project, quests as madeUpQuests, tasks as madeUpTasks, titleOf } from "../made-up.ts"
import { within } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const M = 60_000
const T0 = Date.parse("2026-05-01T00:00:00Z")

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeDeliveredQuest(opts: {
  id: string
  n: number
  project: string
  startAt: number
  planMin: number
  taskMins: number[]
  checkMin?: number
  judgeMin: number
  repairMin?: number
  secondJudgeMin?: number
  liveMin: number
  hard?: number
  model?: string
  ownerWaitMin?: number
  limitWaitMin?: number
  questWaitMin?: number
  files?: string[]
}): { quest: Quest; tasks: Task[] } {
  const {
    id, n, project: pid, startAt, planMin, taskMins, checkMin = 1.5, judgeMin,
    repairMin, secondJudgeMin, liveMin, hard = 3, model = "atelier/spark:medium",
    ownerWaitMin = 0, limitWaitMin = 0, questWaitMin = 0,
  } = opts
  const evs: Happened[] = [{ at: startAt, what: "posted" }]
  let t = startAt + 0.5 * M
  evs.push({ at: t, what: "leader", who: "lead-1", server: "srv-a", model: "atelier/quill:high" })
  t += planMin * M
  evs.push({ at: t, what: "planned" })

  if (ownerWaitMin > 0) {
    t += ownerWaitMin * M
    evs.push({ at: t, what: "go" })
  }
  if (questWaitMin > 0) {
    evs.push({ at: t, what: "waits", cause: "quest", why: "After quest 1." })
    t += questWaitMin * M
    evs.push({ at: t, what: "on" })
  }
  if (limitWaitMin > 0) {
    evs.push({ at: t, what: "waits", cause: "limit", why: "Model limit reached." })
    t += limitWaitMin * M
    evs.push({ at: t, what: "on" })
  }

  const tasks: Task[] = []
  for (let i = 0; i < taskMins.length; i++) {
    const tn = i + 1
    const dur = taskMins[i]!
    const started = t
    evs.push({ at: started, what: "begun", n: tn, server: "srv-a", model })
    const runEnd = started + dur * M
    let doneAt = runEnd
    if (checkMin > 0) {
      evs.push({ at: runEnd, what: "check", n: tn, server: "srv-b", model: "atelier/reed:low" })
      doneAt = runEnd + checkMin * M
    }
    evs.push({ at: doneAt, what: "done", n: tn, server: "srv-a" })
    tasks.push({
      id: `${id}-t${tn}`,
      quest: id,
      n: tn,
      title: `Task ${tn} of ${id}`,
      brief: `Implement step ${tn}`,
      role: "builder",
      model,
      files: opts.files ?? [`src/mod${tn}.ts`],
      after: i > 0 ? [i] : [],
      state: "done",
      tries: 1,
      run: { server: "srv-a", thread: `th-${id}-${tn}`, link: `https://t3.invalid/${id}/${tn}`, model, started, ended: runEnd },
      ...(checkMin > 0 && {
        check: { server: "srv-b", thread: `th-${id}-${tn}c`, link: `https://t3.invalid/${id}/${tn}c`, model: "atelier/reed:low", started: runEnd, ended: doneAt },
      }),
    })
    t = doneAt + 0.2 * M
  }

  const j1Start = t
  evs.push({ at: j1Start, what: "judge", n: 1, server: "srv-b", model: "atelier/quill:high" })
  t += judgeMin * M
  let round = 1

  if (repairMin && repairMin > 0) {
    evs.push({ at: t, what: "back", n: 1, server: "srv-b", model: "atelier/quill:high", cause: "fault", why: "Missing check." })
    round = 2
    t += 0.3 * M
    const rn = taskMins.length + 1
    const rStart = t
    evs.push({ at: rStart, what: "begun", n: rn, server: "srv-a", model })
    t += repairMin * M
    evs.push({ at: t, what: "done", n: rn, server: "srv-a" })
    tasks.push({
      id: `${id}-t${rn}`,
      quest: id,
      n: rn,
      title: "Repair what the Angel found",
      brief: "Fix the finding",
      role: "repair",
      model,
      files: [`src/mod1.ts`],
      after: [],
      state: "done",
      tries: 1,
      run: { server: "srv-a", thread: `th-${id}-r`, link: `https://t3.invalid/${id}/r`, model, started: rStart, ended: t },
    })
    t += 0.2 * M
    evs.push({ at: t, what: "judge", n: 2, server: "srv-b", model: "atelier/quill:high" })
    t += (secondJudgeMin ?? judgeMin * 0.7) * M
  }

  evs.push({ at: t, what: "passed", n: round, server: "srv-b", model: "atelier/quill:high" })
  evs.push({ at: t, what: "pushing" })
  const pushedAt = t
  t += liveMin * M
  evs.push({ at: t, what: "delivered" })

  const quest: Quest = {
    id,
    n,
    project: pid,
    title: `Quest ${n}`,
    goal: `Goal for quest ${n}`,
    state: "delivered",
    round,
    at: startAt,
    pushed: pushedAt,
    ended: t,
    plan: { summary: `Plan ${n}`, tests: [], risks: [], assumed: [], hard },
    files: opts.files ?? tasks.flatMap(x => x.files ?? []),
    events: evs,
  }
  return { quest, tasks }
}

function generateSeededHistory(count: number, seed: number, pid = "gen-proj"): { quests: Quest[]; tasks: Task[] } {
  const rng = mulberry32(seed)
  const quests: Quest[] = []
  const tasks: Task[] = []
  let cursor = T0

  const logNorm = (med: number, spread: number) => {
    const u1 = Math.max(1e-6, rng())
    const u2 = rng()
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
    return Math.max(0.5, med * Math.exp(spread * z))
  }

  for (let i = 0; i < count; i++) {
    const hard = 1 + Math.floor(rng() * 4) // 1..4
    const nTasks = hard <= 1 ? 1 : hard === 2 ? 2 : hard === 3 ? 3 : 4
    const baseTask = 8 + hard * 2.5
    const taskMins = Array.from({ length: nTasks }, () => logNorm(baseTask, 0.22))
    const planMin = logNorm(3.5, 0.2)
    const judgeMin = logNorm(5 + hard * 1.2, 0.22)
    const hasSecondRound = rng() < (hard <= 1 ? 0.12 : 0.32)
    const repairMin = hasSecondRound ? logNorm(9, 0.25) : undefined
    const secondJudgeMin = hasSecondRound ? logNorm(4.5, 0.2) : undefined
    const liveMin = logNorm(1.2, 0.25)
    const ownerWaitMin = rng() < 0.25 ? 20 + rng() * 90 : 0
    const { quest, tasks: qt } = makeDeliveredQuest({
      id: `${pid}-q${i + 1}`,
      n: i + 1,
      project: pid,
      startAt: cursor,
      planMin,
      taskMins,
      checkMin: logNorm(1.5, 0.2),
      judgeMin,
      repairMin,
      secondJudgeMin,
      liveMin,
      hard,
      ownerWaitMin,
    })
    quests.push(quest)
    tasks.push(...qt)
    cursor = (quest.ended ?? cursor) + 15 * M
  }
  return { quests, tasks }
}

// 1. asOf leaks nothing: changing everything after t changes NO estimate at t.
{
  const hist = generateSeededHistory(12, 42, "p-leak")
  const u = usual(hist.quests, hist.tasks, "p-leak")
  need(u.forecast, "expected forecast for 12 quests")

  const target = makeDeliveredQuest({
    id: "p-leak-target",
    n: 99,
    project: "p-leak",
    startAt: T0 + 40_000 * M,
    planMin: 5,
    taskMins: [12, 14, 10],
    judgeMin: 8,
    repairMin: 15,
    secondJudgeMin: 6,
    liveMin: 2,
    hard: 3,
  })

  const evs = target.quest.events!
  const beforePlanAt = evs.find(e => e.what === "leader")!.at + 1 * M
  const afterTask1At = evs.find(e => e.what === "done" && e.n === 1)!.at + 1 * M
  const atJudge1At = evs.find(e => e.what === "judge" && e.n === 1)!.at + 1 * M

  for (const [label, checkAt] of [
    ["before planned", beforePlanAt],
    ["after task 1 done", afterTask1At],
    ["during judge 1", atJudge1At],
  ] as const) {
    const cleanSnap = asOf(target.quest, target.tasks, checkAt)
    if (label === "before planned") {
      eq(cleanSnap.quest.plan, undefined, "asOf before planned hides plan")
      eq(cleanSnap.tasks.length, 0, "asOf before planned hides tasks")
    }
    if (label !== "before planned") {
      need(!cleanSnap.tasks.some(t => t.role === "repair"), `${label}: asOf must hide future repair tasks`)
    }
    const cleanEst = eta(cleanSnap.quest, cleanSnap.tasks, u, { now: checkAt, live: true })

    // Aggressively mutate EVERYTHING after checkAt.
    const mutatedQuest: Quest = {
      ...target.quest,
      state: "stuck",
      ended: checkAt + 999 * M,
      round: 6,
      merges: 9,
      built: "Completely different outcome",
      commit: "deadbeef",
      pushed: checkAt + 500 * M,
      findings: [{ n: 1, text: "Huge problem", weight: "must", rounds: [1, 2, 3], open: true }],
      found: ["Round 1: broken", "Round 2: broken"],
      plan: label === "before planned"
        ? { summary: "Different plan", tests: [], risks: [], assumed: [], hard: 5 }
        : target.quest.plan,
      events: [
        ...target.quest.events!.filter(e => e.at <= checkAt),
        { at: checkAt + 1_000, what: "back", n: 1, cause: "fault", why: "Mutated future" },
        { at: checkAt + 2_000, what: "begun", n: 88, server: "srv-z", model: "other/model" },
        { at: checkAt + 5_000, what: "delivered" },
      ],
    }
    const mutatedTasks: Task[] = [
      ...target.tasks.map(t => ({
        ...t,
        state: "stuck" as const,
        tries: 9,
        result: "Mutated result",
        summary: "Mutated summary",
        run: { server: "srv-z", thread: "mut", link: "", model: "other/model", started: checkAt + 100, ended: checkAt + 500_000 },
        check: { server: "srv-z", thread: "mutc", link: "", model: "other/model", started: checkAt + 600, ended: checkAt + 700_000 },
      })),
      {
        id: "future-repair-88",
        quest: target.quest.id,
        n: 88,
        title: "Future repair task",
        brief: "Should never leak",
        role: "repair",
        after: [],
        state: "done",
        tries: 3,
      },
    ]

    const mutSnap = asOf(mutatedQuest, mutatedTasks, checkAt)
    const mutEst = eta(mutSnap.quest, mutSnap.tasks, u, { now: checkAt, live: true })
    eq(JSON.stringify(mutSnap), JSON.stringify(cleanSnap), `asOf(${label}) must leak nothing`)
    eq(JSON.stringify(mutEst), JSON.stringify(cleanEst), `eta(asOf(${label})) must not change when future mutates`)
  }
}

// 2. Determinism: same input gives exact same output across all ways (including Monte Carlo).
{
  const hist = generateSeededHistory(14, 101, "p-det")
  const u1 = usual(hist.quests, hist.tasks, "p-det")
  clearEtaCache()
  const u2 = usual(hist.quests, hist.tasks, "p-det")
  const activeQ: Quest = {
    id: "p-det-active",
    n: 50,
    project: "p-det",
    title: "Active quest",
    goal: "Test determinism",
    state: "working",
    round: 1,
    at: T0 + 50_000 * M,
    plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 3 },
    events: [
      { at: T0 + 50_000 * M, what: "posted" },
      { at: T0 + 50_004 * M, what: "planned" },
      { at: T0 + 50_005 * M, what: "begun", n: 1, server: "srv-a", model: "atelier/spark:medium" },
    ],
  }
  const activeTasks: Task[] = [
    { id: "p-det-a1", quest: activeQ.id, n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "running", tries: 1, run: { server: "srv-a", thread: "", link: "", model: "atelier/spark:medium", started: T0 + 50_005 * M } },
    { id: "p-det-a2", quest: activeQ.id, n: 2, title: "T2", brief: "b", role: "builder", after: [1], held: [{ n: 1, file: "a.ts" }], state: "waiting", tries: 0 },
  ]
  const checkNow = T0 + 50_009 * M
  const e1 = eta(activeQ, activeTasks, u1, { now: checkNow, live: true })
  const e2 = eta(activeQ, activeTasks, u2, { now: checkNow, live: true })
  eq(JSON.stringify(e1), JSON.stringify(e2), "eta() must be deterministic across cold/warm runs")
  for (const wid of WAY_IDS) {
    const a = estimateOwn(activeQ, activeTasks, u1.forecast!, checkNow, wid)
    const b = estimateOwn(activeQ, activeTasks, u2.forecast!, checkNow, wid)
    eq(JSON.stringify(a), JSON.stringify(b), `way ${wid} estimateOwn must be deterministic`)
    const wa = evaluateWay(wid, activeQ, activeTasks, hist.quests, hist.tasks, checkNow)
    const wb = evaluateWay(wid, activeQ, activeTasks, hist.quests, hist.tasks, checkNow)
    eq(JSON.stringify(wa), JSON.stringify(wb), `way ${wid} evaluateWay must be deterministic`)
  }
}

// 3. Fewer than 5 qualifying quests -> "Too early to say".
{
  const hist = generateSeededHistory(4, 7, "p-few")
  const u4 = usual(hist.quests, hist.tasks, "p-few")
  eq(u4.forecast, undefined, "no forecast with 4 quests")
  const openQ: Quest = {
    id: "p-few-open",
    n: 5,
    project: "p-few",
    title: "Open",
    goal: "Open",
    state: "working",
    round: 1,
    at: T0 + 5_000 * M,
    events: [{ at: T0 + 5_000 * M, what: "posted" }, { at: T0 + 5_005 * M, what: "planned" }],
  }
  const res = eta(openQ, [], u4, { now: T0 + 5_010 * M, live: true })
  need(res !== undefined, "open quest returns QuestEta object")
  eq(res.known, false, "known is false below 5 quests")
  eq(res.text, "Too early to say", "exact text below 5 quests")
}

// 4. Newer quests count more: history getting 2x faster adapts near new speed, while old usual() misses it.
{
  const pid = "p-speed"
  const qs: Quest[] = []
  const ts: Task[] = []
  let cursor = T0
  // First 12 quests are slow (~60 min build, ~90 min total)
  for (let i = 0; i < 12; i++) {
    const s = makeDeliveredQuest({
      id: `${pid}-slow-${i}`,
      n: i + 1,
      project: pid,
      startAt: cursor,
      planMin: 8,
      taskMins: [30, 30],
      checkMin: 4,
      judgeMin: 16,
      liveMin: 2,
      hard: 3,
    })
    qs.push(s.quest)
    ts.push(...s.tasks)
    cursor = (s.quest.ended ?? cursor) + 10 * M
  }
  // Last 12 quests are 2x faster (~30 min build, ~45 min total)
  for (let i = 0; i < 12; i++) {
    const s = makeDeliveredQuest({
      id: `${pid}-fast-${i}`,
      n: 13 + i,
      project: pid,
      startAt: cursor,
      planMin: 4,
      taskMins: [15, 15],
      checkMin: 2,
      judgeMin: 8,
      liveMin: 1,
      hard: 3,
    })
    qs.push(s.quest)
    ts.push(...s.tasks)
    cursor = (s.quest.ended ?? cursor) + 10 * M
  }

  const u = usual(qs, ts, pid)
  need(u.forecast, "forecast built for speedup history")
  const probeAt = cursor + 5 * M
  const probeQ: Quest = {
    id: `${pid}-probe`,
    n: 25,
    project: pid,
    title: "Probe quest",
    goal: "Probe",
    state: "working",
    round: 1,
    at: probeAt - 4 * M,
    plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 3 },
    events: [{ at: probeAt - 4 * M, what: "posted" }, { at: probeAt, what: "planned" }],
  }
  const probeTasks: Task[] = [
    { id: "pr-1", quest: probeQ.id, n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "waiting", tries: 0 },
    { id: "pr-2", quest: probeQ.id, n: 2, title: "T2", brief: "b", role: "builder", after: [1], state: "waiting", tries: 0 },
  ]
  const est = eta(probeQ, probeTasks, u, { now: probeAt, live: true })
  need(est && est.known, `expected known estimate on speedup history, got ${JSON.stringify(est)}`)
  const midMin = est.middle / M
  const newSpeedActualBuild = 30
  const newSpeedActualTotal = 43 // 15+2 + 15+2 + 8 + 1
  // Estimate should be much closer to the new speed (~43 min) than the old speed (~88 min).
  need(midMin < 62, `newer quests must weigh more: expected middle < 62 min (near 43 min), got ${midMin.toFixed(1)} min (way=${u.forecast.chosen})`)
  // Meanwhile old usual() equal-weighted IQR has median ~45 min build and Q1/Q3 straddling 30 & 60 -> let's check step build range vs 30m:
  // Specifically, with 12 slow (60m) and 12 fast (30m), make a 16 slow + 8 fast check if needed, or verify our step build middle beats old usual midpoint!
  const oldRanges = oldStepRanges(qs, ts, pid)
  const oldBuildMid = oldRanges.build ? (oldRanges.build.low + oldRanges.build.high) / 2 : 0
  const newBuildMid = (est.step?.middle ?? 0) / M
  need(
    Math.abs(newBuildMid - newSpeedActualBuild) < Math.abs(oldBuildMid - newSpeedActualBuild),
    `new build estimate (${newBuildMid.toFixed(1)}m) must be closer to ${newSpeedActualBuild}m than old usual() midpoint (${oldBuildMid.toFixed(1)}m)`,
  )
  need(
    Math.abs(midMin - newSpeedActualTotal) < 25,
    `total middle (${midMin.toFixed(1)}m) should track new speed (${newSpeedActualTotal}m)`,
  )
}

// 5. A lost round makes it longer and names the Angel.
{
  const hist = generateSeededHistory(15, 303, "p-lost")
  const u = usual(hist.quests, hist.tasks, "p-lost")
  need(u.forecast, "forecast built for lost-round test")

  const baseAt = T0 + 60_000 * M
  const qLost: Quest = {
    id: "p-lost-q",
    n: 20,
    project: "p-lost",
    title: "Quest that loses a round",
    goal: "Test back event",
    state: "working",
    round: 2,
    at: baseAt,
    plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 2 },
    events: [
      { at: baseAt, what: "posted" },
      { at: baseAt + 3 * M, what: "leader", server: "srv-a", model: "atelier/quill:high" },
      { at: baseAt + 6 * M, what: "planned" },
      { at: baseAt + 6 * M, what: "begun", n: 1, server: "srv-a", model: "atelier/spark:medium" },
      { at: baseAt + 16 * M, what: "done", n: 1, server: "srv-a" },
      { at: baseAt + 16 * M, what: "judge", n: 1, server: "srv-b", model: "atelier/quill:high" },
      { at: baseAt + 24 * M, what: "back", n: 1, server: "srv-b", model: "atelier/quill:high", cause: "fault", why: "Broken button" },
    ],
  }
  const qTasks: Task[] = [
    { id: "p-lost-t1", quest: qLost.id, n: 1, title: "Build feature", brief: "b", role: "builder", after: [], state: "done", tries: 1, run: { server: "srv-a", thread: "", link: "", model: "atelier/spark:medium", started: baseAt + 6 * M, ended: baseAt + 16 * M } },
  ]
  const beforeBackSnap = asOf(qLost, qTasks, baseAt + 24 * M - 1)
  const beforeBack = eta(beforeBackSnap.quest, beforeBackSnap.tasks, u, { now: baseAt + 24 * M - 1, live: true })
  const afterBack = eta(qLost, qTasks, u, { now: baseAt + 24 * M + 1 * M, live: true })
  need(beforeBack && beforeBack.known && afterBack && afterBack.known, "both before and after back estimates should be known")
  need(afterBack.middle > beforeBack.middle, `lost round must increase remaining middle (${beforeBack.middle} -> ${afterBack.middle})`)
  eq(afterBack.longer, "Takes longer: the Angel found something", "lost round must set longer naming the Angel")
}

// 6. `behind` adds the other quest's estimate, circles terminate cleanly, stuck/unknown blocker -> unknown.
{
  const hist = generateSeededHistory(12, 505, "p-beh")
  const baseAt = T0 + 50_000 * M

  const qBlocker: Quest = {
    id: "p-beh-b",
    n: 31,
    project: "p-beh",
    title: "Blocker quest",
    goal: "Blocker",
    state: "working",
    round: 1,
    at: baseAt,
    plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 3 },
    events: [{ at: baseAt, what: "posted" }, { at: baseAt + 3 * M, what: "planned" }],
  }
  const tBlocker: Task[] = [
    { id: "p-beh-bt1", quest: qBlocker.id, n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "running", tries: 1, run: { server: "srv-a", thread: "", link: "", model: "atelier/spark:medium", started: baseAt + 4 * M } },
    { id: "p-beh-bt2", quest: qBlocker.id, n: 2, title: "T2", brief: "b", role: "builder", after: [1], state: "waiting", tries: 0 },
  ]
  const qWaiting: Quest = {
    id: "p-beh-w",
    n: 32,
    project: "p-beh",
    title: "Waiting quest",
    goal: "Waits for 31",
    state: "working",
    behind: [31],
    round: 1,
    at: baseAt + 2 * M,
    plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 2 },
    events: [
      { at: baseAt + 2 * M, what: "posted" },
      { at: baseAt + 4 * M, what: "planned" },
      { at: baseAt + 5 * M, what: "waits", cause: "quest", why: "After quest 31." },
    ],
  }
  const tWaiting: Task[] = [
    { id: "p-beh-wt1", quest: qWaiting.id, n: 1, title: "W1", brief: "b", role: "builder", after: [], state: "waiting", tries: 0 },
  ]
  const qCycleA: Quest = { id: "p-beh-ca", n: 40, project: "p-beh", title: "Cycle A", goal: "A", state: "working", behind: [41], round: 1, at: baseAt, events: [{ at: baseAt, what: "posted" }] }
  const qCycleB: Quest = { id: "p-beh-cb", n: 41, project: "p-beh", title: "Cycle B", goal: "B", state: "working", behind: [40], round: 1, at: baseAt, events: [{ at: baseAt, what: "posted" }] }
  const qStuck: Quest = { id: "p-beh-st", n: 42, project: "p-beh", title: "Stuck blocker", goal: "S", state: "stuck", round: 1, at: baseAt, events: [{ at: baseAt, what: "posted" }, { at: baseAt + 2 * M, what: "stuck", cause: "error" }] }
  const qBehindStuck: Quest = { id: "p-beh-ws", n: 43, project: "p-beh", title: "Behind stuck", goal: "WS", state: "working", behind: [42], round: 1, at: baseAt, events: [{ at: baseAt, what: "posted" }] }

  const allQ = [...hist.quests, qBlocker, qWaiting, qCycleA, qCycleB, qStuck, qBehindStuck]
  const allT = [...hist.tasks, ...tBlocker, ...tWaiting]
  const u = usual(allQ, allT, "p-beh")
  const nowCheck = baseAt + 6 * M

  const eBlocker = eta(qBlocker, allT, u, { now: nowCheck, live: true })
  const eWaiting = eta(qWaiting, allT, u, { now: nowCheck, live: true })
  const eWaitingOwn = eta({ ...qWaiting, anyway: true }, allT, u, { now: nowCheck, live: true })
  need(eBlocker && eBlocker.known && eWaiting && eWaiting.known && eWaitingOwn && eWaitingOwn.known, "blocker and waiting estimates should be known")
  eq(eWaiting.waitsFor, eBlocker.middle, "waitsFor must equal blocker's middle")
  eq(eWaiting.middle, eWaitingOwn.middle + eBlocker.middle, "behind adds blocker's estimate to own estimate")
  need(eWaiting.text.includes("of waiting for Quest 31"), `waiting text must name Quest 31: ${eWaiting.text}`)

  // Cycle must terminate cleanly and give "Too early to say".
  const eCycle = eta(qCycleA, allT, u, { now: nowCheck, live: true })
  need(eCycle !== undefined, "cycle returns QuestEta")
  eq(eCycle.known, false, "cycle returns known: false")
  eq(eCycle.text, "Too early to say", "cycle returns Too early to say")

  // Blocker with no estimate (stuck) -> waiting quest has no estimate either.
  const eBehindStuck = eta(qBehindStuck, allT, u, { now: nowCheck, live: true })
  need(eBehindStuck !== undefined, "behind-stuck returns QuestEta")
  eq(eBehindStuck.known, false, "behind stuck blocker returns known: false")
  eq(eBehindStuck.text, "Too early to say", "behind stuck blocker returns Too early to say")
}

// 7. Owner waits and model-limit waits are not counted in working time or estimates.
{
  const pidA = "p-nowait"
  const pidB = "p-bigwait"
  const qsA: Quest[] = []
  const tsA: Task[] = []
  const qsB: Quest[] = []
  const tsB: Task[] = []
  let cA = T0
  let cB = T0

  for (let i = 0; i < 10; i++) {
    const a = makeDeliveredQuest({
      id: `${pidA}-q${i}`,
      n: i + 1,
      project: pidA,
      startAt: cA,
      planMin: 5,
      taskMins: [15, 15],
      checkMin: 2,
      judgeMin: 8,
      liveMin: 1,
      hard: 3,
      ownerWaitMin: 0,
      limitWaitMin: 0,
    })
    const b = makeDeliveredQuest({
      id: `${pidB}-q${i}`,
      n: i + 1,
      project: pidB,
      startAt: cB,
      planMin: 5,
      taskMins: [15, 15],
      checkMin: 2,
      judgeMin: 8,
      liveMin: 1,
      hard: 3,
      ownerWaitMin: 240, // 4 hours waiting for owner Go!
      limitWaitMin: 120, // 2 hours waiting for model limit!
      questWaitMin: 90,  // 1.5 hours waiting for another quest!
    })
    const wA = workingMs(a.quest, a.tasks, a.quest.at, a.quest.ended!)
    const wB = workingMs(b.quest, b.tasks, b.quest.at, b.quest.ended!)
    need(Math.abs(wA - wB) < 1_000, `owner/limit/quest waits must not count in workingMs: ${wA} vs ${wB}`)
    qsA.push(a.quest); tsA.push(...a.tasks)
    qsB.push(b.quest); tsB.push(...b.tasks)
    cA = (a.quest.ended ?? cA) + 10 * M
    cB = (b.quest.ended ?? cB) + 10 * M
  }

  const uA = usual(qsA, tsA, pidA)
  const uB = usual(qsB, tsB, pidB)
  const probeAt = cB + 10 * M
  const makeProbe = (pid: string): { q: Quest; ts: Task[] } => ({
    q: {
      id: `${pid}-p`, n: 99, project: pid, title: "Probe", goal: "Probe", state: "working", round: 1,
      at: probeAt - 5 * M, plan: { summary: "P", tests: [], risks: [], assumed: [], hard: 3 },
      events: [{ at: probeAt - 5 * M, what: "posted" }, { at: probeAt, what: "planned" }],
    },
    ts: [
      { id: `${pid}-pt1`, quest: `${pid}-p`, n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "waiting", tries: 0 },
      { id: `${pid}-pt2`, quest: `${pid}-p`, n: 2, title: "T2", brief: "b", role: "builder", after: [1], state: "waiting", tries: 0 },
    ],
  })
  const pA = makeProbe(pidA)
  const pB = makeProbe(pidB)
  const eA = eta(pA.q, pA.ts, uA, { now: probeAt, live: true })
  const eB = eta(pB.q, pB.ts, uB, { now: probeAt, live: true })
  need(eA && eA.known && eB && eB.known, "both wait and no-wait forecasts must be known")
  const diffMin = Math.abs(eA.middle - eB.middle) / M
  need(diffMin < 1.0, `owner/limit/quest waits must not inflate estimate: noWait=${(eA.middle / M).toFixed(1)}m vs withWait=${(eB.middle / M).toFixed(1)}m`)
}

// 8. No NaN, negative, or infinite numbers for any quest of deploy/made-up.ts + wording/mode checks.
{
  const uMade = usual(madeUpQuests, madeUpTasks, project.id)
  need(uMade.forecast !== undefined, "made-up.ts has >= 5 qualifying delivered quests")
  for (const q of madeUpQuests) {
    const res = eta(q, madeUpTasks, uMade, { now: NOW, live: !!project.live })
    const expectUndefined = q.state === "delivered" || q.state === "stopped" || q.state === "stuck" || q.state === "paused"
    if (expectUndefined) {
      eq(res, undefined, `made-up ${q.id} (${q.state}) must return undefined`)
      continue
    }
    need(res !== undefined, `made-up ${q.id} (${q.state}) must return QuestEta`)
    need(res.text.length > 0 && res.text.length <= 160, `made-up ${q.id} text length invalid: ${res.text}`)
    need(!/judg/i.test(res.text), `made-up ${q.id} text must not say Judge: ${res.text}`)
    if (res.stepText) need(!/judg/i.test(res.stepText), `made-up ${q.id} stepText must not say Judge: ${res.stepText}`)
    if (res.longer) need(!/judg/i.test(res.longer), `made-up ${q.id} longer must not say Judge: ${res.longer}`)
    for (const [field, val] of [
      ["middle", res.middle],
      ["low", res.low],
      ["high", res.high],
      ["waitsFor", res.waitsFor ?? 0],
      ["step.middle", res.step?.middle ?? 0],
      ["step.high", res.step?.high ?? 0],
    ] as const) {
      need(Number.isFinite(val) && val >= 0, `made-up ${q.id} ${field} invalid: ${val}`)
    }
    if (res.known) {
      need(res.low > 0 && res.middle >= res.low && res.high >= res.middle, `made-up ${q.id} ordering invalid`)
      need(!!res.short, `made-up ${q.id} known must include short`)
      need(!!res.step && !!res.stepText, `made-up ${q.id} known must include step & stepText`)
    } else {
      eq(res.text, "Too early to say", `made-up ${q.id} unknown text`)
    }
    // Guest and archived always return undefined.
    eq(eta(q, madeUpTasks, uMade, { now: NOW, live: true, guest: true }), undefined, `made-up ${q.id} guest returns undefined`)
    eq(eta(q, madeUpTasks, uMade, { now: NOW, live: true, archived: true }), undefined, `made-up ${q.id} archived returns undefined`)
  }

  // Wording checks: asking -> "after your Go", push? -> "after you decide", live: false -> "Done",
  // and never repeat identical numbers like "about 2 min, at most 2 min".
  const askEta = eta(byKey.asking!, madeUpTasks, uMade, { now: NOW, live: true })
  need(askEta?.known && askEta.text.includes("after your Go") && askEta.text.startsWith("Live"), `asking wording: ${askEta?.text}`)
  const askNoLive = eta(byKey.asking!, madeUpTasks, uMade, { now: NOW, live: false })
  need(askNoLive?.known && askNoLive.text.startsWith("Done") && askNoLive.text.includes("after your Go"), `asking no-live wording: ${askNoLive?.text}`)
  const pushAskEta = eta(byKey.push_ask!, madeUpTasks, uMade, { now: NOW, live: true })
  need(pushAskEta?.known && pushAskEta.text.includes("after you decide"), `push? wording: ${pushAskEta?.text}`)
  const workNoLive = eta(byKey.working_tasks!, madeUpTasks, uMade, { now: NOW, live: false })
  need(workNoLive?.known && workNoLive.text.startsWith("Done in about "), `working no-live wording: ${workNoLive?.text}`)

  // Never show "about X, at most X" when mid and high round to the same value.
  for (const q of madeUpQuests) {
    const res = eta(q, madeUpTasks, uMade, { now: NOW, live: true })
    if (!res?.known) continue
    need(!/about ([^,]+), at most \1(?:,|$)/.test(res.text), `duplicate mid/high in text: ${res.text}`)
    if (res.stepText) need(!/about ([^,]+) more, at most \1$/.test(res.stepText), `duplicate mid/high in stepText: ${res.stepText}`)
  }
  {
    const pid = "p-same-num"
    const qs: Quest[] = []
    const ts: Task[] = []
    let cur = T0
    for (let i = 0; i < 6; i++) {
      const s = makeDeliveredQuest({
        id: `${pid}-q${i + 1}`,
        n: i + 1,
        project: pid,
        startAt: cur,
        planMin: 2,
        taskMins: [5],
        checkMin: 1,
        judgeMin: 3,
        liveMin: 2.0 + (i % 3 - 1) * 0.08,
        hard: 2,
      })
      qs.push(s.quest)
      ts.push(...s.tasks)
      cur = (s.quest.ended ?? cur) + 5 * M
    }
    const u2 = usual(qs, ts, pid)
    need(u2.forecast, "forecast built for 2-min live test")
    const liveQ: Quest = {
      id: `${pid}-live`,
      n: 99,
      project: pid,
      title: "Going live",
      goal: "Test 2-min live range",
      state: "pushing",
      round: 1,
      at: cur,
      pushed: cur,
      events: [{ at: cur, what: "posted" }, { at: cur, what: "passed" }, { at: cur, what: "pushing" }],
    }
    const liveEst = eta(liveQ, [], u2, { now: cur, live: true })
    need(liveEst && liveEst.known, "2-min live quest returns known estimate")
    const lLow = liveEst.low / M
    const lHigh = liveEst.high / M
    need(1.85 >= lLow && 1.85 <= lHigh && 2.15 >= lLow && 2.15 <= lHigh, `steady 2-min live range [${lLow.toFixed(2)}..${lHigh.toFixed(2)}m] must hold 1.85m and 2.15m`)
    need(lHigh - lLow <= 3.0, `steady 2-min live width (${(lHigh - lLow).toFixed(1)}m) must not be silly wide`)
    // Force a case where rounded mid === rounded high (both 2 min) via elapsed pushing:
    const tightEst = eta(liveQ, [], u2, { now: cur + 0.4 * M, live: true })
    need(tightEst && tightEst.known, "elapsed live quest returns known estimate")
    need(!/about ([^,]+), at most \1(?:,|$)/.test(tightEst.text), `never show duplicate about/at-most: ${tightEst.text}`)
    if (tightEst.stepText) {
      need(!/about ([^,]+) more, at most \1$/.test(tightEst.stepText), `never show duplicate step about/at-most: ${tightEst.stepText}`)
    }
    // Also verify exact single-number formatting when mid & high both round to the same value (e.g. 20 min).
    const steadyQs: Quest[] = []
    const steadyTs: Task[] = []
    let sCur = T0
    for (let i = 0; i < 6; i++) {
      const s = makeDeliveredQuest({
        id: `p-eq20-q${i + 1}`,
        n: i + 1,
        project: "p-eq20",
        startAt: sCur,
        planMin: 2,
        taskMins: [12],
        checkMin: 2,
        judgeMin: 5,
        liveMin: 1,
        hard: 3,
      })
      steadyQs.push(s.quest)
      steadyTs.push(...s.tasks)
      sCur = (s.quest.ended ?? sCur) + 5 * M
    }
    const uEq = usual(steadyQs, steadyTs, "p-eq20")
    const eqQ: Quest = {
      id: "p-eq20-open",
      n: 20,
      project: "p-eq20",
      title: "Steady quest",
      goal: "Test single number when mid and high round identically",
      state: "working",
      round: 1,
      at: sCur - 2 * M,
      plan: { summary: "P", tests: [], risks: [], assumed: [], hard: 3 },
      events: [{ at: sCur - 2 * M, what: "posted" }, { at: sCur, what: "planned" }],
    }
    const eqT: Task[] = [
      { id: "p-eq20-t1", quest: eqQ.id, n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "waiting", tries: 0 },
    ]
    const eqEst = eta(eqQ, eqT, uEq, { now: sCur, live: true })
    need(eqEst && eqEst.known, "steady quest returns known estimate")
    need(eqEst.text === "Live in about 20 min", `identical rounded mid/high must show one number, got "${eqEst.text}"`)
    need(eqEst.stepText === "Build: about 14 min more", `identical rounded step mid/high must show one number, got "${eqEst.stepText}"`)
  }
}

// Collect all replay limit failures across BOTH histories so every measured number prints before failing.
const replayFailures: string[] = []
function checkLimit(ok: unknown, what: string) {
  if (!ok) replayFailures.push(what)
}

// 9. Generated history of 45 quests with a fixed seed: chosen way hits 70-95% inside and beats old baselines.
{
  const gen = generateSeededHistory(45, 20260615, "p-gen45")
  const rep = replayHistory(gen.quests, gen.tasks, "generated 45 quests (seed 20260615)", false)
  const insidePct = rep.afterWhole.n ? (rep.afterWhole.inside / rep.afterWhole.n) * 100 : 0
  const questInsidePct = rep.afterWhole.questInsidePct
  const oldMedian = rep.beforeWhole[0]!
  const oldMedianPct = oldMedian.n ? (oldMedian.inside / oldMedian.n) * 100 : 0
  const oldBuild = rep.beforeSteps.build
  const afterBuild = rep.afterSteps.build
  const oldBuildPct = oldBuild.n ? (oldBuild.inside / oldBuild.n) * 100 : 0
  const afterBuildPct = afterBuild.n ? (afterBuild.inside / afterBuild.n) * 100 : 0
  const genLive = rep.afterSteps.live
  const genLivePct = genLive.n ? (genLive.inside / genLive.n) * 100 : 0

  console.log(
    `Generated 45q replay: chosen inside=${rep.afterWhole.inside}/${rep.afterWhole.n} (${insidePct.toFixed(1)}%, per-quest ${questInsidePct.toFixed(1)}%), factor=${rep.afterWhole.medFactor.toFixed(2)}x vs median ${oldMedian.medFactor.toFixed(2)}x (inside ${oldMedianPct.toFixed(1)}%), build inside ${afterBuildPct.toFixed(1)}% vs old usual() ${oldBuildPct.toFixed(1)}%, live inside=${genLive.inside}/${genLive.n} (${genLivePct.toFixed(1)}%, width ${genLive.medWidthMin.toFixed(1)}m / ${genLive.medWide.toFixed(2)}x).`,
  )

  checkLimit(
    insidePct >= 70 && insidePct <= 95,
    `generated 45q chosen inside% must be 70-95%, got ${insidePct.toFixed(1)}% (${rep.afterWhole.inside}/${rep.afterWhole.n})`,
  )
  checkLimit(
    questInsidePct >= 70 && questInsidePct <= 95,
    `generated 45q per-quest inside% must be 70-95%, got ${questInsidePct.toFixed(1)}%`,
  )
  checkLimit(
    rep.afterWhole.medFactor < oldMedian.medFactor,
    `generated 45q chosen way factor (${rep.afterWhole.medFactor.toFixed(2)}x) must beat plain median (${oldMedian.medFactor.toFixed(2)}x)`,
  )
  checkLimit(
    afterBuildPct > oldBuildPct,
    `generated 45q chosen build inside% (${afterBuildPct.toFixed(1)}%) must beat old usual() build inside% (${oldBuildPct.toFixed(1)}%)`,
  )
  checkLimit(
    genLive.n > 0 && genLivePct >= 80,
    `generated 45q Live step inside% must be >= 80%, got ${genLive.inside}/${genLive.n} (${genLivePct.toFixed(1)}%)`,
  )
}

// 10. --save privacy test: written file contains NONE of the titles, words, briefs, reasons, file names, URLs, servers, threads or people.
{
  const sentinels = [
    "SECRET_TITLE_ALPHA",
    "SECRET_GOAL_BETA",
    "SECRET_OWNER_WORDS_GAMMA",
    "SECRET_TASK_BRIEF_DELTA",
    "SECRET_WHY_EPSILON",
    "src/secret/private-file.tsx",
    "https://private.internal.example/live",
    "secret-server-omega",
    "thread-secret-9999",
    "alice@private.example",
    "LeaderSecretName",
    "SECRET_FINDING_ZETA",
    "SECRET_BUILT_ETA",
  ]
  const dirtyQ: Quest = {
    id: "proj-secret-q1",
    n: 1,
    project: "proj-secret-id",
    title: sentinels[0]!,
    goal: sentinels[1]!,
    words: [sentinels[2]!],
    by: sentinels[9]!,
    hero: sentinels[10]!,
    state: "delivered",
    why: sentinels[4]!,
    built: sentinels[12]!,
    look: sentinels[6]!,
    round: 1,
    at: T0,
    ended: T0 + 30 * M,
    files: [sentinels[5]!],
    plan: { summary: sentinels[1]!, tests: [sentinels[3]!], risks: [sentinels[4]!], assumed: [sentinels[2]!], hard: 3 },
    findings: [{ n: 1, text: sentinels[11]!, weight: "must", rounds: [1], open: false }],
    leader: { server: sentinels[7]!, thread: sentinels[8]!, link: sentinels[6]!, model: "atelier/quill:high", started: T0 + M, ended: T0 + 4 * M },
    events: [
      { at: T0, what: "posted", why: sentinels[4]! },
      { at: T0 + M, what: "leader", who: sentinels[10]!, server: sentinels[7]!, model: "atelier/quill:high", why: sentinels[4]! },
      { at: T0 + 4 * M, what: "planned" },
      { at: T0 + 4 * M, what: "begun", n: 1, server: sentinels[7]!, model: "atelier/spark:medium" },
      { at: T0 + 20 * M, what: "done", n: 1, server: sentinels[7]! },
      { at: T0 + 20 * M, what: "judge", n: 1, server: sentinels[7]!, model: "atelier/quill:high" },
      { at: T0 + 28 * M, what: "passed", n: 1, server: sentinels[7]!, model: "atelier/quill:high" },
      { at: T0 + 28 * M, what: "pushing" },
      { at: T0 + 30 * M, what: "delivered" },
    ],
  }
  const dirtyT: Task = {
    id: "proj-secret-t1",
    quest: dirtyQ.id,
    n: 1,
    title: sentinels[0]!,
    plain: sentinels[2]!,
    brief: sentinels[3]!,
    done_means: sentinels[11]!,
    role: "builder",
    model: "atelier/spark:medium",
    files: [sentinels[5]!],
    after: [],
    held: [{ n: 1, file: sentinels[5]! }],
    state: "done",
    tries: 1,
    result: sentinels[12]!,
    summary: sentinels[12]!,
    why: sentinels[4]!,
    run: { server: sentinels[7]!, thread: sentinels[8]!, link: sentinels[6]!, model: "atelier/spark:medium", started: T0 + 4 * M, ended: T0 + 20 * M },
  }

  const sanitized = sanitizeHistory([dirtyQ], [dirtyT])
  const sanitizedStr = JSON.stringify(sanitized)
  for (const s of sentinels) {
    need(!sanitizedStr.includes(s), `sanitizeHistory leaked "${s}"`)
  }

  // Also test the CLI `--file ... --save ...` path end-to-end without any API key.
  const dir = mkdtempSync(join(tmpdir(), "ichor-eta-test-"))
  try {
    const inFile = join(dir, "in.json")
    const outFile = join(dir, "saved.json")
    writeFileSync(inFile, JSON.stringify({ quests: [dirtyQ], tasks: [dirtyT] }))
    const cli = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "..", "eta.ts"), "--file", inFile, "--save", outFile],
      {
        env: { PATH: process.env.PATH!, HOME: dir, ICHOR_KEY: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    eq(cli.exitCode, 0, `CLI --file --save failed: ${cli.stderr.toString()}`)
    const savedText = readFileSync(outFile, "utf8")
    for (const s of sentinels) {
      need(!savedText.includes(s), `CLI --save file leaked "${s}"`)
    }
    need(savedText.includes("atelier/spark:medium"), "CLI --save keeps model names needed by estimator")

    // Verify CLI works without a key (exits 0, names its source, prints BEFORE & AFTER rows).
    const noKeyCli = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "..", "eta.ts")],
      {
        env: { PATH: process.env.PATH!, HOME: dir, ICHOR_KEY: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    eq(noKeyCli.exitCode, 0, `CLI without key failed: ${noKeyCli.stderr.toString()}`)
    const out = noKeyCli.stdout.toString()
    need(out.includes("Source:"), "CLI output names its source")
    need(out.includes("BEFORE:") && out.includes("AFTER:"), "CLI output prints BEFORE and AFTER rows")
    need(out.includes("glance.ts before"), "CLI output prints glance.ts before row")
    need(out.includes("Inside range") && out.includes("At most kept") && out.includes("Factor") && out.includes("Wide"), "CLI output prints required columns")

    const madeUpRep = formatReport(replayHistory(madeUpQuests, madeUpTasks, "made-up quests (deploy/made-up.ts)", true))
    need(madeUpRep.startsWith("Made-up quests: this proves nothing about the real ones."), "made-up report starts with clear warning")
    need(madeUpRep.includes("Not proven on the real quests: no key here."), "made-up report states real quests not proven")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 11. Performance benchmark for 60 finished quests: <= 100 ms cold, <= 5 ms warm.
{
  // Warm up JIT on a small sample first.
  const warmInit = generateSeededHistory(10, 9001, "p-jit")
  buildForecast(warmInit.quests, warmInit.tasks, "p-jit")

  let benchQuests!: Quest[]
  let benchTasks!: Task[]
  let benchPid = ""

  const coldMs = await within("cold buildForecast (60 finished quests)", 100, attempt => {
    benchPid = `p-bench-${attempt}`
    const gen = generateSeededHistory(60, 7000 + attempt, benchPid)
    benchQuests = gen.quests
    benchTasks = gen.tasks
    clearEtaCache()
    const t0 = performance.now()
    const fc = buildForecast(benchQuests, benchTasks, benchPid)
    const elapsed = performance.now() - t0
    need(fc && fc.count === 60, "60-quest forecast built")
    return elapsed
  })

  const warmMs = await within("warm buildForecast (60 finished quests)", 5, () => {
    const times: number[] = []
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now()
      const fc = buildForecast([...benchQuests], [...benchTasks], benchPid)
      times.push(performance.now() - t0)
      need(fc && fc.count === 60, "warm 60-quest forecast built")
    }
    times.sort((a, b) => a - b)
    return times[Math.floor(times.length / 2)]!
  })

  console.log(`60 finished quests speed: first=${coldMs.toFixed(1)}ms (limit <=100ms), cached=${warmMs.toFixed(3)}ms (limit <=5ms).`)
}

// 12. Unified single estimator (no second estimator), consistent chat/God/CLI output,
//     at-most-only on repairs & Angel, and zero hidden moments on deploy/eta-history.json.
{
  const repoRoot = join(import.meta.dir, "..", "..")

  // 12a. One estimator shared by src/eta.ts, src/status.ts, src/web/game/glance.ts, src/same.ts, and src/web/game/chat.tsx.
  need(glanceMod.etaModel === etaModel, "glance.ts must re-export etaModel from src/eta.ts (no second estimator)")
  need(glanceMod.estimateEta === estimateEta, "glance.ts must re-export estimateEta from src/eta.ts (no second estimator)")
  const sameSrc = readFileSync(join(repoRoot, "src", "same.ts"), "utf8")
  need(!sameSrc.includes("glance.ts"), "src/same.ts (God prompt) must use status.ts eta(), not glance.ts")
  need(sameSrc.includes("eta(") && sameSrc.includes("usual("), "src/same.ts must call eta() and usual() from status.ts")
  const chatSrc = readFileSync(join(repoRoot, "src", "web", "game", "chat.tsx"), "utf8")
  need(!/import\s*\{[^}]*\betaModel\b[^}]*\}\s*from\s*"\.\/glance\.ts"/.test(chatSrc), "chat.tsx must not import etaModel from glance.ts")

  // 12b. Consistent estimate across status.ts eta(), chat (GodHead & QuestLineView), and CLI (formatState & formatWatch).
  const uMade = usual(madeUpQuests, madeUpTasks, project.id, { live: !!project.live })
  const qWork = byKey.working_tasks!
  const qRepair = byKey.working_repair_judge!
  const qJudge = byKey.judging!

  const eWork = eta(qWork, madeUpTasks, uMade, { now: NOW, live: !!project.live })!
  const eRepair = eta(qRepair, madeUpTasks, uMade, { now: NOW, live: !!project.live })!
  const eJudge = eta(qJudge, madeUpTasks, uMade, { now: NOW, live: !!project.live })!

  need(eWork.known && !eWork.atMostOnly && eWork.short?.startsWith("about "), `working_tasks must show middle: ${JSON.stringify(eWork)}`)
  need(
    eRepair.known && eRepair.atMostOnly && eRepair.short?.startsWith("at most ") && !eRepair.text.includes("about "),
    `working_repair_judge must be at-most-only: ${JSON.stringify(eRepair)}`,
  )
  need(
    eJudge.known && eJudge.atMostOnly && eJudge.short?.startsWith("at most ") && !eJudge.text.includes("about "),
    `judging must be at-most-only: ${JSON.stringify(eJudge)}`,
  )

  // QuestLineView renders the exact same short estimate as status.ts eta() for both building and repair quests.
  const workRowHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: qWork,
    tasks: madeUpTasks.filter(t => t.quest === qWork.id),
    project,
    usualMap: uMade,
    titleOf,
    owner: true,
    tell: () => true,
    now: NOW,
  }))
  const repairRowHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: qRepair,
    tasks: madeUpTasks.filter(t => t.quest === qRepair.id),
    project,
    usualMap: uMade,
    titleOf,
    owner: true,
    tell: () => true,
    now: NOW,
  }))
  need(workRowHtml.includes(eWork.short!), `chat QuestLineView for working_tasks must show "${eWork.short}"`)
  need(repairRowHtml.includes(eRepair.short!), `chat QuestLineView for working_repair_judge must show "${eRepair.short}"`)

  // GodHead summary line & ETA chip use the exact same soonest running quest eta().short.
  const runningOnly = madeUpQuests.filter(q => q.state === "delivered" || q.id === qWork.id || q.id === qRepair.id)
  const headHtml = renderToStaticMarkup(createElement(GodHead, {
    project,
    gods: [project],
    quests: runningOnly,
    tasks: madeUpTasks,
    usualMap: uMade,
    thinking: [],
    waiting: 0,
    onBack: () => {},
    onBoard: () => {},
    now: NOW,
  }))
  const soonestShort = eWork.middle <= eRepair.middle ? eWork.short! : eRepair.short!
  need(headHtml.includes(`next live in ${soonestShort}`), `chat GodHead must use status.ts eta() "${soonestShort}"`)

  // CLI formatState and formatWatch display the exact same eta().text (and longer reason when present).
  const cliState: State = {
    version: "abcdef123",
    projects: [project],
    quests: madeUpQuests.map(q => {
      const est = eta(q, madeUpTasks, uMade, { now: NOW, live: !!project.live })
      return est ? { ...q, eta: est } : { ...q }
    }),
    servers: [],
  }
  const stateText = formatState(cliState, { now: NOW })
  need(stateText.includes(`    ETA: ${eWork.text}`), `ichor state missing working_tasks ETA "${eWork.text}"`)
  need(stateText.includes(`    ETA: ${eRepair.text}`), `ichor state missing repair ETA "${eRepair.text}"`)

  const watchWork: Full = { ...qWork, tasks: madeUpTasks.filter(t => t.quest === qWork.id), eta: eWork }
  const watchRepair: Full = { ...qRepair, tasks: madeUpTasks.filter(t => t.quest === qRepair.id), eta: eRepair }
  need(formatWatch(watchWork).includes(`  ETA: ${eWork.text}`), `ichor watch missing working_tasks ETA "${eWork.text}"`)
  need(formatWatch(watchRepair).includes(`  ETA: ${eRepair.text}`), `ichor watch missing repair ETA "${eRepair.text}"`)

  // 12c. asOf preserves plans/tasks across step:branch & replan, and transitions repair -> judge once repair is done.
  {
    const branchQ: Quest = {
      id: "q-branch-keep",
      n: 77,
      project: "p-branch",
      title: "Branch after plan",
      goal: "Keep plan after step:branch and keep done tasks on replan",
      state: "delivered",
      round: 2,
      at: T0,
      ended: T0 + 40 * M,
      plan: { summary: "Plan", tests: [], risks: [], assumed: [], hard: 4 },
      files: ["src/a.ts", "src/b.ts"],
      events: [
        { at: T0, what: "posted" },
        { at: T0 + 2 * M, what: "planned" },
        { at: T0 + 2 * M + 500, what: "waits", cause: "quest" },
        { at: T0 + 5 * M, what: "on" },
        { at: T0 + 5 * M + 200, what: "step", step: "branch" },
        { at: T0 + 5 * M + 500, what: "begun", n: 1, server: "s1", model: "m" },
        { at: T0 + 12 * M, what: "done", n: 1, server: "s1" },
        { at: T0 + 13 * M, what: "leader", server: "s1", model: "m" },
        { at: T0 + 15 * M, what: "planned" },
        { at: T0 + 16 * M, what: "begun", n: 2, server: "s1", model: "m" },
        { at: T0 + 22 * M, what: "done", n: 2, server: "s1" },
        { at: T0 + 23 * M, what: "judge", n: 1, server: "s1", model: "m" },
        { at: T0 + 28 * M, what: "back", n: 1, server: "s1", model: "m", cause: "fault" },
        { at: T0 + 29 * M, what: "begun", n: 3, server: "s1", model: "m" },
        { at: T0 + 34 * M, what: "done", n: 3, server: "s1" },
        { at: T0 + 35 * M, what: "judge", n: 2, server: "s1", model: "m" },
        { at: T0 + 39 * M, what: "passed", n: 2, server: "s1", model: "m" },
        { at: T0 + 40 * M, what: "delivered" },
      ],
    }
    const branchTasks: Task[] = [
      { id: "q-bk-1", quest: branchQ.id, n: 1, title: "T1", brief: "", role: "builder", after: [], state: "done", tries: 1 },
      { id: "q-bk-2", quest: branchQ.id, n: 2, title: "T2", brief: "", role: "builder", after: [1], state: "done", tries: 1 },
      { id: "q-bk-3", quest: branchQ.id, n: 3, title: "R1", brief: "", role: "repair", after: [1, 2], state: "done", tries: 1 },
    ]
    const afterBranch = asOf(branchQ, branchTasks, T0 + 12 * M)
    need(afterBranch.quest.plan?.hard === 4, "asOf must keep plan after step:branch")
    eq(afterBranch.tasks.length, 2, "asOf must keep planned tasks after step:branch")
    const afterReplan = asOf(branchQ, branchTasks, T0 + 15 * M)
    eq(afterReplan.tasks.find(t => t.n === 1)?.state, "done", "asOf must keep already-done tasks on replan")
    eq(afterReplan.tasks.find(t => t.n === 2)?.state, "waiting", "asOf keeps remaining tasks waiting on replan")
    const atBack = asOf(branchQ, branchTasks, T0 + 28 * M)
    eq(atBack.stage, "repair", "asOf stage is repair right after back")
    const afterRepairDone = asOf(branchQ, branchTasks, T0 + 34 * M)
    eq(afterRepairDone.stage, "judge", "asOf stage is judge once repair task finishes done")
  }

  // 12d. Real history replay (deploy/eta-history.json): print ALL measured numbers first,
  //      then fail with the full list of any unmet limits (across both histories).
  const histPath = join(repoRoot, "deploy", "eta-history.json")
  if (existsSync(histPath)) {
    const parsed = JSON.parse(readFileSync(histPath, "utf8")) as { quests: Quest[]; tasks: Task[] }
    const hQuests = parsed.quests ?? []
    const hTasks = parsed.tasks ?? []
    const delivered = hQuests
      .filter(q => q.state === "delivered" && !q.report)
      .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
    const qualifying = delivered.filter(beginsWithPosted)
    const tasksByQ = new Map<string, Task[]>()
    for (const t of hTasks) {
      const arr = tasksByQ.get(t.quest)
      if (arr) arr.push(t)
      else tasksByQ.set(t.quest, [t])
    }

    const REPLAY_KINDS = new Set(["posted", "planned", "done", "judge", "back", "passed"])
    let totalMoments = 0
    let hiddenMoments = 0
    let repairMoments = 0
    let repairAtMostOnly = 0
    let judgeMoments = 0
    let judgeAtMostOnly = 0
    let dupMidHigh = 0

    for (const q of qualifying) {
      const qt = tasksByQ.get(q.id) ?? []
      const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
      const seen = new Set<string>()
      for (const e of evs) {
        if (!REPLAY_KINDS.has(e.what)) continue
        const mk = `${e.what}:${e.at}`
        if (seen.has(mk)) continue
        seen.add(mk)
        const prior = delivered.filter(o => o.id !== q.id && (o.ended ?? o.at) <= e.at)
        const fc = buildForecast(prior, hTasks, q.project)
        if (!fc) continue
        const snap = asOf(q, qt, e.at)
        if (snap.quest.state === "delivered" || snap.quest.state === "stopped" || snap.quest.state === "stuck" || snap.quest.state === "paused") {
          continue
        }
        const res = eta(snap.quest, snap.tasks, { forecast: fc, live: true }, { now: e.at, live: true })
        totalMoments++
        if (!res || !res.known) hiddenMoments++
        if (res?.known && /about ([^,]+), at most \1(?:,|$)/.test(res.text)) dupMidHigh++
        if (snap.stage === "repair") {
          repairMoments++
          if (res?.atMostOnly) repairAtMostOnly++
        }
        if (snap.stage === "judge") {
          judgeMoments++
          if (res?.atMostOnly) judgeAtMostOnly++
        }
      }
    }

    const realRep = replayHistory(hQuests, hTasks, "deploy/eta-history.json", false)
    const wholePct = realRep.afterWhole.n ? (realRep.afterWhole.inside / realRep.afterWhole.n) * 100 : 0
    const wholeQuestPct = realRep.afterWhole.questInsidePct
    const repairPct = realRep.byStage.repair.n ? (realRep.byStage.repair.atMost / realRep.byStage.repair.n) * 100 : 0
    const judgePct = realRep.byStage.judge.n ? (realRep.byStage.judge.atMost / realRep.byStage.judge.n) * 100 : 0
    const liveStep = realRep.afterSteps.live
    const livePct = liveStep.n ? (liveStep.inside / liveStep.n) * 100 : 0
    const oldLive = realRep.beforeSteps.live
    const oldLivePct = oldLive.n ? (oldLive.inside / oldLive.n) * 100 : 0
    const sameLive = realRep.afterLiveOnOldSteps
    const sameLivePct = sameLive.n ? (sameLive.inside / sameLive.n) * 100 : 0
    const plainMed = realRep.beforeWhole[0]!
    const gbRow = realRep.glanceBefore
    const afterOnGb = realRep.afterOnGlanceBefore

    console.log(
      `Real history check: ${totalMoments} moments (${hiddenMoments} hidden), whole inside=${realRep.afterWhole.inside}/${realRep.afterWhole.n} (${wholePct.toFixed(1)}%, per-quest ${wholeQuestPct.toFixed(1)}%), all-mids factor=${realRep.afterWhole.medFactor.toFixed(2)}x vs plain median ${plainMed.medFactor.toFixed(2)}x, same ${gbRow.n} glance.ts-before moments: ${afterOnGb.medFactor.toFixed(2)}x vs glance.ts before ${gbRow.medFactor.toFixed(2)}x, repair <=high=${realRep.byStage.repair.atMost}/${realRep.byStage.repair.n} (${repairPct.toFixed(1)}%, at-most-only ${repairAtMostOnly}/${repairMoments}), Angel <=high=${realRep.byStage.judge.atMost}/${realRep.byStage.judge.n} (${judgePct.toFixed(1)}%, at-most-only ${judgeAtMostOnly}/${judgeMoments}), live step inside=${liveStep.inside}/${liveStep.n} (${livePct.toFixed(1)}%, width ${liveStep.medWidthMin.toFixed(1)}m / ${liveStep.medWide.toFixed(2)}x; same ${sameLive.n} steps: ${sameLive.inside}/${sameLive.n} ${sameLivePct.toFixed(1)}% vs old usual() ${oldLive.inside}/${oldLive.n} ${oldLivePct.toFixed(1)}%).`,
    )

    checkLimit(totalMoments >= 200, `expected >= 200 replay moments on eta-history.json, got ${totalMoments}`)
    checkLimit(hiddenMoments === 0, `eta() must not hide moments as "Too early to say" when >=5 quests exist (hidden=${hiddenMoments}/${totalMoments})`)
    checkLimit(dupMidHigh === 0, `eta().text must never show duplicate "about X, at most X" (found ${dupMidHigh})`)
    checkLimit(repairAtMostOnly === repairMoments, `all repair moments must be at-most-only (${repairAtMostOnly}/${repairMoments})`)
    checkLimit(judgeAtMostOnly === judgeMoments, `all full Angel moments must be at-most-only (${judgeAtMostOnly}/${judgeMoments})`)
    checkLimit(
      wholeQuestPct >= 80,
      `real history whole-quest per-quest inside% must be >= 80% (got ${wholeQuestPct.toFixed(1)}%)`,
    )
    checkLimit(
      gbRow.n > 0 && afterOnGb.medFactor <= gbRow.medFactor + 1e-9,
      `real history middle on same ${gbRow.n} glance.ts-before moments (${afterOnGb.medFactor.toFixed(2)}x) must be <= glance.ts before (${gbRow.medFactor.toFixed(2)}x)`,
    )
    checkLimit(
      realRep.afterWhole.medFactor <= plainMed.medFactor * 0.7,
      `real history all-moments mid factor (${realRep.afterWhole.medFactor.toFixed(2)}x) must clearly beat plain median (${plainMed.medFactor.toFixed(2)}x, limit <= ${(plainMed.medFactor * 0.7).toFixed(2)}x)`,
    )
    checkLimit(
      repairPct >= 70,
      `real history repair at-most coverage must be >= 70% (got ${repairPct.toFixed(1)}%, ${realRep.byStage.repair.atMost}/${realRep.byStage.repair.n})`,
    )
    checkLimit(
      liveStep.n > 0 && livePct >= 80,
      `real history Live step inside must be >= 80% (got ${liveStep.inside}/${liveStep.n}, ${livePct.toFixed(1)}%)`,
    )
    checkLimit(
      sameLive.n > 0 && sameLive.n === oldLive.n && sameLive.inside >= oldLive.inside,
      `real history Live step on same ${oldLive.n} steps (${sameLive.inside}/${sameLive.n}) must be >= old usual() (${oldLive.inside}/${oldLive.n})`,
    )
    checkLimit(
      liveStep.medWidthMin <= 3.0 && liveStep.medWide <= 2.5,
      `real history Live step range width (${liveStep.medWidthMin.toFixed(1)}m, ${liveStep.medWide.toFixed(2)}x) must not be silly wide (<= 3.0m and <= 2.5x)`,
    )
  }

  if (replayFailures.length) {
    throw new Error(`ETA replay limits not kept (${replayFailures.length}):\n- ${replayFailures.join("\n- ")}`)
  }
}

console.log("All eta checks passed.")
