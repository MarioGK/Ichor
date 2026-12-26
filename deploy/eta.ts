#!/usr/bin/env bun
/**
 * Replays delivered quests in strict chronological order (zero future leakage),
 * compares BEFORE baselines (old usual() step ranges, all-quest median, like-sized quests)
 * against AFTER (the automatically chosen estimator from src/eta.ts & src/status.ts)
 * and all candidate ways, counting both moments and each quest once.
 *
 * Usage: bun run eta [WORKSPACE] [--file F] [--save F] [--json]
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  asOf,
  beginsWithPosted,
  buildForecast,
  estimateOwn,
  evaluateWay,
  MIN_FORECAST_QUESTS,
  WAY_IDS,
  WAY_LABELS,
  workingMs,
  type EtaStage,
  type EtaStepId,
  type WayId,
} from "../src/eta.ts"
import { inferCause } from "../src/history.ts"
import { steps, type StepId } from "../src/status.ts"
import type { Happened, Project, Quest, Run, Task, WaitCause } from "../src/types.ts"
import { project as madeUpProject, quests as madeUpQuests, tasks as madeUpTasks } from "./made-up.ts"

export type RawQuestFile = Quest & { tasks?: Task[]; say?: unknown }

/** Loads raw `r*.raw` quest dumps from a directory (kept for gallery & glance tests). */
export function loadRawQuests(dir = "/tmp/quest-review"): { quests: Quest[]; tasks: Task[] } {
  if (!existsSync(dir)) return { quests: [], tasks: [] }
  const files = readdirSync(dir)
    .filter(f => /^r\d+\.raw$/.test(f))
    .sort((a, b) => Number(a.slice(1, -4)) - Number(b.slice(1, -4)))
  const quests: Quest[] = []
  const tasks: Task[] = []
  for (const f of files) {
    const raw = readFileSync(join(dir, f), "utf8")
    const idx = raw.indexOf("{")
    if (idx < 0) continue
    const parsed = JSON.parse(raw.slice(idx)) as RawQuestFile
    const { tasks: ts, say: _say, ...q } = parsed
    quests.push(q as Quest)
    for (const t of ts ?? []) tasks.push(t)
  }
  return { quests, tasks }
}

/** Factor error between real and predicted working minutes (1.0 = exact, 1-min floor). */
export function factorError(actualMin: number, midMin: number): number {
  const a = Math.max(1, actualMin)
  const m = Math.max(1, midMin)
  return Math.max(a / m, m / a)
}

export type SanitizedHistory = {
  version: 1
  capturedFrom?: "live-ichor-api" | "file" | "made-up"
  quests: Quest[]
  tasks: Task[]
}

const VALID_WHO = new Set(["leader", "task", "check", "judge"])

/**
 * Strips all private text (titles, goals, words, briefs, reasons, file names, URLs,
 * server names, threads, people) and replaces all IDs with neutral ones.
 */
export function sanitizeHistory(
  quests: readonly Quest[],
  tasks: readonly Task[],
  capturedFrom?: SanitizedHistory["capturedFrom"],
): SanitizedHistory {
  const projIds = new Map<string, string>()
  const serverIds = new Map<string, string>()
  const questIds = new Map<string, { id: string; n: number }>()
  const questNumByProject = new Map<string, Map<number, number>>()

  const neutralProject = (pid: string): string => {
    let v = projIds.get(pid)
    if (!v) {
      v = `p${projIds.size + 1}`
      projIds.set(pid, v)
    }
    return v
  }
  const neutralServer = (s?: string): string => {
    if (!s) return "s1"
    let v = serverIds.get(s)
    if (!v) {
      v = `s${serverIds.size + 1}`
      serverIds.set(s, v)
    }
    return v
  }
  const cleanRun = (r?: Run): Run | undefined => {
    if (!r) return undefined
    return {
      server: neutralServer(r.server),
      thread: "",
      link: "",
      model: r.model || "",
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
    }
  }

  const sortedQuests = [...quests].sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
  for (let i = 0; i < sortedQuests.length; i++) {
    const q = sortedQuests[i]!
    const pn = neutralProject(q.project)
    const numMap = questNumByProject.get(pn) ?? new Map<number, number>()
    const nn = numMap.size + 1
    numMap.set(q.n, nn)
    questNumByProject.set(pn, numMap)
    questIds.set(q.id, { id: `${pn}-q${nn}`, n: nn })
  }

  const outQuests: Quest[] = []
  for (let i = 0; i < sortedQuests.length; i++) {
    const q = sortedQuests[i]!
    const pn = neutralProject(q.project)
    const qInfo = questIds.get(q.id)!
    const numMap = questNumByProject.get(pn)!
    const remapNums = (nums?: number[]) => {
      if (!nums?.length) return undefined
      const mapped = nums.map(n => numMap.get(n)).filter((n): n is number => n !== undefined)
      return mapped.length ? mapped : undefined
    }
    const events: Happened[] | undefined = q.events?.map(e => ({
      at: e.at,
      what: e.what,
      ...(e.n !== undefined && { n: e.n }),
      ...(e.who && VALID_WHO.has(e.who) && { who: e.who }),
      ...(e.server && { server: neutralServer(e.server) }),
      ...(e.model && { model: e.model }),
      ...(e.cause && { cause: e.cause }),
      ...(e.step && { step: e.step }),
      ...(e.from && { from: e.from }),
    }))
    const behind = remapNums(q.behind)
    const after = remapNums(q.after)
    outQuests.push({
      id: qInfo.id,
      n: qInfo.n,
      project: pn,
      title: "",
      goal: "",
      state: q.state,
      ...(q.before && { before: q.before }),
      round: q.round,
      ...(q.merges !== undefined && { merges: q.merges }),
      ...(q.ready !== undefined && { ready: q.ready }),
      ...(behind && { behind }),
      ...(after && { after }),
      ...(q.anyway && { anyway: true }),
      ...(q.pushed !== undefined && { pushed: q.pushed }),
      ...(q.plan && {
        plan: {
          summary: "",
          tests: [],
          risks: [],
          assumed: [],
          ...(q.plan.hard !== undefined && { hard: q.plan.hard }),
        },
      }),
      ...(q.files?.length && { files: q.files.map((_, idx) => `f${idx + 1}`) }),
      ...(q.leader && { leader: cleanRun(q.leader) }),
      ...(q.judge && { judge: cleanRun(q.judge) }),
      ...(q.short && { short: { judged: "1", ...(q.short.by && { by: cleanRun(q.short.by) }) } }),
      at: q.at,
      ...(q.ended !== undefined && { ended: q.ended }),
      ...(events && { events }),
    })
  }

  const outTasks: Task[] = []
  const seenPerQuest = new Map<string, number>()
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!
    const qInfo = questIds.get(t.quest)
    if (!qInfo) continue
    const seq = (seenPerQuest.get(qInfo.id) ?? 0) + 1
    seenPerQuest.set(qInfo.id, seq)
    const run = cleanRun(t.run)
    const check = cleanRun(t.check)
    outTasks.push({
      id: `${qInfo.id}-t${seq}`,
      quest: qInfo.id,
      n: t.n,
      title: "",
      brief: "",
      ...(t.role && { role: t.role }),
      ...(t.model && { model: t.model }),
      ...(t.files?.length && { files: t.files.map((_, idx) => `f${idx + 1}`) }),
      after: [...t.after],
      ...(t.held?.length && { held: t.held.map((h, idx) => ({ n: h.n, file: `f${idx + 1}` })) }),
      state: t.state,
      tries: t.tries,
      ...(run && { run }),
      ...(check && { check }),
    })
  }

  return { version: 1, ...(capturedFrom && { capturedFrom }), quests: outQuests, tasks: outTasks }
}

function formatSanitizedJson(data: SanitizedHistory): string {
  const lines = [
    "{",
    `  "version": ${data.version},`,
    ...(data.capturedFrom ? [`  "capturedFrom": ${JSON.stringify(data.capturedFrom)},`] : []),
    `  "quests": [`,
    ...data.quests.map((q, i) => `    ${JSON.stringify(q)}${i + 1 < data.quests.length ? "," : ""}`),
    `  ],`,
    `  "tasks": [`,
    ...data.tasks.map((t, i) => `    ${JSON.stringify(t)}${i + 1 < data.tasks.length ? "," : ""}`),
    `  ]`,
    "}",
  ]
  return `${lines.join("\n")}\n`
}

// --- Metrics & Replay Engine ---

const STEP_IDS: readonly StepId[] = ["plan", "build", "check", "judge", "live"]
const STEP_LABELS: Record<StepId, string> = {
  plan: "Plan",
  build: "Build",
  check: "Check",
  judge: "Angel",
  live: "Live",
}
const STAGE_IDS: readonly EtaStage[] = ["plan", "build", "repair", "judge", "short", "live"]
const STAGE_LABELS: Record<EtaStage, string> = {
  plan: "Plan",
  build: "Build",
  repair: "Repair (at most)",
  judge: "Angel (at most)",
  short: "Short check",
  live: "Live",
}

