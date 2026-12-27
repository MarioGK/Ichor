#!/usr/bin/env bun
/**
 * Read-only before/after DeepSeek Flash Party worker usage report across workspaces.
 * Uses the same authorized /api/state and /api/quest/:id access pattern as deploy/ichor.ts,
 * or reads a deterministic local JSON fixture without credentials (--fixture).
 */
import { existsSync, readFileSync } from "node:fs"
import { isFlash, MODEL_SPEC_RE, splitModel } from "../src/model-list.ts"
import type { Happened, Project, Quest, Role, Task } from "../src/types.ts"
import type { Full, State } from "./ichor.ts"

const DEFAULT_PROJECTS = ["Ichor", "Bryta"] as const
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000
const DEFAULT_SAMPLE_LIMIT = 10
const EVENTS_CAP = 400
const MERGE_WHY_RE = /leader['’]s model resolves the merge/i
const MERGE_TITLE = "Bring it together with what others changed"

export type StartRole = Role | "unknown"

export type FlashUsageTask = Task & {
  merge?: { other?: string }
}

export type FlashUsageQuest = Omit<Quest, "events"> & {
  events?: Happened[]
  tasks: FlashUsageTask[]
}

export type InaccessibleQuest = {
  questId: string
  questN?: number
  reason: string
}

export type ActiveBlock = {
  questId: string
  questN: number
  taskN?: number
  state: string
  why: string
}

export type FlashUsageFixture = {
  now?: number | string
  version?: string
  projects: Project[]
  quests: FlashUsageQuest[]
  inaccessibleProjects?: Record<string, string>
  inaccessibleQuests?: Record<string, InaccessibleQuest[]>
}

export type WorkerStart = {
  questId: string
  questN: number
  questTitle: string
  taskN: number
  generation: number
  role: StartRole
  attempt: number
  retry: boolean
  at: number
  atIso: string
  server: string
  model: string
  route: string
  isFlash: boolean
  queuedBeforeCutoff: boolean
  queuedAt?: number
  queuedAtIso?: string
}

export type RoleSummary = {
  role: StartRole
  totalStarts: number
  flashStarts: number
  flashShare: number | null
  initialStarts: number
  retryStarts: number
  flashInitialStarts: number
  flashRetryStarts: number
}

export type RouteSummary = {
  route: string
  isFlash: boolean
  totalStarts: number
  initialStarts: number
  retryStarts: number
  servers: string[]
}

export type ServerSummary = {
  server: string
  totalStarts: number
  flashStarts: number
  flashShare: number | null
}

export type WindowSummary = {
  start: number
  end: number
  startIso: string
  endIso: string
  durationMs: number
  totalStarts: number
  flashStarts: number
  flashShare: number | null
  initialStarts: number
  retryStarts: number
  flashInitialStarts: number
  flashRetryStarts: number
  distinctTasks: number
  distinctQuests: number
  queuedBeforeCutoffStarts: number
  queuedBeforeCutoffFlashStarts: number
  byRole: RoleSummary[]
  byRoute: RouteSummary[]
  byServer: ServerSummary[]
  samples: WorkerStart[]
  queuedBeforeCutoffSamples: WorkerStart[]
}

export type ExclusionCounts = {
  nonPartyEvents: number
  nonPartyBegun: number
  merge: number
  incompleteBegun: number
  duplicateBegun: number
  proposedWithoutStart: number
  outsideWindow: number
}

export type WorkspaceReport = {
  requested: string
  status: "ok" | "partial" | "inaccessible"
  projectId?: string
  projectName?: string
  archived?: boolean
  savedPartyModel?: string
  allowedPartyModels?: string[]
  inspectedQuests: number
  inaccessibleQuests: InaccessibleQuest[]
  truncatedEventsQuests: { questId: string; questN: number; eventCount: number }[]
  activeBlocks: ActiveBlock[]
  excluded: ExclusionCounts
  before: WindowSummary | null
  after: WindowSummary | null
  notes: string[]
}

export type FlashUsageReport = {
  source: "api" | "fixture"
  version?: string
  now: number
  nowIso: string
  cutoff: number
  cutoffIso: string
  windowMs: number
  windowLabel: string
  beforeRange: { start: number; end: number; startIso: string; endIso: string }
  afterRange: { start: number; end: number; startIso: string; endIso: string }
  workspaces: WorkspaceReport[]
}

export type FlashUsageInput = {
  source: "api" | "fixture"
  version?: string
  now?: number
  cutoff: number
  windowMs: number
  requestedProjects: readonly string[]
  sampleLimit?: number
  projects: readonly Project[]
  quests: readonly FlashUsageQuest[]
  inaccessibleProjects?: Readonly<Record<string, string>>
  inaccessibleQuests?: Readonly<Record<string, readonly InaccessibleQuest[]>>
}

export type CliOptions = {
  help: boolean
  cutoff?: number
  windowMs: number
  projects: string[]
  fixture?: string
  json: boolean
  sampleLimit: number
  now?: number
}

export const HELP = `flash-usage — Read-only DeepSeek Flash Party worker usage report (before vs. after release)

Usage:
  bun deploy/flash-usage.ts --cutoff <ISO-8601|epoch-ms> [options]

Options:
  --cutoff <time>        Required. Explicit release cutoff timestamp (ISO-8601 or epoch ms).
  --window <duration>    Matched duration for before and after windows (default: 24h).
                         Supports ms, s, m, h, d (e.g. 60m, 24h, 7d) or integer ms.
                         Before window: [cutoff - window, cutoff)
                         After window:  [cutoff, cutoff + window)
  --project <workspace>  Workspace ID or name to report (repeatable or comma-separated).
                         Defaults to: Ichor, Bryta.
  --fixture <path>       Read a deterministic local JSON fixture instead of calling Ichor.
                         Requires no network access or ICHOR_KEY credentials.
  --samples <N>          Max sample starts shown per window (default: 10).
  --now <time>           Override reference current time (ISO-8601 or epoch ms).
  --json                 Output structured JSON instead of formatted text.
  --help, -h             Show this help and exit 0.

Documented invocations:
  # Authorized live history (uses ICHOR_URL and ICHOR_KEY or ~/.config/ichor-app/key; GET only)
  bun deploy/flash-usage.ts --cutoff 2026-12-26T18:00:00Z --window 24h
  bun deploy/flash-usage.ts --cutoff 2026-12-26T18:00:00Z --window 24h --project Ichor --project Bryta --json

  # Deterministic offline fixture (no credentials required)
  bun deploy/flash-usage.ts --cutoff 2026-12-26T18:00:00Z --window 24h --fixture path/to/fixture.json

Evidence interpretation:
  - Counted starts: distinct actual Party worker starts from quest "begun" events that carry
    valid task number (n), server, and provider-qualified model (provider/id[:level]).
  - Account-qualified routes: routes are grouped by full provider/account key (e.g.
    opencode/cliproxy/opencode-go/deepseek-v4.1-flash vs opencode/opencode-go/deepseek-v4.1-flash),
    and every distinct start is counted without deepSeekWork's latest-per-server deduplication.
  - Flash classification: matches OpenCode Go Flash routes (isFlash in src/model-list.ts).
    Other DeepSeek or non-OpenCode routes stay separate in byRoute and totalStarts.
  - Exclusions: planning (leader/planned), Angel reviews (judge/back/passed), helper checks (check),
    merge resolution tasks (task.merge or Leader merge-resolution runs), merely proposed task.model
    values without a begun event, incomplete begun events, and work outside the requested workspaces
    or matched windows.
  - Retries and roles: attempts are numbered chronologically per (quest, generation, task n) across
    available quest history so retries (attempt >= 2) stay separated from initial starts (attempt 1),
    even when attempt 1 occurred before the window. Roles are separated (builder, scout, tester,
    repair, or unknown when the task record is absent).
  - Queued-before / started-after: starts in the after window whose quest/plan (or prior retry
    failure for retries) occurred strictly before cutoff are flagged and counted separately.
  - Missing history, zero denominators, and blocks:
      * Zero worker starts yields flashShare = null ("n/a (0 worker starts)"), never 0% or NaN.
      * Inaccessible workspaces or failed quest reads are reported explicitly without inventing data.
      * Quests at the 400-event cap are flagged as potentially truncated.
      * Active open-quest waits or task model blocks (such as a Bryta provider configuration error)
        are surfaced read-only without modifying settings or generating paid work.`

export function parseTimestampMs(raw: string, flagName = "timestamp"): number {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error(`Invalid ${flagName}: empty value.`)
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed)
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Invalid ${flagName}: ${raw}`)
    return n
  }
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid ${flagName}: ${raw}`)
  return parsed
}

