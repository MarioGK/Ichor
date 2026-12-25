/**
 * Pure game-HUD projection: turns stored Ichor documents (Quest, Task, Leader, Server, Project)
 * into plain-language QuestGlance, GodGlance, LeaderGlance and ServerGlance objects.
 * No React, no fetch, no side effects. Memoized by document references so unchanged inputs
 * return the exact same object references.
 */
import { inferCause } from "../../history.ts"
import { levelOf } from "../../level.ts"
import { inferStuckCause, needsYou } from "../../status.ts"
import type {
  Happened,
  Leader,
  Project,
  Quest,
  QuestState,
  Run,
  Server,
  StuckCause,
  Task,
  WaitCause,
} from "../../types.ts"
import type {
  Doing,
  Eta,
  GodGlance,
  LeaderGlance,
  Line,
  Move,
  QuestGlance,
  ServerGlance,
  Stat,
  Tone,
} from "./types.ts"

const MAX_SENTENCE = 140
const ROUNDS_MAX = 6
const MIN_ETA_QUESTS = 4
const ETA_DECAY = 0.78
const LEGACY_WEIGHT = 0.35
const LEAST_GB = 4
const LEAST_DISK_GB = 8
const STALE_MS = 60_000
const TIME_BUCKET_MS = 60_000

// --- Public input & ETA model types ---

export type QuestGlanceCtx = {
  tasks: readonly Task[]
  project?: Project
  quests?: readonly Quest[]
  leaders?: readonly Leader[]
  servers?: readonly Server[]
  etaModel?: EtaModel
  now?: number
  guest?: boolean
}

export type GodGlanceCtx = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  leaders?: readonly Leader[]
  servers?: readonly Server[]
  now?: number
  guest?: boolean
}

export type LeaderGlanceCtx = {
  quests: readonly Quest[]
  tasks?: readonly Task[]
  now?: number
}

export type ServerGlanceCtx = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  projects?: readonly Project[]
  leaders?: readonly Leader[]
  now?: number
}

export type EtaSample = { v: number; w: number }

export type EtaModel = {
  count: number
  fullCount: number
  taskDurs: Float64Array
  repairDurs: Float64Array
  judgeRoundDurs: Float64Array
  fromJudgeDurs: Float64Array
  liveDurs: Float64Array
  medianWorkMin?: number
}

// --- Plain-language sanitization (precompiled regexes, fast-path skip) ---

const NEEDS_CLEAN = /[/`\\_]|\.[a-z]|[a-z0-9]\(|\blines?\s+\d|\b(?:branch|commit|merg|push|main\b|origin\b|conflict|worktree|thread|rebas|helper\s+check|git\b|undefined\b|nan\b)/i

const RE_BACKTICK_CMD = /`[^`]*[/.][^`]*`/g
const RE_BACKTICK = /`([^`]+)`/g
const RE_BRANCH_REF = /\b(?:(?:on|into|from|with|to|of)\s+)?(?:refs\/remotes\/)?(?:origin\/)?ichor\/[\w.-]+\b/gi
const RE_ORIGIN_MAIN = /\b(?:(?:on|into|from|with|to)\s+)?origin\/(?:main|master|[\w.-]+)\b/gi
const RE_URL_ROUTE_LIST = /\b(?:on|at|via)\s+(?:\/[a-z][\w-]*(?:\/[\w-]+)*(?:(?:,\s*and\s+|,\s*|\s+and\s+)\/[a-z][\w-]*(?:\/[\w-]+)*)*)/gi
const RE_URL_ROUTE = /(?:^|(?<=\s))\/[a-z][\w-]*(?:\/[\w-]+)*\/?/gi
const RE_PKG_SCOPED = /@[\w-]+\/[\w.-]+/g
const RE_FILE_PATH = /\b(?:(?:src|deploy|docs|god|design|vendor|test|tests|scripts|lib|app|web|public|assets)\/[\w./-]*\/?|[\w.-]+\.(?:tsx|ts|jsx|js|mjs|cjs|css|scss|html|md|json|yaml|yml|sh|py|rs|go|sql|toml|txt|svg|png|jpg|jpeg|webp))\b\/?/gi
const RE_DIR_ONLY = /\b(?:src|deploy|docs|god)\/\s*/gi
const RE_LINE_CITE = /\(\s*(?:from\s+)?lines?\s+\d+(?:\s*[-–]\s*\d+)?\s*\)/gi
const RE_LINE_BARE = /\b(?:from\s+)?lines?\s+\d+(?:\s*[-–]\s*\d+)?\b/gi
const RE_FUNC_CALL = /\b[a-z_][a-z0-9_]*\([^)]{0,24}\)/gi
const RE_CONST_IDENT = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g
const RE_SLASH_CODE = /\b(?:api|pierre)\/[\w.-]+\b/gi

const JARGON_MAP: readonly [RegExp, string][] = [
  [/\bweb\s+push\b/gi, "phone alerts"],
  [/\bpush\s+notifications?\b/gi, "phone alerts"],
  [/\bhelper\s+checks\b/gi, "quick checks"],
  [/\bhelper\s+check\b/gi, "quick check"],
  [/\bgit\s+merge-tree\b/gi, "an automatic check"],
  [/\bmerge\s+conflicts\b/gi, "overlapping changes"],
  [/\bmerge\s+conflict\b/gi, "an overlapping change"],
  [/\bearly\s+merging\b/gi, "early updates"],
  [/\bmerged\s+cleanly\b/gi, "joined cleanly"],
  [/\bmerges\b/gi, "joins"],
  [/\bmerged\b/gi, "joined"],
  [/\bmerging\b/gi, "joining"],
  [/\bmerge\b/gi, "join"],
  [/\bquest\s+branches\b/gi, "quest copies"],
  [/\bquest\s+branch\b/gi, "quest copy"],
  [/\bmain\s+branch\b/gi, "live code"],
  [/\bbranches\b/gi, "copies"],
  [/\bbranch\b/gi, "copy"],
  [/\bworktrees\b/gi, "work folders"],
  [/\bworktree\b/gi, "work folder"],
  [/\bcommits\b/gi, "saved changes"],
  [/\bcommitted\b/gi, "saved"],
  [/\bcommit\b/gi, "saved change"],
  [/\bthreads\b/gi, "sessions"],
  [/\bthread\b/gi, "session"],
  [/\bconflicts\b/gi, "clashes"],
  [/\bconflict\b/gi, "clash"],
  [/\bconflicting\b/gi, "clashing"],
  [/\brebasing\b/gi, "updating"],
  [/\brebased\b/gi, "updated"],
  [/\brebase\b/gi, "update"],
  [/(?:,\s*|\s+)and\s+pushed\b/gi, ""],
  [/\bpushed\b/gi, "sent"],
  [/\bpushing\b/gi, "sending"],
  [/\bpushes\b/gi, "sends"],
  [/\bpush\b/gi, "send"],
  [/\borigin\b/gi, "live copy"],
  [/\b(?:on|into|to|with)\s+main\b/gi, "to what is live"],
  [/\bmain\b/gi, "live"],
  [/\bin\s+git\b/gi, "in saved storage"],
  [/\bgit\s+folder\b/gi, "saved folder"],
  [/\bgit\s+clone\b/gi, "project copy"],
  [/\bgit\b/gi, "saved"],
  [/\bundefined\b/gi, "missing"],
  [/\bnan\b/gi, "unknown"],
]

const oneLine = (s: string): string => {
  if (!s) return ""
  // Fast path: already a single normalized line.
  if (!s.includes("\n") && !s.includes("\r") && !s.includes("\t") && !s.includes("  ")) return s.trim()
  return s.replace(/\s+/g, " ").trim()
}

function cleanPlain(raw?: string): string {
  const s0 = oneLine(raw ?? "")
  if (!s0) return ""
  if (!NEEDS_CLEAN.test(s0)) return s0

  let s = s0
  s = s.replace(RE_BACKTICK_CMD, "the command line")
  s = s.replace(RE_BACKTICK, "$1")
  s = s.replace(RE_BRANCH_REF, "")
  s = s.replace(RE_ORIGIN_MAIN, "what is live")
  s = s.replace(RE_URL_ROUTE_LIST, "on the server")
  s = s.replace(RE_URL_ROUTE, "")
  s = s.replace(RE_PKG_SCOPED, "the diff viewer")
  s = s.replace(RE_SLASH_CODE, "the viewer")
  s = s.replace(RE_LINE_CITE, "")
  s = s.replace(RE_LINE_BARE, "")
  s = s.replace(RE_FILE_PATH, "")
  s = s.replace(RE_DIR_ONLY, "")
  s = s.replace(RE_FUNC_CALL, "")
  s = s.replace(RE_CONST_IDENT, "the rule")

  for (const [re, rep] of JARGON_MAP) s = s.replace(re, rep)

  // Clean up punctuation artifacts left after removing paths or branch refs.
  s = s
    .replace(/\(\s*[,;:\s]*\)/g, "")
    .replace(/\(\s*,/g, "(")
    .replace(/,\s*\)/g, ")")
    .replace(/\b(?:in|on|of|from|via|at|for|to|into|with)\s+\/(?=\s|$)/gi, "")
    .replace(/\b(?:in|on|at|from)\s+(?=(?:is|are|was|were|has|have|gets?)\b)/gi, "")
    .replace(/\b(?:in|on|of|from|via|at|for|to|into|with)\s*([,.;:!?]|$)/gi, "$1")
    .replace(/\b(?:in|on|of|from|via|at)\s+(?:and|or)\s+/gi, "")
    .replace(/\b(?:and|or)\s*([,.;:!?]|$)/gi, "$1")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/([,;:]){2,}/g, "$1")
    .replace(/^[,;:\s—-]+/, "")
    .replace(/\s+/g, " ")
    .trim()

  // Capitalize first letter if stripping a leading file name left a lowercase start.
  if (s && /^[a-z]/.test(s)) s = s[0]!.toUpperCase() + s.slice(1)
  return s
}

function endPunct(s: string): string {
  let end = s.length
  while (end > 0) {
    const c = s.charCodeAt(end - 1)
    if (c === 32 || c === 44 || c === 59 || c === 58) end--
    else break
  }
  if (end === 0) return ""
  const t = end === s.length ? s : s.slice(0, end)
  const last = t.charCodeAt(t.length - 1)
  return (last === 46 || last === 33 || last === 63 || last === 12290 || last === 65281 || last === 65311) ? t : `${t}.`
}

/**
 * Turns arbitrary text into a complete sentence of at most `max` chars without cutting mid-sentence.
 * Returns empty string if no clean sentence fits when `strict` is true.
 */
function fitCompleteSentence(raw: string, max = MAX_SENTENCE, strict = false): string {
  const cleaned = cleanPlain(raw)
  if (!cleaned) return ""

  // Fast path: short single sentence with no internal sentence break.
  if (
    cleaned.length <= max
    && !cleaned.includes(". ")
    && !cleaned.includes("! ")
    && !cleaned.includes("? ")
    && !cleaned.includes("。")
  ) {
    return endPunct(cleaned)
  }

  // Extract first full sentence if present.
  const firstMatch = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(cleaned)
  const sent = firstMatch ? firstMatch[0]!.trim() : cleaned
  if (sent.length <= max) return endPunct(sent)

  // Try removing parenthetical asides first so the core sentence stays whole.
  const noParen = oneLine(sent.replace(/\s*\([^)]*\)/g, "")).replace(/\s+([,.;:!?])/g, "$1")
  if (noParen.length >= 16 && noParen.length <= max) return endPunct(noParen)

  // Try splitting at a natural independent clause boundary so it remains a full grammatical sentence.
  const base = noParen.length >= 16 ? noParen : sent
  const clauseBreaks = ["; ", ": ", ", and ", ", while ", ", with ", ", so ", " — ", " so "]
  let best = ""
  for (const sep of clauseBreaks) {
    let idx = base.indexOf(sep)
    while (idx !== -1) {
      const cand = base.slice(0, idx).trim()
      if (cand.length >= 20 && cand.length + 1 <= max && cand.length > best.length) {
        best = cand
      }
      idx = base.indexOf(sep, idx + sep.length)
    }
  }
  if (best) return endPunct(best)

  // Try last comma before limit if it leaves a solid phrase (>= 35 chars).
  const commaIdx = base.lastIndexOf(", ", max - 1)
  if (commaIdx >= 35) return endPunct(base.slice(0, commaIdx))

  if (strict) return ""

  // Last resort for non-strict labels (e.g. an overly long title with no clauses): clean word boundary.
  const cut = base.slice(0, max - 1)
  const sp = cut.lastIndexOf(" ")
  return endPunct((sp > 20 ? cut.slice(0, sp) : cut).trim())
}