const MIN_OLD_USUAL_QUESTS = 5

export type OldStepRange = { low: number; high: number; count: number }

function quartile(sorted: number[], p: number): number {
  const pos = (sorted.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]!
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)
}

/** Copy of the old interquartile step-range estimator kept solely for the BEFORE row in `bun run eta`. */
export function oldStepRanges(
  quests: readonly Quest[],
  tasks: readonly Task[] = [],
  project?: string,
): Partial<Record<StepId, OldStepRange>> {
  const eligible = quests.filter(q =>
    (!project || q.project === project)
    && q.state === "delivered"
    && !q.report
    && beginsWithPosted(q),
  )
  if (eligible.length < MIN_OLD_USUAL_QUESTS) return {}

  const byQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    const list = byQuest.get(t.quest)
    if (list) list.push(t)
    else byQuest.set(t.quest, [t])
  }

  const samples: Record<StepId, number[]> = { plan: [], build: [], check: [], judge: [], live: [] }
  for (const q of eligible) {
    const st = steps(q, byQuest.get(q.id) ?? [], q.ended ?? q.at)
    for (const s of st) {
      if (s.ms !== undefined) samples[s.step].push(s.ms / 60_000)
    }
  }

  const out: Partial<Record<StepId, OldStepRange>> = {}
  for (const step of STEP_IDS) {
    const list = samples[step]
    if (list.length < MIN_OLD_USUAL_QUESTS) continue
    list.sort((a, b) => a - b)
    const low = Math.max(0, Math.round(quartile(list, 0.25)))
    const high = Math.max(low, Math.round(quartile(list, 0.75)))
    out[step] = { low, high, count: list.length }
  }
  return out
}

// --- Frozen copy of origin/main src/web/game/glance.ts (etaModel & estimateEta) for BEFORE row ---

type GbInterval = [number, number]
type GbWho = "leader" | "task" | "check" | "judge"
type GbRun = { who: GbWho; n?: number; server: string; model?: string; started: number; ended?: number; short?: boolean }
type GbSample = { v: number; w: number }
type GbAnalysis = {
  openWait: boolean
  runs: GbRun[]
  liveMs?: number
  workMinutes: number
  workMinutesAtFirstJudge?: number
  workMinutesAtPushing: number[]
  roundOutcomes: { round: number; hadAnother: boolean }[]
}
type GbModel = {
  count: number
  fullCount: number
  taskDurs: Float64Array
  repairDurs: Float64Array
  roleTables: Record<string, Float64Array>
  modelMult: Record<string, number>
  shortBriefMult: number
  judgeRoundDurs: Float64Array
  shortCheckDurs: Float64Array
  fromJudgeDurs: Float64Array
  liveDurs: Float64Array
  pExtraSmall: number
  pExtraMulti: number
  pExtraByRound: Record<number, number>
}

const GB_EMPTY = new Float64Array(0)
const GB_DEFAULT_LIVE = new Float64Array([0.3])
const GB_DEFAULT_SHORT = new Float64Array([1.5, 2.5, 4.0])
const gbIsWaitCause = (x: unknown): x is WaitCause =>
  x === "room" || x === "quest" || x === "owner" || x === "limit" || x === "git"
const gbAsWho = (x: unknown): GbWho =>
  x === "leader" || x === "task" || x === "check" || x === "judge" ? x : "task"

function gbModelBase(raw?: string): string {
  if (!raw) return ""
  const slash = raw.lastIndexOf("/")
  const tail = slash >= 0 ? raw.slice(slash + 1) : raw
  const colon = tail.lastIndexOf(":")
  return colon > 0 ? tail.slice(0, colon) : tail
}

function gbMergeIntervals(raw: GbInterval[]): GbInterval[] {
  if (!raw.length) return []
  if (raw.length === 1) return raw[0]![1] > raw[0]![0] ? [raw[0]!] : []
  raw.sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const out: GbInterval[] = []
  for (let i = 0; i < raw.length; i++) {
    const iv = raw[i]!
    if (iv[1] <= iv[0]) continue
    if (!out.length) out.push([iv[0], iv[1]])
    else {
      const last = out[out.length - 1]!
      if (iv[0] <= last[1]) { if (iv[1] > last[1]) last[1] = iv[1] }
      else out.push([iv[0], iv[1]])
    }
  }
  return out
}

function gbUnionMs(merged: GbInterval[]): number {
  let sum = 0
  for (let i = 0; i < merged.length; i++) sum += merged[i]![1] - merged[i]![0]
  return sum
}

function gbInterpPositive(a: number, b: number, frac: number): number {
  if (frac <= 0) return a
  if (frac >= 1) return b
  if (a > 0 && b > a * 2) return Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * frac)
  return a + (b - a) * frac
}

function gbWeightedQuantile(items: readonly GbSample[], p: number): number {
  if (!items.length) return 0
  if (items.length === 1) return items[0]!.v
  const s = [...items].sort((a, b) => a.v - b.v)
  let total = 0
  for (let i = 0; i < s.length; i++) total += s[i]!.w
  if (total <= 0) return 0
  let cum = 0
  for (let i = 0; i < s.length; i++) {
    const prev = cum
    cum += s[i]!.w
    const mid = (prev + cum) / 2
    if (mid / total >= p) {
      if (i === 0) return s[0]!.v
      const prevMid = (prev - s[i - 1]!.w / 2) / total
      const curMid = mid / total
      const frac = curMid > prevMid ? (p - prevMid) / (curMid - prevMid) : 0
      return gbInterpPositive(s[i - 1]!.v, s[i]!.v, Math.max(0, Math.min(1, frac)))
    }
  }
  return s[s.length - 1]!.v
}

function gbToQuantileTable(items: readonly GbSample[], pts = 12): Float64Array {
  const n = items.length
  if (!n) return new Float64Array(0)
  const out = new Float64Array(pts)
  if (n === 1) { out.fill(items[0]!.v); return out }
  const s = [...items].sort((a, b) => a.v - b.v)
  let total = 0
  for (let i = 0; i < n; i++) total += s[i]!.w
  if (total <= 0) return out
  let idx = 0
  let prevCum = 0
  let cum = s[0]!.w
  for (let k = 0; k < pts; k++) {
    const p = (k + 0.5) / pts
    while (idx + 1 < n && (prevCum + cum) / (2 * total) < p) {
      idx++
      prevCum = cum
      cum += s[idx]!.w
    }
    if (idx === 0) out[k] = s[0]!.v
    else {
      const curMid = (prevCum + cum) / (2 * total)
      if (curMid < p) out[k] = s[n - 1]!.v
      else {
        const prevMid = (prevCum - s[idx - 1]!.w / 2) / total
        const frac = curMid > prevMid ? (p - prevMid) / (curMid - prevMid) : 0
        out[k] = gbInterpPositive(s[idx - 1]!.v, s[idx]!.v, Math.max(0, Math.min(1, frac)))
      }
    }
  }
  return out
}

function gbTableQuantile(t: Float64Array, p: number): number {
  const n = t.length
  if (!n) return 0
  if (n === 1) return t[0]!
  const pos = Math.max(0, Math.min(n - 1, p * n - 0.5))
  const lo = Math.floor(pos)
  const hi = Math.min(n - 1, Math.ceil(pos))
  return lo === hi ? t[lo]! : gbInterpPositive(t[lo]!, t[hi]!, pos - lo)
}

function gbCondRemaining(table: Float64Array, scale: number, elapsed: number, p: number): number {
  const n = table.length
  if (!n) return Math.max(1, elapsed * 0.3)
  if (elapsed <= 0.2) return gbTableQuantile(table, p) * scale
  let first = -1
  for (let i = 0; i < n; i++) {
    if (table[i]! * scale > elapsed + 0.5) { first = i; break }
  }
  const remCount = first >= 0 ? n - first : 0
  if (remCount >= 3) {
    const pos = Math.max(0, Math.min(remCount - 1, p * remCount - 0.5))
    const lo = first + Math.floor(pos)
    const hi = first + Math.min(remCount - 1, Math.ceil(pos))
    const v = lo === hi ? table[lo]! : table[lo]! + (table[hi]! - table[lo]!) * (pos - Math.floor(pos))
    return Math.max(1, v * scale - elapsed)
  }
  const med = gbTableQuantile(table, 0.5) * scale
  const base = Math.max(med * 0.35, elapsed * 0.28)
  if (p <= 0.25) return Math.max(1, base * 0.5)
  if (p >= 0.75) return Math.max(med * 0.9, elapsed * 0.65)
  return base
}

const gbAnalysisCache = new WeakMap<Quest, { len: number; evLen: number; an: GbAnalysis }>()

