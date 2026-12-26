/**
 * Pure game-HUD projection: turns stored Ichor documents (Quest, Task, Leader, Server, Project)
 * into plain-language QuestGlance, GodGlance, LeaderGlance and ServerGlance objects.
 * No React, no fetch, no side effects. Memoized by document references so unchanged inputs
 * return the exact same object references.
 */
import { inferCause } from "../../history.ts"
import { levelOf } from "../../level.ts"
import { can } from "../../rights.ts"
import { caseLookingLine } from "../../slow-words.ts"
import { inferStuckCause, lookOnly, needsYou, shownQuestions, whoLabel } from "../../status.ts"
import type { ActionWhat } from "../../status.ts"
import type {
  Finding,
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

const MAX_LINE = 90
const MAX_TIP = 120
const ROUNDS_MAX = 6
const MIN_ETA_QUESTS = 4
const RANK_DECAY = 0.96
const LEGACY_WEIGHT = 0.35
const LEAST_GB = 4
const LEAST_DISK_GB = 8
const STALE_MS = 60_000
const TIME_BUCKET_MS = 60_000
const EMPTY_NUMS: number[] = []

/** Optional plain-language & campaign fields Ichor may attach to plan/finding/quest documents. */
type PlanWithGets = NonNullable<Quest["plan"]> & { gets?: string }
type FindingWithPlain = Finding & { plain?: string }
type QuestWithCampaign = Quest & { campaign?: { id: string; name: string; order: number } }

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
  medianWorkMin?: number
  /** Ablation flags (default true in production). */
  useTaskFeatures?: boolean
  useElapsed?: boolean
  useRoundHazard?: boolean
}

export type EtaModelOpts = {
  /** Reference timestamp for age weighting (defaults to latest delivered quest end). */
  now?: number
  /** Per-quest rank decay (default 0.96, gentle recency so one outlier does not hijack P80). */
  rankDecay?: number
  /** Exponential half-life in hours for quest age weighting (overrides rankDecay when set). */
  ageHalfLifeHours?: number
  /** If set, use only quests delivered within this many hours of `now`. */
  maxAgeHours?: number
  /** If true, use only quests delivered on the same UTC calendar day as `now`. */
  todayOnly?: boolean
  /** Disable recency weighting (equal weight for all full-event quests). */
  equalWeights?: boolean
  /** Enable per-role, model, brief-size, file-count, and difficulty adjustments (default true). */
  useTaskFeatures?: boolean
  /** Enable conditional survival for elapsed time in running steps (default true). */
  useElapsed?: boolean
  /** Enable extra-round hazard from round number, size, and open findings (default true). */
  useRoundHazard?: boolean
}

// --- Plain-language sanitization & programmer-word detection ---

const NEEDS_CLEAN = /[/`\\_]|\.[a-z]|[a-z0-9]\(|\b(?:[0-9a-f]{7,40}|lines?\s+\d|branch|c(?:ommit|onflict)|git|helper\s+check|judg|main|merg|nan|origin|p(?:rompts?|roxy|ush)|rebas|stt|thread|undefined|worktree)/i

/** Remaining patterns in NEEDS_CLEAN not already excluded by hasCodeWords. */
const NEEDS_CLEAN_REST = /[_]|\.[a-z]|[a-z0-9]\(|\b(?:conflict|judg(?:e|ing|ed)|main|nan|undefined)\b/i

/** Fast non-backtracking camelCase (`namesNote`) and SCREAMING_SNAKE (`BUILDS_ON`) detector. */
const CODE_CASE = /[a-z][A-Z]|[A-Z]_[A-Z]/

/** Fast trie-factored programmer/code terminology detector. */
const CODE_WORDS = /[/\\`]|\(\)|\.(?:tsx?|jsx?|css|html|md|json|sh|sql|toml|ya?ml)\b|\b(?:[0-9a-f]{7,40}|lines?\s+\d|a(?:pi|ria)|b(?:aseline|enchmark|ranch(?:es)?|uffer)|c(?:aches?|ached|dp|hromium|li|ommits?|omponent|onfig|sp|ss)|d(?:aemon|atabase|iffs?|om)|e(?:ndpoints?|ngine|nv)|f(?:irefox|lag|unction)|git|h(?:andler|eic|elper\s+checks?|ook|tml|ttp)|i(?:dempotent|ndex)|j(?:son|wt)|l(?:azy-loaded|ibrary|inter)|m(?:arkdown|erg(?:es?|ed|ing)|ethod|odule)|origin|p(?:arsers?|ayload|rocess|rompts?|rops|roxy|ush(?:es|ed|ing)?)|query|r(?:ebase|efactor|egex|outes?)|s(?:chema|cripts?|ockets?|ql|se|sr|tore|tt|vg)|t(?:hreads?|okens?)|variable|w(?:av|ebhook|ebkit|ebsocket|orker|orktrees?))\b/i

const hasCodeWords = (s: string) => CODE_CASE.test(s) || CODE_WORDS.test(s)

function stripEndDots(s: string): string {
  let e = s.length
  while (e > 0 && s.charCodeAt(e - 1) === 46) e--
  return e === s.length ? s : s.slice(0, e).trimEnd()
}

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
const RE_HEX_PAREN = /\s*\(\s*[0-9a-f]{7,40}\s*\)/gi
const RE_HEX_BARE = /\b[0-9a-f]{7,40}\b/gi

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
  [/\b(?:a\s+)?(?:really\s+|very\s+)?small\s+prompt\b/gi, "short instructions"],
  [/\bfixed\s+prompts?\b/gi, "starting instructions"],
  [/\bprompts?\b/gi, "instructions"],
  [/\bstt\s+proxy\b/gi, "speech service"],
  [/\bstt\b/gi, "speech to text"],
  [/\bproxy\b/gi, "service"],
  [/\bthe\s+judge\b/gi, "the Angel"],
  [/\bjudge\b/gi, "Angel"],
  [/\bjudging\b/gi, "Angel check"],
  [/\bjudged\b/gi, "checked by the Angel"],
  [/\bundefined\b/gi, "missing"],
  [/\bnan\b/gi, "unknown"],
]

const oneLine = (s: string): string => {
  if (!s) return ""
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
  s = s.replace(RE_HEX_PAREN, "")
  s = s.replace(RE_HEX_BARE, "")

  for (const [re, rep] of JARGON_MAP) s = s.replace(re, rep)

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

function hasMultipleClauses(s: string): boolean {
  if (s.includes("; ") || s.includes(": ") || s.includes(" — ")) return true
  if (/(?:,\s+(?:and|but|while|so|which|where|or)\b)/i.test(s)) return true
  const firstComma = s.indexOf(",")
  return firstComma >= 0 && s.indexOf(",", firstComma + 1) >= 0
}

/**
 * Turns arbitrary text into a complete sentence of at most `max` chars without cutting mid-sentence.
 * Returns empty string if no clean sentence fits when `strict` is true.
 */
function fitCompleteSentence(raw: string, max = MAX_LINE, strict = false, checkedNoCode = false): string {
  const cleaned = checkedNoCode
    ? (NEEDS_CLEAN_REST.test(raw) ? cleanPlain(raw) : oneLine(raw))
    : cleanPlain(raw)
  if (!cleaned) return ""

  if (
    cleaned.length <= max
    && !cleaned.includes(". ")
    && !cleaned.includes("! ")
    && !cleaned.includes("? ")
    && !cleaned.includes("。")
  ) {
    return endPunct(cleaned)
  }

  const firstMatch = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(cleaned)
  const sent = firstMatch ? firstMatch[0]!.trim() : cleaned
  if (sent.length <= max) return endPunct(sent)

  const noParen = oneLine(sent.replace(/\s*\([^)]*\)/g, "")).replace(/\s+([,.;:!?])/g, "$1")
  if (noParen.length >= 16 && noParen.length <= max) return endPunct(noParen)

  const base = noParen.length >= 16 ? noParen : sent
  const clauseBreaks = ["; ", ": ", ", even ", ", while ", ", with ", ", so ", ", which ", " — ", ", and ", " so ", " and "]
  let best = ""
  for (const sep of clauseBreaks) {
    let idx = base.indexOf(sep)
    while (idx !== -1) {
      const cand = base.slice(0, idx).trim()
      // Avoid cutting an Oxford/comma list ("A, B, and C") before "and", which leaves a comma splice ("A, B.").
      const isAndBreak = sep === ", and " || sep === " and "
      const listSplice = isAndBreak && cand.includes(",") && !/\band\b/i.test(cand)
      if (!listSplice && cand.length >= 16 && cand.length + 1 <= max && cand.length > best.length) {
        best = cand
      }
      idx = base.indexOf(sep, idx + sep.length)
    }
  }
  if (best) return endPunct(best)

  const commaIdx = base.lastIndexOf(", ", max - 1)
  if (commaIdx >= 24 && !base.slice(0, commaIdx).includes(",")) return endPunct(base.slice(0, commaIdx))

  if (strict) return ""

  const cut = base.slice(0, max - 1)
  const sp = cut.lastIndexOf(" ")
  return endPunct((sp > 16 ? cut.slice(0, sp) : cut).trim())
}

/** Short label (no trailing period required) for inline slots like "A builder works on: <label>". */
function fitLabel(raw: string, max = MAX_LINE): string {
  const s = stripEndDots(cleanPlain(raw))
  if (!s) return ""
  if (s.length <= max) return s
  const noParen = oneLine(s.replace(/\s*\([^)]*\)/g, "")).replace(/\s+([,.;:!?])/g, "$1")
  if (noParen.length >= 12 && noParen.length <= max) return stripEndDots(noParen)
  for (const sep of ["; ", ": ", ", and ", ", with ", ", ", " so "]) {
    const idx = noParen.indexOf(sep)
    if (idx >= 12 && idx <= max) return noParen.slice(0, idx).trim()
  }
  const cut = noParen.slice(0, max)
  const sp = cut.lastIndexOf(" ")
  return (sp > 10 ? cut.slice(0, sp) : cut).trim()
}