/** Short label (no trailing period required) for inline slots like "A builder works on: <label>". */
function fitLabel(raw: string, max = MAX_SENTENCE): string {
  const s = cleanPlain(raw).replace(/[.]+$/, "").trim()
  if (!s) return ""
  if (s.length <= max) return s
  const noParen = oneLine(s.replace(/\s*\([^)]*\)/g, "")).replace(/\s+([,.;:!?])/g, "$1")
  if (noParen.length >= 12 && noParen.length <= max) return noParen.replace(/[.]+$/, "")
  for (const sep of ["; ", ": ", ", and ", ", ", " so "]) {
    const idx = noParen.indexOf(sep)
    if (idx >= 16 && idx <= max) return noParen.slice(0, idx).trim()
  }
  const cut = noParen.slice(0, max)
  const sp = cut.lastIndexOf(" ")
  return (sp > 12 ? cut.slice(0, sp) : cut).trim()
}

function shortModel(raw?: string, max = 32): string | undefined {
  const s = oneLine(raw ?? "")
  if (!s) return undefined
  const last = s.slice(s.lastIndexOf("/") + 1)
  const colon = last.lastIndexOf(":")
  const clean = colon > 0 ? `${last.slice(0, colon)} (${last.slice(colon + 1)})` : last
  return clean.length <= max ? clean : clean.slice(0, max - 1).trimEnd()
}

function joinWords(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ""
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const timesWord = (n: number) => n === 1 ? "once" : `${n} times`

function fmtMin(ms: number): string {
  const m = ms / 60_000
  if (m < 0.5) return "<1m"
  if (m < 60) return `${Math.round(m)}m`
  const h = Math.floor(m / 60)
  const rem = Math.round(m % 60)
  return rem ? `${h}h${rem}m` : `${h}h`
}

// --- Fast single-pass O(E + T) quest analysis ---

type Interval = [number, number]
type StepId = "plan" | "build" | "check" | "judge" | "live"
type RunWho = "leader" | "task" | "check" | "judge"
type FastRun = { who: RunWho; n?: number; server: string; model?: string; started: number; ended?: number }

type QuestAnalysis = {
  openWait: { open: boolean; cause?: WaitCause }
  lastEvent?: Happened
  judgeBacks: number
  mergeBacks: number
  taskFaults: number
  lostRuns: number
  againTotal: number
  doneAtByN: Map<number, number>
  runs: FastRun[]
  stepMs: Record<StepId, number | undefined>
  workMinutes: number
  workMinutesAtFirstJudge?: number
  partial: boolean
}

function mergeIntervals(raw: Interval[]): Interval[] {
  if (raw.length <= 1) return raw.length === 1 && raw[0]![1] > raw[0]![0] ? [raw[0]!] : []
  const valid = raw.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1])
  if (!valid.length) return []
  const out: Interval[] = [[valid[0]![0], valid[0]![1]]]
  for (let i = 1; i < valid.length; i++) {
    const [a, b] = valid[i]!
    const last = out[out.length - 1]!
    if (a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

function unionMs(merged: Interval[]): number {
  let sum = 0
  for (let i = 0; i < merged.length; i++) sum += merged[i]![1] - merged[i]![0]
  return sum
}

function subtractIntervals(a: Interval[], b: Interval[]): Interval[] {
  if (!a.length || !b.length) return a
  const out: Interval[] = []
  let j = 0
  for (let i = 0; i < a.length; i++) {
    const [start, end] = a[i]!
    let cur = start
    while (j < b.length && b[j]![1] <= cur) j++
    let k = j
    while (k < b.length && b[k]![0] < end) {
      const [bs, be] = b[k]!
      if (bs > cur) out.push([cur, bs])
      cur = Math.max(cur, be)
      if (cur >= end) break
      k++
    }
    if (cur < end) out.push([cur, end])
  }
  return out
}

const isWaitCause = (x: unknown): x is WaitCause =>
  x === "room" || x === "quest" || x === "owner" || x === "limit" || x === "git"
const asWho = (x: unknown): RunWho =>
  x === "leader" || x === "task" || x === "check" || x === "judge" ? x : "task"

function isSortedEvents(ev: readonly Happened[]): boolean {
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at < ev[i - 1]!.at) return false
  return true
}

/**
 * Single-pass O(E + T) quest timeline analyzer matching src/history.ts and src/status.ts semantics
 * without quadratic array slicing.
 */
function analyzeQuest(q: Quest, qTasks: readonly Task[], now: number): QuestAnalysis {
  const rawEv = q.events ?? []
  const events = isSortedEvents(rawEv) ? rawEv : [...rawEv].sort((a, b) => a.at - b.at)
  const end = Math.max(q.at, q.ended ?? now)
  const partial = !events.length || events[0]!.what !== "posted"

  // Open wait and last event in reverse scan.
  let openWait: { open: boolean; cause?: WaitCause } = { open: false }
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "waits") {
      openWait = { open: true, ...(isWaitCause(e.cause) && { cause: e.cause }) }
      break
    }
    if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck") break
  }
  const lastEvent = events.length ? events[events.length - 1] : undefined

  // Build runs, retry counts, done timestamps, and live step in one forward pass.
  const runs: FastRun[] = []
  const openRuns = events.length ? new Map<number, FastRun>() : undefined
  const doneAtByN = new Map<number, number>()
  const whoCode = (who: RunWho) => who === "leader" ? 1 : who === "task" ? 2 : who === "check" ? 3 : 4
  const keyOf = (who: RunWho, n?: number) => whoCode(who) * 100_000 + (n ?? 0)
  const closeRun = (k: number, at: number) => {
    const r = openRuns?.get(k)
    if (r && r.ended === undefined) { r.ended = at; openRuns!.delete(k) }
  }
  const closeAllRuns = (at: number) => {
    if (!openRuns || !openRuns.size) return
    for (const r of openRuns.values()) if (r.ended === undefined) r.ended = at
    openRuns.clear()
  }
  const startRun = (who: RunWho, server: string | undefined, model: string | undefined, started: number, n?: number) => {
    if (!server || !openRuns) return
    const k = keyOf(who, n)
    closeRun(k, started)
    const entry: FastRun = { who, ...(n !== undefined && { n }), server, ...(model && { model }), started }
    runs.push(entry)
    openRuns.set(k, entry)
  }

  let judgeBacks = 0
  let mergeBacks = 0
  let taskFaults = 0
  let lostRuns = 0
  let againTotal = 0
  let pushingOpen = false
  let lastPushAt: number | undefined
  let pushReverted = false

  // Also compute working time directly in one pass using next-meaningful-event lookahead.
  let workMs = 0
  let workMsAtFirstJudge: number | undefined
  let paused = false
  let asking = false
  let pushWait = false
  let stuck = false
  let leaderOn = false
  let judgeOn = false
  let liveOn = false
  let prepOn = false
  let waitCause: WaitCause | "other" | null = null
  const activeTasks = new Set<number>()

  const isWorking = () =>
    !(paused || asking || pushWait || stuck)
    && (activeTasks.size > 0 || judgeOn || leaderOn || (!waitCause && (liveOn || prepOn)))

  // Precompute next non-noise index for `planned` and `pushing` in O(E) backwards.
  const nextMeaningful = events.length ? new Int32Array(events.length) : undefined
  if (nextMeaningful) {
    let nextM = -1
    for (let i = events.length - 1; i >= 0; i--) {
      nextMeaningful[i] = nextM
      const w = events[i]!.what
      if (w !== "paused" && w !== "resumed" && w !== "waits" && w !== "on" && w !== "step") nextM = i
    }
  }

  const evStart = partial && events.length ? Math.max(q.at, Math.min(end, events[0]!.at)) : q.at
  let cursor = evStart

  // Collect document runs for fallback/legacy filling.
  const docRuns: { who: RunWho; n?: number; run: Run }[] = []
  if (q.leader) docRuns.push({ who: "leader", run: q.leader })
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.run) docRuns.push({ who: "task", n: t.n, run: t.run })
    if (t.check) docRuns.push({ who: "check", n: t.n, run: t.check })
  }
  if (q.short?.by && q.short.by.thread !== q.judge?.thread) docRuns.push({ who: "judge", run: q.short.by })
  if (q.judge) docRuns.push({ who: "judge", run: q.judge })

  if (partial && evStart > q.at) {
    // Working time from doc runs before first event (or all of a no-event legacy quest).
    const preIvs: Interval[] = []
    for (const d of docRuns) {
      const a = Math.max(q.at, Math.min(evStart, d.run.started))
      const b = Math.max(q.at, Math.min(evStart, d.run.ended ?? end))
      if (b > a) preIvs.push([a, b])
    }
    workMs += unionMs(mergeIntervals(preIvs))
    for (const d of docRuns) {
      if (d.run.started < evStart && (d.run.ended === undefined || d.run.ended > evStart)) {
        if (d.who === "leader") leaderOn = true
        else if (d.who === "judge") judgeOn = true
        else if (d.n !== undefined) activeTasks.add(d.n)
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
      case "step":
        prepOn = true; asking = false; pushWait = false; stuck = false
        break
      case "leader":
        startRun("leader", e.server, e.model, e.at)
        leaderOn = true; prepOn = false; asking = false; stuck = false; liveOn = false
        pushingOpen = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      case "planned": {
        closeRun(keyOf("leader"), e.at)
        if (openRuns && openRuns.size) {
          for (const [k, r] of openRuns) {
            if (r.who === "task" || r.who === "check") {
              if (r.ended === undefined) r.ended = e.at
              openRuns.delete(k)
            }
          }
        }
        leaderOn = false; prepOn = false; activeTasks.clear()
        const ni = nextMeaningful![i]!
        const after = ni >= 0 ? events[ni] : undefined
        if (after?.what === "go") asking = true
        else if (!after && (q.state === "asking" || (q.state === "paused" && q.before === "asking"))) asking = true
        pushingOpen = false
        break
      }
      case "go":
        asking = false; prepOn = false; pushingOpen = false
        break
      case "added":
        asking = false; pushWait = false; stuck = false; pushingOpen = false
        break
      case "begun":
        startRun("task", e.server, e.model, e.at, e.n)
        if (e.n !== undefined) activeTasks.add(e.n)
        prepOn = false; asking = false; stuck = false; liveOn = false; pushingOpen = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      case "check":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          activeTasks.add(e.n)
        }
        startRun("check", e.server, e.model, e.at, e.n)
        prepOn = false; pushingOpen = false
        break
      case "done":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
          activeTasks.delete(e.n)
          doneAtByN.set(e.n, e.at)
        }
        pushingOpen = false
        break
      case "again": {
        const c = inferCause(e)
        againTotal++
        if (c === "merge" && e.who === "judge") mergeBacks++
        else if (c !== "merge") taskFaults++
        prepOn = false; pushingOpen = false
        if (e.who === "judge") {
          judgeOn = false; liveOn = false; pushWait = false
          if (lastPushAt !== undefined) pushReverted = true
        } else if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
          activeTasks.delete(e.n)
        }
        break
      }
      case "lost": {
        const w = asWho(e.who)
        againTotal++
        lostRuns++
        prepOn = false
        closeRun(keyOf(w, w === "task" || w === "check" ? e.n : undefined), e.at)
        if (w === "leader") leaderOn = false
        else if (w === "judge") judgeOn = false
        else if (e.n !== undefined) activeTasks.delete(e.n)
        break
      }
      case "judge":
        if (workMsAtFirstJudge === undefined) workMsAtFirstJudge = workMs
        if (pushingOpen) { againTotal++; mergeBacks++; pushingOpen = false }
        if (lastPushAt !== undefined) pushReverted = true
        startRun("judge", e.server, e.model, e.at)
        judgeOn = true; prepOn = false; liveOn = false; pushWait = false; stuck = false
        break
      case "back": {
        const c = inferCause(e)
        againTotal++
        if (c === "merge") mergeBacks++
        else judgeBacks++
        closeRun(keyOf("judge"), e.at)
        judgeOn = false; prepOn = false; liveOn = false; pushWait = false; pushingOpen = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      }
      case "passed": {
        closeRun(keyOf("judge"), e.at)
        judgeOn = false; prepOn = false; pushingOpen = false
        const nxt = events[i + 1]
        pushWait = !(nxt && (nxt.what === "pushing" || nxt.what === "delivered" || nxt.what === "step") && nxt.at - e.at <= 1_000)
        break
      }
      case "pushing": {
        pushingOpen = true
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
      case "waits":
        waitCause = isWaitCause(e.cause) ? e.cause : "other"
        break
      case "on":
        waitCause = null
        break
      case "paused":
        paused = true
        break
      case "resumed":
        if (paused) paused = false
        else {
          stuck = false; asking = false; pushWait = false
          leaderOn = false; judgeOn = false; activeTasks.clear(); liveOn = false; prepOn = false; waitCause = null
        }
        break
      case "stuck":
        closeAllRuns(e.at)
        stuck = true; leaderOn = false; judgeOn = false; activeTasks.clear(); liveOn = false; prepOn = false; waitCause = null
        pushingOpen = false
        break
      case "delivered":
      case "stopped":
        closeAllRuns(e.at)
        paused = false; asking = false; pushWait = false; stuck = false
        leaderOn = false; judgeOn = false; activeTasks.clear(); liveOn = false; prepOn = false; waitCause = null
        pushingOpen = false
        break
    }
  }

  if (!events.length) {
    // Legacy quest with no events: working time is union of all doc run intervals + live tail.
    const ivs: Interval[] = []
    for (const d of docRuns) {
      const a = Math.max(q.at, Math.min(end, d.run.started))
      const b = Math.max(q.at, Math.min(end, d.run.ended ?? end))
      if (b > a) ivs.push([a, b])
    }
    if (q.pushed !== undefined && (q.state === "going" || q.state === "delivered") && end > q.pushed) {
      ivs.push([Math.max(q.at, q.pushed), end])
    }
    workMs = unionMs(mergeIntervals(ivs))
  } else if (end > cursor && isWorking()) {
    workMs += end - cursor
  }

  if (q.ended !== undefined) closeAllRuns(end)

  // Merge docRuns into `runs` using integer key index (avoids O(R^2) scan and string keys).
  if (docRuns.length) {
    if (!runs.length) {
      for (let i = 0; i < docRuns.length; i++) {
        const d = docRuns[i]!
        runs.push({
          who: d.who,
          ...(d.n !== undefined && { n: d.n }),
          server: d.run.server,
          ...(d.run.model && { model: d.run.model }),
          started: d.run.started,
          ...(d.run.ended !== undefined && { ended: d.run.ended }),
        })
      }
    } else {
      const byKey = new Map<number, FastRun[]>()
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i]!
        const k = keyOf(r.who, r.n)
        const arr = byKey.get(k)
        if (arr) arr.push(r)
        else byKey.set(k, [r])
      }
      for (let j = 0; j < docRuns.length; j++) {
        const d = docRuns[j]!
        const k = keyOf(d.who, d.n)
        const arr = byKey.get(k)
        let matched = false
        if (arr) {
          for (let i = 0; i < arr.length; i++) {
            const r = arr[i]!
            if (r.server === d.run.server && Math.abs(r.started - d.run.started) < 60_000) {
              if (!r.model && d.run.model) r.model = d.run.model
              if (r.ended === undefined && d.run.ended !== undefined) r.ended = d.run.ended
              matched = true
              break
            }
            if (r.started <= (d.run.ended ?? end) + 5_000 && (r.ended ?? end) >= d.run.started - 5_000) {
              matched = true
              break
            }
          }
        }
        if (!matched) {
          const entry: FastRun = {
            who: d.who,
            ...(d.n !== undefined && { n: d.n }),
            server: d.run.server,
            ...(d.run.model && { model: d.run.model }),
            started: d.run.started,
            ...(d.run.ended !== undefined && { ended: d.run.ended }),
          }
          runs.push(entry)
          if (arr) arr.push(entry)
          else byKey.set(k, [entry])
        }
      }
    }
  }

  // Compute step durations (plan, build, check, judge, live).
  let planMs: number | undefined
  let buildMs: number | undefined
  let checkMs: number | undefined
  let judgeMs: number | undefined
  if (runs.length) {
    const planIvs: Interval[] = []
    const taskIvs: Interval[] = []
    const checkIvs: Interval[] = []
    const judgeIvs: Interval[] = []
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]!
      const iv: Interval = [r.started, Math.max(r.started, r.ended ?? end)]
      if (r.who === "leader") planIvs.push(iv)
      else if (r.who === "task") taskIvs.push(iv)
      else if (r.who === "check") checkIvs.push(iv)
      else judgeIvs.push(iv)
    }
    if (planIvs.length) planMs = planIvs.length === 1 ? Math.max(0, planIvs[0]![1] - planIvs[0]![0]) : unionMs(mergeIntervals(planIvs))
    const mTasks = taskIvs.length ? mergeIntervals(taskIvs) : undefined
    if (mTasks?.length) buildMs = unionMs(mTasks)
    if (checkIvs.length) {
      const mChecks = mergeIntervals(checkIvs)
      const solo = mTasks?.length ? subtractIntervals(mChecks, mTasks) : mChecks
      if (solo.length) checkMs = unionMs(solo)
    }
    if (judgeIvs.length) judgeMs = judgeIvs.length === 1 ? Math.max(0, judgeIvs[0]![1] - judgeIvs[0]![0]) : unionMs(mergeIntervals(judgeIvs))
  }

  let liveMs: number | undefined
  if (lastPushAt !== undefined && !pushReverted) {
    if (q.state === "delivered") liveMs = Math.max(0, (q.ended ?? end) - lastPushAt)
    else if (q.state === "pushing" || q.state === "going" || q.state === "stuck") liveMs = Math.max(0, end - lastPushAt)
  } else if (q.pushed !== undefined && (q.state === "delivered" || q.state === "going")) {
    liveMs = Math.max(0, (q.state === "delivered" ? (q.ended ?? end) : end) - q.pushed)
  }

  const stepMs: Record<StepId, number | undefined> = {
    plan: planMs,
    build: buildMs,
    check: checkMs,
    judge: judgeMs,
    live: liveMs,
  }

  // Account for legacy quests without `back` events that still recorded `round > 1` or `q.merges`.
  const effJudgeBacks = Math.max(judgeBacks, q.found?.length ? Math.max(0, q.round - 1) : 0)
  const effMergeBacks = Math.max(mergeBacks, q.merges ?? 0)

  return {
    openWait,
    lastEvent,
    judgeBacks: effJudgeBacks,
    mergeBacks: effMergeBacks,
    taskFaults,
    lostRuns,
    againTotal,
    doneAtByN,
    runs,
    stepMs,
    workMinutes: workMs / 60_000,
    ...(workMsAtFirstJudge !== undefined && { workMinutesAtFirstJudge: workMsAtFirstJudge / 60_000 }),
    partial,
  }
}