function gbAnalyzeQuest(q: Quest, qTasks: readonly Task[], now: number): GbAnalysis {
  if (q.ended !== undefined) {
    const hit = gbAnalysisCache.get(q)
    if (hit && hit.len === qTasks.length && hit.evLen === (q.events?.length ?? 0)) return hit.an
  }
  const rawEv = q.events ?? []
  let sorted = true
  for (let i = 1; i < rawEv.length; i++) if (rawEv[i]!.at < rawEv[i - 1]!.at) { sorted = false; break }
  const events = sorted ? rawEv : [...rawEv].sort((a, b) => a.at - b.at)
  const end = Math.max(q.at, q.ended ?? now)
  const partial = !events.length || events[0]!.what !== "posted"

  let openWait = false
  for (let i = events.length - 1; i >= 0; i--) {
    const w = events[i]!.what
    if (w === "waits") { openWait = true; break }
    if (w === "on" || w === "stopped" || w === "delivered" || w === "stuck") break
  }

  const runs: GbRun[] = []
  const openRuns = events.length ? new Map<number, GbRun>() : undefined
  const whoCode = (who: GbWho) => who === "leader" ? 1 : who === "task" ? 2 : who === "check" ? 3 : 4
  const keyOf = (who: GbWho, n?: number) => whoCode(who) * 100_000 + (n ?? 0)
  const closeRun = (k: number, at: number) => {
    const r = openRuns?.get(k)
    if (r && r.ended === undefined) { r.ended = at; openRuns!.delete(k) }
  }
  const closeAllRuns = (at: number) => {
    if (!openRuns || !openRuns.size) return
    for (const r of openRuns.values()) if (r.ended === undefined) r.ended = at
    openRuns.clear()
  }
  const startRun = (who: GbWho, server: string | undefined, model: string | undefined, started: number, n?: number, short?: boolean) => {
    if (!server || !openRuns) return
    const k = keyOf(who, n)
    closeRun(k, started)
    const entry: GbRun = { who, ...(n !== undefined && { n }), server, ...(model && { model }), started, ...(short && { short }) }
    runs.push(entry)
    openRuns.set(k, entry)
  }

  let lastPushAt: number | undefined
  let pushReverted = false
  let nextJudgeIsShort = false
  let roundNum = 1
  const roundOutcomes: { round: number; hadAnother: boolean }[] = []

  let workMs = 0
  let workMsAtFirstJudge: number | undefined
  let workMsAtPushing: number[] | undefined
  let paused = false, asking = false, pushWait = false, stuck = false
  let leaderOn = false, judgeOn = false, liveOn = false, prepOn = false
  let waitCause: WaitCause | "other" | null = null
  const activeTasks = events.length ? new Set<number>() : undefined

  const isWorking = () =>
    !(paused || asking || pushWait || stuck)
    && ((activeTasks ? activeTasks.size > 0 : false) || judgeOn || leaderOn || (!waitCause && (liveOn || prepOn)))

  const nextMeaningful = events.length ? new Int32Array(events.length) : undefined
  if (nextMeaningful) {
    let nextM = -1
    for (let i = events.length - 1; i >= 0; i--) {
      nextMeaningful[i] = nextM
      const w = events[i]!.what
      if (w !== "paused" && w !== "resumed" && w !== "waits" && w !== "on" && w !== "step") nextM = i
    }
  }

  const docRuns: { who: GbWho; n?: number; run: Run }[] = []
  if (q.leader) docRuns.push({ who: "leader", run: q.leader })
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.run) docRuns.push({ who: "task", n: t.n, run: t.run })
    if (t.check) docRuns.push({ who: "check", n: t.n, run: t.check })
  }
  if (q.short?.by && q.short.by.thread !== q.judge?.thread) docRuns.push({ who: "judge", run: q.short.by })
  if (q.judge) docRuns.push({ who: "judge", run: q.judge })

  const evStart = partial && events.length ? Math.max(q.at, Math.min(end, events[0]!.at)) : q.at
  let cursor = evStart

  if (partial && evStart > q.at) {
    const preIvs: GbInterval[] = []
    for (const d of docRuns) {
      const a = Math.max(q.at, Math.min(evStart, d.run.started))
      const b = Math.max(q.at, Math.min(evStart, d.run.ended ?? end))
      if (b > a) preIvs.push([a, b])
    }
    workMs += gbUnionMs(gbMergeIntervals(preIvs))
    for (const d of docRuns) {
      if (d.run.started < evStart && (d.run.ended === undefined || d.run.ended > evStart)) {
        if (d.who === "leader") leaderOn = true
        else if (d.who === "judge") judgeOn = true
        else if (d.n !== undefined) activeTasks?.add(d.n)
      }
    }
    if (q.pushed !== undefined && q.pushed <= evStart && (q.state === "going" || q.state === "delivered")) liveOn = true
  }

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    const t = Math.max(cursor, Math.min(end, e.at))
    if (t > cursor) {
      if (isWorking()) workMs += t - cursor
      cursor = t
    }
    switch (e.what) {
      case "step": prepOn = true; asking = false; pushWait = false; stuck = false; break
      case "leader":
        startRun("leader", e.server, e.model, e.at)
        leaderOn = true; prepOn = false; asking = false; stuck = false; liveOn = false; nextJudgeIsShort = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      case "planned": {
        closeRun(keyOf("leader"), e.at)
        if (openRuns && openRuns.size) {
          for (const [k, r] of openRuns) {
            if (r.who === "task" || r.who === "check") { if (r.ended === undefined) r.ended = e.at; openRuns.delete(k) }
          }
        }
        leaderOn = false; prepOn = false; activeTasks!.clear()
        const ni = nextMeaningful![i]!
        const after = ni >= 0 ? events[ni] : undefined
        if (after?.what === "go") asking = true
        else if (!after && (q.state === "asking" || (q.state === "paused" && q.before === "asking"))) asking = true
        nextJudgeIsShort = false
        break
      }
      case "go": asking = false; prepOn = false; break
      case "added": asking = false; pushWait = false; stuck = false; break
      case "begun":
        startRun("task", e.server, e.model, e.at, e.n)
        if (e.n !== undefined) activeTasks!.add(e.n)
        prepOn = false; asking = false; stuck = false; liveOn = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      case "check":
        if (e.n !== undefined) { closeRun(keyOf("task", e.n), e.at); activeTasks!.add(e.n) }
        startRun("check", e.server, e.model, e.at, e.n)
        prepOn = false
        break
      case "done":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
          activeTasks!.delete(e.n)
        }
        break
      case "again": {
        const c = inferCause(e)
        if (c === "merge" && e.who === "judge" && (e.from === "clean" || /short check/i.test(e.why ?? ""))) nextJudgeIsShort = true
        prepOn = false
        if (e.who === "judge") {
          judgeOn = false; liveOn = false; pushWait = false
          if (lastPushAt !== undefined) pushReverted = true
        } else if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
          activeTasks!.delete(e.n)
        }
        break
      }
      case "lost": {
        const w = gbAsWho(e.who)
        prepOn = false
        closeRun(keyOf(w, w === "task" || w === "check" ? e.n : undefined), e.at)
        if (w === "leader") leaderOn = false
        else if (w === "judge") judgeOn = false
        else if (e.n !== undefined) activeTasks!.delete(e.n)
        break
      }
      case "judge":
        if (workMsAtFirstJudge === undefined) workMsAtFirstJudge = workMs
        if (lastPushAt !== undefined) pushReverted = true
        startRun("judge", e.server, e.model, e.at, undefined, nextJudgeIsShort)
        nextJudgeIsShort = false
        judgeOn = true; prepOn = false; liveOn = false; pushWait = false; stuck = false
        break
      case "back": {
        if (inferCause(e) !== "merge") { roundOutcomes.push({ round: roundNum, hadAnother: true }); roundNum++ }
        closeRun(keyOf("judge"), e.at)
        judgeOn = false; prepOn = false; liveOn = false; pushWait = false; nextJudgeIsShort = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      }
      case "passed": {
        closeRun(keyOf("judge"), e.at)
        roundOutcomes.push({ round: roundNum, hadAnother: false })
        judgeOn = false; prepOn = false; nextJudgeIsShort = false
        const nxt = events[i + 1]
        pushWait = !(nxt && (nxt.what === "pushing" || nxt.what === "delivered" || nxt.what === "step") && nxt.at - e.at <= 1_000)
        break
      }
      case "pushing": {
        if (workMsAtPushing) workMsAtPushing.push(workMs)
        else workMsAtPushing = [workMs]
        lastPushAt = e.at
        pushReverted = false
        pushWait = false; prepOn = false
        const ni = nextMeaningful![i]!
        const after = ni >= 0 ? events[ni] : undefined
        const rejudged = after
          ? (after.what === "judge" || after.what === "back" || (after.what === "again" && after.who === "judge"))
          : q.state === "judging"
        liveOn = !rejudged
        break
      }
      case "waits": waitCause = gbIsWaitCause(e.cause) ? e.cause : "other"; break
      case "on": waitCause = null; break
      case "paused": paused = true; break
      case "resumed":
        if (paused) paused = false
        else { stuck = false; asking = false; pushWait = false; leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null }
        break
      case "stuck":
        closeAllRuns(e.at)
        stuck = true; leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        break
      case "delivered":
      case "stopped":
        closeAllRuns(e.at)
        paused = false; asking = false; pushWait = false; stuck = false; leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        break
    }
  }

  if (!events.length) {
    const ivs: GbInterval[] = []
    for (const d of docRuns) {
      const a = Math.max(q.at, Math.min(end, d.run.started))
      const b = Math.max(q.at, Math.min(end, d.run.ended ?? end))
      if (b > a) ivs.push([a, b])
    }
    if (q.pushed !== undefined && (q.state === "going" || q.state === "delivered") && end > q.pushed) ivs.push([Math.max(q.at, q.pushed), end])
    workMs = gbUnionMs(gbMergeIntervals(ivs))
  } else if (end > cursor && isWorking()) {
    workMs += end - cursor
  }

  if (q.ended !== undefined) closeAllRuns(end)
  if (docRuns.length) {
    if (!runs.length) {
      for (const d of docRuns) {
        runs.push({ who: d.who, ...(d.n !== undefined && { n: d.n }), server: d.run.server, ...(d.run.model && { model: d.run.model }), started: d.run.started, ...(d.run.ended !== undefined && { ended: d.run.ended }) })
      }
    } else {
      for (const d of docRuns) {
        const matched = runs.some(r => r.who === d.who && r.n === d.n && r.server === d.run.server && Math.abs(r.started - d.run.started) < 60_000)
        if (!matched) {
          runs.push({ who: d.who, ...(d.n !== undefined && { n: d.n }), server: d.run.server, ...(d.run.model && { model: d.run.model }), started: d.run.started, ...(d.run.ended !== undefined && { ended: d.run.ended }) })
        }
      }
    }
  }

  let liveMs: number | undefined
  if (lastPushAt !== undefined && !pushReverted) {
    if (q.state === "delivered") liveMs = Math.max(0, (q.ended ?? end) - lastPushAt)
    else if (q.state === "pushing" || q.state === "going" || q.state === "stuck") liveMs = Math.max(0, end - lastPushAt)
  } else if (q.pushed !== undefined && (q.state === "delivered" || q.state === "going")) {
    liveMs = Math.max(0, (q.state === "delivered" ? (q.ended ?? end) : end) - q.pushed)
  }

  const an: GbAnalysis = {
    openWait,
    runs,
    ...(liveMs !== undefined && { liveMs }),
    workMinutes: workMs / 60_000,
    ...(workMsAtFirstJudge !== undefined && { workMinutesAtFirstJudge: workMsAtFirstJudge / 60_000 }),
    workMinutesAtPushing: workMsAtPushing ? workMsAtPushing.map(v => v / 60_000) : [],
    roundOutcomes,
  }
  if (q.ended !== undefined) gbAnalysisCache.set(q, { len: qTasks.length, evLen: q.events?.length ?? 0, an })
  return an
}