function shortModel(raw?: string, max = 32): string | undefined {
  const s = oneLine(raw ?? "")
  if (!s) return undefined
  const last = s.slice(s.lastIndexOf("/") + 1)
  const colon = last.lastIndexOf(":")
  const clean = colon > 0 ? `${last.slice(0, colon)} (${last.slice(colon + 1)})` : last
  return clean.length <= max ? clean : clean.slice(0, max - 1).trimEnd()
}

function modelBase(raw?: string): string {
  if (!raw) return ""
  const slash = raw.lastIndexOf("/")
  const tail = slash >= 0 ? raw.slice(slash + 1) : raw
  const colon = tail.lastIndexOf(":")
  return colon > 0 ? tail.slice(0, colon) : tail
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

function fmtWaitAge(since: number | undefined, now: number): string {
  if (since === undefined) return ""
  const m = Math.floor((now - since) / 60_000)
  if (m < 1) return ""
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem ? `${h}h${rem}m` : `${h}h`
}

// --- Fast single-pass O(E + T) quest analysis ---

type Interval = [number, number]
type StepId = "plan" | "build" | "check" | "judge" | "live"
type RunWho = "leader" | "task" | "check" | "judge"
type FastRun = { who: RunWho; n?: number; server: string; model?: string; started: number; ended?: number; short?: boolean }

type QuestAnalysis = {
  openWait: { open: boolean; cause?: WaitCause; at?: number }
  lastEvent?: Happened
  stateSince?: number
  judgeBacks: number
  mergeBacks: number
  taskFaults: number
  lostRuns: number
  againTotal: number
  doneAtByN?: Map<number, number>
  runs: FastRun[]
  stepMs: Record<StepId, number | undefined>
  workMinutes: number
  workMinutesAtFirstJudge?: number
  workMinutesAtPushing: number[]
  roundOutcomes: { round: number; hadAnother: boolean }[]
  partial: boolean
}

function mergeIntervals(raw: Interval[]): Interval[] {
  const len = raw.length
  if (len === 0) return []
  if (len === 1) return raw[0]![1] > raw[0]![0] ? [raw[0]!] : []
  raw.sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const out: Interval[] = []
  for (let i = 0; i < len; i++) {
    const iv = raw[i]!
    if (iv[1] <= iv[0]) continue
    if (!out.length) {
      out.push([iv[0], iv[1]])
    } else {
      const last = out[out.length - 1]!
      if (iv[0] <= last[1]) {
        if (iv[1] > last[1]) last[1] = iv[1]
      } else {
        out.push([iv[0], iv[1]])
      }
    }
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

  let openWait: { open: boolean; cause?: WaitCause; at?: number } = { open: false }
  let stateSince: number | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (!openWait.open) {
      if (e.what === "waits") {
        openWait = { open: true, at: e.at, ...(isWaitCause(e.cause) && { cause: e.cause }) }
      } else if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck") {
        break
      }
    }
    if (stateSince === undefined) {
      if (q.state === "paused" && e.what === "paused") stateSince = e.at
      else if (q.state === "asking" && e.what === "planned") stateSince = e.at
      else if (q.state === "push?" && e.what === "passed") stateSince = e.at
      else if (q.state === "stuck" && e.what === "stuck") stateSince = e.at
    }
    if (openWait.open && stateSince !== undefined) break
  }
  const lastEvent = events.length ? events[events.length - 1] : undefined

  const runs: FastRun[] = []
  const openRuns = events.length ? new Map<number, FastRun>() : undefined
  let doneAtByN: Map<number, number> | undefined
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
  const startRun = (who: RunWho, server: string | undefined, model: string | undefined, started: number, n?: number, short?: boolean) => {
    if (!server || !openRuns) return
    const k = keyOf(who, n)
    closeRun(k, started)
    const entry: FastRun = { who, ...(n !== undefined && { n }), server, ...(model && { model }), started, ...(short && { short }) }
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
  let nextJudgeIsShort = false
  let roundNum = 1
  const roundOutcomes: { round: number; hadAnother: boolean }[] = []

  let workMs = 0
  let workMsAtFirstJudge: number | undefined
  let workMsAtPushing: number[] | undefined
  let paused = false
  let asking = false
  let pushWait = false
  let stuck = false
  let leaderOn = false
  let judgeOn = false
  let liveOn = false
  let prepOn = false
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

  const evStart = partial && events.length ? Math.max(q.at, Math.min(end, events[0]!.at)) : q.at
  let cursor = evStart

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
      case "step":
        prepOn = true; asking = false; pushWait = false; stuck = false
        break
      case "leader":
        startRun("leader", e.server, e.model, e.at)
        leaderOn = true; prepOn = false; asking = false; stuck = false; liveOn = false
        pushingOpen = false; nextJudgeIsShort = false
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
        leaderOn = false; prepOn = false; activeTasks!.clear()
        const ni = nextMeaningful![i]!
        const after = ni >= 0 ? events[ni] : undefined
        if (after?.what === "go") asking = true
        else if (!after && (q.state === "asking" || (q.state === "paused" && q.before === "asking"))) asking = true
        pushingOpen = false; nextJudgeIsShort = false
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
        if (e.n !== undefined) activeTasks!.add(e.n)
        prepOn = false; asking = false; stuck = false; liveOn = false; pushingOpen = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      case "check":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          activeTasks!.add(e.n)
        }
        startRun("check", e.server, e.model, e.at, e.n)
        prepOn = false; pushingOpen = false
        break
      case "done":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
          activeTasks!.delete(e.n)
          if (!doneAtByN) doneAtByN = new Map()
          doneAtByN.set(e.n, e.at)
        }
        pushingOpen = false
        break
      case "again": {
        const c = inferCause(e)
        againTotal++
        if (c === "merge" && e.who === "judge") {
          mergeBacks++
          if (e.from === "clean" || /short check/i.test(e.why ?? "")) nextJudgeIsShort = true
        } else if (c !== "merge") {
          taskFaults++
        }
        prepOn = false; pushingOpen = false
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
        const w = asWho(e.who)
        againTotal++
        lostRuns++
        prepOn = false
        closeRun(keyOf(w, w === "task" || w === "check" ? e.n : undefined), e.at)
        if (w === "leader") leaderOn = false
        else if (w === "judge") judgeOn = false
        else if (e.n !== undefined) activeTasks!.delete(e.n)
        break
      }
      case "judge":
        if (workMsAtFirstJudge === undefined) workMsAtFirstJudge = workMs
        if (pushingOpen) { againTotal++; mergeBacks++; pushingOpen = false }
        if (lastPushAt !== undefined) pushReverted = true
        startRun("judge", e.server, e.model, e.at, undefined, nextJudgeIsShort)
        nextJudgeIsShort = false
        judgeOn = true; prepOn = false; liveOn = false; pushWait = false; stuck = false
        break
      case "back": {
        const c = inferCause(e)
        againTotal++
        if (c === "merge") {
          mergeBacks++
        } else {
          judgeBacks++
          roundOutcomes.push({ round: roundNum, hadAnother: true })
          roundNum++
        }
        closeRun(keyOf("judge"), e.at)
        judgeOn = false; prepOn = false; liveOn = false; pushWait = false; pushingOpen = false; nextJudgeIsShort = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      }
      case "passed": {
        closeRun(keyOf("judge"), e.at)
        roundOutcomes.push({ round: roundNum, hadAnother: false })
        judgeOn = false; prepOn = false; pushingOpen = false; nextJudgeIsShort = false
        const nxt = events[i + 1]
        pushWait = !(nxt && (nxt.what === "pushing" || nxt.what === "delivered" || nxt.what === "step") && nxt.at - e.at <= 1_000)
        break
      }
      case "pushing": {
        if (workMsAtPushing) workMsAtPushing.push(workMs)
        else workMsAtPushing = [workMs]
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
          leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        }
        break
      case "stuck":
        closeAllRuns(e.at)
        stuck = true; leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        pushingOpen = false
        break
      case "delivered":
      case "stopped":
        closeAllRuns(e.at)
        paused = false; asking = false; pushWait = false; stuck = false
        leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        pushingOpen = false
        break
    }
  }

  if (!events.length) {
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
      const byKey = runs.length > 12 ? new Map<number, FastRun[]>() : undefined
      if (byKey) {
        for (let i = 0; i < runs.length; i++) {
          const r = runs[i]!
          const k = keyOf(r.who, r.n)
          const arr = byKey.get(k)
          if (arr) arr.push(r)
          else byKey.set(k, [r])
        }
      }
      for (let j = 0; j < docRuns.length; j++) {
        const d = docRuns[j]!
        let matched = false
        if (byKey) {
          const arr = byKey.get(keyOf(d.who, d.n))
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
        } else {
          for (let i = 0; i < runs.length; i++) {
            const r = runs[i]!
            if (r.who !== d.who || r.n !== d.n) continue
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
          if (byKey) {
            const k = keyOf(d.who, d.n)
            const arr = byKey.get(k)
            if (arr) arr.push(entry)
            else byKey.set(k, [entry])
          }
        }
      }
    }
  }

  let planMs: number | undefined
  let buildMs: number | undefined
  let checkMs: number | undefined
  let judgeMs: number | undefined
  if (runs.length) {
    let planIvs: Interval[] | undefined
    let taskIvs: Interval[] | undefined
    let checkIvs: Interval[] | undefined
    let judgeIvs: Interval[] | undefined
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]!
      const iv: Interval = [r.started, Math.max(r.started, r.ended ?? end)]
      if (r.who === "leader") (planIvs ??= []).push(iv)
      else if (r.who === "task") (taskIvs ??= []).push(iv)
      else if (r.who === "check") (checkIvs ??= []).push(iv)
      else (judgeIvs ??= []).push(iv)
    }
    if (planIvs) planMs = planIvs.length === 1 ? planIvs[0]![1] - planIvs[0]![0] : unionMs(mergeIntervals(planIvs))
    let mTasks: Interval[] | undefined
    if (taskIvs) {
      if (taskIvs.length === 1) {
        mTasks = taskIvs[0]![1] > taskIvs[0]![0] ? taskIvs : undefined
        if (mTasks) buildMs = mTasks[0]![1] - mTasks[0]![0]
      } else {
        mTasks = mergeIntervals(taskIvs)
        if (mTasks.length) buildMs = unionMs(mTasks)
      }
    }
    if (checkIvs) {
      const mChecks = mergeIntervals(checkIvs)
      const solo = mTasks?.length ? subtractIntervals(mChecks, mTasks) : mChecks
      if (solo.length) checkMs = unionMs(solo)
    }
    if (judgeIvs) judgeMs = judgeIvs.length === 1 ? judgeIvs[0]![1] - judgeIvs[0]![0] : unionMs(mergeIntervals(judgeIvs))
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

  const effJudgeBacks = Math.max(judgeBacks, q.found?.length ? Math.max(0, q.round - 1) : 0)
  const effMergeBacks = Math.max(mergeBacks, q.merges ?? 0)

  return {
    openWait,
    lastEvent,
    stateSince,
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
    workMinutesAtPushing: workMsAtPushing ? workMsAtPushing.map(v => v / 60_000) : EMPTY_NUMS,
    roundOutcomes,
    partial,
  }
}