// --- ETA model (workspace history, working time only, recency weighted) ---

function weightedQuantileSorted(s: readonly EtaSample[], total: number, p: number): number {
  if (!s.length || total <= 0) return 0
  if (s.length === 1) return s[0]!.v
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
      return s[i - 1]!.v + (s[i]!.v - s[i - 1]!.v) * Math.max(0, Math.min(1, frac))
    }
  }
  return s[s.length - 1]!.v
}

function weightedQuantile(items: readonly EtaSample[], p: number): number {
  if (!items.length) return 0
  if (items.length === 1) return items[0]!.v
  const s = [...items].sort((a, b) => a.v - b.v)
  let total = 0
  for (let i = 0; i < s.length; i++) total += s[i]!.w
  return weightedQuantileSorted(s, total, p)
}

/** Converts weighted samples into a sorted equal-weight Float64Array preserving recency weights. */
function toQuantileTable(items: readonly EtaSample[], pts = 12): Float64Array {
  if (!items.length) return new Float64Array(0)
  const s = [...items].sort((a, b) => a.v - b.v)
  let total = 0
  for (let i = 0; i < s.length; i++) total += s[i]!.w
  const out = new Float64Array(pts)
  for (let i = 0; i < pts; i++) {
    out[i] = weightedQuantileSorted(s, total, (i + 0.5) / pts)
  }
  return out
}

function tableQuantile(t: Float64Array, p: number): number {
  const n = t.length
  if (!n) return 0
  if (n === 1) return t[0]!
  const pos = Math.max(0, Math.min(n - 1, p * n - 0.5))
  const lo = Math.floor(pos)
  const hi = Math.min(n - 1, Math.ceil(pos))
  return lo === hi ? t[lo]! : t[lo]! + (t[hi]! - t[lo]!) * (pos - lo)
}

/** O(M log R) exact quantile of (a[i] * scale + b[j] + offset) with zero heap allocations. */
function convolveQuantile(a: Float64Array, scale: number, b: Float64Array, offset: number, p: number): number {
  const na = a.length
  const nb = b.length
  if (!na || !nb) return 0
  const target = p * na * nb
  let lo = a[0]! * scale + b[0]! + offset
  let hi = a[na - 1]! * scale + b[nb - 1]! + offset
  for (let step = 0; step < 12; step++) {
    const mid = (lo + hi) * 0.5
    let count = 0
    let j = nb - 1
    for (let i = 0; i < na; i++) {
      const lim = mid - a[i]! * scale - offset
      while (j >= 0 && b[j]! > lim) j--
      count += j + 1
    }
    if (count < target) lo = mid
    else hi = mid
  }
  return (lo + hi) * 0.5
}

function beginsWithPosted(q: Quest): boolean {
  const ev = q.events
  if (!ev?.length) return false
  let minAt = ev[0]!.at, what = ev[0]!.what
  for (let i = 1; i < ev.length; i++) {
    if (ev[i]!.at < minAt) { minAt = ev[i]!.at; what = ev[i]!.what }
  }
  return what === "posted"
}

const EMPTY_TABLE = new Float64Array(0)
const DEFAULT_LIVE_TABLE = new Float64Array([0.3])

/** Builds a workspace ETA model from delivered quests. Working time only; newer quests count more. */
export function etaModel(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
  preGrouped?: Map<string, Task[]>,
): EtaModel {
  const delivered = quests
    .filter(q => (!project || q.project === project) && q.state === "delivered")
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at))
  const n = delivered.length
  if (!n) {
    return {
      count: 0, fullCount: 0,
      taskDurs: EMPTY_TABLE, repairDurs: EMPTY_TABLE,
      judgeRoundDurs: EMPTY_TABLE, fromJudgeDurs: EMPTY_TABLE, liveDurs: EMPTY_TABLE,
    }
  }

  let byQuest: Map<string, Task[]>
  if (preGrouped) {
    byQuest = preGrouped
  } else {
    byQuest = new Map<string, Task[]>()
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      const arr = byQuest.get(t.quest)
      if (arr) arr.push(t)
      else byQuest.set(t.quest, [t])
    }
  }

  let fullCount = 0
  const taskDurs: EtaSample[] = []
  const repairDurs: EtaSample[] = []
  const judgeRoundDurs: EtaSample[] = []
  const fromJudgeDurs: EtaSample[] = []
  const liveDurs: EtaSample[] = []
  const workTotals: EtaSample[] = []

  for (let i = 0; i < n; i++) {
    const q = delivered[i]!
    const qt = byQuest.get(q.id) ?? []
    const end = q.ended ?? q.at
    const full = beginsWithPosted(q)
    if (full) fullCount++
    const an = getAnalysis(q, qt, end)
    const w = (ETA_DECAY ** (n - 1 - i)) * (full ? 1 : LEGACY_WEIGHT)
    if (an.workMinutes > 0.1) workTotals.push({ v: an.workMinutes, w })

    // Per-task working duration (union of task + check runs per task number).
    const byN = new Map<number, Interval[]>()
    for (let j = 0; j < an.runs.length; j++) {
      const r = an.runs[j]!
      if ((r.who === "task" || r.who === "check") && r.n !== undefined && r.ended !== undefined) {
        const ivs = byN.get(r.n)
        if (ivs) ivs.push([r.started, r.ended])
        else byN.set(r.n, [[r.started, r.ended]])
      }
    }
    const roleByN = new Map<number, Task["role"]>()
    for (let j = 0; j < qt.length; j++) roleByN.set(qt[j]!.n, qt[j]!.role)

    const qTaskMins: number[] = []
    const qRepMins: number[] = []
    for (const [tn, ivs] of byN) {
      const min = unionMs(mergeIntervals(ivs)) / 60_000
      if (min > 0.1) {
        if (roleByN.get(tn) === "repair") qRepMins.push(min)
        else qTaskMins.push(min)
      }
    }
    for (let j = 0; j < qTaskMins.length; j++) taskDurs.push({ v: qTaskMins[j]!, w: w / qTaskMins.length })
    for (let j = 0; j < qRepMins.length; j++) repairDurs.push({ v: qRepMins[j]!, w: w / qRepMins.length })

    // Judge round durations.
    const jRuns: number[] = []
    for (let j = 0; j < an.runs.length; j++) {
      const r = an.runs[j]!
      if (r.who === "judge" && r.ended !== undefined) {
        const min = (r.ended - r.started) / 60_000
        if (min > 0.1) jRuns.push(min)
      }
    }
    for (let j = 0; j < jRuns.length; j++) judgeRoundDurs.push({ v: jRuns[j]!, w: w / jRuns.length })

    // Working time from first Judge event until delivered (captures real repair-round probability).
    if (an.workMinutesAtFirstJudge !== undefined) {
      fromJudgeDurs.push({ v: Math.max(0.2, an.workMinutes - an.workMinutesAtFirstJudge), w })
    } else if (jRuns.length) {
      let sum = 0
      for (let j = 0; j < jRuns.length; j++) sum += jRuns[j]!
      fromJudgeDurs.push({ v: sum + (an.stepMs.live ?? 0) / 60_000, w })
    }

    if (an.stepMs.live !== undefined) liveDurs.push({ v: an.stepMs.live / 60_000, w })
  }

  return {
    count: n,
    fullCount,
    taskDurs: taskDurs.length >= 3 ? toQuantileTable(taskDurs, 12) : EMPTY_TABLE,
    repairDurs: repairDurs.length >= 3 ? toQuantileTable(repairDurs, 12) : EMPTY_TABLE,
    judgeRoundDurs: judgeRoundDurs.length >= 3 ? toQuantileTable(judgeRoundDurs, 12) : EMPTY_TABLE,
    fromJudgeDurs: fromJudgeDurs.length >= 3 ? toQuantileTable(fromJudgeDurs, 12) : EMPTY_TABLE,
    liveDurs: liveDurs.length >= 3 ? toQuantileTable(liveDurs, 12) : EMPTY_TABLE,
    ...(workTotals.length > 0 && { medianWorkMin: weightedQuantile(workTotals, 0.5) }),
  }
}