function glanceBeforeModel(quests: readonly Quest[], byQuest: Map<string, Task[]>, project?: string): GbModel {
  const delivered = quests
    .filter(q => (!project || q.project === project) && q.state === "delivered" && !q.report)
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at))
  const n = delivered.length
  if (!n) {
    return {
      count: 0, fullCount: 0, taskDurs: GB_EMPTY, repairDurs: GB_EMPTY, roleTables: {}, modelMult: {}, shortBriefMult: 1,
      judgeRoundDurs: GB_EMPTY, shortCheckDurs: GB_EMPTY, fromJudgeDurs: GB_EMPTY, liveDurs: GB_EMPTY,
      pExtraSmall: 0.4, pExtraMulti: 0.7, pExtraByRound: {},
    }
  }
  let fullCount = 0
  const taskDurs: GbSample[] = [], repairDurs: GbSample[] = []
  const byRole = new Map<string, GbSample[]>(), byModel = new Map<string, GbSample[]>()
  const shortBriefDurs: GbSample[] = [], judgeRoundDurs: GbSample[] = [], shortCheckDurs: GbSample[] = []
  const fromJudgeDurs: GbSample[] = [], liveDurs: GbSample[] = []
  let smallYes = 0, smallTot = 0, multiYes = 0, multiTot = 0
  const roundYes = new Map<number, number>(), roundTot = new Map<number, number>()

  for (let i = 0; i < n; i++) {
    const q = delivered[i]!
    const qt = byQuest.get(q.id) ?? []
    const end = q.ended ?? q.at
    const full = beginsWithPosted(q)
    if (full) fullCount++
    const an = gbAnalyzeQuest(q, qt, end)
    const w = Math.pow(0.96, n - 1 - i) * (full ? 1 : 0.35)

    const singleDur = new Map<number, number>()
    let multiByN: Map<number, GbInterval[]> | undefined
    for (let j = 0; j < an.runs.length; j++) {
      const r = an.runs[j]!
      if ((r.who === "task" || r.who === "check") && r.n !== undefined && r.ended !== undefined) {
        const mArr = multiByN?.get(r.n)
        if (mArr) mArr.push([r.started, r.ended])
        else if (singleDur.has(r.n)) {
          if (!multiByN) multiByN = new Map()
          const first = an.runs.find(x => (x.who === "task" || x.who === "check") && x.n === r.n && x.ended !== undefined)!
          multiByN.set(r.n, [[first.started, first.ended!], [r.started, r.ended]])
        } else singleDur.set(r.n, Math.max(0, r.ended - r.started))
      }
    }
    let origTasks = 0
    const qTaskObs: { min: number; role: string; model: string; briefLen: number }[] = []
    for (let j = 0; j < qt.length; j++) {
      const t = qt[j]!
      if (t.role !== "repair") origTasks++
      const mIvs = multiByN?.get(t.n)
      const ms = mIvs ? gbUnionMs(gbMergeIntervals(mIvs)) : singleDur.get(t.n)
      if (!ms) continue
      const min = ms / 60_000
      if (min > 0.2) qTaskObs.push({ min, role: t.role ?? "builder", model: gbModelBase(t.run?.model ?? t.model), briefLen: t.brief.length })
    }
    const perTaskW = qTaskObs.length ? w / qTaskObs.length : w
    for (let j = 0; j < qTaskObs.length; j++) {
      const o = qTaskObs[j]!
      const sample: GbSample = { v: o.min, w: perTaskW }
      if (o.role === "repair") repairDurs.push(sample)
      else taskDurs.push(sample)
      const rArr = byRole.get(o.role)
      if (rArr) rArr.push(sample); else byRole.set(o.role, [sample])
      if (o.model) { const mArr = byModel.get(o.model); if (mArr) mArr.push(sample); else byModel.set(o.model, [sample]) }
      if (o.briefLen > 0 && o.briefLen < 500) shortBriefDurs.push(sample)
    }

    const fullJRuns: number[] = []
    for (let j = 0; j < an.runs.length; j++) {
      const r = an.runs[j]!
      if (r.who === "judge" && r.ended !== undefined) {
        const min = (r.ended - r.started) / 60_000
        if (min <= 0.1) continue
        if (r.short) shortCheckDurs.push({ v: min, w })
        else fullJRuns.push(min)
      }
    }
    for (let j = 0; j < fullJRuns.length; j++) judgeRoundDurs.push({ v: fullJRuns[j]!, w: w / fullJRuns.length })
    if (an.workMinutesAtFirstJudge !== undefined) {
      fromJudgeDurs.push({ v: Math.max(0.5, an.workMinutes - an.workMinutesAtFirstJudge), w })
    } else if (fullJRuns.length) {
      let sum = 0; for (let j = 0; j < fullJRuns.length; j++) sum += fullJRuns[j]!
      fromJudgeDurs.push({ v: sum + (an.liveMs ?? 0) / 60_000, w })
    }
    if (an.workMinutesAtPushing.length) {
      const pw = w / an.workMinutesAtPushing.length
      for (let j = 0; j < an.workMinutesAtPushing.length; j++) liveDurs.push({ v: Math.max(0.2, an.workMinutes - an.workMinutesAtPushing[j]!), w: pw })
    } else if (an.liveMs !== undefined) {
      liveDurs.push({ v: an.liveMs / 60_000, w })
    }
    const isSmall = origTasks <= 1
    for (let j = 0; j < an.roundOutcomes.length; j++) {
      const ro = an.roundOutcomes[j]!
      if (isSmall) { smallTot += w; if (ro.hadAnother) smallYes += w }
      else { multiTot += w; if (ro.hadAnother) multiYes += w }
      roundTot.set(ro.round, (roundTot.get(ro.round) ?? 0) + w)
      if (ro.hadAnother) roundYes.set(ro.round, (roundYes.get(ro.round) ?? 0) + w)
    }
  }

  const allTaskTable = taskDurs.length >= 3 ? gbToQuantileTable(taskDurs, 12) : GB_EMPTY
  const overallMed = allTaskTable.length ? Math.max(1, gbTableQuantile(allTaskTable, 0.5)) : 15
  const repairTable = repairDurs.length >= 3 ? gbToQuantileTable(repairDurs, 12) : GB_EMPTY
  const roleTables: Record<string, Float64Array> = {}
  for (const [role, arr] of byRole) {
    if (role === "repair") { if (repairTable.length) roleTables.repair = repairTable }
    else if (role === "builder" && arr.length === taskDurs.length && allTaskTable.length) roleTables.builder = allTaskTable
    else if (arr.length >= 4) roleTables[role] = gbToQuantileTable(arr, 12)
  }
  const modelMult: Record<string, number> = {}
  for (const [mod, arr] of byModel) {
    if (arr.length >= 5) modelMult[mod] = Math.max(0.65, Math.min(1.5, 0.7 + 0.3 * (gbWeightedQuantile(arr, 0.5) / overallMed)))
  }
  const shortBriefMult = shortBriefDurs.length >= 4
    ? Math.max(0.65, Math.min(1.2, 0.6 + 0.4 * (gbWeightedQuantile(shortBriefDurs, 0.5) / overallMed)))
    : 1
  const pExtraByRound: Record<number, number> = {}
  for (const [r, tot] of roundTot) if (tot > 0) pExtraByRound[r] = Math.max(0.15, Math.min(0.85, (roundYes.get(r) ?? 0) / tot))

  return {
    count: n, fullCount, taskDurs: allTaskTable, repairDurs: repairTable, roleTables, modelMult, shortBriefMult,
    judgeRoundDurs: judgeRoundDurs.length >= 3 ? gbToQuantileTable(judgeRoundDurs, 12) : GB_EMPTY,
    shortCheckDurs: shortCheckDurs.length >= 2 ? gbToQuantileTable(shortCheckDurs, 8) : GB_EMPTY,
    fromJudgeDurs: fromJudgeDurs.length >= 3 ? gbToQuantileTable(fromJudgeDurs, 12) : GB_EMPTY,
    liveDurs: liveDurs.length >= 3 ? gbToQuantileTable(liveDurs, 12) : GB_EMPTY,
    pExtraSmall: smallTot > 0 ? Math.max(0.15, Math.min(0.85, smallYes / smallTot)) : 0.4,
    pExtraMulti: multiTot > 0 ? Math.max(0.15, Math.min(0.85, multiYes / multiTot)) : 0.7,
    pExtraByRound,
  }
}