// --- ETA model (age-weighted workspace history, task features, elapsed survival, round hazard, RSS P80) ---

function interpPositive(a: number, b: number, frac: number): number {
  if (frac <= 0) return a
  if (frac >= 1) return b
  // Geometric interpolation when the jump is wide (>2x) prevents one huge outlier from inflating P80 linearly.
  if (a > 0 && b > a * 2) return Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * frac)
  return a + (b - a) * frac
}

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
      return interpPositive(s[i - 1]!.v, s[i]!.v, Math.max(0, Math.min(1, frac)))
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

function toQuantileTable(items: readonly EtaSample[], pts = 12): Float64Array {
  const n = items.length
  if (!n) return new Float64Array(0)
  const out = new Float64Array(pts)
  if (n === 1) { out.fill(items[0]!.v); return out }
  const s = [...items].sort((a, b) => a.v - b.v)
  let total = 0
  for (let i = 0; i < n; i++) total += s[i]!.w
  if (total <= 0) return out
  // Single O(N + pts) sweep across sorted samples.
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
    if (idx === 0) {
      out[k] = s[0]!.v
    } else {
      const curMid = (prevCum + cum) / (2 * total)
      if (curMid < p) {
        out[k] = s[n - 1]!.v
      } else {
        const prevMid = (prevCum - s[idx - 1]!.w / 2) / total
        const frac = curMid > prevMid ? (p - prevMid) / (curMid - prevMid) : 0
        out[k] = interpPositive(s[idx - 1]!.v, s[idx]!.v, Math.max(0, Math.min(1, frac)))
      }
    }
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
  return lo === hi ? t[lo]! : interpPositive(t[lo]!, t[hi]!, pos - lo)
}

/** Conditional remaining minutes given `elapsed` minutes already spent in a step (`E[T - e | T > e]`). */
function condRemaining(table: Float64Array, scale: number, elapsed: number, p: number): number {
  const n = table.length
  if (!n) return Math.max(1, elapsed * 0.3)
  if (elapsed <= 0.2) return tableQuantile(table, p) * scale
  // Collect survival points strictly above elapsed.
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
  // Tail fallback: a step running far longer than usual still needs proportional time.
  const med = tableQuantile(table, 0.5) * scale
  const base = Math.max(med * 0.35, elapsed * 0.28)
  if (p <= 0.25) return Math.max(1, base * 0.5)
  if (p >= 0.75) return Math.max(med * 0.9, elapsed * 0.65)
  return base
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
const DEFAULT_SHORT_TABLE = new Float64Array([1.5, 2.5, 4.0])

/** Builds a workspace ETA model from delivered quests. Working time only; newer quests count more. */
export function etaModel(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
  preGrouped?: Map<string, Task[]>,
  opts: EtaModelOpts = {},
): EtaModel {
  let delivered = quests
    .filter(q => (!project || q.project === project) && q.state === "delivered" && !q.report)
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at))
  const refNow = opts.now ?? (delivered.length ? (delivered[delivered.length - 1]!.ended ?? delivered[delivered.length - 1]!.at) : 0)
  if (opts.todayOnly) {
    const refDay = Math.floor(refNow / 86_400_000)
    delivered = delivered.filter(q => Math.floor((q.ended ?? q.at) / 86_400_000) === refDay)
  } else if (opts.maxAgeHours !== undefined) {
    const cutoff = refNow - opts.maxAgeHours * 3_600_000
    delivered = delivered.filter(q => (q.ended ?? q.at) >= cutoff)
  }
  const n = delivered.length
  if (!n) {
    return {
      count: 0, fullCount: 0,
      taskDurs: EMPTY_TABLE, repairDurs: EMPTY_TABLE, roleTables: {}, modelMult: {}, shortBriefMult: 1,
      judgeRoundDurs: EMPTY_TABLE, shortCheckDurs: EMPTY_TABLE, fromJudgeDurs: EMPTY_TABLE, liveDurs: EMPTY_TABLE,
      pExtraSmall: 0.4, pExtraMulti: 0.7, pExtraByRound: {},
      useTaskFeatures: opts.useTaskFeatures ?? true,
      useElapsed: opts.useElapsed ?? true,
      useRoundHazard: opts.useRoundHazard ?? true,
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
  const decay = opts.rankDecay ?? RANK_DECAY
  const taskDurs: EtaSample[] = []
  const repairDurs: EtaSample[] = []
  const byRole = new Map<string, EtaSample[]>()
  const byModel = new Map<string, EtaSample[]>()
  const shortBriefDurs: EtaSample[] = []
  const judgeRoundDurs: EtaSample[] = []
  const shortCheckDurs: EtaSample[] = []
  const fromJudgeDurs: EtaSample[] = []
  const liveDurs: EtaSample[] = []
  const workTotals: EtaSample[] = []

  let smallYes = 0, smallTot = 0, multiYes = 0, multiTot = 0
  const roundYes = new Map<number, number>()
  const roundTot = new Map<number, number>()

  for (let i = 0; i < n; i++) {
    const q = delivered[i]!
    const qt = byQuest.get(q.id) ?? []
    const end = q.ended ?? q.at
    const full = beginsWithPosted(q)
    if (full) fullCount++
    const an = getAnalysis(q, qt, end)
    const recencyW = opts.equalWeights
      ? 1
      : opts.ageHalfLifeHours !== undefined
        ? Math.pow(0.5, Math.max(0, (refNow - end) / 3_600_000) / opts.ageHalfLifeHours)
        : Math.pow(decay, n - 1 - i)
    const w = recencyW * (full ? 1 : LEGACY_WEIGHT)
    if (an.workMinutes > 0.1) workTotals.push({ v: an.workMinutes, w })

    // Per-task working duration (fast single-run path avoids allocating Interval arrays for 95% of tasks).
    const singleDur = new Map<number, number>()
    let multiByN: Map<number, Interval[]> | undefined
    for (let j = 0; j < an.runs.length; j++) {
      const r = an.runs[j]!
      if ((r.who === "task" || r.who === "check") && r.n !== undefined && r.ended !== undefined) {
        const mArr = multiByN?.get(r.n)
        if (mArr) {
          mArr.push([r.started, r.ended])
        } else if (singleDur.has(r.n)) {
          // Second run for same task number -> promote to interval merge.
          if (!multiByN) multiByN = new Map()
          const first = an.runs.find(x => (x.who === "task" || x.who === "check") && x.n === r.n && x.ended !== undefined)!
          multiByN.set(r.n, [[first.started, first.ended!], [r.started, r.ended]])
        } else {
          singleDur.set(r.n, Math.max(0, r.ended - r.started))
        }
      }
    }
    let origTasks = 0
    const qTaskObs: { min: number; role: string; model: string; briefLen: number }[] = []
    for (let j = 0; j < qt.length; j++) {
      const t = qt[j]!
      if (t.role !== "repair") origTasks++
      const mIvs = multiByN?.get(t.n)
      const ms = mIvs ? unionMs(mergeIntervals(mIvs)) : singleDur.get(t.n)
      if (!ms) continue
      const min = ms / 60_000
      if (min > 0.2) {
        qTaskObs.push({ min, role: t.role ?? "builder", model: modelBase(t.run?.model ?? t.model), briefLen: t.brief.length })
      }
    }
    const perTaskW = qTaskObs.length ? w / qTaskObs.length : w
    for (let j = 0; j < qTaskObs.length; j++) {
      const o = qTaskObs[j]!
      const sample: EtaSample = { v: o.min, w: perTaskW }
      if (o.role === "repair") repairDurs.push(sample)
      else taskDurs.push(sample)
      const rArr = byRole.get(o.role)
      if (rArr) rArr.push(sample)
      else byRole.set(o.role, [sample])
      if (o.model) {
        const mArr = byModel.get(o.model)
        if (mArr) mArr.push(sample)
        else byModel.set(o.model, [sample])
      }
      if (o.briefLen > 0 && o.briefLen < 500) shortBriefDurs.push(sample)
    }

    // Separate full Judge runs from short checks.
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
      let sum = 0
      for (let j = 0; j < fullJRuns.length; j++) sum += fullJRuns[j]!
      fromJudgeDurs.push({ v: sum + (an.stepMs.live ?? 0) / 60_000, w })
    }

    if (an.workMinutesAtPushing.length) {
      const pw = w / an.workMinutesAtPushing.length
      for (let j = 0; j < an.workMinutesAtPushing.length; j++) {
        liveDurs.push({ v: Math.max(0.2, an.workMinutes - an.workMinutesAtPushing[j]!), w: pw })
      }
    } else if (an.stepMs.live !== undefined) {
      liveDurs.push({ v: an.stepMs.live / 60_000, w })
    }

    // Round-to-pass hazard by quest size & round number.
    const isSmall = origTasks <= 1
    for (let j = 0; j < an.roundOutcomes.length; j++) {
      const ro = an.roundOutcomes[j]!
      if (isSmall) { smallTot += w; if (ro.hadAnother) smallYes += w }
      else { multiTot += w; if (ro.hadAnother) multiYes += w }
      roundTot.set(ro.round, (roundTot.get(ro.round) ?? 0) + w)
      if (ro.hadAnother) roundYes.set(ro.round, (roundYes.get(ro.round) ?? 0) + w)
    }
  }

  const allTaskTable = taskDurs.length >= 3 ? toQuantileTable(taskDurs, 12) : EMPTY_TABLE
  const overallMed = allTaskTable.length ? Math.max(1, tableQuantile(allTaskTable, 0.5)) : 15

  const repairTable = repairDurs.length >= 3 ? toQuantileTable(repairDurs, 12) : EMPTY_TABLE
  const roleTables: Record<string, Float64Array> = {}
  for (const [role, arr] of byRole) {
    if (role === "repair") {
      if (repairTable.length) roleTables.repair = repairTable
    } else if (role === "builder" && arr.length === taskDurs.length && allTaskTable.length) {
      roleTables.builder = allTaskTable
    } else if (arr.length >= 4) {
      roleTables[role] = toQuantileTable(arr, 12)
    }
  }
  const modelMult: Record<string, number> = {}
  for (const [mod, arr] of byModel) {
    if (arr.length >= 5) {
      const ratio = weightedQuantile(arr, 0.5) / overallMed
      modelMult[mod] = Math.max(0.65, Math.min(1.5, 0.7 + 0.3 * ratio))
    }
  }
  const shortBriefMult = shortBriefDurs.length >= 4
    ? Math.max(0.65, Math.min(1.2, 0.6 + 0.4 * (weightedQuantile(shortBriefDurs, 0.5) / overallMed)))
    : 1

  const pExtraByRound: Record<number, number> = {}
  for (const [r, tot] of roundTot) {
    if (tot > 0) pExtraByRound[r] = Math.max(0.15, Math.min(0.85, (roundYes.get(r) ?? 0) / tot))
  }

  return {
    count: n,
    fullCount,
    taskDurs: allTaskTable,
    repairDurs: repairTable,
    roleTables,
    modelMult,
    shortBriefMult,
    judgeRoundDurs: judgeRoundDurs.length >= 3 ? toQuantileTable(judgeRoundDurs, 12) : EMPTY_TABLE,
    shortCheckDurs: shortCheckDurs.length >= 2 ? toQuantileTable(shortCheckDurs, 8) : EMPTY_TABLE,
    fromJudgeDurs: fromJudgeDurs.length >= 3 ? toQuantileTable(fromJudgeDurs, 12) : EMPTY_TABLE,
    liveDurs: liveDurs.length >= 3 ? toQuantileTable(liveDurs, 12) : EMPTY_TABLE,
    pExtraSmall: smallTot > 0 ? Math.max(0.15, Math.min(0.85, smallYes / smallTot)) : 0.4,
    pExtraMulti: multiTot > 0 ? Math.max(0.15, Math.min(0.85, multiYes / multiTot)) : 0.7,
    pExtraByRound,
    ...(workTotals.length > 0 && { medianWorkMin: weightedQuantile(workTotals, 0.5) }),
    useTaskFeatures: opts.useTaskFeatures ?? true,
    useElapsed: opts.useElapsed ?? true,
    useRoundHazard: opts.useRoundHazard ?? true,
  }
}