/**
 * Estimates remaining working minutes until live from workspace history and remaining work.
 * Returns undefined whenever it would be a guess (too little history, before plan, waiting, or stuck).
 */
export function estimateEta(
  q: Quest,
  qTasks: readonly Task[],
  model: EtaModel,
  now: number,
  slots = 2,
): Eta | undefined {
  if (model.fullCount < MIN_ETA_QUESTS) return undefined
  if (
    q.state === "delivered" || q.state === "stopped" || q.state === "stuck"
    || q.state === "paused" || q.state === "asking" || q.state === "push?"
    || q.state === "posted" || q.state === "planning"
  ) return undefined
  if (q.wants) return undefined
  if (q.state === "working" && !q.anyway && q.behind?.length) return undefined

  const an = getAnalysis(q, qTasks, now)
  if (an.openWait.open) return undefined

  // Order-statistic prediction quantile adjustment: widens gently for small N, converges to [P10, P90].
  const loP = Math.max(0.05, 0.10 * (model.fullCount / (model.fullCount + 2)))
  const hiP = 1 - loP
  const liveTable = model.liveDurs.length ? model.liveDurs : DEFAULT_LIVE_TABLE
  const why = `Working time from ${model.count} delivered quests, newer count more.`

  if (q.state === "pushing" || q.state === "going") {
    const elapsed = q.pushed ? Math.max(0, (now - q.pushed) / 60_000) : 0
    const low = Math.max(0, Math.floor(tableQuantile(liveTable, loP) - elapsed))
    const high = Math.max(low + 1, Math.ceil(tableQuantile(liveTable, hiP) - elapsed))
    return { low, high, at: now + Math.round(((low + high) / 2) * 60_000), why }
  }

  if (!model.judgeRoundDurs.length || !model.fromJudgeDurs.length) return undefined

  if (q.state === "judging") {
    const elapsed = q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / 60_000) : 0
    if (q.short) {
      const low = Math.max(0, Math.floor(0.5 - elapsed))
      const hiBase = Math.max(4, tableQuantile(model.judgeRoundDurs, 0.5) * 0.6) + tableQuantile(liveTable, hiP)
      const high = Math.max(low + 1, Math.ceil(hiBase - elapsed))
      return { low, high, at: now + Math.round(((low + high) / 2) * 60_000), why }
    }
    const loBase = tableQuantile(model.judgeRoundDurs, loP) + tableQuantile(liveTable, loP)
    const hiBase = tableQuantile(model.fromJudgeDurs, hiP)
    const low = Math.max(0, Math.floor(loBase - elapsed))
    const high = Math.max(low + 1, Math.ceil(hiBase - elapsed))
    return { low, high, at: now + Math.round(((low + high) / 2) * 60_000), why }
  }

  // q.state === "working"
  if (!qTasks.length) return undefined
  const open = qTasks.filter(t => t.state !== "done")
  if (!open.length) {
    const low = Math.max(0, Math.floor(tableQuantile(model.judgeRoundDurs, loP) + tableQuantile(liveTable, loP)))
    const high = Math.max(low + 1, Math.ceil(tableQuantile(model.fromJudgeDurs, hiP)))
    return { low, high, at: now + Math.round(((low + high) / 2) * 60_000), why }
  }
  if (!model.taskDurs.length) return undefined

  const allRepair = open.every(t => t.role === "repair")
  const unitTable = allRepair && model.repairDurs.length ? model.repairDurs : model.taskDurs
  const unitMed = Math.max(5, tableQuantile(unitTable, 0.5))

  const openByN = new Map<number, Task>()
  for (let i = 0; i < open.length; i++) openByN.set(open[i]!.n, open[i]!)

  const unitOf = (t: Task): number => {
    if (t.state === "running" && t.check && !t.check.ended) return 0.2
    if (t.state === "running" && t.run && !t.run.ended) {
      const el = Math.max(0, (now - t.run.started) / 60_000)
      return Math.max(0.2, 1 - Math.min(0.8, el / unitMed))
    }
    return t.role === "scout" ? 0.6 : 1
  }

  const depthMemo = new Map<number, number>()
  const visiting = new Set<number>()
  const depthOf = (t: Task): number => {
    const cached = depthMemo.get(t.n)
    if (cached !== undefined) return cached
    if (visiting.has(t.n)) return unitOf(t)
    visiting.add(t.n)
    let predMax = 0
    for (let i = 0; i < t.after.length; i++) {
      const p = openByN.get(t.after[i]!)
      if (p) {
        const d = depthOf(p)
        if (d > predMax) predMax = d
      }
    }
    visiting.delete(t.n)
    const d = unitOf(t) + predMax
    depthMemo.set(t.n, d)
    return d
  }

  let critWaves = 0
  let totalUnits = 0
  for (let i = 0; i < open.length; i++) {
    const t = open[i]!
    const d = depthOf(t)
    if (d > critWaves) critWaves = d
    totalUnits += unitOf(t)
  }
  // Brent's theorem: parallel wall-clock waves >= max(critical path, total work / server slots).
  const effWaves = Math.max(critWaves, totalUnits / Math.max(1, slots))
  const liveMed = tableQuantile(liveTable, 0.5)

  const low = Math.max(0, Math.floor(convolveQuantile(unitTable, effWaves, model.judgeRoundDurs, liveMed, loP)))
  const high = Math.max(low + 1, Math.ceil(convolveQuantile(unitTable, effWaves, model.fromJudgeDurs, 0, hiP)))
  return { low, high, at: now + Math.round(((low + high) / 2) * 60_000), why }
}

// --- Quest text builders ---

const isJoinTask = (t: Task, q: Quest): boolean => {
  if (/bring it together|what others changed|\bjoin\b/i.test(t.title)) return true
  if (t.role !== "repair") return false
  const evs = q.events ?? []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!
    if (e.what === "back") return inferCause(e) === "merge"
    if (e.what === "planned" || e.what === "posted") break
  }
  return false
}

function cleanGoalText(goal?: string): string {
  const s = oneLine(goal ?? "")
  if (!s) return ""
  const stripped = s.replace(/^The owner's words:\s*/i, "").replace(/^"([^"]+)"\.?$/, "$1")
  return stripped
}

function pickGets(q: Quest): string {
  const goal = cleanGoalText(q.goal)
  const title = oneLine(q.title)
  const firstGoal = goal ? fitCompleteSentence(goal, MAX_SENTENCE, true) : ""
  // Skip trivial meta-goals like "One small quest." when the title is more descriptive.
  const goalTooShort = firstGoal.length < 25 && title.length > firstGoal.length
  const candidates = goalTooShort
    ? [q.built, q.plan?.summary, title, goal]
    : [q.built, q.plan?.summary, goal, title]
  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i]
    if (!raw?.trim()) continue
    const fit = fitCompleteSentence(raw, MAX_SENTENCE, true)
    if (fit) return fit
  }
  return fitCompleteSentence(title, MAX_SENTENCE, false)
    || fitCompleteSentence(goal, MAX_SENTENCE, false)
    || `Quest ${q.n}.`
}

function behindWhySentence(nums: readonly number[] | undefined, titleByN?: Map<number, string>): string {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  if (!unique.length) return "Waiting for another quest to finish first."
  if (unique.length === 1) {
    const n = unique[0]!
    const prefix = `Waiting for Quest ${n}`
    const suffix = " to finish first."
    const rawTitle = titleByN?.get(n)
    if (rawTitle) {
      const room = MAX_SENTENCE - prefix.length - suffix.length - 3
      const cleanT = room >= 12 ? fitLabel(rawTitle, room) : ""
      if (cleanT) return `${prefix} (${cleanT})${suffix}`
    }
    return `${prefix}${suffix}`
  }
  const list = joinWords(unique.slice(0, 3).map(n => `Quest ${n}`))
  const more = unique.length > 3 ? ` and ${unique.length - 3} more` : ""
  return `Waiting for ${list}${more} to finish first.`
}

const STUCK_WHY: Record<StuckCause, string> = {
  plans: "Two plans failed, so the quest stopped.",
  rounds: "The Judge found problems in every round, so the quest stopped.",
  merge: "Other work kept changing the same places before this could finish.",
  send: "The finished work could not be added to the project.",
  live: "The work was added, but the live site did not update within 30 minutes.",
  answer: "An agent stopped giving usable answers, so the quest halted.",
  error: "Something went wrong and the quest could not continue.",
}

const WAIT_WHY: Record<WaitCause, string> = {
  room: "All servers are busy right now.",
  limit: "The model reached its limit and is cooling down.",
  git: "Waiting for the project storage to be free.",
  quest: "Waiting for another quest to finish first.",
  owner: "Waiting for your decision.",
}

function buildWhy(
  q: Quest,
  an: QuestAnalysis,
  opts: { guest?: boolean; archived?: boolean; titleByN?: Map<number, string> },
): string | undefined {
  if (opts.guest || opts.archived) return undefined
  if (q.wants && q.state !== "delivered" && q.state !== "stopped") {
    return "The current model reached its limit, so a choice is needed."
  }
  if (q.state === "stuck") return STUCK_WHY[inferStuckCause(q)]
  if (q.state === "working" && !q.anyway && q.behind?.length) {
    return behindWhySentence(q.behind, opts.titleByN)
  }
  if (an.openWait.open && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused") {
    if (an.openWait.cause === "quest" && q.behind?.length) return behindWhySentence(q.behind, opts.titleByN)
    return an.openWait.cause ? WAIT_WHY[an.openWait.cause] : "Waiting before the next step starts."
  }
  if (q.state === "paused") return "Paused by you until you resume it."

  // Explain long times from real rounds, joins, replans, retries, or lost runs.
  const clauses: string[] = []
  if (an.judgeBacks > 0) clauses.push(`The Judge found something ${timesWord(an.judgeBacks)}`)
  if (an.mergeBacks > 0) {
    clauses.push(clauses.length ? `other work went live first ${timesWord(an.mergeBacks)}` : `Other work went live first ${timesWord(an.mergeBacks)}`)
  }
  if (q.replanned && clauses.length < 2) {
    clauses.push(clauses.length ? "the team switched to a second plan" : "The first plan failed, so a second plan took over")
  }
  if (clauses.length) {
    const joined = clauses.length === 2 ? `${clauses[0]}, and ${clauses[1]}.` : `${clauses[0]}.`
    if (joined.length <= MAX_SENTENCE) return joined
  }
  if (an.lostRuns >= 2) return `A server or model limit interrupted work ${timesWord(an.lostRuns)}.`
  if (an.taskFaults >= 2) return `Checks sent a part back ${timesWord(an.taskFaults)}.`
  if (q.state === "going") return "The work is added and waiting for the live site to update."
  return undefined
}

function buildStateLabel(
  q: Quest,
  qTasks: readonly Task[],
  an: QuestAnalysis,
  opts: { live?: boolean; archived?: boolean; guest?: boolean },
): { state: string; tone: Tone } {
  if (opts.archived) {
    if (q.state === "delivered") return { state: opts.live ? "Live" : "Delivered", tone: "done" }
    if (q.state === "stopped") return { state: "Stopped", tone: "calm" }
    return { state: "Archived", tone: "calm" }
  }
  if (!opts.guest && q.wants && q.state !== "delivered" && q.state !== "stopped") {
    return { state: "Choose model", tone: "you" }
  }
  switch (q.state) {
    case "posted":
      return { state: !opts.guest && an.openWait.open ? "Waiting" : "Queued", tone: "wait" }
    case "planning":
      return !opts.guest && an.openWait.open
        ? { state: "Waiting", tone: "wait" }
        : { state: "Planning", tone: "run" }
    case "asking":
      return { state: "Plan ready", tone: "you" }
    case "working": {
      if (!opts.guest && !q.anyway && q.behind?.length) return { state: "Waiting", tone: "wait" }
      const running = qTasks.filter(t => t.state === "running")
      if (!running.length && !opts.guest && an.openWait.open) return { state: "Waiting", tone: "wait" }
      if (!opts.guest && running.length > 0) {
        const allCheck = running.every(t => t.check && !t.check.ended)
        const allRepair = running.every(t => t.role === "repair")
        if (allRepair) {
          const joining = running.some(t => isJoinTask(t, q))
          return { state: joining ? "Joining" : "Repairing", tone: "run" }
        }
        if (allCheck) return { state: "Checking", tone: "run" }
      }
      return { state: "Being built", tone: "run" }
    }
    case "judging":
      if (!opts.guest && an.openWait.open) return { state: "Waiting", tone: "wait" }
      if (!opts.guest && q.short) return { state: "Quick check", tone: "run" }
      return { state: q.round > 1 ? `Judge, round ${q.round}` : "Judging", tone: "run" }
    case "push?":
      return { state: opts.live ? "Ready for live" : "Ready to ship", tone: "you" }
    case "pushing":
      if (!opts.guest && an.openWait.open) return { state: "Waiting", tone: "wait" }
      return { state: opts.live ? "Going live" : "Finishing", tone: "run" }
    case "going":
      return { state: "Going live", tone: "run" }
    case "delivered":
      return { state: opts.live ? "Live" : "Delivered", tone: "done" }
    case "stopped":
      return { state: "Stopped", tone: "calm" }
    case "stuck":
      return { state: "Stuck", tone: "bad" }
    case "paused":
      return { state: "Paused", tone: "wait" }
  }
}