function glanceBeforeEstimate(
  q: Quest,
  qTasks: readonly Task[],
  model: GbModel,
  now: number,
  slots = 2,
): { low: number; mid?: number; high: number } | undefined {
  if (model.fullCount < 4) return undefined
  if (
    q.state === "delivered" || q.state === "stopped" || q.state === "stuck"
    || q.state === "paused" || q.state === "asking" || q.state === "push?"
    || q.state === "posted" || q.state === "planning"
  ) return undefined
  if (q.wants) return undefined
  if (q.state === "working" && !q.anyway && q.behind?.length) return undefined
  if (gbAnalyzeQuest(q, qTasks, now).openWait) return undefined

  const liveTable = model.liveDurs.length ? model.liveDurs : GB_DEFAULT_LIVE
  const liveLo = gbTableQuantile(liveTable, 0.2)
  const liveMid = gbTableQuantile(liveTable, 0.5)
  const liveHi = Math.max(2, gbTableQuantile(liveTable, 0.85))

  if (q.state === "pushing" || q.state === "going") {
    const elapsed = q.pushed ? Math.max(0, (now - q.pushed) / 60_000) : 0
    const low = Math.max(0, Math.floor(liveLo - elapsed))
    const mid = Math.max(1, Math.round(liveMid - elapsed))
    const high = Math.max(mid, Math.ceil(liveHi - elapsed), 2)
    return { low, mid, high }
  }
  if (!model.judgeRoundDurs.length || !model.fromJudgeDurs.length) return undefined

  const hard = q.plan?.hard ?? 3
  const hardMult = hard <= 1 ? 0.45 : hard === 2 ? 0.85 : hard === 3 ? 1.0 : hard === 4 ? 1.15 : 1.35
  const fjMed = gbTableQuantile(model.fromJudgeDurs, 0.5) * Math.max(0.55, hardMult)
  const fjHi = gbTableQuantile(model.fromJudgeDurs, 0.80) * Math.max(0.6, hardMult)

  if (q.state === "judging") {
    const elapsed = q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / 60_000) : 0
    if (q.short) {
      const sTable = model.shortCheckDurs.length ? model.shortCheckDurs : GB_DEFAULT_SHORT
      const low = Math.max(0, Math.floor(gbCondRemaining(sTable, 1, elapsed, 0.2) + liveLo))
      const mid = Math.max(1, Math.round(gbCondRemaining(sTable, 1, elapsed, 0.5) + liveMid))
      const high = Math.max(mid + 1, Math.ceil(gbCondRemaining(sTable, 1, elapsed, 0.85) + liveHi))
      return { low, mid, high }
    }
    const low = Math.max(0, Math.floor(gbCondRemaining(model.judgeRoundDurs, 1, elapsed, 0.2) + liveLo))
    const jHi = gbCondRemaining(model.judgeRoundDurs, 1, elapsed, 0.8) + liveHi
    const high = Math.max(low + 1, Math.ceil(Math.max(jHi, fjHi - elapsed)))
    return { low, high }
  }

  if (!qTasks.length) return undefined
  const open: Task[] = []
  let origTasks = 0
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.role !== "repair") origTasks++
    if (t.state !== "done") open.push(t)
  }
  if (!open.length) {
    const low = Math.max(0, Math.floor(gbTableQuantile(model.judgeRoundDurs, 0.2) + liveLo))
    const high = Math.max(low + 1, Math.ceil(fjHi))
    return { low, high }
  }
  if (!model.taskDurs.length) return undefined

  let allRepair = true
  for (let i = 0; i < open.length; i++) if (open[i]!.role !== "repair") { allRepair = false; break }
  const isRepairStage = q.round > 1 || allRepair

  const openByN = new Map<number, Task>()
  const estByN = new Map<number, { lo: number; mid: number; hi: number }>()
  for (let i = 0; i < open.length; i++) {
    const t = open[i]!
    openByN.set(t.n, t)
    if (t.state === "running" && t.check && !t.check.ended) {
      const el = Math.max(0, (now - t.check.started) / 60_000)
      estByN.set(t.n, { lo: Math.max(0.5, 1.5 - el), mid: Math.max(1, 3.5 - el), hi: Math.max(2, 6 - el) })
      continue
    }
    const role = t.role ?? "builder"
    const baseTable = model.roleTables[role] ?? model.taskDurs
    let mult = hardMult
    const fN = t.files?.length ?? 0
    if (fN > 0) mult *= Math.max(0.7, Math.min(1.45, Math.sqrt(fN / 6)))
    if (t.brief.length > 0 && t.brief.length < 500) mult *= model.shortBriefMult
    const mb = gbModelBase(t.run?.model ?? t.model)
    if (mb && model.modelMult[mb] !== undefined) mult *= model.modelMult[mb]!
    if (role === "scout" && !model.roleTables.scout) mult *= 0.65
    mult = Math.max(0.4, Math.min(1.9, mult))
    if (t.state === "running" && t.run && !t.run.ended) {
      const el = Math.max(0, (now - t.run.started) / 60_000)
      estByN.set(t.n, {
        lo: gbCondRemaining(baseTable, mult, el, 0.2),
        mid: gbCondRemaining(baseTable, mult, el, 0.5),
        hi: gbCondRemaining(baseTable, mult, el, 0.8),
      })
    } else {
      estByN.set(t.n, {
        lo: gbTableQuantile(baseTable, 0.2) * mult,
        mid: gbTableQuantile(baseTable, 0.5) * mult,
        hi: gbTableQuantile(baseTable, 0.8) * mult,
      })
    }
  }

  const critPath = (field: "lo" | "mid" | "hi"): number => {
    const memo = new Map<number, number>()
    const visiting = new Set<number>()
    const go = (t: Task): number => {
      const c = memo.get(t.n)
      if (c !== undefined) return c
      const self = estByN.get(t.n)![field]
      if (visiting.has(t.n)) return self
      visiting.add(t.n)
      let mx = 0
      for (let i = 0; i < t.after.length; i++) {
        const p = openByN.get(t.after[i]!)
        if (p) { const d = go(p); if (d > mx) mx = d }
      }
      visiting.delete(t.n)
      const v = self + mx
      memo.set(t.n, v)
      return v
    }
    let maxP = 0
    let sumAll = 0
    for (let i = 0; i < open.length; i++) {
      const t = open[i]!
      const d = go(t)
      if (d > maxP) maxP = d
      sumAll += estByN.get(t.n)![field]
    }
    return Math.max(maxP, sumAll / Math.max(1, slots))
  }

  const bLo = critPath("lo")
  const bMid = critPath("mid")
  const bHi = critPath("hi")
  const jScale = hard <= 1 ? 0.6 : 1
  const jLo = gbTableQuantile(model.judgeRoundDurs, 0.2) * jScale
  const low = Math.max(0, Math.floor(bLo + jLo + liveLo))
  const dB = Math.max(0, bHi - bMid)
  const dJ = Math.max(0, fjHi - fjMed)
  const high = Math.max(low + 1, Math.ceil(bMid + fjMed + Math.sqrt(dB * dB + dJ * dJ)))
  if (isRepairStage) return { low, high }

  const baseP = origTasks <= 1 ? model.pExtraSmall : model.pExtraMulti
  const roundP = model.pExtraByRound[q.round]
  let pExtra = roundP !== undefined ? 0.65 * baseP + 0.35 * roundP : baseP
  if (hard <= 1) pExtra *= 0.5
  let openMust = 0
  if (q.findings?.length) {
    for (let i = 0; i < q.findings.length; i++) {
      const f = q.findings[i]!
      if (f.open && f.weight === "must") openMust++
    }
  }
  if (openMust >= 4) pExtra = Math.min(0.85, pExtra + 0.15)
  pExtra = Math.max(0.15, Math.min(0.85, pExtra))
  const avgP = Math.max(0.2, 0.5 * (model.pExtraSmall + model.pExtraMulti))
  const hazMult = Math.max(0.75, Math.min(1.25, 0.75 + 0.25 * (pExtra / avgP)))
  const rawMid = bMid + fjMed * hazMult
  const mid = Math.min(high, Math.max(low, Math.max(1, Math.round(rawMid))))
  return { low, mid, high }
}