export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) throw new Error("Invalid --window: empty duration.")
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed)
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error(`Invalid --window: ${raw}`)
    return ms
  }
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(trimmed)
  if (!m) throw new Error(`Invalid --window: ${raw}. Use e.g. 60m, 24h, 7d, or ms.`)
  const amount = Number(m[1])
  const unit = m[2]!
  const factor = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
  const ms = Math.round(amount * factor)
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error(`Invalid --window: ${raw}`)
  return ms
}

export function formatDuration(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`
  if (ms % 60_000 === 0) return `${ms / 60_000}m`
  if (ms % 1_000 === 0) return `${ms / 1_000}s`
  return `${ms}ms`
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    windowMs: DEFAULT_WINDOW_MS,
    projects: [],
    json: false,
    sampleLimit: DEFAULT_SAMPLE_LIMIT,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--help" || arg === "-h" || arg === "help") {
      opts.help = true
      continue
    }
    if (arg === "--json") {
      opts.json = true
      continue
    }
    const needValue = (flag: string) => {
      const next = argv[++i]
      if (next === undefined || next.startsWith("--")) throw new Error(`Missing value for ${flag}.`)
      return next
    }
    if (arg === "--cutoff") {
      opts.cutoff = parseTimestampMs(needValue("--cutoff"), "--cutoff")
    } else if (arg.startsWith("--cutoff=")) {
      opts.cutoff = parseTimestampMs(arg.slice("--cutoff=".length), "--cutoff")
    } else if (arg === "--window") {
      opts.windowMs = parseDurationMs(needValue("--window"))
    } else if (arg.startsWith("--window=")) {
      opts.windowMs = parseDurationMs(arg.slice("--window=".length))
    } else if (arg === "--project" || arg === "--projects") {
      const val = needValue(arg)
      for (const part of val.split(",")) {
        const clean = part.trim()
        if (clean) opts.projects.push(clean)
      }
    } else if (arg.startsWith("--project=") || arg.startsWith("--projects=")) {
      const val = arg.slice(arg.indexOf("=") + 1)
      for (const part of val.split(",")) {
        const clean = part.trim()
        if (clean) opts.projects.push(clean)
      }
    } else if (arg === "--fixture") {
      opts.fixture = needValue("--fixture")
    } else if (arg.startsWith("--fixture=")) {
      opts.fixture = arg.slice("--fixture=".length)
    } else if (arg === "--samples") {
      const raw = needValue("--samples")
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --samples: ${raw}`)
      opts.sampleLimit = Number(raw)
    } else if (arg.startsWith("--samples=")) {
      const raw = arg.slice("--samples=".length)
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --samples: ${raw}`)
      opts.sampleLimit = Number(raw)
    } else if (arg === "--now") {
      opts.now = parseTimestampMs(needValue("--now"), "--now")
    } else if (arg.startsWith("--now=")) {
      opts.now = parseTimestampMs(arg.slice("--now=".length), "--now")
    } else {
      throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`)
    }
  }
  if (!opts.projects.length) opts.projects = [...DEFAULT_PROJECTS]
  return opts
}