function buildDoing(
  q: Quest,
  qTasks: readonly Task[],
  an: QuestAnalysis,
  leader: Leader | undefined,
  opts: { live?: boolean; archived?: boolean; guest?: boolean },
): Doing[] {
  if (opts.archived) return []
  if (q.state === "delivered" || q.state === "stopped" || q.state === "stuck" || q.state === "asking" || q.state === "push?") {
    return []
  }

  const out: Doing[] = []
  const meta = (r?: Run) => opts.guest || !r ? {} : { ...(shortModel(r.model) && { model: shortModel(r.model) }), server: r.server }
  const leaderName = leader?.name || "The Leader"

  if (q.state === "planning") {
    if (q.leader && !q.leader.ended) {
      out.push({
        key: `leader-${q.leader.thread || q.id}`,
        who: leaderName,
        ...(leader && { sigil: leader.avatar }),
        kind: "leader",
        does: q.replanned ? `${leaderName} writes a second plan` : `${leaderName} writes the plan`,
        since: q.leader.started,
        ...meta(q.leader),
      })
    } else if (!an.openWait.open) {
      out.push({
        key: `prep-plan-${q.id}`,
        who: "Ichor",
        kind: "ichor",
        does: "Preparing the workspace for planning",
        since: an.lastEvent?.at ?? q.at,
      })
    }
    return out
  }

  if (q.state === "working" || q.state === "paused") {
    for (let i = 0; i < qTasks.length; i++) {
      const t = qTasks[i]!
      if (t.state !== "running") continue
      if (t.check && !t.check.ended) {
        const does = isJoinTask(t, q)
          ? "A checker verifies the joined work"
          : `A checker verifies: ${fitLabel(t.title, MAX_SENTENCE - 20) || `Part ${t.n}`}`
        out.push({
          key: `check-${t.id}`,
          who: "Checker",
          kind: "checker",
          does,
          since: t.check.started,
          ...meta(t.check),
        })
      } else if (t.run && !t.run.ended) {
        let who = "Builder"
        let does: string
        if (t.role === "repair") {
          if (isJoinTask(t, q)) {
            does = leader
              ? `${leaderName} joins it with what went live meanwhile`
              : "A builder joins it with what went live meanwhile"
            if (leader) who = leaderName
          } else {
            const plainFix = t.plain ? fitLabel(t.plain, MAX_SENTENCE - 19) : ""
            does = plainFix
              ? `A builder repairs: ${plainFix}`
              : "A builder repairs what the Judge found"
          }
        } else if (t.role === "scout") {
          who = "Scout"
          does = `A scout checks: ${fitLabel(t.title, MAX_SENTENCE - 16) || `Part ${t.n}`}`
        } else if (t.role === "tester") {
          who = "Tester"
          does = `A tester verifies: ${fitLabel(t.title, MAX_SENTENCE - 19) || `Part ${t.n}`}`
        } else {
          does = `A builder works on: ${fitLabel(t.title, MAX_SENTENCE - 20) || `Part ${t.n}`}`
        }
        out.push({
          key: `task-${t.id}`,
          who,
          ...(who === leaderName && leader && { sigil: leader.avatar }),
          kind: who === leaderName && leader ? "leader" : "builder",
          does,
          since: t.run.started,
          ...meta(t.run),
        })
      } else if (q.state === "working") {
        out.push({
          key: `ichor-${t.id}`,
          who: "Ichor",
          kind: "ichor",
          does: t.checked
            ? `Joining finished part: ${fitLabel(t.title, MAX_SENTENCE - 23) || `Part ${t.n}`}`
            : `Preparing verification for: ${fitLabel(t.title, MAX_SENTENCE - 28) || `Part ${t.n}`}`,
          since: t.run?.ended ?? an.lastEvent?.at ?? q.at,
        })
      }
    }

    if (!out.length && q.state === "working" && !an.openWait.open && !(!q.anyway && q.behind?.length)) {
      if (an.lastEvent?.what === "step" && an.lastEvent.step === "join") {
        out.push({
          key: `join-${q.id}`,
          who: leader ? leaderName : "Ichor",
          ...(leader && { sigil: leader.avatar }),
          kind: leader ? "leader" : "ichor",
          does: `${leader ? leaderName : "Ichor"} joins it with what went live meanwhile`,
          since: an.lastEvent.at,
        })
      } else if (qTasks.length > 0 && qTasks.every(t => t.state === "done")) {
        out.push({
          key: `prep-judge-${q.id}`,
          who: "Ichor",
          kind: "ichor",
          does: "Preparing the finished work for the Judge",
          since: an.lastEvent?.at ?? q.at,
        })
      }
    }
    return out
  }

  if (q.state === "judging") {
    if (q.judge && !q.judge.ended) {
      if (!opts.guest && q.short) {
        out.push({
          key: `short-${q.judge.thread || q.id}`,
          who: "Checker",
          kind: "checker",
          does: "A checker runs a quick check after other work went live",
          since: q.judge.started,
          ...meta(q.judge),
        })
      } else {
        out.push({
          key: `judge-${q.judge.thread || q.id}`,
          who: "Judge",
          kind: "judge",
          does: q.round > 1 ? `The Judge tries everything, round ${q.round}` : "The Judge tries everything",
          since: q.judge.started,
          ...meta(q.judge),
        })
      }
    } else if (!an.openWait.open) {
      const joining = an.lastEvent?.what === "step" && an.lastEvent.step === "join"
      out.push({
        key: `prep-judge-${q.id}`,
        who: joining && leader ? leaderName : "Ichor",
        ...(joining && leader && { sigil: leader.avatar }),
        kind: joining && leader ? "leader" : "ichor",
        does: joining
          ? `${leader ? leaderName : "Ichor"} joins it with what went live meanwhile`
          : "Preparing the Judge",
        since: an.lastEvent?.at ?? q.at,
      })
    }
    return out
  }

  if (q.state === "pushing" && !an.openWait.open) {
    out.push({
      key: `ship-${q.id}`,
      who: "Ichor",
      kind: "ichor",
      does: opts.live ? "Sending the finished work to go live" : "Adding the finished work to the project",
      since: an.lastEvent?.at ?? q.at,
    })
    return out
  }

  if (q.state === "going") {
    out.push({
      key: `live-${q.id}`,
      who: "Ichor",
      kind: "ichor",
      does: "Waiting for the live site to update",
      since: q.pushed ?? an.lastEvent?.at ?? q.at,
    })
    return out
  }

  return out
}

function buildLeft(
  q: Quest,
  qTasks: readonly Task[],
  opts: { ask?: boolean; live?: boolean; archived?: boolean; guest?: boolean },
): Line[] {
  if (q.state === "delivered" || q.state === "stopped") return []
  const liveLabel = opts.live ? "Go live" : "Add to the project"
  const eff: QuestState = q.state === "paused" ? (q.before ?? "working") : q.state

  if (eff === "posted" || eff === "planning") {
    return [
      { key: "step-plan", text: "Write the plan", state: eff === "planning" ? "now" : "next" },
      { key: "step-build", text: "Build the planned parts", state: "next" },
      { key: "step-judge", text: "The Judge tries everything", state: "next" },
      { key: "step-live", text: liveLabel, state: "next" },
    ]
  }

  if (eff === "push?") {
    return [
      { key: "step-approve", text: opts.live ? "Approve putting it live" : "Approve adding it to the project", state: "now" },
      { key: "step-live", text: liveLabel, state: "next" },
    ]
  }

  if (eff === "pushing" || eff === "going") {
    return [{ key: "step-live", text: liveLabel, state: "now" }]
  }

  if (eff === "judging") {
    const out: Line[] = []
    if (!opts.guest && q.short) {
      out.push({ key: "step-short", text: "Quick check after other work went live", state: "now" })
    } else {
      out.push({
        key: "step-judge",
        text: q.round > 1 ? `The Judge tries everything (round ${q.round})` : "The Judge tries everything",
        state: "now",
      })
    }
    if (opts.ask) out.push({ key: "step-approve", text: opts.live ? "Approve putting it live" : "Approve adding it", state: "next" })
    out.push({ key: "step-live", text: liveLabel, state: "next" })
    return out.slice(0, 5)
  }

  // asking, working, or stuck: open parts / Judge findings + Judge + Live, capped at 5 lines.
  const tail: Line[] = [
    { key: "step-judge", text: "The Judge tries everything", state: "next" },
    { key: "step-live", text: liveLabel, state: "next" },
  ]
  const head: Line[] = []
  if (eff === "asking") {
    head.push({ key: "step-approve-plan", text: "Approve the plan", state: "now" })
  }

  const openTasks = qTasks
    .filter(t => t.state !== "done")
    .sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || a.n - b.n)

  const openMustFindings = !opts.guest
    ? (q.findings ?? []).filter(f => f.open && f.weight === "must")
    : []

  const workItems: Line[] = []
  const onlyRepairs = openTasks.length > 0 && openTasks.every(t => t.role === "repair")
  if (onlyRepairs && openMustFindings.length > 0) {
    const joinTasks = openTasks.filter(t => isJoinTask(t, q))
    for (let i = 0; i < joinTasks.length; i++) {
      workItems.push({ key: `join-${joinTasks[i]!.n}`, text: "Join with what went live meanwhile", state: "repair" })
    }
    for (let i = 0; i < openMustFindings.length; i++) {
      const f = openMustFindings[i]!
      const text = fitCompleteSentence(f.text.replace(/^Asked for and not there:\s*/i, "Missing: "), MAX_SENTENCE, false)
        || `Repair Judge finding ${f.n}.`
      workItems.push({ key: `finding-${f.n}`, text, state: "repair" })
    }
  } else {
    for (let i = 0; i < openTasks.length; i++) {
      const t = openTasks[i]!
      const isRepair = t.role === "repair"
      const raw = t.plain || (isRepair && isJoinTask(t, q) ? "Join with what went live meanwhile" : t.title)
      const text = fitLabel(raw, MAX_SENTENCE) || `Part ${t.n}`
      workItems.push({
        key: `open-${t.n}`,
        text,
        state: isRepair ? "repair" : t.state === "running" ? "now" : "next",
      })
    }
  }

  const budget = Math.max(0, 5 - head.length - tail.length)
  const visibleWork: Line[] = []
  if (workItems.length <= budget) {
    visibleWork.push(...workItems)
  } else if (budget >= 2) {
    visibleWork.push(...workItems.slice(0, budget - 1))
    const hidden = workItems.length - (budget - 1)
    visibleWork.push({ key: "open-more", text: `+ ${plural(hidden, "more part")}`, state: "next" })
  } else if (budget === 1) {
    visibleWork.push({ key: "open-more", text: `${plural(workItems.length, "open part")} left`, state: "next" })
  }

  return [...head, ...visibleWork, ...tail].slice(0, 5)
}

function buildDone(q: Quest, qTasks: readonly Task[], an: QuestAnalysis): Line[] {
  const finished: Task[] = []
  for (let i = 0; i < qTasks.length; i++) if (qTasks[i]!.state === "done") finished.push(qTasks[i]!)
  if (!finished.length) return []

  const finishedAt = (t: Task) => an.doneAtByN.get(t.n) ?? t.check?.ended ?? t.run?.ended ?? 0
  if (finished.length > 1) finished.sort((a, b) => finishedAt(b) - finishedAt(a) || b.n - a.n)

  // Fast task duration lookup: sum ended task+check intervals directly per task number.
  let shotTasks: Set<number> | undefined
  if (q.shots?.length) {
    shotTasks = new Set()
    for (let i = 0; i < q.shots.length; i++) {
      const s = q.shots[i]!
      if (s.by === "builder" && s.n !== undefined) shotTasks.add(s.n)
    }
  }

  const out: Line[] = new Array(finished.length)
  for (let i = 0; i < finished.length; i++) {
    const t = finished[i]!
    const text =
      (t.result ? fitCompleteSentence(t.result, MAX_SENTENCE, true) : "")
      || (t.summary ? fitCompleteSentence(t.summary, MAX_SENTENCE, true) : "")
      || (t.plain ? fitCompleteSentence(t.plain, MAX_SENTENCE, false) : "")
      || fitCompleteSentence(t.title, MAX_SENTENCE, false)
      || `Finished part ${t.n}.`
    let ms: number | undefined
    if (t.run?.ended !== undefined) {
      const endT = t.check?.ended !== undefined ? Math.max(t.run.ended, t.check.ended) : t.run.ended
      ms = Math.max(0, endT - t.run.started)
    }
    const proof = shotTasks?.has(t.n)
      ? "Verified with proof picture"
      : t.checked
        ? "Verified by another checker"
        : undefined
    out[i] = {
      key: `done-${t.n}`,
      text,
      state: "done",
      ...(ms !== undefined && ms > 0 && { ms }),
      ...(proof && { proof }),
    }
  }
  return out
}