const medianOf = (xs: readonly number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

export type EvalRow = {
  way: string
  n: number
  midN: number
  inside: number
  atMost: number
  questsN: number
  questInsidePct: number
  questAtMostPct: number
  medFactor: number
  medWide: number
  medWidthMin: number
}

export type QuestReplayLine = {
  n: number
  way: WayId
  toldLowMin: number
  toldMidMin: number
  toldHighMin: number
  realMin: number
  inside: boolean
  momentsInside: number
  momentsTotal: number
}

export type FullReplayReport = {
  source: string
  madeUp: boolean
  totalQuests: number
  deliveredQuests: number
  qualifyingQuests: number
  beforeWhole: EvalRow[]
  afterWhole: EvalRow
  glanceBefore: EvalRow
  afterOnGlanceBefore: EvalRow
  allWays: EvalRow[]
  byStage: Record<EtaStage, EvalRow>
  beforeSteps: Record<StepId, EvalRow>
  afterSteps: Record<StepId, EvalRow>
  afterLiveOnOldSteps: EvalRow
  perQuest: QuestReplayLine[]
  aimReachedMoments: boolean
  aimReachedQuests: boolean
}

type MomentEval = {
  questN: number
  at: number
  kind: "posted" | "planned" | "done" | "judge" | "back" | "passed"
  stage: EtaStage
  step: EtaStepId
  actualMin: number
  actualStepMin: number
  lowMin: number
  midMin: number
  highMin: number
  atMostOnly: boolean
  stepMidMin: number
  stepHighMin: number
  way: WayId
}

function summarizeMoments(way: string, items: readonly MomentEval[]): EvalRow {
  const n = items.length
  let midN = 0
  let inside = 0
  let atMost = 0
  const factors: number[] = []
  const widths: number[] = []
  const widthMins: number[] = []
  const byQ = new Map<number, { inCnt: number; hiCnt: number; tot: number }>()

  for (let i = 0; i < n; i++) {
    const it = items[i]!
    const isIn = it.actualMin >= it.lowMin && it.actualMin <= it.highMin
    const isHi = it.actualMin <= it.highMin
    if (isIn) inside++
    if (isHi) atMost++
    widthMins.push(Math.max(0, it.highMin - it.lowMin))
    if (!it.atMostOnly) {
      midN++
      factors.push(factorError(it.actualMin, it.midMin))
      widths.push(it.highMin / Math.max(0.1, it.midMin))
    }
    const pq = byQ.get(it.questN) ?? { inCnt: 0, hiCnt: 0, tot: 0 }
    pq.tot++
    if (isIn) pq.inCnt++
    if (isHi) pq.hiCnt++
    byQ.set(it.questN, pq)
  }

  let qInSum = 0
  let qHiSum = 0
  for (const pq of byQ.values()) {
    qInSum += pq.inCnt / pq.tot
    qHiSum += pq.hiCnt / pq.tot
  }
  const questsN = byQ.size
  return {
    way,
    n,
    midN,
    inside,
    atMost,
    questsN,
    questInsidePct: questsN ? (qInSum / questsN) * 100 : 0,
    questAtMostPct: questsN ? (qHiSum / questsN) * 100 : 0,
    medFactor: medianOf(factors),
    medWide: medianOf(widths),
    medWidthMin: medianOf(widthMins),
  }
}

/**
 * Replays delivered quests strictly chronologically: at each moment (posted, planned,
 * each task done, each Angel start, each back, passed), uses ONLY quests ended <= moment.at.
 */
export function replayHistory(
  quests: readonly Quest[],
  tasks: readonly Task[],
  source: string,
  madeUp = false,
): FullReplayReport {
  const delivered = quests
    .filter(q => q.state === "delivered" && !q.report)
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
  const qualifying = delivered.filter(beginsWithPosted)

  const tasksByQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    const arr = tasksByQuest.get(t.quest)
    if (arr) arr.push(t)
    else tasksByQuest.set(t.quest, [t])
  }

  // BEFORE: old usual() step ranges at the start of each step (strictly prior quests only).
  const oldStepEvals: Record<StepId, MomentEval[]> = { plan: [], build: [], check: [], judge: [], live: [] }
  const oldLiveQuestIds = new Set<string>()
  for (let i = 0; i < qualifying.length; i++) {
    const q = qualifying[i]!
    const prior = qualifying.filter(o => o.id !== q.id && (o.ended ?? o.at) <= q.at)
    const u = oldStepRanges(prior, tasks, q.project)
    const qt = tasksByQuest.get(q.id) ?? []
    const st = steps(q, qt, q.ended ?? q.at)
    for (const s of st) {
      const r = u[s.step]
      if (!r || s.ms === undefined) continue
      if (s.step === "live") oldLiveQuestIds.add(q.id)
      const actualMin = s.ms / 60_000
      const midMin = Math.max(0.5, (r.low + r.high) / 2)
      oldStepEvals[s.step].push({
        questN: q.n,
        at: q.at,
        kind: "posted",
        stage: s.step === "check" ? "build" : s.step,
        step: s.step,
        actualMin,
        actualStepMin: actualMin,
        lowMin: r.low,
        midMin,
        highMin: Math.max(r.high, midMin),
        atMostOnly: false,
        stepMidMin: midMin,
        stepHighMin: Math.max(r.high, midMin),
        way: "median",
      })
    }
  }

  // AFTER + all candidate ways + origin/main glance.ts baseline across all replay moments.
  const chosenEvals: MomentEval[] = []
  const glanceBeforeEvals: MomentEval[] = []
  const afterOnGlanceEvals: MomentEval[] = []
  const afterLiveOnOldEvals: MomentEval[] = []
  const gbModelCache = new Map<string, GbModel>()
  const byWayEvals = Object.fromEntries(WAY_IDS.map(w => [w, [] as MomentEval[]])) as Record<WayId, MomentEval[]>
  const byStageEvals = Object.fromEntries(STAGE_IDS.map(st => [st, [] as MomentEval[]])) as Record<EtaStage, MomentEval[]>
  const afterStepEvals: Record<StepId, MomentEval[]> = { plan: [], build: [], check: [], judge: [], live: [] }
  const perQuest: QuestReplayLine[] = []

  const REPLAY_KINDS = new Set(["posted", "planned", "done", "judge", "back", "passed"])

  for (let i = 0; i < qualifying.length; i++) {
    const q = qualifying[i]!
    const qt = tasksByQuest.get(q.id) ?? []
    const end = q.ended ?? q.at
    const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
    const seen = new Set<string>()
    const qChosen: MomentEval[] = []
    let lastPassedAt: number | undefined
    for (let k = evs.length - 1; k >= 0; k--) {
      if (evs[k]!.what === "passed") { lastPassedAt = evs[k]!.at; break }
    }

    for (let k = 0; k < evs.length; k++) {
      const e = evs[k]!
      if (!REPLAY_KINDS.has(e.what)) continue
      const mk = `${e.what}:${e.at}`
      if (seen.has(mk)) continue
      seen.add(mk)

      const prior = delivered.filter(o => o.id !== q.id && (o.ended ?? o.at) <= e.at)
      const fc = buildForecast(prior, tasks, q.project)
      if (!fc) continue

      const snap = asOf(q, qt, e.at)
      if (snap.quest.state === "delivered" || snap.quest.state === "stopped" || snap.quest.state === "stuck" || snap.quest.state === "paused") {
        continue
      }
      const actualMin = Math.max(0.1, workingMs(q, qt, e.at, end) / 60_000)

      // Compute actual remaining working time for the current step.
      const stepEndAt = (() => {
        if (e.what === "posted") return evs.find(x => x.at > e.at && x.what === "planned")?.at ?? end
        if (snap.stage === "plan") return evs.find(x => x.at > e.at && x.what === "planned")?.at ?? end
        if (snap.stage === "build" || snap.stage === "repair") {
          return evs.find(x => x.at > e.at && (x.what === "judge" || x.what === "passed" || x.what === "delivered"))?.at ?? end
        }
        if (snap.stage === "judge" || snap.stage === "short") {
          return evs.find(x => x.at > e.at && (x.what === "passed" || x.what === "back" || x.what === "delivered"))?.at ?? end
        }
        if (snap.stage === "live") {
          return evs.find(x => x.at > e.at && (x.what === "delivered" || x.what === "back" || x.what === "again" || x.what === "judge"))?.at ?? end
        }
        return end
      })()
      const actualStepMin = Math.max(0.1, workingMs(q, qt, e.at, Math.max(e.at, stepEndAt)) / 60_000)

      const chosenEst = estimateOwn(snap.quest, snap.tasks, fc, e.at, undefined, snap.lastBackCause)
      if (chosenEst.highMs <= 0) continue
      const cEv: MomentEval = {
        questN: q.n,
        at: e.at,
        kind: e.what as MomentEval["kind"],
        stage: chosenEst.stage,
        step: chosenEst.step,
        actualMin,
        actualStepMin,
        lowMin: chosenEst.lowMs / 60_000,
        midMin: chosenEst.middleMs / 60_000,
        highMin: chosenEst.highMs / 60_000,
        atMostOnly: chosenEst.atMostOnly,
        stepMidMin: chosenEst.stepMiddleMs / 60_000,
        stepHighMin: chosenEst.stepHighMs / 60_000,
        way: chosenEst.way,
      }
      chosenEvals.push(cEv)
      byStageEvals[chosenEst.stage].push(cEv)
      qChosen.push(cEv)

      // origin/main glance.ts baseline on the exact same moments where it shows a middle.
      const gbKey = `${q.project}:${prior.length}:${prior.at(-1)?.id ?? ""}`
      let gbM = gbModelCache.get(gbKey)
      if (!gbM) {
        gbM = glanceBeforeModel(prior, tasksByQuest, q.project)
        gbModelCache.set(gbKey, gbM)
      }
      const gbEst = glanceBeforeEstimate(snap.quest, snap.tasks, gbM, e.at)
      if (gbEst && gbEst.mid !== undefined) {
        const gbLow = Math.max(0.1, gbEst.low)
        const gbHigh = Math.max(gbLow, gbEst.high)
        const gbMid = Math.max(gbLow, Math.min(gbHigh, gbEst.mid))
        glanceBeforeEvals.push({
          ...cEv,
          lowMin: gbLow,
          midMin: gbMid,
          highMin: gbHigh,
          atMostOnly: false,
        })
        afterOnGlanceEvals.push({
          ...cEv,
          atMostOnly: false,
        })
      }

      // Step evaluation at start of each step (posted -> plan, planned -> build, judge -> judge, passed -> live).
      if (
        (e.what === "posted" && chosenEst.step === "plan")
        || (e.what === "planned" && chosenEst.step === "build")
        || (e.what === "judge" && chosenEst.step === "judge")
        || (e.what === "passed" && chosenEst.step === "live")
      ) {
        const sLow = Math.max(0.1, cEv.stepMidMin * (cEv.lowMin / Math.max(0.1, cEv.midMin)))
        const stepEv: MomentEval = {
          ...cEv,
          actualMin: actualStepMin,
          lowMin: sLow,
          midMin: cEv.stepMidMin,
          highMin: cEv.stepHighMin,
        }
        afterStepEvals[chosenEst.step].push(stepEv)
        if (e.what === "passed" && chosenEst.step === "live" && oldLiveQuestIds.has(q.id) && e.at === lastPassedAt) {
          afterLiveOnOldEvals.push(stepEv)
        }
      }

      for (let wi = 0; wi < WAY_IDS.length; wi++) {
        const wid = WAY_IDS[wi]!
        if (wid === "kept") {
          byWayEvals[wid].push(cEv)
          continue
        }
        const est = evaluateWay(wid, snap.quest, snap.tasks, prior, tasks, e.at, 2, {
          allowPrePlan: true,
          allowWaiting: true,
          minQuests: MIN_FORECAST_QUESTS,
          lastBackCause: snap.lastBackCause,
        })
        if (!est) continue
        const lowMin = Math.max(0.1, est.low)
        const highMin = Math.max(lowMin, est.high)
        const atMostOnly = est.mid === undefined
        const midMin = atMostOnly ? highMin : Math.max(lowMin, Math.min(highMin, est.mid!))
        byWayEvals[wid].push({
          questN: q.n,
          at: e.at,
          kind: e.what as MomentEval["kind"],
          stage: chosenEst.stage,
          step: chosenEst.step,
          actualMin,
          actualStepMin,
          lowMin,
          midMin,
          highMin,
          atMostOnly,
          stepMidMin: cEv.stepMidMin,
          stepHighMin: cEv.stepHighMin,
          way: wid,
        })
      }
    }

    if (qChosen.length) {
      const rep = qChosen.find(m => m.kind === "planned") ?? qChosen[0]!
      const momentsInside = qChosen.filter(m => m.actualMin >= m.lowMin && m.actualMin <= m.highMin).length
      perQuest.push({
        n: q.n,
        way: rep.way,
        toldLowMin: rep.lowMin,
        toldMidMin: rep.midMin,
        toldHighMin: rep.highMin,
        realMin: rep.actualMin,
        inside: rep.actualMin >= rep.lowMin && rep.actualMin <= rep.highMin,
        momentsInside,
        momentsTotal: qChosen.length,
      })
    }
  }

  const allWays = WAY_IDS.map(wid => summarizeMoments(WAY_LABELS[wid], byWayEvals[wid]))
  const glanceBefore = summarizeMoments("BEFORE: glance.ts before", glanceBeforeEvals)
  const afterOnGlanceBefore = summarizeMoments("AFTER on glance.ts moments", afterOnGlanceEvals)
  const beforeWhole = [
    summarizeMoments("BEFORE: All-quest median", byWayEvals.median),
    summarizeMoments("BEFORE: Like-sized quests", byWayEvals.size),
    glanceBefore,
  ]
  const afterWhole = summarizeMoments("AFTER: Unified model", chosenEvals)

  const byStage = {} as Record<EtaStage, EvalRow>
  for (const st of STAGE_IDS) {
    byStage[st] = summarizeMoments(STAGE_LABELS[st], byStageEvals[st])
  }

  const beforeSteps = {} as Record<StepId, EvalRow>
  const afterSteps = {} as Record<StepId, EvalRow>
  for (const st of STEP_IDS) {
    beforeSteps[st] = summarizeMoments(`BEFORE usual() ${STEP_LABELS[st]}`, oldStepEvals[st])
    afterSteps[st] = summarizeMoments(`AFTER unified ${STEP_LABELS[st]}`, afterStepEvals[st])
  }
  const afterLiveOnOldSteps = summarizeMoments("AFTER unified Live (same)", afterLiveOnOldEvals)

  const momentInsidePct = afterWhole.n ? (afterWhole.inside / afterWhole.n) * 100 : 0
  return {
    source,
    madeUp,
    totalQuests: quests.length,
    deliveredQuests: delivered.length,
    qualifyingQuests: qualifying.length,
    beforeWhole,
    afterWhole,
    glanceBefore,
    afterOnGlanceBefore,
    allWays,
    byStage,
    beforeSteps,
    afterSteps,
    afterLiveOnOldSteps,
    perQuest,
    aimReachedMoments: afterWhole.n > 0 && momentInsidePct >= 80,
    aimReachedQuests: afterWhole.questsN > 0 && afterWhole.questInsidePct >= 80,
  }
}