function isMergeStart(e: Happened, task?: FlashUsageTask): boolean {
  if (task?.merge) return true
  if (typeof e.why === "string" && MERGE_WHY_RE.test(e.why)) return true
  if (typeof task?.modelWhy === "string" && MERGE_WHY_RE.test(task.modelWhy)) return true
  if (task?.role === "repair" && task.title === MERGE_TITLE) return true
  return false
}

function resolveProject(projects: readonly Project[], ref: string): { project?: Project; ambiguous?: Project[] } {
  const exact = projects.find(p => p.id === ref)
  if (exact) return { project: exact }
  const low = ref.toLowerCase()
  const active = projects.filter(p => !p.archived && p.name.toLowerCase() === low)
  if (active.length === 1) return { project: active[0] }
  if (active.length > 1) return { ambiguous: active }
  const allMatches = projects.filter(p => p.name.toLowerCase() === low)
  if (allMatches.length === 1) return { project: allMatches[0] }
  if (allMatches.length > 1) return { ambiguous: allMatches }
  return {}
}

function emptyExclusions(): ExclusionCounts {
  return {
    nonPartyEvents: 0,
    nonPartyBegun: 0,
    merge: 0,
    incompleteBegun: 0,
    duplicateBegun: 0,
    proposedWithoutStart: 0,
    outsideWindow: 0,
  }
}

function computeShare(flash: number, total: number): number | null {
  return total > 0 ? flash / total : null
}

function summarizeWindow(
  starts: readonly WorkerStart[],
  start: number,
  end: number,
  sampleLimit: number,
): WindowSummary {
  const sorted = [...starts].sort((a, b) => a.at - b.at || a.questN - b.questN || a.taskN - b.taskN || a.attempt - b.attempt)
  let flashStarts = 0
  let initialStarts = 0
  let retryStarts = 0
  let flashInitialStarts = 0
  let flashRetryStarts = 0
  let queuedBeforeCutoffStarts = 0
  let queuedBeforeCutoffFlashStarts = 0

  const distinctTasks = new Set<string>()
  const distinctQuests = new Set<string>()
  const roleMap = new Map<StartRole, { total: number; flash: number; initial: number; retry: number; flashInitial: number; flashRetry: number }>()
  const routeMap = new Map<string, { isFlash: boolean; total: number; initial: number; retry: number; servers: Set<string> }>()
  const serverMap = new Map<string, { total: number; flash: number }>()
  const queuedList: WorkerStart[] = []

  for (const s of sorted) {
    distinctTasks.add(`${s.questId}:${s.generation}:${s.taskN}`)
    distinctQuests.add(s.questId)
    if (s.isFlash) flashStarts++
    if (s.retry) {
      retryStarts++
      if (s.isFlash) flashRetryStarts++
    } else {
      initialStarts++
      if (s.isFlash) flashInitialStarts++
    }
    if (s.queuedBeforeCutoff) {
      queuedBeforeCutoffStarts++
      if (s.isFlash) queuedBeforeCutoffFlashStarts++
      queuedList.push(s)
    }

    let r = roleMap.get(s.role)
    if (!r) {
      r = { total: 0, flash: 0, initial: 0, retry: 0, flashInitial: 0, flashRetry: 0 }
      roleMap.set(s.role, r)
    }
    r.total++
    if (s.isFlash) r.flash++
    if (s.retry) {
      r.retry++
      if (s.isFlash) r.flashRetry++
    } else {
      r.initial++
      if (s.isFlash) r.flashInitial++
    }

    let rt = routeMap.get(s.route)
    if (!rt) {
      rt = { isFlash: s.isFlash, total: 0, initial: 0, retry: 0, servers: new Set() }
      routeMap.set(s.route, rt)
    }
    rt.total++
    if (s.retry) rt.retry++
    else rt.initial++
    rt.servers.add(s.server)

    let sv = serverMap.get(s.server)
    if (!sv) {
      sv = { total: 0, flash: 0 }
      serverMap.set(s.server, sv)
    }
    sv.total++
    if (s.isFlash) sv.flash++
  }

  const byRole: RoleSummary[] = [...roleMap.entries()]
    .map(([role, v]) => ({
      role,
      totalStarts: v.total,
      flashStarts: v.flash,
      flashShare: computeShare(v.flash, v.total),
      initialStarts: v.initial,
      retryStarts: v.retry,
      flashInitialStarts: v.flashInitial,
      flashRetryStarts: v.flashRetry,
    }))
    .sort((a, b) => b.totalStarts - a.totalStarts || a.role.localeCompare(b.role))

  const byRoute: RouteSummary[] = [...routeMap.entries()]
    .map(([route, v]) => ({
      route,
      isFlash: v.isFlash,
      totalStarts: v.total,
      initialStarts: v.initial,
      retryStarts: v.retry,
      servers: [...v.servers].sort(),
    }))
    .sort((a, b) => b.totalStarts - a.totalStarts || a.route.localeCompare(b.route))

  const byServer: ServerSummary[] = [...serverMap.entries()]
    .map(([server, v]) => ({
      server,
      totalStarts: v.total,
      flashStarts: v.flash,
      flashShare: computeShare(v.flash, v.total),
    }))
    .sort((a, b) => b.totalStarts - a.totalStarts || a.server.localeCompare(b.server))

  return {
    start,
    end,
    startIso: new Date(start).toISOString(),
    endIso: new Date(end).toISOString(),
    durationMs: end - start,
    totalStarts: sorted.length,
    flashStarts,
    flashShare: computeShare(flashStarts, sorted.length),
    initialStarts,
    retryStarts,
    flashInitialStarts,
    flashRetryStarts,
    distinctTasks: distinctTasks.size,
    distinctQuests: distinctQuests.size,
    queuedBeforeCutoffStarts,
    queuedBeforeCutoffFlashStarts,
    byRole,
    byRoute,
    byServer,
    samples: sorted.slice(0, sampleLimit),
    queuedBeforeCutoffSamples: queuedList.slice(0, sampleLimit),
  }
}