function buildYou(
  q: Quest,
  opts: { live?: boolean; archived?: boolean; guest?: boolean },
): { text: string; moves: Move[] } | undefined {
  if (opts.guest || opts.archived || !needsYou(q)) return undefined

  if (q.wants && q.state !== "delivered" && q.state !== "stopped") {
    const free = q.wants.models.filter(m => m.until === undefined)
    const moves: Move[] = free.slice(0, 3).map((m, i) => {
      const label = shortModel(m.model, 24) ?? "Another model"
      return {
        id: `model:${m.model}`,
        say: label,
        tip: `Continue this quest with ${label}.`,
        ...(i === 0 && { main: true }),
      }
    })
    moves.push({ id: "pause", say: "Pause", tip: "Pause this quest until a model resets." })
    return {
      text: free.length
        ? "The current model hit its limit. Pick another to continue."
        : "Every allowed model hit its limit. Wait for one to reset or pause.",
      moves,
    }
  }

  if (q.state === "asking") {
    return {
      text: "The plan is ready. Read it and start building.",
      moves: [
        { id: "go", say: "Start", tip: "Approve the plan and begin building.", main: true },
        { id: "change", say: "Change", tip: "Ask the Leader to revise the plan." },
        { id: "stop", say: "Stop", tip: "Cancel this quest without building it.", asksFirst: true },
      ],
    }
  }

  if (q.state === "push?") {
    const live = !!opts.live
    return {
      text: live ? "The Judge passed it. Check the proof and put it live." : "The Judge passed it. Check the proof and ship it.",
      moves: [
        { id: "push", say: live ? "Go live" : "Ship it", tip: live ? "Add the finished work and put it live." : "Add the finished work to the project.", main: true },
        { id: "stop", say: "Stop", tip: "Stop without shipping the finished work.", asksFirst: true },
      ],
    }
  }

  if (q.state === "stuck") {
    return {
      text: `${STUCK_WHY[inferStuckCause(q)]} Try again or stop it.`,
      moves: [
        { id: "again", say: "Try again", tip: "Restart from where it stopped with fresh tries.", main: true },
        { id: "stop", say: "Stop", tip: "Close this quest without trying again.", asksFirst: true },
      ],
    }
  }

  return undefined
}

function buildProgress(q: Quest, qTasks: readonly Task[]): number {
  const scoreTasks = () => {
    if (!qTasks.length) return 0
    let s = 0
    for (let i = 0; i < qTasks.length; i++) {
      const t = qTasks[i]!
      if (t.state === "done") s += 1
      else if (t.state === "running") s += t.check && !t.check.ended ? 0.75 : 0.35
    }
    return s / qTasks.length
  }

  const eff: QuestState = q.state === "paused" ? (q.before ?? "working") : q.state
  let p: number
  switch (eff) {
    case "posted": p = 0.02; break
    case "planning": p = 0.06; break
    case "asking": p = 0.12; break
    case "working": p = 0.12 + 0.66 * scoreTasks(); break
    case "judging": p = q.short ? 0.86 : 0.80; break
    case "push?": p = 0.88; break
    case "pushing": p = 0.92; break
    case "going": p = 0.96; break
    case "delivered": p = 1; break
    case "stopped":
    case "stuck": {
      if (q.pushed !== undefined) p = 0.90
      else if (q.judge || q.evidence?.length || q.found?.length) p = 0.78
      else if (qTasks.length) p = 0.12 + 0.66 * scoreTasks()
      else if (q.plan) p = 0.12
      else p = 0.02
      break
    }
    default: p = 0
  }
  return Math.round(Math.max(0, Math.min(1, p)) * 1000) / 1000
}

function buildQuestStats(
  q: Quest,
  qTasks: readonly Task[],
  an: QuestAnalysis,
  doing: readonly Doing[],
  opts: { project?: Project; guest?: boolean },
): Stat[] {
  const stats: Stat[] = []
  const round = Math.max(1, q.round || 1)
  stats.push({
    key: "round",
    name: "Round",
    value: `${Math.min(ROUNDS_MAX, round)}/${ROUNDS_MAX}`,
    tip: `Judge round ${round} of ${ROUNDS_MAX} allowed.`,
    ...(round >= 4 && { tone: round >= ROUNDS_MAX ? "bad" : "wait" }),
  })

  let doneCount = 0
  let checksPassed = 0
  let checksTotal = 0
  let firstTaskModel: string | undefined
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.state === "done") {
      doneCount++
      if (t.checked || t.check?.ended) { checksPassed++; checksTotal++ }
    } else if (t.check && !t.check.ended) {
      checksTotal++
    }
    if (!firstTaskModel && t.run?.model) firstTaskModel = t.run.model
  }
  stats.push({
    key: "parts",
    name: "Parts",
    value: `${doneCount}/${qTasks.length}`,
    tip: qTasks.length
      ? `${doneCount} of ${qTasks.length} planned parts are finished.`
      : "No parts planned yet.",
    ...(qTasks.length > 0 && doneCount === qTasks.length && { tone: "done" }),
  })

  let agentCount = 0
  const activeModels: string[] = []
  const activeServers: string[] = []
  for (let i = 0; i < doing.length; i++) {
    const d = doing[i]!
    if (d.kind !== "ichor") agentCount++
    if (!opts.guest) {
      if (d.model && !activeModels.includes(d.model)) activeModels.push(d.model)
      if (d.server && !activeServers.includes(d.server)) activeServers.push(d.server)
    }
  }
  stats.push({
    key: "agents",
    name: "Agents",
    value: String(agentCount),
    tip: agentCount === 1
      ? "1 agent is working on this quest right now."
      : `${agentCount} agents are working on this quest right now.`,
    ...(agentCount > 0 && { tone: "run" }),
  })

  if (!opts.guest) {
    // Active or primary model.
    const runModel = activeModels[0]
      ?? shortModel(q.judge?.model)
      ?? shortModel(firstTaskModel)
      ?? shortModel(q.leader?.model)
      ?? shortModel(opts.project?.models.party)
    if (runModel) {
      const value = activeModels.length > 1 ? `${runModel} +${activeModels.length - 1}` : runModel
      stats.push({
        key: "model",
        name: "Model",
        value,
        tip: activeModels.length > 1
          ? `Active models on this quest: ${activeModels.join(", ")}.`
          : `Model running on this quest: ${runModel}.`,
      })
    }

    // Servers used (active first, then historical runs).
    let allServers = activeServers
    if (!allServers.length && an.runs.length) {
      allServers = []
      for (let i = 0; i < an.runs.length; i++) {
        const sv = an.runs[i]!.server
        if (sv && !allServers.includes(sv)) allServers.push(sv)
      }
    }
    if (allServers.length) {
      const label = allServers.length <= 2 ? allServers.join(", ") : `${allServers[0]} +${allServers.length - 1}`
      stats.push({
        key: "servers",
        name: "Servers",
        value: label,
        tip: activeServers.length
          ? `Servers running this quest now: ${allServers.join(", ")}.`
          : `Servers used on this quest: ${allServers.join(", ")}.`,
      })
    }
  }

  let judgePassed = q.state === "delivered" || q.state === "push?" || q.state === "pushing" || q.state === "going"
  if (!judgePassed && q.events?.length) {
    for (let i = 0; i < q.events.length; i++) {
      if (q.events[i]!.what === "passed") { judgePassed = true; break }
    }
  }
  if (judgePassed) { checksPassed++; checksTotal++ }
  else if (q.state === "judging") checksTotal++
  stats.push({
    key: "checks",
    name: "Checks",
    value: `${checksPassed}/${checksTotal}`,
    tip: checksTotal
      ? `${checksPassed} of ${checksTotal} verification checks passed.`
      : "No verification checks completed yet.",
    ...(checksTotal > 0 && checksPassed === checksTotal && { tone: "done" }),
  })

  stats.push({
    key: "lost",
    name: "Retries",
    value: String(an.againTotal),
    tip: an.againTotal === 0
      ? "No retries or lost runs on this quest."
      : `${plural(an.againTotal, "retry or lost run")} across this quest.`,
    ...(an.againTotal > 0 && { tone: an.againTotal >= 5 ? "bad" : "wait" }),
  })

  if (!opts.guest && q.commit) {
    const rev = q.commit.slice(0, 7)
    stats.push({
      key: "commit",
      name: "Commit",
      value: rev,
      tip: `Latest verified revision ${q.commit.slice(0, 12)}.`,
    })
  }

  // Minutes by step (avoid intermediate arrays and cleanPlain on our own fixed wording).
  let shortVal = ""
  let tipParts = ""
  if (an.stepMs.plan !== undefined) { const v = fmtMin(an.stepMs.plan); shortVal += `P${v}`; tipParts += `Plan ${v}` }
  if (an.stepMs.build !== undefined) { const v = fmtMin(an.stepMs.build); shortVal += (shortVal ? " " : "") + `B${v}`; tipParts += (tipParts ? ", " : "") + `Build ${v}` }
  if (an.stepMs.check !== undefined) { const v = fmtMin(an.stepMs.check); shortVal += (shortVal ? " " : "") + `C${v}`; tipParts += (tipParts ? ", " : "") + `Check ${v}` }
  if (an.stepMs.judge !== undefined) { const v = fmtMin(an.stepMs.judge); shortVal += (shortVal ? " " : "") + `J${v}`; tipParts += (tipParts ? ", " : "") + `Judge ${v}` }
  if (an.stepMs.live !== undefined) { const v = fmtMin(an.stepMs.live); shortVal += (shortVal ? " " : "") + `L${v}`; tipParts += (tipParts ? ", " : "") + `Live ${v}` }
  if (shortVal) {
    stats.push({
      key: "steps",
      name: "Steps",
      value: shortVal,
      tip: `Working time by step: ${tipParts}.`,
    })
  }

  return stats
}

// --- Memoization caches (WeakMap-anchored, zero leaks) ---

type AnalysisCacheEntry = { tasks: readonly Task[]; bucket: number; value: QuestAnalysis }
const analysisCache = new WeakMap<Quest, AnalysisCacheEntry>()

function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function getAnalysis(q: Quest, qTasks: readonly Task[], now: number): QuestAnalysis {
  const closed = q.state === "delivered" || q.state === "stopped"
  const bucket = closed ? 0 : Math.floor(now / TIME_BUCKET_MS)
  const hit = analysisCache.get(q)
  if (hit && hit.bucket === bucket && sameArray(hit.tasks, qTasks)) return hit.value
  const value = analyzeQuest(q, qTasks, closed ? (q.ended ?? now) : now)
  analysisCache.set(q, { tasks: qTasks, bucket, value })
  return value
}

type QuestCacheEntry = {
  project?: Project
  guest: boolean
  tasks: readonly Task[]
  leader?: Leader
  behindKey: string
  etaModel?: EtaModel
  slots: number
  bucket: number
  value: QuestGlance
}
const questCache = new WeakMap<Quest, QuestCacheEntry>()

type EtaCacheEntry = { delivered: Quest[]; tasks: Task[]; model: EtaModel }
const etaByProject = new Map<string, EtaCacheEntry>()

function getCachedEtaModel(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
  tasksByQuest?: Map<string, Task[]>,
): EtaModel {
  const key = project ?? "__all__"
  const delivered: Quest[] = []
  const delivTasks: Task[] = []
  if (tasksByQuest) {
    for (let i = 0; i < quests.length; i++) {
      const q = quests[i]!
      if ((!project || q.project === project) && q.state === "delivered") {
        delivered.push(q)
        const qt = tasksByQuest.get(q.id)
        if (qt) for (let j = 0; j < qt.length; j++) delivTasks.push(qt[j]!)
      }
    }
  } else {
    const delivIds = new Set<string>()
    for (let i = 0; i < quests.length; i++) {
      const q = quests[i]!
      if ((!project || q.project === project) && q.state === "delivered") {
        delivered.push(q)
        delivIds.add(q.id)
      }
    }
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      if (delivIds.has(t.quest)) delivTasks.push(t)
    }
  }
  const hit = etaByProject.get(key)
  if (hit && sameArray(hit.delivered, delivered) && sameArray(hit.tasks, delivTasks)) return hit.model
  const model = etaModel(delivered, delivTasks, project, tasksByQuest)
  if (etaByProject.size > 64) etaByProject.clear()
  etaByProject.set(key, { delivered, tasks: delivTasks, model })
  return model
}