/**
 * Estimates remaining working minutes until live from workspace history and remaining work.
 * - `mid` is set only on stages where empirical median factor error beats 1.6 (working, short check, going live).
 * - `high` is calibrated as the 8-in-10 "at most" bound.
 * - Returns undefined whenever it would be a guess (too little history, before plan, waiting, or stuck).
 */
/** The Angel passed it in the first round and nothing came back. The one meaning of "first try" on every page. */
export const passedFirstTry = (q: Pick<Quest, "round" | "events">) =>
  (q.round || 1) <= 1 && !(q.events ?? []).some(e => e.what === "back")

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

  const useFeatures = model.useTaskFeatures !== false
  const useElapsed = model.useElapsed !== false
  const useHazard = model.useRoundHazard !== false

  const liveTable = model.liveDurs.length ? model.liveDurs : DEFAULT_LIVE_TABLE
  const liveLo = tableQuantile(liveTable, 0.2)
  const liveMid = tableQuantile(liveTable, 0.5)
  const liveHi = Math.max(2, tableQuantile(liveTable, 0.85))

  if (q.state === "pushing" || q.state === "going") {
    const elapsed = useElapsed && q.pushed ? Math.max(0, (now - q.pushed) / 60_000) : 0
    const low = Math.max(0, Math.floor(liveLo - elapsed))
    const mid = Math.max(1, Math.round(liveMid - elapsed))
    const high = Math.max(mid, Math.ceil(liveHi - elapsed), 2)
    return {
      low,
      mid,
      high,
      at: now + mid * 60_000,
      why: `Working time from ${model.count} delivered quests.`,
    }
  }

  if (!model.judgeRoundDurs.length || !model.fromJudgeDurs.length) return undefined

  const hard = q.plan?.hard ?? 3
  const hardMult = useFeatures ? (hard <= 1 ? 0.45 : hard === 2 ? 0.85 : hard === 3 ? 1.0 : hard === 4 ? 1.15 : 1.35) : 1.0
  const fjMed = tableQuantile(model.fromJudgeDurs, 0.5) * Math.max(0.55, hardMult)
  const fjHi = tableQuantile(model.fromJudgeDurs, 0.80) * Math.max(0.6, hardMult)

  if (q.state === "judging") {
    const elapsed = useElapsed && q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / 60_000) : 0
    if (q.short) {
      const sTable = model.shortCheckDurs.length ? model.shortCheckDurs : DEFAULT_SHORT_TABLE
      const low = Math.max(0, Math.floor(condRemaining(sTable, 1, elapsed, 0.2) + liveLo))
      const mid = Math.max(1, Math.round(condRemaining(sTable, 1, elapsed, 0.5) + liveMid))
      const high = Math.max(mid + 1, Math.ceil(condRemaining(sTable, 1, elapsed, 0.85) + liveHi))
      return {
        low,
        mid,
        high,
        at: now + mid * 60_000,
        why: `Quick check after other work went live.`,
      }
    }
    // Full Angel rounds cannot beat factor 1.6 for a single point estimate -> give "at most" only.
    const low = Math.max(0, Math.floor(condRemaining(model.judgeRoundDurs, 1, elapsed, 0.2) + liveLo))
    const jHi = condRemaining(model.judgeRoundDurs, 1, elapsed, 0.8) + liveHi
    const high = Math.max(low + 1, Math.ceil(Math.max(jHi, fjHi - elapsed)))
    return {
      low,
      high,
      at: now + high * 60_000,
      why: "At most; Angel rounds vary too much for one number.",
    }
  }

  // q.state === "working"
  if (!qTasks.length) return undefined
  const open: Task[] = []
  let origTasks = 0
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.role !== "repair") origTasks++
    if (t.state !== "done") open.push(t)
  }
  if (!open.length) {
    const low = Math.max(0, Math.floor(tableQuantile(model.judgeRoundDurs, 0.2) + liveLo))
    const high = Math.max(low + 1, Math.ceil(fjHi))
    return {
      low,
      high,
      at: now + high * 60_000,
      why: "At most; Angel rounds vary too much for one number.",
    }
  }
  if (!model.taskDurs.length) return undefined

  let allRepair = true
  for (let i = 0; i < open.length; i++) if (open[i]!.role !== "repair") { allRepair = false; break }
  const isRepairStage = q.round > 1 || allRepair

  const taskEstimate = (t: Task): { lo: number; mid: number; hi: number } => {
    if (useElapsed && t.state === "running" && t.check && !t.check.ended) {
      const el = Math.max(0, (now - t.check.started) / 60_000)
      return { lo: Math.max(0.5, 1.5 - el), mid: Math.max(1, 3.5 - el), hi: Math.max(2, 6 - el) }
    }
    const role = t.role ?? "builder"
    const baseTable = useFeatures ? (model.roleTables[role] ?? model.taskDurs) : model.taskDurs
    let mult = hardMult
    if (useFeatures) {
      const fN = t.files?.length ?? 0
      if (fN > 0) mult *= Math.max(0.7, Math.min(1.45, Math.sqrt(fN / 6)))
      if (t.brief.length > 0 && t.brief.length < 500) mult *= model.shortBriefMult
      const mb = modelBase(t.run?.model ?? t.model)
      if (mb && model.modelMult[mb] !== undefined) mult *= model.modelMult[mb]!
      if (role === "scout" && !model.roleTables.scout) mult *= 0.65
      mult = Math.max(0.4, Math.min(1.9, mult))
    }

    if (useElapsed && t.state === "running" && t.run && !t.run.ended) {
      const el = Math.max(0, (now - t.run.started) / 60_000)
      return {
        lo: condRemaining(baseTable, mult, el, 0.2),
        mid: condRemaining(baseTable, mult, el, 0.5),
        hi: condRemaining(baseTable, mult, el, 0.8),
      }
    }
    return {
      lo: tableQuantile(baseTable, 0.2) * mult,
      mid: tableQuantile(baseTable, 0.5) * mult,
      hi: tableQuantile(baseTable, 0.8) * mult,
    }
  }

  const openByN = new Map<number, Task>()
  const estByN = new Map<number, { lo: number; mid: number; hi: number }>()
  for (let i = 0; i < open.length; i++) {
    const t = open[i]!
    openByN.set(t.n, t)
    estByN.set(t.n, taskEstimate(t))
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
  const jLo = tableQuantile(model.judgeRoundDurs, 0.2) * jScale
  const jMid = tableQuantile(model.judgeRoundDurs, 0.5) * jScale
  const low = Math.max(0, Math.floor(bLo + jLo + liveLo))

  // RSS combination for calibrated 8-in-10 `high` ("at most").
  const dB = Math.max(0, bHi - bMid)
  const dJ = Math.max(0, fjHi - fjMed)
  const high = Math.max(low + 1, Math.ceil(bMid + fjMed + Math.sqrt(dB * dB + dJ * dJ)))

  if (isRepairStage) {
    // Repair rounds cannot beat factor 1.6 -> omit mid, give "at most" only.
    return {
      low,
      high,
      at: now + high * 60_000,
      why: "At most; repair rounds vary too much for one number.",
    }
  }

  // Combine empirical build DAG + post-Judge median, scaled gently by round/size/finding hazard.
  let postMid = fjMed
  if (useHazard) {
    const baseP = origTasks <= 1 ? model.pExtraSmall : model.pExtraMulti
    const roundP = model.pExtraByRound[q.round]
    let pExtra = roundP !== undefined ? 0.65 * baseP + 0.35 * roundP : baseP
    if (useFeatures && hard <= 1) pExtra *= 0.5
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
    postMid = fjMed * hazMult
  }
  const rawMid = bMid + postMid
  const mid = Math.min(high, Math.max(low, Math.max(1, Math.round(rawMid))))
  return {
    low,
    mid,
    high,
    at: now + mid * 60_000,
    why: `Working time from ${model.count} delivered quests.`,
  }
}