type IndexedEvent = { event: Happened; index: number; generation: number }

function extractQuestStarts(
  q: FlashUsageQuest,
  cutoff: number,
  beforeStart: number,
  afterEnd: number,
  excluded: ExclusionCounts,
): { before: WorkerStart[]; after: WorkerStart[]; truncated: boolean } {
  const rawEvents = q.events ?? []
  const truncated = rawEvents.length >= EVENTS_CAP
  const taskByN = new Map<number, FlashUsageTask>()
  for (const t of q.tasks ?? []) {
    taskByN.set(t.n, t)
  }

  // Sort chronologically first, then assign fast-lane generations ("large" resets task numbering).
  const chronologically = rawEvents
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.at - b.event.at || a.index - b.index)
  let totalGenerations = 0
  const indexed: IndexedEvent[] = chronologically.map(({ event, index }) => {
    const generation = totalGenerations
    if (event.what === "large") totalGenerations++
    return { event, index, generation }
  })

  const finalGeneration = totalGenerations
  const seenBegunKeys = new Set<string>()
  const startedFinalTasks = new Set<number>()

  type ValidBegun = {
    at: number
    n: number
    generation: number
    server: string
    model: string
    route: string
    role: StartRole
  }

  const validByTask = new Map<string, ValidBegun[]>()
  const plannedTimes: { generation: number; at: number }[] = []
  const backTimes: { generation: number; at: number }[] = []
  const retryQueueTimes = new Map<string, number[]>()

  for (const { event: e, generation } of indexed) {
    if (e.what === "planned" && Number.isFinite(e.at)) {
      plannedTimes.push({ generation, at: e.at })
    } else if (e.what === "back" && Number.isFinite(e.at)) {
      backTimes.push({ generation, at: e.at })
    } else if ((e.what === "again" || e.what === "lost") && Number.isFinite(e.at) && typeof e.n === "number") {
      if (!e.who || e.who === "task" || e.who === "check") {
        const tk = `${generation}:${e.n}`
        let arr = retryQueueTimes.get(tk)
        if (!arr) {
          arr = []
          retryQueueTimes.set(tk, arr)
        }
        arr.push(e.at)
      }
    }

    if (e.what !== "begun") {
      excluded.nonPartyEvents++
      continue
    }

    if (e.who && e.who !== "task") {
      excluded.nonPartyBegun++
      continue
    }

    const validAt = typeof e.at === "number" && Number.isFinite(e.at)
    const validN = typeof e.n === "number" && Number.isSafeInteger(e.n) && e.n > 0
    const server = typeof e.server === "string" ? e.server.trim() : ""
    const model = typeof e.model === "string" ? e.model.trim() : ""
    const validModel = !!model && MODEL_SPEC_RE.test(model)

    if (!validAt || !validN || !server || !validModel) {
      if (validAt && e.at >= beforeStart && e.at < afterEnd) {
        excluded.incompleteBegun++
      } else if (!validAt) {
        excluded.incompleteBegun++
      } else {
        excluded.outsideWindow++
      }
      continue
    }

    const dedupKey = JSON.stringify([generation, e.at, e.n, server, model, e.who ?? "", e.why ?? ""])
    if (seenBegunKeys.has(dedupKey)) {
      excluded.duplicateBegun++
      continue
    }
    seenBegunKeys.add(dedupKey)

    const task = generation === finalGeneration ? taskByN.get(e.n!) : undefined
    if (isMergeStart(e, task)) {
      excluded.merge++
      continue
    }

    if (generation === finalGeneration) startedFinalTasks.add(e.n!)

    const route = splitModel(model).key
    const role: StartRole = task ? (task.role ?? "builder") : "unknown"
    const taskKey = `${generation}:${e.n!}`
    let list = validByTask.get(taskKey)
    if (!list) {
      list = []
      validByTask.set(taskKey, list)
    }
    list.push({ at: e.at, n: e.n!, generation, server, model, route, role })
  }

  // Count tasks with a proposed model that never had an actual Party begun event.
  for (const t of q.tasks ?? []) {
    if (t.merge) continue
    if (t.model && !startedFinalTasks.has(t.n)) {
      excluded.proposedWithoutStart++
    }
  }

  const before: WorkerStart[] = []
  const after: WorkerStart[] = []

  const latestBefore = (items: readonly { generation: number; at: number }[], gen: number, at: number): number | undefined => {
    let best: number | undefined
    for (const item of items) {
      if (item.generation === gen && item.at <= at) best = item.at
    }
    return best
  }

  for (const [taskKey, list] of validByTask) {
    list.sort((a, b) => a.at - b.at)
    const retries = retryQueueTimes.get(taskKey) ?? []
    for (let idx = 0; idx < list.length; idx++) {
      const item = list[idx]!
      const attempt = idx + 1
      const retry = attempt > 1
      const inBefore = item.at >= beforeStart && item.at < cutoff
      const inAfter = item.at >= cutoff && item.at < afterEnd
      if (!inBefore && !inAfter) {
        excluded.outsideWindow++
        continue
      }

      let queuedAt: number | undefined
      if (inAfter) {
        if (retry) {
          for (const t of retries) {
            if (t <= item.at) queuedAt = t
          }
        } else if (item.role === "repair") {
          queuedAt = latestBefore(backTimes, item.generation, item.at)
            ?? latestBefore(plannedTimes, item.generation, item.at)
            ?? (Number.isFinite(q.at) ? q.at : undefined)
        } else {
          queuedAt = latestBefore(plannedTimes, item.generation, item.at)
            ?? (Number.isFinite(q.at) ? q.at : undefined)
        }
      }
      const queuedBeforeCutoff = inAfter && queuedAt !== undefined && queuedAt < cutoff

      const start: WorkerStart = {
        questId: q.id,
        questN: q.n,
        questTitle: q.title,
        taskN: item.n,
        generation: item.generation,
        role: item.role,
        attempt,
        retry,
        at: item.at,
        atIso: new Date(item.at).toISOString(),
        server: item.server,
        model: item.model,
        route: item.route,
        isFlash: isFlash(item.model),
        queuedBeforeCutoff,
        ...(queuedBeforeCutoff && queuedAt !== undefined ? { queuedAt, queuedAtIso: new Date(queuedAt).toISOString() } : {}),
      }

      if (inBefore) before.push(start)
      else after.push(start)
    }
  }

  return { before, after, truncated }
}