function countSlots(servers?: readonly Server[]): number {
  if (!servers?.length) return 2
  let online = 0
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i]!
    if (s.on && (!s.rented || s.rented.state === "awake") && s.load?.online) online++
  }
  return Math.max(1, online || 2)
}

function questGlanceInternal(
  q: Quest,
  qTasks: readonly Task[],
  project: Project | undefined,
  leader: Leader | undefined,
  titleByN: Map<number, string> | undefined,
  model: EtaModel | undefined,
  slots: number,
  now: number,
  guest: boolean,
): QuestGlance {
  const closed = q.state === "delivered" || q.state === "stopped"
  const bucket = closed ? 0 : Math.floor(now / TIME_BUCKET_MS)
  const behindKey = !guest && q.behind?.length
    ? q.behind.map(n => `${n}:${titleByN?.get(n) ?? ""}`).join("|")
    : ""

  const hit = questCache.get(q)
  if (
    hit
    && hit.project === project
    && hit.guest === guest
    && hit.leader === leader
    && hit.behindKey === behindKey
    && hit.etaModel === model
    && hit.slots === slots
    && hit.bucket === bucket
    && sameArray(hit.tasks, qTasks)
  ) {
    return hit.value
  }

  const an = getAnalysis(q, qTasks, now)
  const live = !!project?.live
  const ask = project?.push === "ask"
  const archived = !!project?.archived
  const { state, tone } = buildStateLabel(q, qTasks, an, { live, archived, guest })
  const doing = buildDoing(q, qTasks, an, leader, { live, archived, guest })
  const left = buildLeft(q, qTasks, { ask, live, archived, guest })
  const done = buildDone(q, qTasks, an)
  const you = buildYou(q, { live, archived, guest })
  const why = buildWhy(q, an, { guest, archived, titleByN })
  const eta = !guest && !archived && model ? estimateEta(q, qTasks, model, bucket * TIME_BUCKET_MS || now, slots) : undefined
  const progress = buildProgress(q, qTasks)
  const stats = buildQuestStats(q, qTasks, an, doing, { project, guest })

  const value: QuestGlance = {
    id: q.id,
    n: q.n,
    title: oneLine(q.title) || `Quest ${q.n}`,
    gets: pickGets(q),
    tone,
    state,
    ...(eta && { eta }),
    now: doing,
    left,
    done,
    ...(you && { you }),
    ...(why && { why }),
    progress,
    stats,
  }

  questCache.set(q, { project, guest, tasks: qTasks, leader, behindKey, etaModel: model, slots, bucket, value })
  return value
}

/** Projects one Quest into a QuestGlance. Returns the same object when inputs did not change. */
export function questGlance(q: Quest, ctx: QuestGlanceCtx): QuestGlance {
  const now = ctx.now ?? Date.now()
  const guest = !!ctx.guest
  const qTasks = ctx.tasks.every(t => t.quest === q.id)
    ? ctx.tasks
    : ctx.tasks.filter(t => t.quest === q.id)
  const leader = q.hero ? ctx.leaders?.find(l => l.id === q.hero) : undefined
  let titleByN: Map<number, string> | undefined
  if (q.behind?.length && ctx.quests?.length) {
    titleByN = new Map()
    for (let i = 0; i < ctx.quests.length; i++) {
      const o = ctx.quests[i]!
      if (o.project === q.project) titleByN.set(o.n, o.title)
    }
  }
  const model = ctx.etaModel ?? (ctx.quests?.length ? getCachedEtaModel(ctx.quests, ctx.tasks, q.project) : undefined)
  const slots = countSlots(ctx.servers)
  return questGlanceInternal(q, qTasks, ctx.project, leader, titleByN, model, slots, now, guest)
}

// --- GodGlance ---

type GodCacheEntry = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  leaders: readonly Leader[]
  servers: readonly Server[]
  guest: boolean
  bucket: number
  value: GodGlance
}
const godCache = new WeakMap<Project, GodCacheEntry>()

function buildGodLine(
  project: Project,
  youCount: number,
  runCount: number,
  waitCount: number,
  deliveredCount: number,
  guest: boolean,
): string {
  if (project.archived) return "This workspace is archived."
  const parts: string[] = []
  if (runCount > 0) parts.push(`${plural(runCount, "quest")} ${runCount === 1 ? "is" : "are"} running`)
  if (youCount > 0) {
    const label = guest
      ? `${youCount} ${youCount === 1 ? "waits" : "wait"} for the owner`
      : `${youCount} ${youCount === 1 ? "needs" : "need"} you`
    parts.push(label)
  }
  if (waitCount > 0) parts.push(`${waitCount} ${waitCount === 1 ? "is" : "are"} waiting`)
  if (parts.length) {
    const raw = `${parts.join(", ")}.`
    return raw[0]!.toUpperCase() + raw.slice(1)
  }
  if (deliveredCount > 0) return `All quiet. ${plural(deliveredCount, "quest")} delivered.`
  return "All quiet. No quests yet."
}

/** Projects a workspace (God) and all of its quests into a GodGlance. */
export function godGlance(project: Project, ctx: GodGlanceCtx): GodGlance {
  const now = ctx.now ?? Date.now()
  const guest = !!ctx.guest
  const leaders = ctx.leaders ?? []
  const servers = ctx.servers ?? []
  const bucket = Math.floor(now / TIME_BUCKET_MS)

  const hit = godCache.get(project)
  if (
    hit
    && hit.guest === guest
    && hit.bucket === bucket
    && sameArray(hit.quests, ctx.quests)
    && sameArray(hit.tasks, ctx.tasks)
    && sameArray(hit.leaders, leaders)
    && sameArray(hit.servers, servers)
  ) {
    return hit.value
  }

  // Group tasks, leaders and titles once in O(Q + T + L).
  const pQuests: Quest[] = []
  const titleByN = new Map<number, string>()
  const pQuestIds = new Set<string>()
  for (let i = 0; i < ctx.quests.length; i++) {
    const q = ctx.quests[i]!
    if (q.project !== project.id) continue
    pQuests.push(q)
    pQuestIds.add(q.id)
    titleByN.set(q.n, q.title)
  }

  const tasksByQuest = new Map<string, Task[]>()
  for (let i = 0; i < ctx.tasks.length; i++) {
    const t = ctx.tasks[i]!
    if (!pQuestIds.has(t.quest)) continue
    const arr = tasksByQuest.get(t.quest)
    if (arr) arr.push(t)
    else tasksByQuest.set(t.quest, [t])
  }

  const leaderById = new Map<string, Leader>()
  let activeLeaders = 0
  for (let i = 0; i < leaders.length; i++) {
    const l = leaders[i]!
    leaderById.set(l.id, l)
    if (l.project === project.id && !l.archived) activeLeaders++
  }

  const model = getCachedEtaModel(pQuests, ctx.tasks, project.id, tasksByQuest)
  const slots = countSlots(servers)

  pQuests.sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at) || b.n - a.n)

  const you: QuestGlance[] = []
  const running: QuestGlance[] = []
  const waiting: QuestGlance[] = []
  const lately: QuestGlance[] = []

  let activeAgents = project.god && !project.god.ended ? 1 : 0
  let deliveredCount = 0

  for (let i = 0; i < pQuests.length; i++) {
    const q = pQuests[i]!
    const qTasks = tasksByQuest.get(q.id) ?? []
    const leader = q.hero ? leaderById.get(q.hero) : undefined
    const g = questGlanceInternal(q, qTasks, project, leader, titleByN, model, slots, now, guest)
    for (let j = 0; j < g.now.length; j++) if (g.now[j]!.kind !== "ichor") activeAgents++

    if (q.state === "delivered" || q.state === "stopped") {
      if (q.state === "delivered") deliveredCount++
      lately.push(g)
    } else if (g.you || (guest && (q.state === "asking" || q.state === "push?" || q.state === "stuck"))) {
      you.push(g)
    } else if (g.tone === "run") {
      running.push(g)
    } else {
      waiting.push(g)
    }
  }

  let tone: Tone
  if (project.archived) tone = "calm"
  else if (you.some(g => g.tone === "bad")) tone = "bad"
  else if (you.length > 0) tone = "you"
  else if (running.length > 0) tone = "run"
  else if (waiting.length > 0) tone = "wait"
  else if (deliveredCount > 0) tone = "done"
  else tone = "calm"

  const openTotal = you.length + running.length + waiting.length
  const stats: Stat[] = [
    {
      key: "open",
      name: "Open",
      value: String(openTotal),
      tip: `${plural(openTotal, "open quest")} in ${project.name}.`,
      ...(openTotal > 0 && { tone: you.length ? "you" : "run" }),
    },
    {
      key: "agents",
      name: "Agents",
      value: String(activeAgents),
      tip: `${plural(activeAgents, "agent")} working in ${project.name} right now.`,
      ...(activeAgents > 0 && { tone: "run" }),
    },
    {
      key: "delivered",
      name: "Delivered",
      value: String(deliveredCount),
      tip: `${plural(deliveredCount, "quest")} delivered in ${project.name}.`,
      ...(deliveredCount > 0 && { tone: "done" }),
    },
  ]
  if (model.medianWorkMin !== undefined) {
    const m = Math.max(1, Math.round(model.medianWorkMin))
    stats.push({
      key: "median",
      name: "Usual",
      value: `${m}m`,
      tip: `Usual working time of delivered quests is ${m} minutes.`,
    })
  }
  if (!guest) {
    const godModel = shortModel(project.models.god)
    if (godModel) {
      stats.push({
        key: "model",
        name: "God model",
        value: godModel,
        tip: `Model used by ${project.name}'s God: ${godModel}.`,
      })
    }
  }
  if (activeLeaders > 0) {
    stats.push({
      key: "leaders",
      name: "Leaders",
      value: String(activeLeaders),
      tip: `${plural(activeLeaders, "active Leader")} in ${project.name}.`,
    })
  }

  const value: GodGlance = {
    id: project.id,
    name: project.name,
    tone,
    line: buildGodLine(project, you.length, running.length, waiting.length, deliveredCount, guest),
    you,
    running,
    waiting,
    lately,
    stats,
  }

  godCache.set(project, { quests: ctx.quests, tasks: ctx.tasks, leaders, servers, guest, bucket, value })
  return value
}

// --- LeaderGlance ---

type LeaderCacheEntry = { quests: readonly Quest[]; tasks: readonly Task[]; bucket: number; value: LeaderGlance }
const leaderCache = new WeakMap<Leader, LeaderCacheEntry>()

/** Projects one Leader into a LeaderGlance (what it does now, what it delivered, numbers). */
export function leaderGlance(leader: Leader, ctx: LeaderGlanceCtx): LeaderGlance {
  const now = ctx.now ?? Date.now()
  const tasks = ctx.tasks ?? []
  const bucket = Math.floor(now / TIME_BUCKET_MS)
  const hit = leaderCache.get(leader)
  if (hit && hit.bucket === bucket && sameArray(hit.quests, ctx.quests) && sameArray(hit.tasks, tasks)) {
    return hit.value
  }

  let active: Quest | undefined
  const finished: Quest[] = []
  for (let i = 0; i < ctx.quests.length; i++) {
    const q = ctx.quests[i]!
    if (leader.quest && q.id === leader.quest && q.state !== "delivered" && q.state !== "stopped") {
      active = q
    } else if (q.hero === leader.id) {
      if (q.state === "delivered" || q.state === "stopped") finished.push(q)
      else if (!active) active = q
    }
  }
  finished.sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at) || b.n - a.n)

  let tone: Tone
  let state: string
  let nowText: string
  if (leader.archived) {
    tone = "calm"
    state = "Archived"
    nowText = `${leader.name} is archived.`
  } else if (active) {
    const cleanT = fitLabel(active.title, MAX_SENTENCE - leader.name.length - 36) || `Quest ${active.n}`
    if (active.state === "planning" && active.leader && !active.leader.ended) {
      tone = "run"
      state = "Planning"
      nowText = `${leader.name} writes the plan for: ${cleanT}.`
    } else if (active.state === "stuck") {
      tone = "bad"
      state = "Stuck"
      nowText = `${leader.name}'s quest stopped: ${cleanT}.`
    } else if (needsYou(active)) {
      tone = "you"
      state = "Waiting for you"
      nowText = `${leader.name} waits for your decision on: ${cleanT}.`
    } else if (active.state === "paused") {
      tone = "wait"
      state = "Paused"
      nowText = `${leader.name}'s quest is paused: ${cleanT}.`
    } else {
      tone = "run"
      state = "Leading"
      nowText = `${leader.name} leads: ${cleanT}.`
    }
  } else {
    tone = "calm"
    state = "Resting"
    nowText = `${leader.name} is ready for the next quest.`
  }

  const did: Line[] = finished.map(q => {
    const qt = tasks.filter(t => t.quest === q.id)
    const an = getAnalysis(q, qt, q.ended ?? now)
    const ms = Math.round(an.workMinutes * 60_000)
    return {
      key: q.id,
      text: pickGets(q),
      state: "done",
      ...(ms > 0 && { ms }),
    }
  })

  const lvl = levelOf(leader.xp)
  const stats: Stat[] = [
    {
      key: "level",
      name: "Level",
      value: String(lvl.level),
      tip: `Level ${lvl.level} (${lvl.have} of ${lvl.need} XP to next level).`,
    },
    {
      key: "xp",
      name: "XP",
      value: String(leader.xp),
      tip: `${leader.xp} total experience points earned.`,
    },
    {
      key: "delivered",
      name: "Delivered",
      value: String(leader.delivered),
      tip: `${plural(leader.delivered, "quest")} delivered by ${leader.name}.`,
      ...(leader.delivered > 0 && { tone: "done" }),
    },
    {
      key: "skills",
      name: "Skills",
      value: String(leader.skills.length),
      tip: `${plural(leader.skills.length, "learned skill")} kept by ${leader.name}.`,
    },
    {
      key: "notes",
      name: "Notes",
      value: String(leader.memory.length),
      tip: `${plural(leader.memory.length, "remembered project note")}.`,
    },
  ]

  const value: LeaderGlance = {
    id: leader.id,
    name: leader.name,
    field: cleanPlain(leader.field) || "General",
    sigil: leader.avatar,
    tone,
    state,
    now: nowText,
    ...(active && { quest: { id: active.id, n: active.n, title: oneLine(active.title) } }),
    did,
    stats,
  }
  leaderCache.set(leader, { quests: ctx.quests, tasks, bucket, value })
  return value
}