// --- Formatting tables ---

function fmtPct(num: number, den: number): string {
  if (!den) return "  -   "
  return `${((num / den) * 100).toFixed(0).padStart(3)}%`
}

function fmtRow(r: EvalRow): string {
  const insideStr = r.n ? `${String(r.inside).padStart(3)}/${String(r.n).padEnd(3)} (${fmtPct(r.inside, r.n)})` : "     -      "
  const qInStr = r.questsN ? `${r.questInsidePct.toFixed(0).padStart(3)}%` : "  -"
  const hiStr = r.n ? `${String(r.atMost).padStart(3)}/${String(r.n).padEnd(3)} (${fmtPct(r.atMost, r.n)})` : "     -      "
  const qHiStr = r.questsN ? `${r.questAtMostPct.toFixed(0).padStart(3)}%` : "  -"
  const facStr = r.midN ? `${r.medFactor.toFixed(2).padStart(5)}x` : "    - "
  const wideStr = r.midN ? `${r.medWide.toFixed(2).padStart(5)}x` : "    - "
  return `  ${r.way.padEnd(28)} | ${String(r.n).padStart(3)} | ${insideStr} | ${qInStr.padStart(5)} | ${hiStr} | ${qHiStr.padStart(5)} | ${facStr} | ${wideStr}`
}