function collectActiveBlocks(quests: readonly FlashUsageQuest[]): ActiveBlock[] {
  const blocks: ActiveBlock[] = []
  for (const q of quests) {
    if (q.state === "delivered" || q.state === "stopped") continue
    if (q.why?.trim()) {
      blocks.push({ questId: q.id, questN: q.n, state: q.state, why: q.why.trim() })
    }
    for (const t of q.tasks ?? []) {
      if (t.state === "waiting" && t.modelWhy?.trim()) {
        blocks.push({ questId: q.id, questN: q.n, taskN: t.n, state: `${q.state}/${t.state}`, why: t.modelWhy.trim() })
      } else if (t.state === "stuck" && t.why?.trim()) {
        blocks.push({ questId: q.id, questN: q.n, taskN: t.n, state: `${q.state}/${t.state}`, why: t.why.trim() })
      }
    }
  }
  return blocks.sort((a, b) => a.questN - b.questN || (a.taskN ?? 0) - (b.taskN ?? 0))
}

export function analyzeFlashUsage(input: FlashUsageInput): FlashUsageReport {
  const now = input.now ?? Date.now()
  const sampleLimit = input.sampleLimit ?? DEFAULT_SAMPLE_LIMIT
  const beforeStart = input.cutoff - input.windowMs
  const afterEnd = input.cutoff + input.windowMs
  const afterIncomplete = afterEnd > now

  const workspaces: WorkspaceReport[] = []

  for (const requested of input.requestedProjects) {
    const explicitInaccessible = input.inaccessibleProjects?.[requested]
    if (explicitInaccessible) {
      workspaces.push({
        requested,
        status: "inaccessible",
        inspectedQuests: 0,
        inaccessibleQuests: [],
        truncatedEventsQuests: [],
        activeBlocks: [],
        excluded: emptyExclusions(),
        before: null,
        after: null,
        notes: [`Workspace "${requested}" is inaccessible: ${explicitInaccessible}`],
      })
      continue
    }

    const resolved = resolveProject(input.projects, requested)
    if (resolved.ambiguous) {
      const ids = resolved.ambiguous.map(p => p.id).join(", ")
      workspaces.push({
        requested,
        status: "inaccessible",
        inspectedQuests: 0,
        inaccessibleQuests: [],
        truncatedEventsQuests: [],
        activeBlocks: [],
        excluded: emptyExclusions(),
        before: null,
        after: null,
        notes: [`Workspace "${requested}" matched multiple workspaces (${ids}); pass an exact workspace ID.`],
      })
      continue
    }

    const project = resolved.project
    if (!project) {
      workspaces.push({
        requested,
        status: "inaccessible",
        inspectedQuests: 0,
        inaccessibleQuests: [],
        truncatedEventsQuests: [],
        activeBlocks: [],
        excluded: emptyExclusions(),
        before: null,
        after: null,
        notes: [`Workspace "${requested}" was not found in authorized state (missing or inaccessible). No counts were invented.`],
      })
      continue
    }

    const projInaccessibleReason = input.inaccessibleProjects?.[project.id] ?? input.inaccessibleProjects?.[project.name]
    if (projInaccessibleReason) {
      workspaces.push({
        requested,
        status: "inaccessible",
        projectId: project.id,
        projectName: project.name,
        archived: !!project.archived,
        inspectedQuests: 0,
        inaccessibleQuests: [],
        truncatedEventsQuests: [],
        activeBlocks: [],
        excluded: emptyExclusions(),
        before: null,
        after: null,
        notes: [`Workspace "${project.name}" (${project.id}) is inaccessible: ${projInaccessibleReason}`],
      })
      continue
    }

    const projQuests = input.quests.filter(q => q.project === project.id)
    const inaccessibleQuests = [
      ...(input.inaccessibleQuests?.[project.id] ?? []),
      ...(project.name !== project.id ? (input.inaccessibleQuests?.[project.name] ?? []) : []),
    ]
    const excluded = emptyExclusions()
    const beforeStarts: WorkerStart[] = []
    const afterStarts: WorkerStart[] = []
    const truncatedEventsQuests: { questId: string; questN: number; eventCount: number }[] = []

    for (const q of projQuests) {
      const res = extractQuestStarts(q, input.cutoff, beforeStart, afterEnd, excluded)
      beforeStarts.push(...res.before)
      afterStarts.push(...res.after)
      if (res.truncated) {
        truncatedEventsQuests.push({ questId: q.id, questN: q.n, eventCount: q.events?.length ?? 0 })
      }
    }

    const before = summarizeWindow(beforeStarts, beforeStart, input.cutoff, sampleLimit)
    const after = summarizeWindow(afterStarts, input.cutoff, afterEnd, sampleLimit)
    const activeBlocks = collectActiveBlocks(projQuests)
    const notes: string[] = []

    if (project.archived) notes.push(`Workspace "${project.name}" is archived.`)
    if (afterIncomplete) {
      notes.push(`After window extends past reference time (${new Date(now).toISOString()} < ${new Date(afterEnd).toISOString()}); post-release sample is still in progress.`)
    }
    if (inaccessibleQuests.length > 0) {
      notes.push(`${inaccessibleQuests.length} quest detail request(s) failed; workspace history is partial.`)
    }
    if (truncatedEventsQuests.length > 0) {
      notes.push(`${truncatedEventsQuests.length} quest(s) reached the ${EVENTS_CAP}-event cap (${truncatedEventsQuests.map(q => `Q${q.questN}`).join(", ")}); older events may be truncated.`)
    }
    if (excluded.incompleteBegun > 0) {
      notes.push(`Excluded ${excluded.incompleteBegun} incomplete begun event(s) in window missing task n, server, or valid model.`)
    }
    if (before.totalStarts === 0) {
      notes.push("Before window has 0 actual Party worker starts (denominator is 0; Flash share is n/a).")
    }
    if (after.totalStarts === 0) {
      notes.push("After window has 0 actual Party worker starts (denominator is 0; Flash share is n/a).")
    }
    if (activeBlocks.length > 0) {
      notes.push(`Observed ${activeBlocks.length} active open-quest/task block(s) in ${project.name} (see activeBlocks).`)
    }

    const partial = inaccessibleQuests.length > 0 || truncatedEventsQuests.length > 0 || excluded.incompleteBegun > 0
    workspaces.push({
      requested,
      status: partial ? "partial" : "ok",
      projectId: project.id,
      projectName: project.name,
      archived: !!project.archived,
      savedPartyModel: project.models?.party,
      ...(project.allowed?.party?.length ? { allowedPartyModels: project.allowed.party } : {}),
      inspectedQuests: projQuests.length,
      inaccessibleQuests,
      truncatedEventsQuests,
      activeBlocks,
      excluded,
      before,
      after,
      notes,
    })
  }

  return {
    source: input.source,
    ...(input.version ? { version: input.version } : {}),
    now,
    nowIso: new Date(now).toISOString(),
    cutoff: input.cutoff,
    cutoffIso: new Date(input.cutoff).toISOString(),
    windowMs: input.windowMs,
    windowLabel: formatDuration(input.windowMs),
    beforeRange: { start: beforeStart, end: input.cutoff, startIso: new Date(beforeStart).toISOString(), endIso: new Date(input.cutoff).toISOString() },
    afterRange: { start: input.cutoff, end: afterEnd, startIso: new Date(input.cutoff).toISOString(), endIso: new Date(afterEnd).toISOString() },
    workspaces,
  }
}