// --- Quest text builders (plain human words, <= 90 chars per line) ---

const isJoinTask = (t: Task, q: Quest): boolean => {
  if (/bring it together|what others changed|\bjoin\b/i.test(t.title)) return true
  if (t.role !== "repair" || /repair what the (?:judge|short check) found/i.test(t.title)) return false
  if (t.state === "done") return false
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
  return s.replace(/^The owner's words:\s*/i, "").replace(/^"([^"]+)"\.?$/, "$1")
}

/**
 * Picks `gets` (<= 90 chars, never cut mid-sentence):
 * 1. `plan.gets` when present (future Ichor field).
 * 2. `quest.built` or `plan.summary` ONLY when single-clause, free of programmer words, and <= 90 chars.
 * 3. Otherwise prefers the quest's own title, cleaned of Git/file jargon.
 */
function pickGets(q: Quest): string {
  const planGets = (q.plan as PlanWithGets | undefined)?.gets
  if (planGets?.trim()) {
    const fit = fitCompleteSentence(planGets, MAX_LINE, true)
    if (fit) return fit
  }

  const proseCandidates = [q.built, q.plan?.summary]
  for (let i = 0; i < proseCandidates.length; i++) {
    const raw = proseCandidates[i]
    if (!raw?.trim()) continue
    const trimmed = oneLine(raw)
    if (hasCodeWords(trimmed)) continue
    const firstMatch = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(trimmed)
    const first = firstMatch ? firstMatch[0]!.trim() : trimmed
    if (hasMultipleClauses(first)) continue
    const fit = fitCompleteSentence(first, MAX_LINE, true)
    if (fit) return fit
  }

  const title = oneLine(q.title)
  if (title) {
    const fit = fitCompleteSentence(title, MAX_LINE, true)
    if (fit) return fit
  }

  const goal = cleanGoalText(q.goal)
  if (goal) {
    const fit = fitCompleteSentence(goal, MAX_LINE, true)
    if (fit) return fit
  }

  return fitCompleteSentence(title || goal, MAX_LINE, false) || `Quest ${q.n}.`
}

function behindWhySentence(
  nums: readonly number[] | undefined,
  waitSince: number | undefined,
  now: number,
  questByN?: Map<number, Quest>,
  tasksByQuest?: Map<string, Task[]>,
  model?: EtaModel,
  slots = 2,
): string {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  const age = fmtWaitAge(waitSince, now)
  const lead = age ? `Waits ${age} for` : "Waits for"
  if (!unique.length) return `${lead} another quest to finish first.`

  if (unique.length === 1) {
    const n = unique[0]!
    const blocker = questByN?.get(n)
    if (blocker) {
      if (blocker.state === "stuck") return `${lead} quest ${n}, which is stuck.`
      if (needsYou(blocker)) return `${lead} quest ${n}, which needs you.`
      if (blocker.may && (blocker.state === "asking" || blocker.state === "push?")) return `${lead} quest ${n}, which waits for the owner.`
      if (blocker.state === "paused") return `${lead} quest ${n}, which is paused.`
      if (model) {
        const bTasks = tasksByQuest?.get(blocker.id) ?? []
        const bEta = estimateEta(blocker, bTasks, model, now, slots)
        if (bEta) {
          if (bEta.mid !== undefined) {
            const full = `${lead} quest ${n}, which is live in about ${bEta.mid} min.`
            return full.length <= MAX_LINE ? full : `${lead} quest ${n}, live in about ${bEta.mid} min.`
          }
          const full = `${lead} quest ${n}, live in at most ${bEta.high} min.`
          return full.length <= MAX_LINE ? full : `Waits for quest ${n}, live in at most ${bEta.high} min.`
        }
      }
    }
    return `${lead} quest ${n} to finish first.`
  }

  const list = joinWords(unique.slice(0, 3).map(n => `quest ${n}`))
  const more = unique.length > 3 ? ` and ${unique.length - 3} more` : ""
  return `${lead} ${list}${more} to finish first.`
}

const STUCK_WHY: Record<StuckCause, string> = {
  plans: "Two plans failed, so the quest stopped.",
  rounds: "The Angel found problems in every round.",
  merge: "Other work kept changing the same places.",
  send: "The finished work could not go live.",
  live: "The live site did not update within 30 minutes.",
  answer: "An agent stopped giving usable answers.",
  error: "Something went wrong and the quest halted.",
}

function campaignNameOf(q: Quest): string | undefined {
  const raw = (q as QuestWithCampaign).campaign?.name
  if (!raw?.trim()) return undefined
  return fitLabel(raw, 56) || undefined
}

function campaignWaitingWhy(
  name: string,
  behind: readonly number[] | undefined,
  now: number,
  opts: { questByN?: Map<number, Quest>; tasksByQuest?: Map<string, Task[]>; model?: EtaModel; slots?: number },
): string {
  const unique = [...new Set(behind ?? [])].filter(n => Number.isFinite(n))
  if (unique.length === 1 && opts.questByN && opts.model) {
    const n = unique[0]!
    const blocker = opts.questByN.get(n)
    if (blocker && blocker.state !== "stuck" && blocker.state !== "paused" && !needsYou(blocker)) {
      const bEta = estimateEta(blocker, opts.tasksByQuest?.get(blocker.id) ?? [], opts.model, now, opts.slots ?? 2)
      if (bEta) {
        const tail = bEta.mid !== undefined
          ? `quest ${n} is live in about ${bEta.mid} min.`
          : `quest ${n} is live in at most ${bEta.high} min.`
        const combined = `Next in ${name}; ${tail}`
        if (combined.length <= MAX_LINE) return combined
      }
    }
  }
  return `Next in ${name}.`
}

const CASE_STATES: ReadonlySet<QuestState> = new Set(["posted", "planning", "working", "judging", "pushing"])

function questionLine(raw: string): string {
  const s = oneLine(raw)
  return s.length <= 160 ? s : `${s.slice(0, 159).trimEnd()}…`
}

function buildWhy(
  q: Quest,
  an: QuestAnalysis,
  now: number,
  opts: {
    guest?: boolean
    archived?: boolean
    questByN?: Map<number, Quest>
    tasksByQuest?: Map<string, Task[]>
    model?: EtaModel
    slots?: number
  },
): string | undefined {
  if (opts.guest || opts.archived) return undefined
  // What a member may not do waits for the owner.
  if (q.may && !needsYou(q)) {
    if (q.state === "asking") return "The plan waits for the owner."
    if (q.state === "push?") return "It passed. The owner puts it live."
    if (q.wants?.models.some(m => m.until === undefined)) return "The owner picks another model."
    if (an.openWait.open && an.openWait.cause === "owner") return "It waits for the owner."
  }

  if (q.wants && q.state !== "delivered" && q.state !== "stopped") {
    const age = fmtWaitAge(an.openWait.at, now)
    const free = q.wants.models.some(m => m.until === undefined)
    if (free) return age ? `Waits ${age} for you to pick another model.` : "Waits for you to pick another model."
    const soonest = q.wants.models
      .map(m => m.until)
      .filter((u): u is number => typeof u === "number" && u > now)
      .sort((a, b) => a - b)[0]
    if (soonest !== undefined) {
      const rem = Math.max(1, Math.round((soonest - now) / 60_000))
      return age ? `Waits ${age} for model limit; resets in ${rem} min.` : `Waits for model limit; resets in ${rem} min.`
    }
    return age ? `Waits ${age} for a model limit to reset.` : "Waits for a model limit to reset."
  }

  if (q.state === "stuck") {
    if (q.help?.state === "looking") return "This got stuck and the God is looking into it."
    if (q.help?.state === "waiting") {
      if (q.help.after !== undefined) return `Waits for quest ${q.help.after}, then goes on by itself.`
      if (q.help.until !== undefined) {
        const mins = Math.max(1, Math.round((q.help.until - now) / 60_000))
        return `Waits ${mins} ${mins === 1 ? "minute" : "minutes"}, then goes on by itself.`
      }
      return "Waits a moment, then goes on by itself."
    }
    if (q.help?.state === "asked" && q.help.question) {
      return questionLine(q.help.question) || STUCK_WHY[inferStuckCause(q)]
    }
    return STUCK_WHY[inferStuckCause(q)]
  }

  if (CASE_STATES.has(q.state) && q.help?.case) {
    if (q.help.state === "looking") return caseLookingLine(q.help.case)
    if (q.help.state === "asked" && q.help.question) return questionLine(q.help.question)
  }

  const campName = campaignNameOf(q)

  if ((q.state === "planning" || q.state === "working") && !q.anyway && q.behind?.length) {
    if (campName) return campaignWaitingWhy(campName, q.behind, now, opts)
    return behindWhySentence(q.behind, an.openWait.at ?? q.ready, now, opts.questByN, opts.tasksByQuest, opts.model, opts.slots)
  }

  if (an.openWait.open && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused") {
    if (campName) return campaignWaitingWhy(campName, q.behind, now, opts)
    const age = fmtWaitAge(an.openWait.at, now)
    const lead = age ? `Waits ${age} for` : "Waits for"
    switch (an.openWait.cause) {
      case "quest":
        return behindWhySentence(q.behind, an.openWait.at, now, opts.questByN, opts.tasksByQuest, opts.model, opts.slots)
      case "room":
        return `${lead} a free server; starts when one frees up.`
      case "limit":
        return `${lead} a model limit to reset.`
      case "git":
        return `${lead} project storage; starts once it is free.`
      case "owner":
        return `${lead} your decision.`
      default:
        return age ? `Waits ${age} before the next step starts.` : "Waits before the next step starts."
    }
  }

  if (q.state === "posted" && campName) {
    return campaignWaitingWhy(campName, q.behind, now, opts)
  }

  if (q.state === "paused") {
    const age = fmtWaitAge(an.stateSince, now)
    return age ? `Paused ${age} ago; resumes when you press Resume.` : "Paused until you press Resume."
  }
  if (q.state === "asking") {
    const age = fmtWaitAge(an.stateSince, now)
    return age ? `Plan ready for ${age}; starts when you press Start.` : undefined
  }
  if (q.state === "push?") {
    const age = fmtWaitAge(an.stateSince, now)
    return age ? `Passed ${age} ago; goes live when you approve.` : undefined
  }

  // Explain long times from real rounds, joins, replans, retries, or lost runs.
  const clauses: string[] = []
  if (an.judgeBacks > 0) clauses.push(`The Angel found something ${timesWord(an.judgeBacks)}`)
  if (an.mergeBacks > 0) {
    clauses.push(clauses.length ? `other work went live first ${timesWord(an.mergeBacks)}` : `Other work went live first ${timesWord(an.mergeBacks)}`)
  }
  if (q.replanned && clauses.length < 2) {
    clauses.push(clauses.length ? "a second plan took over" : "The first plan failed, so a second plan took over")
  }
  if (clauses.length) {
    const joined = clauses.length === 2 ? `${clauses[0]}, and ${clauses[1]}.` : `${clauses[0]}.`
    if (joined.length <= MAX_LINE) return joined
    return `${clauses[0]}.`
  }
  if (an.lostRuns >= 2) return `A server or model limit interrupted work ${timesWord(an.lostRuns)}.`
  if (an.taskFaults >= 2) return `Checks sent a part back ${timesWord(an.taskFaults)}.`
  if (q.state === "going") {
    const age = fmtWaitAge(q.pushed, now)
    return age ? `Sent ${age} ago; waiting for the live site to update.` : "Waiting for the live site to update."
  }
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
    if (q.state === "stopped") return { state: q.joined !== undefined ? "Joined" : "Stopped", tone: "calm" }
    return { state: "Archived", tone: "calm" }
  }
  if (!opts.guest && q.wants && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused") {
    // With every model at its limit there is nothing to choose: it goes on by itself.
    return needsYou(q) ? { state: "Choose model", tone: "you" } : { state: "Waiting", tone: "wait" }
  }
  if (!opts.guest && CASE_STATES.has(q.state) && q.help?.case) {
    if (q.help.state === "looking") return { state: "Looking", tone: "run" }
    if (q.help.state === "asked") return needsYou(q) ? { state: "Needs you", tone: "you" } : { state: "Waiting", tone: "wait" }
  }
  if (
    q.state !== "delivered"
    && q.state !== "stopped"
    && q.state !== "paused"
    && q.state !== "asking"
    && q.state !== "push?"
    && q.state !== "stuck"
    && shownQuestions(q).length > 0
  ) {
    return { state: "Question", tone: "you" }
  }
  switch (q.state) {
    case "posted":
      return { state: !opts.guest && an.openWait.open ? "Waiting" : "Queued", tone: "wait" }
    case "planning":
      return !opts.guest && an.openWait.open
        ? { state: "Waiting", tone: "wait" }
        : { state: "Planning", tone: "run" }
    case "asking":
      return { state: "Plan ready", tone: needsYou(q) ? "you" : "wait" }
    case "working": {
      if (!opts.guest && !q.anyway && q.behind?.length) return { state: "Waiting", tone: "wait" }
      const running: Task[] = []
      for (let i = 0; i < qTasks.length; i++) if (qTasks[i]!.state === "running") running.push(qTasks[i]!)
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
      return { state: q.round > 1 ? `Angel, round ${q.round}` : "Angel", tone: "run" }
    case "push?":
      return { state: "Ready for live", tone: needsYou(q) ? "you" : "wait" }
    case "pushing":
      if (!opts.guest && an.openWait.open) return { state: "Waiting", tone: "wait" }
      return { state: "Going live", tone: "run" }
    case "going":
      return { state: "Going live", tone: "run" }
    case "delivered":
      return { state: "Live", tone: "done" }
    case "stopped":
      return { state: q.joined !== undefined ? "Joined" : "Stopped", tone: "calm" }
    case "stuck":
      if (!opts.guest && q.help?.state === "looking") return { state: "Looking", tone: "run" }
      if (!opts.guest && q.help?.state === "waiting") return { state: "Waiting", tone: "wait" }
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
  const meta = (r?: Run) => opts.guest || !r ? {} : { ...(shortModel(r.model) && { model: shortModel(r.model) }), server: r.server, ...((r.from || r.here) && { here: `${r.from ? `Moved here from ${r.from}. ` : ""}${r.here ?? ""}`.trim() }) }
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
          ? "Verifies the joined work"
          : `Checks: ${fitLabel(t.title, MAX_LINE - 8) || `Part ${t.n}`}`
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
            if (leader) {
              who = leaderName
              does = `${leaderName} joins it with what went live meanwhile`
            } else {
              does = "Joins it with what went live meanwhile"
            }
          } else {
            const plainFix = t.plain && !hasCodeWords(t.plain) ? fitLabel(t.plain, MAX_LINE - 9) : ""
            does = plainFix
              ? `Repairs: ${plainFix}`
              : "Repairs what the Angel found"
          }
        } else if (t.role === "scout") {
          who = "Scout"
          does = fitLabel(t.title, MAX_LINE) || `Part ${t.n}`
        } else if (t.role === "tester") {
          who = "Tester"
          does = fitLabel(t.title, MAX_LINE) || `Part ${t.n}`
        } else {
          does = fitLabel(t.title, MAX_LINE) || `Part ${t.n}`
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
            ? `Joining finished part: ${fitLabel(t.title, MAX_LINE - 23) || `Part ${t.n}`}`
            : `Preparing check for: ${fitLabel(t.title, MAX_LINE - 21) || `Part ${t.n}`}`,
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
          does: "Preparing the finished work for the Angel",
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
          does: "Quick check after other work went live",
          since: q.judge.started,
          ...meta(q.judge),
        })
      } else {
        out.push({
          key: `judge-${q.judge.thread || q.id}`,
          who: "Angel",
          kind: "judge",
          does: q.round > 1 ? `The Angel tries everything, round ${q.round}` : "The Angel tries everything",
          since: q.judge.started,
          ...meta(q.judge),
        })
      }
    } else if (!an.openWait.open) {
      const joining = an.lastEvent?.what === "step" && an.lastEvent.step === "join"
      if (an.lastEvent?.what === "step" && an.lastEvent.step === "test") {
        out.push({ key: `test-${q.id}`, who: "Ichor", kind: "ichor", does: "All parts together: compiled and tested once", since: an.lastEvent.at })
        return out
      }
      out.push({
        key: `prep-judge-${q.id}`,
        who: joining && leader ? leaderName : "Ichor",
        ...(joining && leader && { sigil: leader.avatar }),
        kind: joining && leader ? "leader" : "ichor",
        does: joining
          ? `${leader ? leaderName : "Ichor"} joins it with what went live meanwhile`
          : "Preparing the Angel",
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
      does: "Sending the finished work to go live",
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

function plainTaskLine(t: Task, q: Quest): string {
  if (t.role === "repair" && isJoinTask(t, q)) return "Join with what went live meanwhile"
  if (t.plain) {
    const noCode = !hasCodeWords(t.plain)
    if (noCode) {
      const p = stripEndDots(NEEDS_CLEAN_REST.test(t.plain) ? cleanPlain(t.plain) : oneLine(t.plain))
      if (p && p.length <= MAX_LINE) return p
    }
  }
  const title = fitLabel(t.title, MAX_LINE)
  if (title) return title
  return fitLabel(t.plain || t.title, MAX_LINE) || `Part ${t.n}`
}

function buildLeft(
  q: Quest,
  qTasks: readonly Task[],
  opts: { ask?: boolean; live?: boolean; archived?: boolean; guest?: boolean },
): Line[] {
  if (q.state === "delivered" || q.state === "stopped") return []
  const liveLabel = opts.ask ? "You put it live" : "Goes live"
  const eff: QuestState = q.state === "paused" ? (q.before ?? "working") : q.state

  if (eff === "posted" || eff === "planning") {
    return [
      { key: "step-plan", text: "Write the plan", state: eff === "planning" ? "now" : "next" },
      { key: "step-build", text: "Build the planned parts", state: "next" },
      { key: "step-judge", text: "The Angel tries everything", state: "next" },
      { key: "step-live", text: liveLabel, state: "next" },
    ]
  }

  if (eff === "push?") {
    return [
      { key: "step-live", text: "You put it live", state: "now" },
    ]
  }

  if (eff === "pushing" || eff === "going") {
    return [{ key: "step-live", text: "Goes live", state: "now" }]
  }

  if (eff === "judging") {
    const out: Line[] = []
    if (!opts.guest && q.short) {
      out.push({ key: "step-short", text: "Quick check after other work went live", state: "now" })
    } else {
      out.push({
        key: "step-judge",
        text: q.round > 1 ? `The Angel tries everything, round ${q.round}` : "The Angel tries everything",
        state: "now",
      })
    }
    out.push({ key: "step-live", text: liveLabel, state: "next" })
    return out.slice(0, 5)
  }

  const tail: Line[] = [
    { key: "step-judge", text: "The Angel tries everything", state: "next" },
    { key: "step-live", text: liveLabel, state: "next" },
  ]
  const head: Line[] = []
  if (eff === "asking") {
    head.push({ key: "step-approve-plan", text: "Approve the plan", state: "now" })
  }

  const openTasks = qTasks
    .filter(t => t.state !== "done")
    .sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || a.n - b.n)

  const openMustFindings: FindingWithPlain[] = !opts.guest
    ? ((q.findings ?? []) as FindingWithPlain[]).filter(f => f.open && f.weight === "must")
    : []

  const workItems: Line[] = []
  const onlyRepairs = openTasks.length > 0 && openTasks.every(t => t.role === "repair")
  if (onlyRepairs && openMustFindings.length > 0) {
    const joinTasks = openTasks.filter(t => isJoinTask(t, q))
    for (let i = 0; i < joinTasks.length; i++) {
      workItems.push({ key: `join-${joinTasks[i]!.n}`, text: "Join with what went live meanwhile", state: "repair" })
    }
    const codeFindings: FindingWithPlain[] = []
    for (let i = 0; i < openMustFindings.length; i++) {
      const f = openMustFindings[i]!
      if (f.plain?.trim()) {
        const text = fitLabel(f.plain, MAX_LINE) || "Repair what the Angel found"
        workItems.push({ key: `finding-${f.n}`, text, state: "repair", proof: f.text })
      } else if (!hasCodeWords(f.text)) {
        const text = fitLabel(f.text.replace(/^Asked for and not there:\s*/i, "Missing: "), MAX_LINE) || "Repair what the Angel found"
        workItems.push({ key: `finding-${f.n}`, text, state: "repair", proof: f.text })
      } else {
        codeFindings.push(f)
      }
    }
    if (codeFindings.length) {
      const count = codeFindings.length
      workItems.push({
        key: `findings-code-${codeFindings[0]!.n}`,
        text: count === 1 ? "Repair what the Angel found" : `Repair what the Angel found (${count} things)`,
        state: "repair",
        proof: codeFindings.map(f => f.text).join("\n"),
      })
    }
  } else {
    for (let i = 0; i < openTasks.length; i++) {
      const t = openTasks[i]!
      const isRepair = t.role === "repair"
      workItems.push({
        key: `open-${t.n}`,
        text: plainTaskLine(t, q),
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
    visibleWork.push({ key: "open-more", text: `${plural(hidden, "more part")} to build`, state: "next" })
  } else if (budget === 1) {
    visibleWork.push({ key: "open-more", text: `${plural(workItems.length, "part")} left to build`, state: "next" })
  }

  return [...head, ...visibleWork, ...tail].slice(0, 5)
}

function buildDone(q: Quest, qTasks: readonly Task[], an: QuestAnalysis): Line[] {
  const finished: Task[] = []
  for (let i = 0; i < qTasks.length; i++) if (qTasks[i]!.state === "done") finished.push(qTasks[i]!)
  if (!finished.length) return []

  const finishedAt = (t: Task) => an.doneAtByN?.get(t.n) ?? t.check?.ended ?? t.run?.ended ?? 0
  if (finished.length > 1) finished.sort((a, b) => finishedAt(b) - finishedAt(a) || b.n - a.n)

  let shotTasks: Set<number> | undefined
  if (q.shots?.length) {
    shotTasks = new Set()
    for (let i = 0; i < q.shots.length; i++) {
      const s = q.shots[i]!
      if (s.by === "builder" && s.n !== undefined) shotTasks.add(s.n)
    }
  }

  const out: Line[] = []
  let joinBatch: { key: string; count: number; ms: number; proofs: string[] } | undefined
  let repairBatch: { key: string; count: number; ms: number; proofs: string[] } | undefined
  const flushBatches = () => {
    if (joinBatch) {
      out.push({
        key: joinBatch.key,
        text: joinBatch.count === 1
          ? "Joined with what went live meanwhile."
          : `Joined with what went live meanwhile (${joinBatch.count} times).`,
        state: "done",
        ...(joinBatch.ms > 0 && { ms: joinBatch.ms }),
        ...(joinBatch.proofs.length > 0 && { proof: joinBatch.proofs.join("\n") }),
      })
      joinBatch = undefined
    }
    if (repairBatch) {
      out.push({
        key: repairBatch.key,
        text: repairBatch.count === 1
          ? "Repaired what the Angel found."
          : `Repaired what the Angel found (${repairBatch.count} times).`,
        state: "done",
        ...(repairBatch.ms > 0 && { ms: repairBatch.ms }),
        ...(repairBatch.proofs.length > 0 && { proof: repairBatch.proofs.join("\n") }),
      })
      repairBatch = undefined
    }
  }

  for (let i = 0; i < finished.length; i++) {
    const t = finished[i]!
    let ms = 0
    if (t.run?.ended !== undefined) {
      const endT = t.check?.ended !== undefined ? Math.max(t.run.ended, t.check.ended) : t.run.ended
      ms = Math.max(0, endT - t.run.started)
    }

    if (t.role === "repair" && isJoinTask(t, q)) {
      if (repairBatch) flushBatches()
      const pText = t.result || (t.checked ? "Verified by another checker" : "")
      if (joinBatch) {
        joinBatch.count++
        joinBatch.ms += ms
        if (pText) joinBatch.proofs.push(pText)
      } else {
        joinBatch = { key: `done-${t.n}`, count: 1, ms, proofs: pText ? [pText] : [] }
      }
      continue
    }

    if (t.role === "repair" && (!t.result || hasCodeWords(t.result))) {
      if (joinBatch) flushBatches()
      const pText = t.result || t.summary || (t.checked ? "Verified by another checker" : "")
      if (repairBatch) {
        repairBatch.count++
        repairBatch.ms += ms
        if (pText) repairBatch.proofs.push(pText)
      } else {
        repairBatch = { key: `done-${t.n}`, count: 1, ms, proofs: pText ? [pText] : [] }
      }
      continue
    }

    flushBatches()
    let text = ""
    if (t.result && !hasCodeWords(t.result)) {
      const r = t.result
      if (r.length <= MAX_LINE && !r.includes("\n") && !r.includes(". ") && !NEEDS_CLEAN_REST.test(r)) {
        text = endPunct(r.trim())
      } else {
        text = fitCompleteSentence(r, MAX_LINE, true, true)
      }
    }
    if (!text) {
      text = (t.plain && !hasCodeWords(t.plain) ? fitCompleteSentence(t.plain, MAX_LINE, true, true) : "")
        || (t.summary && !hasCodeWords(t.summary) ? fitCompleteSentence(t.summary, MAX_LINE, true, true) : "")
        || fitCompleteSentence(t.title, MAX_LINE, false)
        || `Finished part ${t.n}.`
    }
    let proof: string | undefined
    if (t.result && text !== t.result) proof = t.result
    else if (shotTasks?.has(t.n)) proof = "Verified with proof picture"
    else if (t.checked) proof = "Verified by another checker"

    out.push({
      key: `done-${t.n}`,
      text,
      state: "done",
      ...(ms > 0 && { ms }),
      ...(proof && { proof }),
    })
  }
  flushBatches()
  return out
}

function buildYou(q: Quest, opts: { live?: boolean; archived?: boolean; guest?: boolean }): { text: string; moves: Move[] } | undefined {
  const you = allYou(q, opts)
  return you && { ...you, moves: you.moves.filter(m => can(q, (m.id.startsWith("model:") ? "model" : m.id) as ActionWhat)) }
}
function allYou(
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
        : "Every allowed model hit its limit. Wait or pause.",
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
    return {
      text: "The Angel passed it. Check the proof and put it live.",
      moves: [
        { id: "push", say: "Go live", tip: "Put the finished work live.", main: true },
        { id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true },
      ],
    }
  }

  if (q.state === "stuck") {
    const text = q.help?.state === "asked" && q.help.question
      ? (questionLine(q.help.question) || `${STUCK_WHY[inferStuckCause(q)]} Try again or stop.`)
      : `${STUCK_WHY[inferStuckCause(q)]} Try again or stop.`
    return {
      text,
      moves: [
        { id: "again", say: "Try again", tip: "Restart from where it stopped with fresh tries.", main: true },
        { id: "stop", say: "Stop", tip: "Close this quest without trying again.", asksFirst: true },
      ],
    }
  }

  const openQs = shownQuestions(q)
  if (openQs.length > 0) {
    const q0 = openQs[0]!
    if (q0.kind === "unread" || q0.kind === "approval") {
      const text = q0.kind === "approval"
        ? fitCompleteSentence(`${whoLabel(q0.who, q0.task)} waits for a permission. Try again.`, MAX_LINE, false)
        : fitCompleteSentence(`${whoLabel(q0.who, q0.task)} waits for an unread answer. Try again.`, MAX_LINE, false)
      return {
        text,
        moves: [{ id: "open", say: "Try again", tip: "Open the quest to try the agent again.", main: true }],
      }
    }
    const text = openQs.length > 1
      ? `${openQs.length} questions wait for your answer.`
      : fitCompleteSentence(q0.parts[0]?.text ?? "", MAX_LINE, true)
        || fitCompleteSentence(`${whoLabel(q0.who, q0.task)} asks you something.`, MAX_LINE, false)
    if (q0.secret) {
      const choices = q0.parts.flatMap(p => p.choices).filter(Boolean).slice(0, 2)
      return {
        text,
        moves: choices.length
          ? choices.map((c, i) => ({
              id: "open",
              say: fitLabel(c, 40) || "Answer",
              tip: "Open the quest to answer this question.",
              ...(i === 0 && { main: true }),
            }))
          : [{ id: "open", say: "Answer", tip: "Open the quest to answer this question.", main: true }],
      }
    }
    return {
      text,
      moves: [{ id: "open", say: "Answer", tip: "Open the quest to answer this question.", main: true }],
    }
  }

  if (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked") {
    const text = q.help.question ? questionLine(q.help.question) : "The God has a question for you."
    return {
      text,
      moves: [
        { id: "say", say: "Answer", tip: "Answer the God's question for this quest.", main: true },
        { id: "stop", say: "Stop", tip: "Stop this quest.", asksFirst: true },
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
    tip: `Angel round ${round} of ${ROUNDS_MAX} allowed.`,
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

  let shortVal = ""
  let tipParts = ""
  if (an.stepMs.plan !== undefined) { const v = fmtMin(an.stepMs.plan); shortVal += `P${v}`; tipParts += `Plan ${v}` }
  if (an.stepMs.build !== undefined) { const v = fmtMin(an.stepMs.build); shortVal += (shortVal ? " " : "") + `B${v}`; tipParts += (tipParts ? ", " : "") + `Build ${v}` }
  if (an.stepMs.check !== undefined) { const v = fmtMin(an.stepMs.check); shortVal += (shortVal ? " " : "") + `C${v}`; tipParts += (tipParts ? ", " : "") + `Check ${v}` }
  if (an.stepMs.judge !== undefined) { const v = fmtMin(an.stepMs.judge); shortVal += (shortVal ? " " : "") + `A${v}`; tipParts += (tipParts ? ", " : "") + `Angel ${v}` }
  if (an.stepMs.live !== undefined) { const v = fmtMin(an.stepMs.live); shortVal += (shortVal ? " " : "") + `L${v}`; tipParts += (tipParts ? ", " : "") + `Live ${v}` }
  if (shortVal) {
    stats.push({
      key: "steps",
      name: "Steps",
      value: shortVal,
      tip: `Working time by step: ${tipParts}.`.slice(0, MAX_TIP),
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
  now?: number,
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
  const model = etaModel(delivered, delivTasks, project, tasksByQuest, { now })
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
  // A server that has not reported yet must not make every time longer.
  return Math.max(2, online)
}

function questGlanceInternal(
  q: Quest,
  qTasks: readonly Task[],
  project: Project | undefined,
  leader: Leader | undefined,
  questByN: Map<number, Quest> | undefined,
  tasksByQuest: Map<string, Task[]> | undefined,
  model: EtaModel | undefined,
  slots: number,
  now: number,
  guest: boolean,
): QuestGlance {
  const closed = q.state === "delivered" || q.state === "stopped"
  const bucket = closed ? 0 : Math.floor(now / TIME_BUCKET_MS)
  let behindKey = ""
  if (!guest && q.behind?.length && questByN) {
    for (let i = 0; i < q.behind.length; i++) {
      const n = q.behind[i]!
      const b = questByN.get(n)
      behindKey += `${n}:${b?.state ?? ""}:${b?.round ?? 0}|`
    }
  }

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

  const bucketNow = bucket ? bucket * TIME_BUCKET_MS : now
  const an = getAnalysis(q, qTasks, now)
  const live = !!project?.live
  const ask = project?.push === "ask"
  const archived = !!project?.archived
  const looks = !!q.report || lookOnly(qTasks)
  let { state, tone } = buildStateLabel(q, qTasks, an, { live, archived, guest })
  if (looks && q.state === "delivered") state = "Answered"
  if (looks && state === "Being built") state = "Looking"
  const doing = buildDoing(q, qTasks, an, leader, { live, archived, guest })
  const left: Line[] = !looks ? buildLeft(q, qTasks, { ask, live, archived, guest })
    : q.state === "delivered" || q.state === "stopped" ? [] : [{ key: "step-build", text: "Look for the answer", state: "now" }]
  const done = buildDone(q, qTasks, an)
  const you = buildYou(q, { live, archived, guest })
  const why = buildWhy(q, an, bucketNow, { guest, archived, questByN, tasksByQuest, model, slots })
  const eta = !guest && !archived && !looks && model ? estimateEta(q, qTasks, model, bucketNow, slots) : undefined
  const progress = buildProgress(q, qTasks)
  const stats = buildQuestStats(q, qTasks, an, doing, { project, guest })

  const value: QuestGlance = {
    ...(q.plan?.sigil && { sigil: q.plan.sigil }),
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
  let questByN: Map<number, Quest> | undefined
  let tasksByQuest: Map<string, Task[]> | undefined
  if (q.behind?.length && ctx.quests?.length) {
    questByN = new Map()
    const blockerIds = new Set<string>()
    for (let i = 0; i < ctx.quests.length; i++) {
      const o = ctx.quests[i]!
      if (o.project === q.project) {
        questByN.set(o.n, o)
        if (q.behind.includes(o.n)) blockerIds.add(o.id)
      }
    }
    if (blockerIds.size) {
      tasksByQuest = new Map()
      for (let i = 0; i < ctx.tasks.length; i++) {
        const t = ctx.tasks[i]!
        if (!blockerIds.has(t.quest)) continue
        const arr = tasksByQuest.get(t.quest)
        if (arr) arr.push(t)
        else tasksByQuest.set(t.quest, [t])
      }
    }
  }
  const model = ctx.etaModel ?? (ctx.quests?.length ? getCachedEtaModel(ctx.quests, ctx.tasks, q.project, undefined, now) : undefined)
  const slots = countSlots(ctx.servers)
  return questGlanceInternal(q, qTasks, ctx.project, leader, questByN, tasksByQuest, model, slots, now, guest)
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

  const pQuests: Quest[] = []
  const questByN = new Map<number, Quest>()
  const pQuestIds = new Set<string>()
  for (let i = 0; i < ctx.quests.length; i++) {
    const q = ctx.quests[i]!
    if (q.project !== project.id) continue
    pQuests.push(q)
    pQuestIds.add(q.id)
    questByN.set(q.n, q)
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

  const model = getCachedEtaModel(pQuests, ctx.tasks, project.id, tasksByQuest, now)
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
    const g = questGlanceInternal(q, qTasks, project, leader, questByN, tasksByQuest, model, slots, now, guest)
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
    const cleanT = fitLabel(active.title, Math.max(20, MAX_LINE - leader.name.length - 36)) || `Quest ${active.n}`
    if (active.state === "planning" && active.leader && !active.leader.ended) {
      tone = "run"
      state = "Planning"
      nowText = `${leader.name} plans: ${cleanT}.`
    } else if (active.state === "stuck") {
      tone = "bad"
      state = "Stuck"
      nowText = `${leader.name}'s quest stopped: ${cleanT}.`
    } else if (needsYou(active)) {
      tone = "you"
      state = "Waiting for you"
      nowText = `${leader.name} waits on you: ${cleanT}.`
    } else if (active.state === "paused") {
      tone = "wait"
      state = "Paused"
      nowText = `${leader.name}'s quest paused: ${cleanT}.`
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
          does: `${lName} plans Q${q.n}: ${fitLabel(q.title, Math.max(16, MAX_LINE - lName.length - 14)) || `Quest ${q.n}`}`,
          since: q.leader.started,
          ...(shortModel(q.leader.model) && { model: shortModel(q.leader.model) }),
          server: server.id,
        })
      } else if (q.leader.ended) {
        finishedRuns.push({
          at: q.leader.ended,
          line: {
            key: `did-plan-${q.id}`,
            text: `${lName} planned Q${q.n}: ${fitLabel(q.title, Math.max(16, MAX_LINE - lName.length - 17)) || `Quest ${q.n}`}.`,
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
          who: q.short ? "Checker" : "Angel",
          kind: q.short ? "checker" : "judge",
          does: q.short
            ? `Quick check on Quest ${q.n}`
            : q.round > 1 ? `The Angel tries Quest ${q.n}, round ${q.round}` : `The Angel tries Quest ${q.n}`,
          since: q.judge.started,
          ...(shortModel(q.judge.model) && { model: shortModel(q.judge.model) }),
          server: server.id,
        })
      } else if (q.judge.ended) {
        finishedRuns.push({
          at: q.judge.ended,
          line: {
            key: `did-judge-${q.id}`,
            text: `Angel checked Q${q.n}: ${fitLabel(q.title, MAX_LINE - 19) || `Quest ${q.n}`}.`,
            state: "done",
            ms: Math.max(0, q.judge.ended - q.judge.started),
          },
        })
      }
    }
  }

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
          does: `Checks: ${fitLabel(t.title, MAX_LINE - 8) || `Part ${t.n}`}`,
          since: t.check.started,
          ...(shortModel(t.check.model) && { model: shortModel(t.check.model) }),
          server: server.id,
        })
      } else if (t.check.ended) {
        finishedRuns.push({
          at: t.check.ended,
          line: {
            key: `did-check-${t.id}`,
            text: `Verified: ${fitLabel(t.title, MAX_LINE - 11) || `Part ${t.n}`}.`,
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
          does: fitLabel(t.title, MAX_LINE) || `Part ${t.n}`,
          since: t.run.started,
          ...(shortModel(t.run.model) && { model: shortModel(t.run.model) }),
          server: server.id,
        })
      } else if (t.run.ended) {
        finishedRuns.push({
          at: t.run.ended,
          line: {
            key: `did-task-${t.id}`,
            text: `Built: ${fitLabel(t.title, MAX_LINE - 8) || `Part ${t.n}`}.`,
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
    tip: r ? "Rented automatically when own servers have no room." : "One of your own servers.",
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
      const label = d.does.startsWith(d.who) || d.does.startsWith(`The ${d.who}`) ? d.does : `${d.who}: ${d.does}`
      lines.push(`  Now: ${label}${extra ? ` (${extra})` : ""}`)
    }
  }
  if (g.why) lines.push(`  Why: ${g.why}`)
  if (g.eta) {
    const headline = g.eta.mid !== undefined
      ? `about ${g.eta.mid} min (at most ${g.eta.high} min)`
      : `at most ${g.eta.high} min`
    lines.push(`  ETA: ${headline}${g.eta.why ? ` — ${g.eta.why}` : ""}`)
  }
  if (g.left.length) {
    lines.push(`  Left (${g.left.length}):`)
    for (const l of g.left) lines.push(`    - [${l.state}] ${l.text}`)
  }
  if (g.done.length) {
    lines.push(`  Done (${g.done.length}):`)
    for (const d of g.done.slice(0, 5)) lines.push(`    - ${d.text}`)
    if (g.done.length > 5) lines.push(`    ... ${g.done.length - 5} more done`)
  }
  lines.push(`  Stats: ${g.stats.map(s => `${s.name}=${s.value}`).join(" | ")}`)
  return lines.join("\n")
}