export function formatReport(rep: FullReplayReport): string {
  const lines: string[] = []
  if (rep.madeUp) {
    lines.push("Made-up quests: this proves nothing about the real ones.")
    lines.push("Not proven on the real quests: no key here.")
  }
  lines.push(`Source: ${rep.source}`)
  lines.push(`Quests: ${rep.totalQuests} total, ${rep.deliveredQuests} delivered, ${rep.qualifyingQuests} starting with posted`)
  lines.push("")

  const header = "  Way                          |   N | Inside range   | Quest | At most kept   | Quest | Factor |  Wide"
  const rule = "  " + "-".repeat(header.length - 2)

  lines.push("Whole quest (BEFORE vs AFTER):")
  lines.push(header)
  lines.push(rule)
  for (const r of rep.beforeWhole) lines.push(fmtRow(r))
  lines.push(fmtRow(rep.afterWhole))
  if (rep.glanceBefore.n) {
    lines.push(
      `  Same ${rep.glanceBefore.n} moments where glance.ts before gives a middle: glance.ts before ${rep.glanceBefore.medFactor.toFixed(2)}x vs unified ${rep.afterOnGlanceBefore.medFactor.toFixed(2)}x.`,
    )
  }
  lines.push("")

  lines.push("By stage (AFTER unified model; Factor shown where middle is given):")
  lines.push(header)
  lines.push(rule)
  for (const st of STAGE_IDS) {
    const r = rep.byStage[st]
    if (!r.n) continue
    lines.push(fmtRow(r))
  }
  lines.push("")

  lines.push("By step (BEFORE usual() vs AFTER unified):")
  lines.push(header)
  lines.push(rule)
  for (const st of STEP_IDS) {
    const b = rep.beforeSteps[st]
    const a = rep.afterSteps[st]
    if (!b.n && !a.n) continue
    lines.push(fmtRow(b))
    lines.push(fmtRow(a))
  }
  if (rep.afterSteps.live.n) {
    const same = rep.afterLiveOnOldSteps
    const sameStr = same.n ? `, same ${same.n} steps as usual(): ${same.inside}/${same.n} (${fmtPct(same.inside, same.n).trim()})` : ""
    lines.push(
      `  Live step median width: ${rep.afterSteps.live.medWidthMin.toFixed(1)} min (${rep.afterSteps.live.medWide.toFixed(2)}x)${sameStr}.`,
    )
  }
  lines.push("")

  lines.push("All ways tried (whole quest):")
  lines.push(header)
  lines.push(rule)
  for (const r of rep.allWays) lines.push(fmtRow(r))
  lines.push("")

  if (rep.perQuest.length) {
    lines.push("Per quest (at planned / first estimable moment):")
    for (const q of rep.perQuest) {
      const mark = q.inside ? "in " : "OUT"
      const mPct = q.momentsTotal ? Math.round((q.momentsInside / q.momentsTotal) * 100) : 0
      lines.push(
        `  Q${String(q.n).padStart(3)} [${mark}] told ${Math.round(q.toldLowMin)}..${Math.round(q.toldMidMin)}..${Math.round(q.toldHighMin)} min, real ${q.realMin.toFixed(1)} min (${q.momentsInside}/${q.momentsTotal} moments ${mPct}%, way ${q.way})`,
      )
    }
    lines.push("")
  }

  const mPct = rep.afterWhole.n ? ((rep.afterWhole.inside / rep.afterWhole.n) * 100).toFixed(1) : "0.0"
  const qPct = rep.afterWhole.questInsidePct.toFixed(1)
  if (rep.aimReachedMoments && rep.aimReachedQuests) {
    lines.push(`Aim of 8 of 10 inside the range reached (moments: ${mPct}%, counting each quest once: ${qPct}%).`)
  } else {
    lines.push(`Aim of 8 of 10 inside the range was NOT reached (moments: ${mPct}%, counting each quest once: ${qPct}%).`)
  }

  return lines.join("\n")
}

// --- Live API & file loading ---

type LiveState = { projects: Project[]; quests: Quest[] }
type LiveQuestFull = Quest & { tasks?: Task[] }

async function loadFromLive(workspaceArg: string | undefined, url: string, key: string): Promise<{ quests: Quest[]; tasks: Task[]; source: string }> {
  const headers = { authorization: `Bearer ${key}` }
  const getJson = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(20_000) })
    if (!r.ok) throw new Error(`Ichor ${path} returned ${r.status}`)
    return (await r.json()) as T
  }
  const state = await getJson<LiveState>("/api/state")
  let proj: Project | undefined
  if (workspaceArg) {
    proj = state.projects.find(p => p.id === workspaceArg)
      ?? state.projects.find(p => !p.archived && p.name.toLowerCase() === workspaceArg.toLowerCase())
      ?? state.projects.find(p => p.name.toLowerCase() === workspaceArg.toLowerCase())
    if (!proj) throw new Error(`There is no workspace named ${workspaceArg}.`)
  } else {
    const counts = new Map<string, number>()
    for (const q of state.quests) {
      if (q.state === "delivered") counts.set(q.project, (counts.get(q.project) ?? 0) + 1)
    }
    proj = [...state.projects].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))[0]
  }
  if (!proj) return { quests: [], tasks: [], source: `live Ichor (${url})` }

  const pQuests = state.quests.filter(q => q.project === proj!.id)
  const quests: Quest[] = []
  const tasks: Task[] = []
  const batchSize = 8
  for (let i = 0; i < pQuests.length; i += batchSize) {
    const chunk = pQuests.slice(i, i + batchSize)
    const fulls = await Promise.all(chunk.map(q => getJson<LiveQuestFull>(`/api/quest/${q.id}`)))
    for (const fq of fulls) {
      const { tasks: ts, ...rest } = fq
      quests.push(rest as Quest)
      for (const t of ts ?? []) tasks.push(t)
    }
  }
  return { quests, tasks, source: `live Ichor (${proj.name}, ${url})` }
}

function loadFromFile(path: string): { quests: Quest[]; tasks: Task[]; source: string } {
  const st = statSync(path)
  if (st.isDirectory()) {
    const raw = loadRawQuests(path)
    return { ...raw, source: `file: ${path}` }
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { quests?: Quest[]; tasks?: Task[] }
  return {
    quests: parsed.quests ?? [],
    tasks: parsed.tasks ?? [],
    source: `file: ${path}`,
  }
}

async function main(argv: string[]) {
  let fileArg: string | undefined
  let saveArg: string | undefined
  let asJson = false
  let workspaceArg: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--file") {
      fileArg = argv[++i]
      if (!fileArg) { console.error("--file requires a path"); process.exit(2) }
    } else if (a === "--save") {
      saveArg = argv[++i]
      if (!saveArg) { console.error("--save requires a path"); process.exit(2) }
    } else if (a === "--json") {
      asJson = true
    } else if (!a.startsWith("-")) {
      workspaceArg = a
    } else {
      console.error(`Unknown option: ${a}`)
      process.exit(2)
    }
  }

  const root = dirname(import.meta.dir)
  const defaultHistoryFile = join(root, "deploy", "eta-history.json")
  const url = (process.env.ICHOR_URL ?? "https://ichor.mariogk.com").replace(/\/$/, "")
  const keyFile = process.env.HOME ? join(process.env.HOME, ".config", "ichor-app", "key") : ""
  const key = (process.env.ICHOR_KEY !== undefined
    ? process.env.ICHOR_KEY
    : (keyFile && existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "")
  ).trim()

  let loaded: { quests: Quest[]; tasks: Task[]; source: string; madeUp: boolean; kind: SanitizedHistory["capturedFrom"] }

  if (fileArg) {
    if (!existsSync(fileArg)) { console.error(`File not found: ${fileArg}`); process.exit(1) }
    loaded = { ...loadFromFile(fileArg), madeUp: false, kind: "file" }
  } else if (key) {
    const live = await loadFromLive(workspaceArg, url, key)
    loaded = { ...live, madeUp: false, kind: "live-ichor-api" }
  } else if (existsSync(defaultHistoryFile)) {
    const f = loadFromFile(defaultHistoryFile)
    loaded = { quests: f.quests, tasks: f.tasks, source: "deploy/eta-history.json (sanitized live history snapshot)", madeUp: false, kind: "file" }
  } else {
    loaded = {
      quests: madeUpQuests.filter(q => q.project === madeUpProject.id),
      tasks: madeUpTasks,
      source: "made-up quests (deploy/made-up.ts)",
      madeUp: true,
      kind: "made-up",
    }
  }

  if (saveArg) {
    const sanitized = sanitizeHistory(loaded.quests, loaded.tasks, loaded.kind)
    writeFileSync(saveArg, formatSanitizedJson(sanitized))
  }

  const report = replayHistory(loaded.quests, loaded.tasks, loaded.source, loaded.madeUp)
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatReport(report))
  }
}

if (import.meta.main) await main(process.argv.slice(2))