function formatShare(share: number | null, total: number): string {
  if (share === null || total === 0) return "n/a (0 worker starts)"
  return `${(share * 100).toFixed(1)}%`
}

function formatWindowBlock(label: string, w: WindowSummary): string[] {
  const lines: string[] = []
  lines.push(`  ${label} [${w.startIso} .. ${w.endIso}):`)
  lines.push(`    Flash starts: ${w.flashStarts} / ${w.totalStarts} (${formatShare(w.flashShare, w.totalStarts)})`)
  lines.push(`    Starts split: ${w.initialStarts} initial (${w.flashInitialStarts} Flash), ${w.retryStarts} retry (${w.flashRetryStarts} Flash) across ${w.distinctTasks} task(s) in ${w.distinctQuests} quest(s)`)
  if (label === "After") {
    lines.push(`    Queued before cutoff, started after: ${w.queuedBeforeCutoffStarts} total (${w.queuedBeforeCutoffFlashStarts} Flash)`)
  }
  if (w.byRole.length) {
    lines.push(`    By role: ${w.byRole.map(r => `${r.role}=${r.flashStarts}/${r.totalStarts} (${formatShare(r.flashShare, r.totalStarts)}; init ${r.initialStarts}, retry ${r.retryStarts})`).join("; ")}`)
  }
  if (w.byRoute.length) {
    lines.push("    By route:")
    for (const rt of w.byRoute) {
      lines.push(`      - ${rt.route}${rt.isFlash ? " [Flash]" : ""}: ${rt.totalStarts} (init ${rt.initialStarts}, retry ${rt.retryStarts}) on ${rt.servers.join(", ")}`)
    }
  }
  if (w.byServer.length) {
    lines.push(`    By server: ${w.byServer.map(s => `${s.server}=${s.flashStarts}/${s.totalStarts}`).join(", ")}`)
  }
  if (w.samples.length) {
    lines.push(`    Samples (showing ${w.samples.length} of ${w.totalStarts}):`)
    for (const s of w.samples) {
      const flags = [
        s.isFlash ? "Flash" : "non-Flash",
        s.retry ? `retry #${s.attempt}` : "initial",
        ...(s.queuedBeforeCutoff ? [`queued-before ${s.queuedAtIso ?? ""}`.trim()] : []),
      ].join(", ")
      lines.push(`      - ${s.atIso} Q${s.questN}/T${s.taskN} (${s.role}) on ${s.server} via ${s.model} [${flags}]`)
    }
  }
  return lines
}