// --- ServerGlance ---

type ServerCacheEntry = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  projects: readonly Project[]
  leaders: readonly Leader[]
  bucket: number
  value: ServerGlance
}
const serverCache = new WeakMap<Server, ServerCacheEntry>()

const OVER_STATES: readonly QuestState[] = ["delivered", "stopped", "stuck", "paused", "going"]

/** Projects one Server into a ServerGlance (what runs now, what finished recently, load numbers). */
export function serverGlance(server: Server, ctx: ServerGlanceCtx): ServerGlance {
  const now = ctx.now ?? Date.now()
  const projects = ctx.projects ?? []
  const leaders = ctx.leaders ?? []
  const bucket = Math.floor(now / TIME_BUCKET_MS)

  const hit = serverCache.get(server)
  if (
    hit
    && hit.bucket === bucket
    && sameArray(hit.quests, ctx.quests)
    && sameArray(hit.tasks, ctx.tasks)
    && sameArray(hit.projects, projects)
    && sameArray(hit.leaders, leaders)
  ) {
    return hit.value
  }

  const questById = new Map<string, Quest>()
  for (let i = 0; i < ctx.quests.length; i++) questById.set(ctx.quests[i]!.id, ctx.quests[i]!)
  const leaderById = new Map<string, Leader>()
  for (let i = 0; i < leaders.length; i++) leaderById.set(leaders[i]!.id, leaders[i]!)

  const running: Doing[] = []
  const finishedRuns: { at: number; line: Line }[] = []

  // Active God threads on this server.
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i]!
    if (p.god && !p.god.ended && p.god.server === server.id) {
      running.push({
        key: `god-${p.id}`,
        who: p.name,
        kind: "ichor",
        does: `${p.name}'s God is answering`,
        since: p.god.started,
        ...(shortModel(p.god.model) && { model: shortModel(p.god.model) }),
        server: server.id,
      })
    }
  }

  // Active & finished leader and judge runs on this server.
  for (let i = 0; i < ctx.quests.length; i++) {
    const q = ctx.quests[i]!
    const open = !OVER_STATES.includes(q.state)
    const leader = q.hero ? leaderById.get(q.hero) : undefined
    const lName = leader?.name || "Leader"
    if (q.leader && q.leader.server === server.id) {
      if (open && !q.leader.ended) {
        running.push({
          key: `plan-${q.id}`,
          who: lName,
          ...(leader && { sigil: leader.avatar }),
          kind: "leader",
          does: `${lName} plans Quest ${q.n}: ${fitLabel(q.title, MAX_SENTENCE - lName.length - 18) || `Quest ${q.n}`}`,
          since: q.leader.started,
          ...(shortModel(q.leader.model) && { model: shortModel(q.leader.model) }),
          server: server.id,
        })
      } else if (q.leader.ended) {
        finishedRuns.push({
          at: q.leader.ended,
          line: {
            key: `did-plan-${q.id}`,
            text: `${lName} planned Quest ${q.n}: ${fitLabel(q.title, MAX_SENTENCE - lName.length - 20) || `Quest ${q.n}`}.`,
            state: "done",
            ms: Math.max(0, q.leader.ended - q.leader.started),
          },
        })
      }
    }
    if (q.judge && q.judge.server === server.id) {
      if (open && !q.judge.ended) {
        running.push({
          key: `judge-${q.id}`,
          who: q.short ? "Checker" : "Judge",
          kind: q.short ? "checker" : "judge",
          does: q.short
            ? `Quick check on Quest ${q.n}`
            : q.round > 1 ? `The Judge tries Quest ${q.n}, round ${q.round}` : `The Judge tries Quest ${q.n}`,
          since: q.judge.started,
          ...(shortModel(q.judge.model) && { model: shortModel(q.judge.model) }),
          server: server.id,
        })
      } else if (q.judge.ended) {
        finishedRuns.push({
          at: q.judge.ended,
          line: {
            key: `did-judge-${q.id}`,
            text: `Judged Quest ${q.n}: ${fitLabel(q.title, MAX_SENTENCE - 20) || `Quest ${q.n}`}.`,
            state: "done",
            ms: Math.max(0, q.judge.ended - q.judge.started),
          },
        })
      }
    }
  }

  // Active & finished task and check runs on this server.
  for (let i = 0; i < ctx.tasks.length; i++) {
    const t = ctx.tasks[i]!
    const q = questById.get(t.quest)
    const open = q ? !OVER_STATES.includes(q.state) : false
    if (t.check && t.check.server === server.id) {
      if (open && t.state === "running" && !t.check.ended) {
        running.push({
          key: `check-${t.id}`,
          who: "Checker",
          kind: "checker",
          does: `A checker verifies: ${fitLabel(t.title, MAX_SENTENCE - 20) || `Part ${t.n}`}`,
          since: t.check.started,
          ...(shortModel(t.check.model) && { model: shortModel(t.check.model) }),
          server: server.id,
        })
      } else if (t.check.ended) {
        finishedRuns.push({
          at: t.check.ended,
          line: {
            key: `did-check-${t.id}`,
            text: `Verified: ${fitLabel(t.title, MAX_SENTENCE - 11) || `Part ${t.n}`}.`,
            state: "done",
            ms: Math.max(0, t.check.ended - t.check.started),
          },
        })
      }
    }
    if (t.run && t.run.server === server.id) {
      if (open && t.state === "running" && !t.run.ended) {
        running.push({
          key: `task-${t.id}`,
          who: t.role === "scout" ? "Scout" : t.role === "tester" ? "Tester" : "Builder",
          kind: "builder",
          does: `A builder works on: ${fitLabel(t.title, MAX_SENTENCE - 20) || `Part ${t.n}`}`,
          since: t.run.started,
          ...(shortModel(t.run.model) && { model: shortModel(t.run.model) }),
          server: server.id,
        })
      } else if (t.run.ended) {
        finishedRuns.push({
          at: t.run.ended,
          line: {
            key: `did-task-${t.id}`,
            text: `Built: ${fitLabel(t.title, MAX_SENTENCE - 8) || `Part ${t.n}`}.`,
            state: "done",
            ms: Math.max(0, t.run.ended - t.run.started),
          },
        })
      }
    }
  }

  running.sort((a, b) => a.since - b.since)
  finishedRuns.sort((a, b) => b.at - a.at)
  const did = finishedRuns.slice(0, 10).map(x => x.line)

  const l = server.load
  const r = server.rented
  const stale = !!l && now - l.at > STALE_MS
  const activeCount = l?.turns ?? running.length

  let tone: Tone
  let state: string
  let nowText: string

  if (r && r.state !== "awake") {
    if (r.state === "making") { tone = "wait"; state = "Starting"; nowText = "This rented machine is starting up." }
    else if (r.state === "asleep") { tone = "calm"; state = "Asleep"; nowText = "This rented machine is asleep until needed." }
    else { tone = "calm"; state = "Leaving"; nowText = "This rented machine is shutting down." }
  } else if (!server.on) {
    tone = "calm"; state = "Paused"; nowText = "This server is paused and takes no new work."
  } else if (!l) {
    tone = "wait"; state = "Measuring"; nowText = "Measuring this server before placing work."
  } else if (!l.online) {
    tone = "bad"; state = "Away"; nowText = "This server is not answering right now."
  } else if (stale) {
    tone = "wait"; state = "Stale"; nowText = "Waiting for fresh numbers from this server."
  } else if (l.diskGb !== undefined && l.diskGb < LEAST_DISK_GB) {
    tone = "bad"; state = "Full"; nowText = "Disk space is low, so no new work starts here."
  } else if (l.freeGb < Math.min(LEAST_GB, l.totalGb * 0.2)) {
    tone = "bad"; state = "Full"; nowText = "Free memory is low, so no new work starts here."
  } else if (activeCount > 0) {
    tone = "run"
    state = "Busy"
    nowText = `${plural(activeCount, "agent")} ${activeCount === 1 ? "is" : "are"} working on this server.`
  } else {
    tone = "done"; state = "Free"; nowText = "Ready for new work."
  }

  const stats: Stat[] = [
    {
      key: "agents",
      name: "Agents",
      value: String(activeCount),
      tip: `${plural(activeCount, "agent")} working on ${server.id} right now.`,
      ...(activeCount > 0 && { tone: "run" }),
    },
  ]
  if (l?.online && (!r || r.state === "awake")) {
    const cpuPart = l.load1 / Math.max(1, l.cores)
    stats.push({
      key: "load",
      name: "Load",
      value: `${l.load1.toFixed(1)}/${l.cores}`,
      tip: `Processor load is ${l.load1.toFixed(1)} across ${plural(l.cores, "core")}.`,
      ...(cpuPart > 0.85 && { tone: "bad" }),
    })
    const memUsed = 1 - l.freeGb / Math.max(1, l.totalGb)
    stats.push({
      key: "memory",
      name: "Memory",
      value: `${Math.round(l.freeGb)}/${Math.round(l.totalGb)} GB`,
      tip: `${l.freeGb.toFixed(1)} GB of ${l.totalGb.toFixed(0)} GB memory is free.`,
      ...(memUsed > 0.85 && { tone: "bad" }),
    })
    if (l.diskGb !== undefined) {
      stats.push({
        key: "disk",
        name: "Disk",
        value: `${Math.round(l.diskGb)} GB`,
        tip: `${l.diskGb.toFixed(0)} GB of free disk space.`,
        ...(l.diskGb < LEAST_DISK_GB && { tone: "bad" }),
      })
    }
  }
  stats.push({
    key: "host",
    name: "Host",
    value: r ? "Rented" : "Own",
    tip: r ? "Rented automatically when own servers are full." : "One of your own servers.",
  })

  const value: ServerGlance = {
    id: server.id,
    tone,
    state,
    now: nowText,
    rented: !!r,
    running,
    did,
    stats,
  }
  serverCache.set(server, { quests: ctx.quests, tasks: ctx.tasks, projects, leaders, bucket, value })
  return value
}

/** Formats a QuestGlance as readable plain text (useful for terminal checks and proof). */
export function formatQuestGlance(g: QuestGlance): string {
  const lines: string[] = []
  lines.push(`Q${g.n} [${g.state} | ${g.tone} | ${Math.round(g.progress * 100)}%] ${g.title}`)
  lines.push(`  Gets: ${g.gets}`)
  if (g.you) lines.push(`  You: ${g.you.text} [${g.you.moves.map(m => m.say).join(" | ")}]`)
  if (g.now.length) {
    for (const d of g.now) {
      const extra = [d.model, d.server].filter(Boolean).join(" @ ")
      lines.push(`  Now: ${d.does}${extra ? ` (${extra})` : ""}`)
    }
  }
  if (g.why) lines.push(`  Why: ${g.why}`)
  if (g.eta) lines.push(`  ETA: ${g.eta.low}-${g.eta.high} min${g.eta.why ? ` (${g.eta.why})` : ""}`)
  if (g.left.length) {
    lines.push(`  Left (${g.left.length}):`)
    for (const l of g.left) lines.push(`    - [${l.state}] ${l.text}`)
  }
  if (g.done.length) {
    lines.push(`  Done (${g.done.length}):`)
    for (const d of g.done.slice(0, 5)) lines.push(`    - ${d.text}`)
    if (g.done.length > 5) lines.push(`    ... +${g.done.length - 5} more`)
  }
  lines.push(`  Stats: ${g.stats.map(s => `${s.name}=${s.value}`).join(" | ")}`)
  return lines.join("\n")
}