export function formatFlashUsageReport(report: FlashUsageReport): string {
  const lines: string[] = []
  lines.push(`Flash Worker Usage Report (${report.source}${report.version ? `, Ichor ${report.version.slice(0, 9)}` : ""})`)
  lines.push(`Cutoff: ${report.cutoffIso} | Matched window: ${report.windowLabel}`)
  lines.push(`Before: [${report.beforeRange.startIso} .. ${report.beforeRange.endIso})`)
  lines.push(`After:  [${report.afterRange.startIso} .. ${report.afterRange.endIso})`)

  for (const ws of report.workspaces) {
    lines.push("")
    const title = ws.projectName ? `${ws.projectName} (${ws.projectId})` : ws.requested
    lines.push(`Workspace: ${title} [${ws.status}]`)
    if (ws.savedPartyModel) {
      lines.push(`  Saved Party model: ${ws.savedPartyModel}${ws.allowedPartyModels?.length ? ` | Allowed: ${ws.allowedPartyModels.join(", ")}` : ""}`)
    }
    if (ws.before) lines.push(...formatWindowBlock("Before", ws.before))
    if (ws.after) lines.push(...formatWindowBlock("After", ws.after))
    lines.push(`  Excluded: non-Party events=${ws.excluded.nonPartyEvents}, non-Party begun=${ws.excluded.nonPartyBegun}, merge=${ws.excluded.merge}, incomplete begun=${ws.excluded.incompleteBegun}, duplicate begun=${ws.excluded.duplicateBegun}, proposed-without-start=${ws.excluded.proposedWithoutStart}, outside-window=${ws.excluded.outsideWindow}`)
    if (ws.activeBlocks.length) {
      lines.push("  Active blocks:")
      for (const b of ws.activeBlocks) {
        lines.push(`    - Q${b.questN}${b.taskN !== undefined ? `/T${b.taskN}` : ""} (${b.state}): ${b.why}`)
      }
    }
    if (ws.inaccessibleQuests.length) {
      lines.push("  Inaccessible quests:")
      for (const q of ws.inaccessibleQuests) {
        lines.push(`    - ${q.questN !== undefined ? `Q${q.questN} (${q.questId})` : q.questId}: ${q.reason}`)
      }
    }
    if (ws.notes.length) {
      lines.push("  Notes:")
      for (const note of ws.notes) lines.push(`    - ${note}`)
    }
  }
  return lines.join("\n")
}

export function loadFixture(path: string): FlashUsageFixture {
  const text = readFileSync(path, "utf8")
  const parsed = JSON.parse(text) as FlashUsageFixture
  if (!parsed || !Array.isArray(parsed.projects) || !Array.isArray(parsed.quests)) {
    throw new Error(`Invalid fixture ${path}: expected JSON object with "projects" and "quests" arrays.`)
  }
  return parsed
}

function shouldFetchQuestDetail(q: Quest, beforeStart: number, afterEnd: number): boolean {
  if (!["delivered", "stopped"].includes(q.state)) return true
  if (q.at >= afterEnd) return false
  if (!q.events || q.events.length >= EVENTS_CAP) {
    return q.ended === undefined || q.ended >= beforeStart
  }
  return q.events.some(e => e.what === "begun" && (!Number.isFinite(e.at) || (e.at >= beforeStart && e.at < afterEnd)))
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

async function fetchJson<T>(
  url: string,
  key: string,
  path: string,
  fetchFn: FetchLike,
  maxRetries = 4,
): Promise<{ ok: true; data: T } | { ok: false; status?: number; reason: string }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(url + path, {
      method: "GET",
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20_000),
    }).catch((err: unknown) => err instanceof Error ? err : new Error(String(err)))

    if (res instanceof Response) {
      if (res.ok) return { ok: true, data: (await res.json()) as T }
      const body = (await res.text().catch(() => "")).slice(0, 300).trim()
      if (res.status >= 500 && attempt < maxRetries) {
        await Bun.sleep(500 * (attempt + 1))
        continue
      }
      return { ok: false, status: res.status, reason: `HTTP ${res.status}${body ? `: ${body}` : ""}` }
    }

    if (attempt < maxRetries) {
      await Bun.sleep(500 * (attempt + 1))
      continue
    }
    return { ok: false, reason: `Request failed: ${res.message}` }
  }
}

export async function collectFromApi(
  opts: {
    url: string
    key: string
    cutoff: number
    windowMs: number
    projects: readonly string[]
    sampleLimit: number
    now?: number
    fetchFn?: FetchLike
  },
): Promise<FlashUsageReport> {
  const fetchFn: FetchLike = opts.fetchFn ?? fetch
  const baseUrl = opts.url.replace(/\/$/, "")
  const stateRes = await fetchJson<State>(baseUrl, opts.key, "/api/state", fetchFn)
  if (!stateRes.ok) {
    throw new Error(`Could not read /api/state from ${baseUrl}: ${stateRes.reason}`)
  }

  const state = stateRes.data
  const beforeStart = opts.cutoff - opts.windowMs
  const afterEnd = opts.cutoff + opts.windowMs
  const detailedQuests: FlashUsageQuest[] = []
  const inaccessibleQuests: Record<string, InaccessibleQuest[]> = {}
  const fetchedIds = new Set<string>()

  for (const requested of opts.projects) {
    const resolved = resolveProject(state.projects, requested)
    const project = resolved.project
    if (!project) continue

    const projectQuests = state.quests.filter(q => q.project === project.id)
    for (const q of projectQuests) {
      if (fetchedIds.has(q.id)) continue
      if (!shouldFetchQuestDetail(q, beforeStart, afterEnd)) continue
      fetchedIds.add(q.id)

      const detail = await fetchJson<Full>(baseUrl, opts.key, `/api/quest/${encodeURIComponent(q.id)}`, fetchFn)
      if (detail.ok) {
        detailedQuests.push(detail.data as FlashUsageQuest)
      } else {
        let arr = inaccessibleQuests[project.id]
        if (!arr) {
          arr = []
          inaccessibleQuests[project.id] = arr
        }
        arr.push({ questId: q.id, questN: q.n, reason: detail.reason })
      }
    }
  }

  return analyzeFlashUsage({
    source: "api",
    version: state.version,
    now: opts.now,
    cutoff: opts.cutoff,
    windowMs: opts.windowMs,
    requestedProjects: opts.projects,
    sampleLimit: opts.sampleLimit,
    projects: state.projects,
    quests: detailedQuests,
    inaccessibleQuests,
  })
}

export async function runCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let opts: CliOptions
  try {
    opts = parseArgs(argv)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { code: 2, stdout: "", stderr: `${msg}\n` }
  }

  if (opts.help) {
    return { code: 0, stdout: `${HELP}\n`, stderr: "" }
  }

  if (opts.cutoff === undefined) {
    return { code: 2, stdout: "", stderr: "Missing required --cutoff <ISO-8601|epoch-ms>. Run with --help for usage.\n" }
  }

  try {
    let report: FlashUsageReport
    if (opts.fixture) {
      const fixture = loadFixture(opts.fixture)
      const fixtureNow = opts.now ?? (fixture.now !== undefined
        ? (typeof fixture.now === "number" ? fixture.now : parseTimestampMs(fixture.now, "fixture.now"))
        : undefined)
      report = analyzeFlashUsage({
        source: "fixture",
        version: fixture.version,
        now: fixtureNow,
        cutoff: opts.cutoff,
        windowMs: opts.windowMs,
        requestedProjects: opts.projects,
        sampleLimit: opts.sampleLimit,
        projects: fixture.projects,
        quests: fixture.quests,
        inaccessibleProjects: fixture.inaccessibleProjects,
        inaccessibleQuests: fixture.inaccessibleQuests,
      })
    } else {
      const url = (env.ICHOR_URL ?? "https://ichor.mariogk.com").replace(/\/$/, "")
      const keyFile = `${env.HOME ?? ""}/.config/ichor-app/key`
      const key = (env.ICHOR_KEY ?? (keyFile && existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "")).trim()
      if (!key) {
        return { code: 2, stdout: "", stderr: `There is no key. Set ICHOR_KEY, write it to ${keyFile}, or pass --fixture <path>.\n` }
      }
      report = await collectFromApi({
        url,
        key,
        cutoff: opts.cutoff,
        windowMs: opts.windowMs,
        projects: opts.projects,
        sampleLimit: opts.sampleLimit,
        now: opts.now,
      })
    }

    const out = opts.json ? JSON.stringify(report, null, 2) : formatFlashUsageReport(report)
    return { code: 0, stdout: `${out}\n`, stderr: "" }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { code: 1, stdout: "", stderr: `${msg}\n` }
  }
}

if (import.meta.main) {
  const res = await runCli(process.argv.slice(2))
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  process.exit(res.code)
}
