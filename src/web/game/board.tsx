/**
 * Forged Quest Board & Command View for a God or Room.
 * Drop-in replacement for src/web/board.tsx (quests part), src/web/quest.tsx (card),
 * src/web/suggestion.tsx, and open notes, built strictly on src/web/game/kit.tsx and types.ts.
 *
 * Answers in one glance (390px without scrolling, dense strategy-game HUD at 1440px):
 * - What needs the owner right now (gold, action right on the card)
 * - What runs and who does it (active workers with live elapsed timers, progress & real ETA)
 * - What waits and for what (chains collapsed as "8 wait for Quest 11", compact rows)
 * - What went live today (short row of today's wins; older done folded)
 * - When the next quest goes live (real usual()-based ETA, never invented)
 * - Is anything wrong (stuck quests, failed notes, offline servers, model limits)
 * - Developer telemetry in one quiet line on top with tooltips (agents by server & model,
 *   server load, live today, first-try Judge pass rate, median duration)
 * - Instant filter by typing, state, and Leader; keyboard navigation (j, k, Enter, /, ?, 1-5)
 * - Localized change feedback on the exact card that updates, without layout jumping.
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react"
import {
  badge,
  needsYou,
  openWait,
  say,
  steps,
  usual,
  usualWords,
  type ActionWhat,
  type QuestStep,
  type Status,
  type StatusGroup,
  type StepId,
  type Usual,
} from "../../status.ts"
import type {
  Leader,
  Message,
  Project,
  Quest,
  Room,
  Run,
  Server,
  Suggest,
  Task,
  Tier,
  User,
} from "../../types.ts"
import { Board as LegacyBoard } from "../board.tsx"
import { feel } from "../effects/feel.ts"
import { reducedMotion } from "../effects/prefs.ts"
import { order, useAllTasks, useLeader, useLive, useProjectArchived, useRole, useTasks } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { canOrderSmall, isBehind, shortModel } from "../promises.tsx"
import { questPath } from "../quest.tsx"
import { busy, clock, go, isShortCheck, over, safeLink, span, Tile, WorkspaceLogo } from "../ui.tsx"
import { roleNames } from "../way.tsx"
import {
  etaModel,
  questGlance,
  type EtaModel,
} from "./glance.ts"
import {
  Button,
  CountUp,
  Empty,
  formatEta,
  formatMs,
  formatSince,
  Glyph,
  KeysHelp,
  Meter,
  Plate,
  SigilFrame,
  Tabs,
  Tag,
  Tip,
  TipAnnouncer,
  useClock,
  useKeys,
  type Doing,
  type Eta,
  type Line,
  type Move,
  type ProgressParts,
  type QuestGlance,
  type Stat,
  type Tone,
} from "./kit.tsx"

export { questPath }

const DONE_PAGE = 6
const CHAIN_PREVIEW = 3
const BOARD_TABS = [
  { id: "board", label: "Quests" },
  { id: "leaders", label: "Leaders" },
  { id: "tavern", label: "Tavern" },
] as const

export type StateFilter = "all" | StatusGroup

// ==========================================================================
// 1. PURE GLANCE, CHAIN, DONE-SPLIT & DEVELOPER TELEMETRY CALCULATIONS
//    (Ready to delegate straight to src/web/game/glance.ts once merged.)
// ==========================================================================

function isSameDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear()
    && da.getMonth() === db.getMonth()
    && da.getDate() === db.getDate()
  )
}

function median(values: number[]): number | undefined {
  if (!values.length) return undefined
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

function projectServersFor(project: Project | undefined, servers: readonly Server[]): Server[] {
  const enabled = servers.filter(s => s.on)
  if (!project || project.rule === "any") return enabled
  const set = new Set(project.servers ?? [])
  if (project.rule === "only") return enabled.filter(s => set.has(s.id))
  return enabled.filter(s => !set.has(s.id))
}

/** Extracts currently active workers (Doing[]) for a quest. */
export function activeDoingOf(q: Quest, qTasks: readonly Task[], hero?: Leader): Doing[] {
  if (over(q) || q.state === "paused" || q.state === "stuck") return []
  const out: Doing[] = []
  const short = isShortCheck(q)
  if (q.leader && !q.leader.ended) {
    out.push({
      key: `${q.id}:leader`,
      who: hero?.name ?? "Leader",
      sigil: hero?.avatar,
      kind: "leader",
      does: q.state === "planning" ? "Writing the plan" : "Leading the party",
      since: q.leader.started,
      model: q.leader.model,
      server: q.leader.server,
    })
  }
  for (const t of qTasks) {
    if (t.check && !t.check.ended) {
      out.push({
        key: `${q.id}:c:${t.id}`,
        who: `Helper #${t.n}`,
        kind: "checker",
        does: `Checking ${t.plain || t.title}`,
        since: t.check.started,
        model: t.check.model,
        server: t.check.server,
      })
    } else if (t.state === "running" && t.run && !t.run.ended) {
      out.push({
        key: `${q.id}:t:${t.id}`,
        who: `${roleNames[t.role ?? "builder"]} #${t.n}`,
        kind: "builder",
        does: t.plain || t.title,
        since: t.run.started,
        model: t.run.model,
        server: t.run.server,
      })
    }
  }
  if (short && q.judge && !q.judge.ended) {
    out.push({
      key: `${q.id}:short`,
      who: "Short check",
      kind: "checker",
      does: "Checking merged work",
      since: q.judge.started,
      model: q.judge.model,
      server: q.judge.server,
    })
  } else if (q.judge && !q.judge.ended) {
    out.push({
      key: `${q.id}:judge`,
      who: q.round > 1 ? `Judge R${q.round}` : "Judge",
      kind: "judge",
      does: `Trying the whole quest`,
      since: q.judge.started,
      model: q.judge.model,
      server: q.judge.server,
    })
  }
  return out
}

/** Real ETA in minutes from usual() step timings and steps(). Returns undefined when usual() has no real basis. */
export function estimateQuestEta(
  q: Quest,
  qSteps: readonly QuestStep[],
  usualMap: Usual | undefined,
  now: number,
): Eta | undefined {
  if (!usualMap || over(q) || q.state === "stuck" || q.state === "paused") return undefined
  let low = 0
  let high = 0
  let haveAny = false
  for (const s of qSteps) {
    if (s.state === "done") continue
    const range = usualMap[s.step]
    if (!range) continue
    haveAny = true
    const elapsedMin = s.state === "now" && s.ms !== undefined ? s.ms / 60_000 : 0
    low += Math.max(0, range.low - elapsedMin)
    high += Math.max(0, range.high - elapsedMin)
  }
  if (!haveAny) return undefined
  const lo = Math.max(1, Math.round(low))
  const hi = Math.max(lo, Math.round(high))
  return {
    low: lo,
    high: hi,
    at: now + Math.round(((lo + hi) / 2) * 60_000),
    why: `Based on recent delivered quests in this workspace.`,
  }
}

/** Computes real 0..1 progress from finished steps and tasks, never from elapsed time alone. */
export function questProgress(q: Quest, qTasks: readonly Task[], qSteps: readonly QuestStep[]): { value: number; parts: ProgressParts } {
  if (q.state === "delivered") {
    return { value: 1, parts: { done: 5, active: 0, repair: 0, total: 5 } }
  }
  const doneSteps = qSteps.filter(s => s.state === "done").length
  const activeSteps = qSteps.filter(s => s.state === "now").length
  const stuckSteps = qSteps.filter(s => s.state === "stuck").length
  if (q.state === "working" && qTasks.length > 0) {
    const doneT = qTasks.filter(t => t.state === "done").length
    const repairT = qTasks.filter(t => t.role === "repair" && t.state !== "done").length
    const activeT = qTasks.filter(t => t.state === "running" && t.role !== "repair").length
    const frac = (1 + (doneT / qTasks.length) * 2) / 5
    return {
      value: Math.max(0.15, Math.min(0.85, frac)),
      parts: { done: doneT, active: activeT, repair: repairT, total: qTasks.length },
    }
  }
  const val = doneSteps / Math.max(1, qSteps.length)
  return {
    value: val,
    parts: { done: doneSteps, active: activeSteps, repair: stuckSteps, total: qSteps.length },
  }
}

export function toneFor(q: Quest, status: Status, owner: boolean): Tone {
  if (owner && status.needs) return q.state === "stuck" ? "you" : "you"
  if (q.state === "stuck") return "bad"
  if (q.state === "delivered") return "done"
  if (q.state === "stopped") return "calm"
  if (status.group === "run") return "run"
  if (status.group === "wait") return "wait"
  return status.group === "you" ? "you" : "calm"
}

/** Converts a live Quest into the shared QuestGlance contract using src/web/game/glance.ts. */
export function questToGlance(
  q: Quest,
  qTasks: readonly Task[],
  opts: {
    hero?: Leader
    project?: Project
    allQuests?: readonly Quest[]
    leaders?: readonly Leader[]
    servers?: readonly Server[]
    model?: EtaModel
    usualMap?: Usual
    titleOf?: (n: number) => string | undefined
    owner: boolean
    locked?: boolean
    now: number
  },
): { glance: QuestGlance; status: Status; qSteps: QuestStep[]; parts: ProgressParts } {
  const status = say(q, [...qTasks], {
    guest: !opts.owner,
    ask: opts.project ? opts.project.push === "ask" : undefined,
    live: !!opts.project?.live,
    archived: !!opts.locked,
    title: opts.titleOf,
    now: opts.now,
  })
  const qSteps = steps(q, [...qTasks], opts.now)
  const { parts } = questProgress(q, qTasks, qSteps)
  const rawGlance = questGlance(q, {
    tasks: qTasks,
    project: opts.project,
    quests: opts.allQuests,
    leaders: opts.leaders ?? (opts.hero ? [opts.hero] : undefined),
    servers: opts.servers,
    etaModel: opts.model,
    now: opts.now,
    guest: !opts.owner,
  })
  const tone = toneFor(q, status, opts.owner)
  const eta = opts.owner && status.group === "run"
    ? (rawGlance.eta ?? estimateQuestEta(q, qSteps, opts.usualMap, opts.now))
    : undefined
  const glance: QuestGlance = {
    ...rawGlance,
    tone,
    eta,
  }
  return { glance, status, qSteps, parts }
}

export type WaitChainGroup =
  | {
      kind: "chain"
      key: string
      blockerN: number
      blockerQuest?: Quest
      extraBlockers: number[]
      quests: Quest[]
    }
  | {
      kind: "single"
      key: string
      quest: Quest
    }

/**
 * Collapses repetitive waiting lines ("Comes after quest 11, 14, 15...") into readable
 * dependency chains ("8 wait for Quest 11"), keeping standalone waits as compact single rows.
 */
export function buildChainGroups(waitingQuests: readonly Quest[], allQuests: readonly Quest[]): WaitChainGroup[] {
  const byN = new Map<number, Quest>()
  for (const q of allQuests) {
    if (q.n !== undefined) byN.set(q.n, q)
  }

  const chains = new Map<number, { quests: Quest[]; extras: Set<number> }>()
  const singles: Quest[] = []

  for (const q of waitingQuests) {
    const behind = !q.anyway && q.behind?.length ? [...new Set(q.behind)].filter(Number.isFinite) : []
    if (!behind.length) {
      singles.push(q)
      continue
    }
    const openBlockers = behind.filter(n => {
      const bq = byN.get(n)
      return !bq || !over(bq)
    })
    const effective = (openBlockers.length ? openBlockers : behind).sort((a, b) => a - b)
    const primary = effective[0]!
    let bucket = chains.get(primary)
    if (!bucket) chains.set(primary, bucket = { quests: [], extras: new Set() })
    bucket.quests.push(q)
    for (const other of effective.slice(1)) bucket.extras.add(other)
  }

  const out: WaitChainGroup[] = []
  const sortedChains = [...chains.entries()].sort((a, b) => b[1].quests.length - a[1].quests.length || a[0] - b[0])
  for (const [blockerN, bucket] of sortedChains) {
    if (bucket.quests.length >= 2) {
      out.push({
        kind: "chain",
        key: `chain:${blockerN}`,
        blockerN,
        blockerQuest: byN.get(blockerN),
        extraBlockers: [...bucket.extras].sort((a, b) => a - b),
        quests: bucket.quests,
      })
    } else {
      singles.push(bucket.quests[0]!)
    }
  }
  for (const q of singles) {
    out.push({ kind: "single", key: `wait:${q.id}`, quest: q })
  }
  return out
}

export function splitDoneQuests(doneQuests: readonly Quest[], now: number): { todayWins: Quest[]; olderDone: Quest[] } {
  const todayWins: Quest[] = []
  const olderDone: Quest[] = []
  for (const q of doneQuests) {
    if (q.state === "delivered" && isSameDay(q.ended ?? q.at, now)) todayWins.push(q)
    else olderDone.push(q)
  }
  return { todayWins, olderDone }
}

export type TelemetryItem = {
  key: string
  label: string
  value: string
  tip: string
  tone?: Tone
}

export type BoardTelemetry = {
  items: TelemetryItem[]
  activeAgents: number
  todayLiveCount: number
  firstTryPct?: number
  medianMs?: number
  nextLive?: { eta: Eta; quest: Quest }
  issues: {
    stuck: number
    failedNotes: number
    offlineServers: number
    modelLimits: number
    total: number
    summary: string
  }
}

function passedFirstTry(q: Quest): boolean {
  if ((q.round ?? 1) > 1) return false
  if (q.events?.some(e => e.what === "back")) return false
  if (q.found?.length) return false
  return true
}

/** Computes the developer telemetry bar + next-live ETA + problem detector from live board docs. */
export function computeBoardTelemetry({
  quests,
  tasksByQuest,
  servers,
  project,
  notes,
  usualMap,
  model,
  now,
}: {
  quests: readonly Quest[]
  tasksByQuest: ReadonlyMap<string, Task[]>
  servers: readonly Server[]
  project?: Project
  notes: readonly Message[]
  usualMap?: Usual
  model?: EtaModel
  now: number
}): BoardTelemetry {
  // 1. Active agents by server & model
  const byServer = new Map<string, { count: number; models: Map<string, number> }>()
  let activeAgents = 0
  const recordRun = (run: Run | undefined) => {
    if (!run || run.ended !== undefined) return
    activeAgents++
    const srv = run.server || "local"
    let entry = byServer.get(srv)
    if (!entry) byServer.set(srv, entry = { count: 0, models: new Map() })
    entry.count++
    const m = shortModel(run.model || "") || "default"
    entry.models.set(m, (entry.models.get(m) ?? 0) + 1)
  }

  for (const q of quests) {
    if (over(q) || q.state === "paused" || q.state === "stuck") continue
    recordRun(q.leader)
    recordRun(q.judge)
    if (q.short?.by && q.short.by.thread !== q.judge?.thread) recordRun(q.short.by)
    for (const t of tasksByQuest.get(q.id) ?? []) {
      recordRun(t.run)
      recordRun(t.check)
    }
  }

  const serverPairs = [...byServer.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
  const agentsVal = activeAgents === 0
    ? "0"
    : serverPairs.length === 1
      ? `${activeAgents} · ${serverPairs[0]![0]}`
      : `${activeAgents} · ${serverPairs.length} srv`
  const agentsTip = activeAgents === 0
    ? "No agents running in this board right now."
    : serverPairs
        .map(([s, d]) => `${s} (${d.count}): ${[...d.models.entries()].map(([m, c]) => `${m} ×${c}`).join(", ")}`)
        .join(" | ")

  // 2. Server load
  const relevantServers = projectServersFor(project, servers)
  const onlineServers = relevantServers.filter(s => s.load ? s.load.online : true)
  const offlineServers = relevantServers.filter(s => s.load && !s.load.online)
  const loadedServers = onlineServers.filter(s => s.load && s.load.cores > 0)
  let loadPct: number | undefined
  if (loadedServers.length) {
    const sumLoad = loadedServers.reduce((acc, s) => acc + (s.load!.load1 ?? 0), 0)
    const sumCores = loadedServers.reduce((acc, s) => acc + Math.max(1, s.load!.cores), 0)
    loadPct = Math.round((sumLoad / sumCores) * 100)
  }
  const loadVal = !relevantServers.length
    ? "—"
    : offlineServers.length > 0
      ? `${offlineServers.length} off · ${onlineServers.length}/${relevantServers.length}`
      : loadPct !== undefined
        ? `${loadPct}% · ${onlineServers.length}/${relevantServers.length}`
        : `${onlineServers.length}/${relevantServers.length} up`
  const loadTip = !relevantServers.length
    ? "No servers reported."
    : relevantServers
        .map(s => {
          if (!s.load) return `${s.id}: enabled`
          if (!s.load.online) return `${s.id}: offline${s.load.error ? ` (${s.load.error})` : ""}`
          const pct = Math.round((s.load.load1 / Math.max(1, s.load.cores)) * 100)
          return `${s.id}: ${pct}% (${s.load.load1.toFixed(1)}/${s.load.cores}c, ${s.load.freeGb}/${s.load.totalGb} GB free${s.load.turns !== undefined ? `, ${s.load.turns} turns` : ""})`
        })
        .join(" | ")
  const loadTone: Tone = offlineServers.length > 0 || (loadPct !== undefined && loadPct >= 85) ? "bad" : "calm"

  // 3. Quests live today
  const delivered = quests.filter(q => q.state === "delivered")
  const todayDelivered = delivered.filter(q => isSameDay(q.ended ?? q.at, now))
  const todayTip = todayDelivered.length
    ? `Went live today: ${todayDelivered.slice(0, 6).map(q => `#${q.n} ${q.title}`).join(", ")}${todayDelivered.length > 6 ? ` (+${todayDelivered.length - 6} more)` : ""}`
    : "No quests have gone live today yet."

  // 4. Passed Judge on 1st try
  const firstTryCount = delivered.filter(passedFirstTry).length
  const firstTryPct = delivered.length > 0 ? Math.round((firstTryCount / delivered.length) * 100) : undefined
  const firstTryTip = delivered.length > 0
    ? `${firstTryCount} of ${delivered.length} delivered quests passed the Judge on round 1.`
    : "No delivered quests yet."

  // 5. Median end-to-end duration
  const durations = delivered
    .map(q => (q.ended !== undefined && q.at ? Math.max(0, q.ended - q.at) : undefined))
    .filter((d): d is number => d !== undefined && d > 0)
  const medianMs = median(durations)
  const medianTip = medianMs !== undefined
    ? `Median time from wish to live across ${durations.length} delivered quests.`
    : "Not enough delivered quests to compute a median duration."

  // 6. Soonest ETA among actively running quests (uses calibrated glance.ts EtaModel when available)
  let nextLive: { eta: Eta; quest: Quest } | undefined
  for (const q of quests) {
    if (!busy(q) || q.wants || openWait(q).open) continue
    if (!q.anyway && q.behind?.length) continue
    const qTasks = tasksByQuest.get(q.id) ?? []
    const g = questGlance(q, {
      tasks: qTasks,
      project,
      quests,
      servers,
      etaModel: model,
      now,
    })
    const rawEta = g.eta ?? estimateQuestEta(q, steps(q, qTasks, now), usualMap, now)
    if (!rawEta) continue
    const eta: Eta = rawEta.low === 0 && rawEta.high > 0 ? { ...rawEta, low: 1 } : rawEta
    if (!nextLive || eta.at < nextLive.eta.at) {
      nextLive = { eta, quest: q }
    }
  }

  // 7. Problems ("is anything wrong?")
  const stuck = quests.filter(q => q.state === "stuck").length
  const modelLimits = quests.filter(q => !over(q) && !!q.wants).length
  const failedNotes = notes.filter(m => m.state === "failed").length
  const issueParts: string[] = []
  if (stuck > 0) issueParts.push(`${stuck} stuck`)
  if (modelLimits > 0) issueParts.push(`${modelLimits} at model limit`)
  if (offlineServers.length > 0) issueParts.push(`${offlineServers.length} server offline`)
  if (failedNotes > 0) issueParts.push(`${failedNotes} note unanswered`)

  const items: TelemetryItem[] = [
    { key: "agents", label: "Agents", value: agentsVal, tip: agentsTip, tone: activeAgents > 0 ? "run" : "calm" },
    { key: "load", label: "Load", value: loadVal, tip: loadTip, tone: loadTone },
    { key: "today", label: "Today", value: String(todayDelivered.length), tip: todayTip, tone: todayDelivered.length > 0 ? "done" : "calm" },
    { key: "first", label: "1st try", value: firstTryPct !== undefined ? `${firstTryPct}%` : "—", tip: firstTryTip, tone: firstTryPct !== undefined && firstTryPct >= 80 ? "done" : "calm" },
    { key: "median", label: "Median", value: medianMs !== undefined ? formatMs(medianMs) : "—", tip: medianTip, tone: "calm" },
  ]

  return {
    items,
    activeAgents,
    todayLiveCount: todayDelivered.length,
    firstTryPct,
    medianMs,
    nextLive,
    issues: {
      stuck,
      failedNotes,
      offlineServers: offlineServers.length,
      modelLimits,
      total: stuck + failedNotes + offlineServers.length + modelLimits,
      summary: issueParts.join(" · "),
    },
  }
}

function buildSummarySentence({
  youCount,
  runCount,
  waitCount,
  chains,
  todayCount,
  guest,
  openSuggestions,
}: {
  youCount: number
  runCount: number
  waitCount: number
  chains: readonly WaitChainGroup[]
  todayCount: number
  guest?: boolean
  openSuggestions: number
}): string {
  const parts: string[] = []
  const totalNeeds = youCount + (guest ? 0 : openSuggestions)
  if (totalNeeds > 0) {
    parts.push(guest ? `${totalNeeds} for the owner` : `${totalNeeds} ${totalNeeds === 1 ? "needs" : "need"} you`)
  }
  if (runCount > 0) parts.push(`${runCount} running`)
  const biggestChain = chains.find((c): c is Extract<WaitChainGroup, { kind: "chain" }> => c.kind === "chain")
  if (biggestChain) {
    parts.push(`${biggestChain.quests.length} wait for Quest ${biggestChain.blockerN}`)
  } else if (waitCount > 0) {
    parts.push(`${waitCount} ${guest ? "queued" : "waiting"}`)
  }
  if (todayCount > 0) parts.push(`${todayCount} live today`)
  if (!parts.length) return "All quiet on this board."
  const joined = parts.join(" · ")
  return `${joined[0]!.toUpperCase()}${joined.slice(1)}.`
}

// ==========================================================================
// 2. SMALL BOARD-SPECIFIC GEOMETRIC GLYPHS (matching kit.tsx 1.85 stroke)
// ==========================================================================

function SearchGlyph() {
  return (
    <svg className="gk-icon" width={15} height={15} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M11 4a7 7 0 100 14 7 7 0 000-14z M20 20l-4.2-4.2" />
    </svg>
  )
}

function ChainGlyph() {
  return (
    <svg className="gk-icon" width={14} height={14} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 5h12v5H6z M12 10v4 M4 14h16v5H4z" />
    </svg>
  )
}

// ==========================================================================
// 3. SUGGESTION CARD (Forged replacement for src/web/suggestion.tsx)
// ==========================================================================

const tierLabel = (t: Tier): string =>
  t === "god" ? "God" : t === "leader" ? "Leader" : t === "party" ? "Party" : t === "judge" ? "Judge" : "Helpers"

function describeServers(rule: Project["rule"] | undefined, servers: readonly string[] | undefined): string {
  const r = rule ?? "any"
  const sorted = [...new Set(servers ?? [])].sort()
  if (r === "any") return "Any server"
  if (r === "only") return sorted.length ? `Only ${sorted.join(", ")}` : "No server"
  return sorted.length ? `Any except ${sorted.join(", ")}` : "Any server"
}

function suggestTitleOf(s: Suggest): string {
  if (s.kind === "model") return `Model of the ${tierLabel(s.tier)}`
  if (s.kind === "servers") return "Servers"
  return `Wish for ${s.target || "Ichor"}`
}

function suggestStateLabel(state: Suggest["state"]): string {
  if (state === "done") return "Done"
  if (state === "no") return "Declined"
  return "Suggestion"
}

export type SuggestionCardViewProps = {
  m: Message
  project?: Project
  connected?: boolean
  onAct?: (id: string, what: "do" | "no") => boolean
}

export function SuggestionCardView({ m, project, connected = true, onAct }: SuggestionCardViewProps) {
  const s = m.suggest
  const [busyAct, setBusyAct] = useState<"do" | "no" | null>(null)

  useEffect(() => {
    setBusyAct(null)
  }, [s?.state, connected])

  if (!s) return null

  const send = (what: "do" | "no") => {
    if (!connected || busyAct || s.state !== "open") return
    if (onAct ? onAct(m.id, what) : order("suggestion", { id: m.id, what })) setBusyAct(what)
  }

  const fromValue =
    s.kind === "model"
      ? (s.was ?? project?.models?.[s.tier] ?? "none") || "none"
      : s.kind === "servers"
        ? describeServers(s.wasRule ?? project?.rule, s.wasServers ?? project?.servers)
        : undefined

  const toValue =
    s.kind === "model"
      ? s.model
      : s.kind === "servers"
        ? describeServers(s.rule, s.servers)
        : s.text

  const outcome =
    s.result || (s.state === "done" ? "Done." : "Declined. Ichor will not suggest this again.")

  const tone: Tone = s.state === "open" ? "you" : s.state === "done" ? "done" : "calm"

  return (
    <Plate
      as="article"
      tone={tone}
      cut="md"
      className="suggest-card gb-suggest"
      data-state={s.state}
      data-kind={s.kind}
      aria-label={`${suggestStateLabel(s.state)}: ${suggestTitleOf(s)}`}
    >
      <header className="gb-suggest-head">
        <strong className="gb-suggest-title">{suggestTitleOf(s)}</strong>
        <Tag tone={tone} shape={s.state === "done" ? "check" : s.state === "open" ? "bolt" : "dot"}>
          {suggestStateLabel(s.state)}
        </Tag>
      </header>

      {s.kind === "wish" ? (
        <div className="gb-suggest-diff" data-wish="">
          <div className="gb-suggest-row">
            <span className="gb-suggest-label">Target</span>
            <span className="gb-suggest-val">{s.target || "Ichor"}</span>
          </div>
          <div className="gb-suggest-row">
            <span className="gb-suggest-label">Wish</span>
            <p className="gb-suggest-val">{toValue}</p>
          </div>
        </div>
      ) : (
        <div className="gb-suggest-diff">
          <div className="gb-suggest-row">
            <span className="gb-suggest-label">Now</span>
            <span className={s.kind === "model" ? "gb-suggest-val gk-mono" : "gb-suggest-val"}>{fromValue}</span>
          </div>
          <div className="gb-suggest-row">
            <span className="gb-suggest-label">Proposed</span>
            <span className={s.kind === "model" ? "gb-suggest-val gb-suggest-to gk-mono" : "gb-suggest-val gb-suggest-to"}>{toValue}</span>
          </div>
        </div>
      )}

      {s.why && <p className="gb-suggest-why">{s.why}</p>}

      {s.state === "open" ? (
        <div className="gb-actions">
          <Button
            kind="you"
            size="sm"
            loading={busyAct === "do"}
            disabled={!connected || !!busyAct}
            onClick={() => send("do")}
          >
            {busyAct === "do" ? "Doing it…" : "Do it"}
          </Button>
          <Button
            kind="quiet"
            size="sm"
            loading={busyAct === "no"}
            disabled={!connected || !!busyAct}
            onClick={() => send("no")}
          >
            {busyAct === "no" ? "Declining…" : "No"}
          </Button>
          {!connected && <small className="gb-suggest-wait" role="status">Waiting for connection…</small>}
        </div>
      ) : (
        <p className="gb-suggest-result" role="status">{outcome}</p>
      )}
    </Plate>
  )
}

/** Drop-in live replacement for src/web/suggestion.tsx. */
export function SuggestionCard({ m }: { m: Message }) {
  const live = useLive()
  const project = live.project.find(p => p.id === m.project)
  return (
    <SuggestionCardView
      m={m}
      project={project}
      connected={live.state === "open"}
    />
  )
}

// ==========================================================================
// 4. QUEST CARD SUB-PIECES (Clamps, Steps, Active Workers, MainButton, Orders, Details)
// ==========================================================================

function Clamp({ text, limit, className }: { text: string; limit: number; className?: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > limit || text.split("\n").length > (limit > 240 ? 6 : 4)
  const shown = long && !open ? `${text.slice(0, limit - 10).trimEnd()}…` : text
  return (
    <div className={`clamp ${className ?? ""}`}>
      <Markdown text={shown} />
      {long && (
        <Button kind="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  )
}

function ClampList({ title, items, max, limitChars = 150 }: { title: string; items?: string[]; max: number; limitChars?: number }) {
  const [open, setOpen] = useState(false)
  if (!items?.length) return null
  const hasLong = items.slice(0, max).some(x => x.length > limitChars)
  const clipped = items.length > max || hasLong
  const shown = open
    ? items
    : items.slice(0, max).map(x => (x.length > limitChars ? `${x.slice(0, limitChars - 1).trimEnd()}…` : x))
  return (
    <div className="gb-decide-list">
      <h4>{title}</h4>
      <ul>
        {shown.map((x, i) => (
          <li key={i}><Markdown text={x} /></li>
        ))}
      </ul>
      {clipped && (
        <Button kind="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? "Show less" : items.length > max ? `Show all (${items.length})` : "Show all"}
        </Button>
      )}
    </div>
  )
}

const LiveWorkers = memo(function LiveWorkers({
  items,
  now: overrideNow,
}: {
  items: readonly Doing[]
  now?: number
}) {
  const now = useClock(overrideNow)
  if (!items.length) return null
  return (
    <div className="gb-workers" aria-label="Active agents">
      {items.slice(0, 3).map(d => {
        const tip = [d.model && `Model: ${shortModel(d.model)}`, d.server && `Server: ${d.server}`].filter(Boolean).join(" · ")
        const row = (
          <div key={d.key} className="gb-worker">
            <span className="gk-live-pulse" aria-hidden="true" />
            <span className="gb-worker-who">
              {d.who} <span className="gb-worker-does">· {d.does}</span>
            </span>
            <span className="gb-worker-meta">
              {d.server && <span>{d.server}</span>}
              <span>{formatSince(d.since, now)}</span>
            </span>
          </div>
        )
        return tip ? <Tip key={d.key} text={tip} title={d.who}>{row}</Tip> : row
      })}
      {items.length > 3 && (
        <small className="gk-num" style={{ color: "var(--dim)" }}>+{items.length - 3} more active</small>
      )}
    </div>
  )
})

function CardAge({ q, now: overrideNow }: { q: Quest; now?: number }) {
  const liveNow = useClock(over(q) && q.ended !== undefined ? q.ended : overrideNow)
  if (!q.at) return null
  const end = q.ended ?? liveNow
  return <small className="gb-age">{span(Math.max(0, end - q.at))}</small>
}

function CardStepLine({
  q,
  qSteps,
  usualMap,
  guest,
}: {
  q: Quest
  qSteps: readonly QuestStep[]
  usualMap?: Usual
  guest?: boolean
}) {
  const current = qSteps.find(s => s.state === "now" || s.state === "stuck")
  const usualText = !guest && current ? usualWords(usualMap?.[current.step]) : undefined

  return (
    <div className="gb-steps-wrap">
      <ol className="gb-steps" data-way="" aria-label="Quest steps">
        {qSteps.map(s => {
          const isCurrent = s.state === "now" || s.state === "stuck"
          const showMs = !guest && s.ms !== undefined && (s.state === "done" || isCurrent)
          return (
            <li
              key={s.step}
              className="gb-step"
              data-step={s.step}
              data-step-state={s.state}
              data-way-start={s.step === "plan" ? "" : undefined}
              data-goal={s.step === "live" ? "" : undefined}
              aria-current={isCurrent ? "step" : undefined}
            >
              <span className="gb-step-dot" aria-hidden="true" />
              <span className="gb-step-label">{s.label}</span>
              {showMs && <span className="gb-step-time">{span(s.ms!)}</span>}
            </li>
          )
        })}
      </ol>
      {usualText && current && (
        <p className="gb-usual">
          <span>{current.label}:</span> {usualText}
        </p>
      )}
    </div>
  )
}

/** Combined single-row primary + secondary actions so cards stay tight and scannable on phone & desktop. */
function CardActionRow({
  q,
  status,
  full,
  tell,
}: {
  q: Quest
  status: Status
  full?: boolean
  tell: (what: string, text?: string) => boolean
}) {
  const [write, setWrite] = useState<"change" | "add">()
  const [draft, setDraft] = useState("")
  const mainAction = status.act?.what

  const hasModelPicker = !!q.wants && !over(q)
  const act = status.act
  const others = hasModelPicker ? q.wants!.models.filter(m => !act || m.model !== act.text) : []

  const canOrders = q.state !== "delivered" && (full || canOrderSmall(q))
  const showAnyway = canOrders && isBehind(q) && mainAction !== "anyway"
  const showResume = canOrders && q.state === "paused" && mainAction !== "resume" && full
  const showStoppedAgain = canOrders && full && q.state === "stopped"
  const changes = canOrders && (q.state === "asking" || q.state === "push?" || q.state === "stuck")
  const adds = canOrders && full && (busy(q) || q.state === "posted" || q.state === "paused")
  const showPause = canOrders && full && ["posted", "planning", "working", "judging"].includes(q.state)
  const showStop = canOrders && full && q.state !== "stopped"

  const hasAny = !!act || others.length > 0 || showAnyway || showResume || showStoppedAgain || changes || adds || showPause || showStop
  if (!hasAny && !write) return null

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (text && tell(write === "change" && q.state === "asking" ? "change" : "say", text)) {
      setDraft("")
      setWrite(undefined)
    }
  }

  return (
    <>
      <div className="gb-actions" data-needs={status.needs || undefined}>
        {act && (
          <Button
            kind={status.needs ? "you" : "main"}
            data-main-button=""
            tip={status.next}
            onClick={() => tell(act.what, act.text)}
          >
            {act.label}
          </Button>
        )}
        {showAnyway && (
          <Button kind="quiet" size="sm" onClick={() => tell("anyway")}>
            Start anyway
          </Button>
        )}
        {showResume && (
          <Button kind="quiet" size="sm" onClick={() => tell("resume")}>
            Go on
          </Button>
        )}
        {showStoppedAgain && (
          <Button kind="quiet" size="sm" onClick={() => tell("again")}>
            Try again
          </Button>
        )}
        {changes && (
          <Button
            kind="quiet"
            size="sm"
            aria-expanded={write === "change"}
            onClick={() => setWrite(v => (v === "change" ? undefined : "change"))}
          >
            Change something
          </Button>
        )}
        {adds && (
          <Button
            kind="quiet"
            size="sm"
            aria-expanded={write === "add"}
            onClick={() => setWrite(v => (v === "add" ? undefined : "add"))}
          >
            Add something
          </Button>
        )}
        {showPause && (
          <Button kind="quiet" size="sm" onClick={() => tell("pause")}>
            Pause
          </Button>
        )}
        {showStop && (
          <Button
            kind="danger"
            size="sm"
            asksFirst
            confirmLabel="Stop it?"
            onClick={() => tell("stop")}
          >
            Stop
          </Button>
        )}
      </div>

      {others.length > 0 && (
        <details className="gb-other-models" open={!act || undefined}>
          <summary>
            <Glyph name="down" size={13} />
            <span>Other models</span>
          </summary>
          <div className="gb-other-models-list">
            {others.map(m => {
              const limited = m.until !== undefined
              const until = limited ? clock(m.until!) : undefined
              return (
                <button
                  key={m.model}
                  type="button"
                  className="gb-model-pick"
                  disabled={limited}
                  title={limited ? `${m.model} — at its limit until ${until}` : m.model}
                  onClick={e => {
                    feel("send", { el: e.currentTarget })
                    tell("model", m.model)
                  }}
                >
                  <span>{shortModel(m.model)}</span>
                  {limited && <small>at limit until {until}</small>}
                </button>
              )
            })}
          </div>
        </details>
      )}

      {write && (
        <form className="gb-inline-form" onSubmit={submit}>
          <textarea
            name="text"
            rows={3}
            autoFocus
            maxLength={8000}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            aria-label={write === "change" ? "What to change" : "What to add"}
            placeholder={write === "change" ? "What should be different?" : "What else should the Leader know or do?"}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
              if (e.key === "Escape") {
                e.stopPropagation()
                setWrite(undefined)
              }
            }}
          />
          <div className="gb-actions">
            <Button type="submit" kind="main" size="sm" disabled={!draft.trim()}>
              Send
            </Button>
            <Button kind="quiet" size="sm" onClick={() => setWrite(undefined)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </>
  )
}

function CardDetails({ q, tasks }: { q: Quest; tasks: readonly Task[] }) {
  const threads: { key: string; who: string; href: string }[] = []
  const addRun = (key: string, who: string, run?: Run) => {
    const href = safeLink(run?.link)
    if (href) threads.push({ key, who, href })
  }
  addRun("leader", "Leader", q.leader)
  for (const t of tasks) {
    addRun(`t-${t.id}`, `Task ${t.n}`, t.run)
    addRun(`c-${t.id}`, `Check ${t.n}`, t.check)
  }
  addRun("judge", isShortCheck(q) ? "Short check" : "Judge", q.judge)

  const hasWhy = !!q.why?.trim()
  const hasCommit = !!q.commit
  if (!hasWhy && !threads.length && !hasCommit) return null

  return (
    <details className="gb-details quest-details">
      <summary>
        <Glyph name="down" size={13} />
        <span>Details</span>
      </summary>
      <div className="gb-details-body">
        {hasWhy && <p className="gb-details-why">{q.why}</p>}
        {threads.length > 0 && (
          <div className="gb-details-threads">
            {threads.map(th => (
              <span key={th.key}>
                {th.who}{" "}
                <a className="thread" href={th.href} target="_blank" rel="noreferrer" aria-label="Open the thread in T3 Code">
                  Thread
                </a>
              </span>
            ))}
          </div>
        )}
        {hasCommit && (
          <div className="gb-details-commit">
            <span>Commit </span>
            <code>{q.commit!.slice(0, 7)}</code>
          </div>
        )}
      </div>
    </details>
  )
}

// ==========================================================================
// 5. QUEST CARD (Drop-in replacement for src/web/quest.tsx's QuestCardView/QuestCard)
// ==========================================================================

export type QuestCardViewProps = {
  q: Quest
  tasks: Task[]
  hero?: Leader
  project?: Project
  allQuests?: readonly Quest[]
  servers?: readonly Server[]
  etaModel?: EtaModel
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  owner: boolean
  locked?: boolean
  full?: boolean
  chosen?: boolean
  selected?: boolean
  changed?: boolean
  compact?: boolean
  room?: Room
  hideBuilt?: boolean
  tell: (what: string, text?: string) => boolean
  now?: number
  onSelect?: (q: Quest) => void
}

/** Pure forged quest card preserving every action, state, anchor, and guest redaction rule. */
export const QuestCardView = memo(function QuestCardView({
  q,
  tasks,
  hero,
  project,
  allQuests,
  servers,
  etaModel: modelProp,
  usualMap,
  titleOf,
  owner,
  locked,
  full,
  chosen,
  selected,
  changed,
  compact,
  room,
  hideBuilt,
  tell,
  now: overrideNow,
  onSelect,
}: QuestCardViewProps) {
  const canAct = owner && !locked
  const cardRef = useRef<HTMLDivElement | null>(null)
  const refNow = overrideNow ?? q.ended ?? q.at

  useEffect(() => {
    if (!chosen || !full) return
    cardRef.current?.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
  }, [chosen, full])

  const { glance, status, qSteps, parts } = useMemo(
    () =>
      questToGlance(q, tasks, {
        hero,
        project,
        allQuests,
        servers,
        model: modelProp,
        usualMap,
        titleOf,
        owner,
        locked,
        now: refNow,
      }),
    [q, tasks, hero, project, allQuests, servers, modelProp, usualMap, titleOf, owner, locked, refNow],
  )

  const href = `#${questPath(q, room)}`
  const showNeeds = canAct && status.needs
  const tone = glance.tone
  const tagShape =
    tone === "done" ? "check" : q.state === "stuck" ? "repair" : showNeeds ? "bolt" : "dot"

  // Compact waiting/done card variant (for dense waiting section when not expanded)
  if (compact && status.group === "wait") {
    return (
      <Plate
        as="article"
        tone={tone}
        cut="sm"
        pad="sm"
        selected={selected || chosen}
        className="gb-card"
        data-quest={q.id}
        data-state={q.state}
        data-group={status.group}
        data-compact="true"
        data-chosen={chosen || undefined}
        data-changed={changed || undefined}
        data-guest={!owner || undefined}
        onClick={e => {
          if ((e.target as Element)?.closest("button, a, summary, details, textarea, input")) return
          onSelect?.(q)
        }}
      >
        {changed && <span className="gb-card-flash" aria-hidden="true" />}
        <div className="gb-card-head">
          {owner && (
            <SigilFrame
              sigil={hero?.avatar}
              vacant={!hero}
              kind="leader"
              tone={tone}
              size={30}
            />
          )}
          <div className="gb-card-id">
            <div className="gb-card-meta">
              {room && project && (
                <span className="gb-space">
                  <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={15} surface="plate" />
                  <span>{project.name}</span>
                </span>
              )}
              {q.n !== undefined && <span className="gb-qnum">#{q.n}</span>}
              <Tag tone={tone} shape={tagShape}>{glance.state}</Tag>
              {owner && <CardAge q={q} now={overrideNow} />}
            </div>
            <h3 className="gb-card-title">
              {owner ? <a href={href} aria-current={chosen ? "page" : undefined}>{q.title}</a> : q.title}
            </h3>
          </div>
        </div>
        <div className="gb-status">
          <p className="gb-status-now">{status.now}</p>
        </div>
        {canAct && <CardActionRow q={q} status={status} full={full} tell={tell} />}
        {owner && (
          <div className="gb-card-foot">
            <a className="gb-open-link" href={href} aria-current={chosen ? "page" : undefined}>
              Open the quest
            </a>
          </div>
        )}
        {owner && <CardDetails q={q} tasks={tasks} />}
      </Plate>
    )
  }

  return (
    <div ref={cardRef} style={{ minWidth: 0 }}>
      <Plate
        as="article"
        tone={tone}
        cut={showNeeds ? "md" : "sm"}
        pad={full ? "sm" : "sm"}
        selected={selected || chosen}
        className="gb-card"
        data-quest={q.id}
        data-state={q.state}
        data-group={status.group}
        data-needs={showNeeds || undefined}
        data-full={full || undefined}
        data-chosen={chosen || undefined}
        data-changed={changed || undefined}
        data-guest={!owner || undefined}
        onClick={e => {
          if ((e.target as Element)?.closest("button, a, summary, details, textarea, input")) return
          onSelect?.(q)
        }}
      >
        {changed && <span className="gb-card-flash" aria-hidden="true" />}

        <header className="gb-card-head">
          {owner && (
            <SigilFrame
              sigil={hero?.avatar}
              vacant={!hero}
              kind="leader"
              tone={tone}
              size={full ? 38 : 32}
              active={status.group === "run"}
            />
          )}
          <div className="gb-card-id">
            <div className="gb-card-meta">
              {room && project && (
                <span className="gb-space">
                  <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={15} surface="plate" />
                  <span>{project.name}</span>
                </span>
              )}
              {q.n !== undefined && <span className="gb-qnum">Quest {q.n}</span>}
              <Tag tone={tone} pulse={status.group === "run"} shape={tagShape}>
                {glance.state}
              </Tag>
              {owner && glance.eta && (
                <Tip text={glance.eta.why ?? `Estimated ${formatEta(glance.eta)} until live.`}>
                  <span className="gk-eta">
                    <Glyph name="clock" size={12} />
                    <span>{formatEta(glance.eta)}</span>
                  </span>
                </Tip>
              )}
              {owner && <CardAge q={q} now={overrideNow} />}
            </div>
            <h3 className="gb-card-title">
              {owner ? <a href={href} aria-current={chosen ? "page" : undefined}>{q.title}</a> : q.title}
            </h3>
          </div>
        </header>

        <div className="gb-status" aria-live="polite" aria-atomic="true">
          <p className="gb-status-now">{status.now}</p>
          <p className="gb-status-next">{status.next}</p>
          <p className="gb-status-you" data-calm={!status.needs || undefined}>{status.you}</p>
        </div>

        {owner && glance.now.length > 0 && <LiveWorkers items={glance.now} now={overrideNow} />}

        <Meter value={glance.progress} parts={parts} tone={tone} size="sm" />

        <CardStepLine q={q} qSteps={qSteps} usualMap={usualMap} guest={!owner} />

        {q.state === "asking" && q.plan?.summary && (
          <Clamp text={q.plan.summary} className="gb-summary" limit={full ? 360 : 180} />
        )}

        {owner && q.state === "asking" && q.plan && (q.plan.assumed.length > 0 || q.plan.risks.length > 0) && (
          <div className="gb-decide">
            <ClampList title="Taken for granted" items={q.plan.assumed} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
            <ClampList title="What can go wrong" items={q.plan.risks} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
          </div>
        )}

        {owner && q.state === "push?" && !!q.evidence?.length && (
          <div className="gb-decide">
            <ClampList title="What the Judge saw" items={q.evidence} max={full ? 3 : 1} limitChars={full ? 200 : 140} />
          </div>
        )}

        {q.state === "delivered" && !hideBuilt && q.built && (
          <Clamp text={q.built} className="gb-summary" limit={full ? 360 : 180} />
        )}

        {canAct && (
          <CardActionRow
            q={q}
            status={status}
            full={full}
            tell={tell}
          />
        )}

        {owner && (
          <div className="gb-card-foot">
            <a className="gb-open-link" href={href} aria-current={chosen ? "page" : undefined}>
              Open the quest
            </a>
          </div>
        )}

        {owner && <CardDetails q={q} tasks={tasks} />}
      </Plate>
    </div>
  )
})

/** Live drop-in replacement for src/web/quest.tsx's QuestCard. */
export const QuestCard = memo(function QuestCard({
  q,
  full,
  chosen,
  selected,
  changed,
  compact,
  room,
  hideBuilt,
  project: projectProp,
  usualMap: usualProp,
  titleOf: titleProp,
  onSelect,
}: {
  q: Quest
  full?: boolean
  chosen?: boolean
  selected?: boolean
  changed?: boolean
  compact?: boolean
  room?: Room
  hideBuilt?: boolean
  project?: Project
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  onSelect?: (q: Quest) => void
}) {
  const role = useRole()
  const owner = role !== "guest"
  const locked = useProjectArchived(q.project)
  const tasks = useTasks(q.id)
  const hero = useLeader(q.hero)
  const live = useLive()
  const allTasks = useAllTasks()
  const project = projectProp ?? live.project.find(p => p.id === q.project)
  const usualMap = useMemo(
    () => usualProp ?? (owner ? usual(live.quest, allTasks, q.project) : undefined),
    [usualProp, owner, live.quest, allTasks, q.project],
  )
  const titleOf = useMemo(() => {
    if (titleProp) return titleProp
    const byN = new Map(live.quest.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [titleProp, live.quest, q.project])
  const tell = useCallback((what: string, text?: string) => order("quest", { id: q.id, what, text }), [q.id])

  return (
    <QuestCardView
      q={q}
      tasks={tasks}
      hero={hero}
      project={project}
      usualMap={usualMap}
      titleOf={titleOf}
      owner={owner}
      locked={locked}
      full={full}
      chosen={chosen}
      selected={selected}
      changed={changed}
      compact={compact}
      room={room}
      hideBuilt={hideBuilt}
      tell={tell}
      onSelect={onSelect}
    />
  )
})

// ==========================================================================
// 6. DEPENDENCY CHAIN PLATE ("8 wait for Quest 11")
// ==========================================================================

const ChainPlate = memo(function ChainPlate({
  chain,
  owner,
  locked,
  room,
  chosen,
  selectedId,
  forceExpand,
  tell,
  onSelect,
}: {
  chain: Extract<WaitChainGroup, { kind: "chain" }>
  owner: boolean
  locked?: boolean
  room?: Room
  chosen: string
  selectedId?: string
  forceExpand?: boolean
  tell: (id: string, what: string, text?: string) => boolean
  onSelect?: (q: Quest) => void
}) {
  const containsFocus = chain.quests.some(q => q.id === chosen || q.id === selectedId)
  const [expanded, setExpanded] = useState(() => !!(forceExpand || containsFocus))
  const isOpen = expanded || forceExpand || containsFocus
  const shown = isOpen ? chain.quests : chain.quests.slice(0, CHAIN_PREVIEW)
  const hiddenCount = Math.max(0, chain.quests.length - shown.length)
  const bq = chain.blockerQuest
  const blockerHref = owner && bq ? `#${questPath(bq, room)}` : undefined
  const blockerTone: Tone = bq
    ? bq.state === "stuck"
      ? "bad"
      : needsYou(bq)
        ? "you"
        : busy(bq)
          ? "run"
          : "wait"
    : "wait"

  return (
    <Plate as="section" tone="wait" cut="sm" pad="sm" className="gb-chain" data-chain={chain.blockerN}>
      <div className="gb-chain-head">
        <div className="gb-chain-main">
          <div className="gb-chain-title">
            <ChainGlyph />
            <span>
              <strong className="gk-num">{chain.quests.length}</strong> wait for Quest {chain.blockerN}
            </span>
            {bq && (
              <Tag tone={blockerTone} pulse={blockerTone === "run"}>
                {badge(bq, { guest: !owner })}
              </Tag>
            )}
          </div>
          {(bq || chain.extraBlockers.length > 0) && (
            <p className="gb-chain-blocker">
              {bq && (
                blockerHref ? (
                  <a href={blockerHref}>{bq.title}</a>
                ) : (
                  <span>{bq.title}</span>
                )
              )}
              {chain.extraBlockers.length > 0 && (
                <span>
                  {bq ? " · " : ""}Also behind {chain.extraBlockers.map(n => `#${n}`).join(", ")}
                </span>
              )}
            </p>
          )}
        </div>
        {chain.quests.length > CHAIN_PREVIEW && (
          <Button
            kind="quiet"
            size="sm"
            aria-expanded={isOpen}
            onClick={() => setExpanded(v => !v)}
          >
            {isOpen ? "Collapse" : `Show all ${chain.quests.length}`}
          </Button>
        )}
      </div>

      <div className="gb-chain-list">
        {shown.map(q => {
          const href = `#${questPath(q, room)}`
          const isSel = q.id === selectedId || q.id === chosen
          const chainSet = new Set([chain.blockerN, ...chain.extraBlockers])
          const extraForRow = (q.behind ?? []).filter(n => !chainSet.has(n))
          return (
            <div
              key={q.id}
              className="gb-wait-row"
              data-quest={q.id}
              data-state={q.state}
              data-group="wait"
              data-selected={isSel || undefined}
              onClick={e => {
                if ((e.target as Element)?.closest("button, a")) return
                onSelect?.(q)
              }}
            >
              <div className="gb-wait-row-body">
                <div className="gb-wait-row-title">
                  <span className="gb-qnum">#{q.n}</span>
                  {owner ? <a href={href}>{q.title}</a> : <span>{q.title}</span>}
                </div>
                {extraForRow.length > 0 && (
                  <span className="gb-wait-row-sub">
                    Also waits for {extraForRow.map(n => `#${n}`).join(", ")}
                  </span>
                )}
              </div>
              {owner && !locked && (
                <div className="gb-wait-row-acts">
                  {isBehind(q) && (
                    <Button
                      kind="quiet"
                      size="sm"
                      tip="Start building now without waiting for the blocker quest."
                      onClick={() => tell(q.id, "anyway")}
                    >
                      Start anyway
                    </Button>
                  )}
                </div>
              )}
            </div>
          )
        })}
        {hiddenCount > 0 && (
          <Button
            kind="quiet"
            size="sm"
            onClick={() => setExpanded(true)}
          >
            +{hiddenCount} more waiting for Quest {chain.blockerN}
          </Button>
        )}
      </div>
    </Plate>
  )
})

// ==========================================================================
// 7. OPEN NOTES SECTION (Forged replacement for OpenNotes in src/web/board.tsx)
// ==========================================================================

export function OpenNotesSection({
  notes,
  inRoom,
  projects,
  rooms,
  users,
  me,
  now: overrideNow,
}: {
  notes: readonly Message[]
  inRoom: boolean
  projects?: readonly Project[]
  rooms?: readonly Room[]
  users?: readonly User[]
  me?: User
  now?: number
}) {
  const now = useClock(overrideNow)
  if (!notes.length) return null

  return (
    <section className="gb-section open-notes-section" aria-label="Open notes">
      <div className="gb-section-head">
        <h2 className="gb-section-title">
          <span>Open notes</span>
          <span className="gk-tab-count">{notes.length}</span>
        </h2>
      </div>
      <ul className="gb-notes open-notes">
        {notes.map(m => {
          const proj = projects?.find(p => p.id === m.project)
          const fromProject = projects?.find(p => p.id === m.by)
          const user = users?.find(u => u.id === m.by)
          const who = fromProject
            ? `The God of ${fromProject.name}`
            : !m.by || m.by === me?.id
              ? "You"
              : user?.name ?? "Somebody"
          const roomName = !inRoom && m.room ? rooms?.find(r => r.id === m.room)?.name : undefined
          const reading =
            !!proj?.reading?.includes(m.id)
            || (me?.role === "guest" && !!m.room && !!proj?.halls?.[m.room] && !proj.halls[m.room]!.ended)
          const state = reading ? "reading" : m.state === "failed" ? "failed" : "waiting"
          const label = reading ? "The God is reading" : m.state === "failed" ? "Not answered" : "Waits"
          const to = m.room ? `r/${m.room}` : `w/${m.project}`
          return (
            <li key={m.id}>
              <a className="gb-note open-note" href={`#${to}`} data-state={state}>
                <header className="gb-note-head">
                  <b>{who}</b>
                  {roomName && <Tag tone="calm">{roomName}</Tag>}
                  <small className="gb-age">{span(Math.max(0, now - m.at))} ago</small>
                </header>
                <p className="gb-note-text">{m.text.trim() || "Attached a file"}</p>
                <small className="gb-note-state" data-state={state}>{label}</small>
              </a>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// ==========================================================================
// 8. PURE QUESTS BOARD VIEW (QuestsView)
// ==========================================================================

export type QuestsViewProps = {
  quests: Quest[]
  allQuests?: Quest[]
  tasks: Task[]
  leaders?: Leader[]
  projects?: Project[]
  servers?: Server[]
  notes: Message[]
  suggestions?: Message[]
  users?: User[]
  rooms?: Room[]
  me?: User
  inRoom: boolean
  chosen: string
  guest?: boolean
  room?: Room
  project?: Project
  connected?: boolean
  initialDoneOpen?: boolean
  initialAllDone?: boolean
  now?: number
  onHistory?: () => void
  onOpenQuest?: (q: Quest) => void
  onSuggest?: (id: string, what: "do" | "no") => boolean
  tell?: (id: string, what: string, text?: string) => boolean
  renderCard?: (q: Quest, ctx: { project?: Project; usualMap?: Usual; titleOf: (n: number) => string | undefined }) => ReactNode
}

export const QuestsView = memo(function QuestsView({
  quests,
  allQuests,
  tasks,
  leaders,
  projects,
  servers = [],
  notes,
  suggestions = [],
  users,
  rooms,
  me,
  inRoom,
  chosen,
  guest,
  room,
  project,
  connected = true,
  initialDoneOpen,
  initialAllDone,
  now: overrideNow,
  onHistory,
  onOpenQuest,
  onSuggest,
  tell,
  renderCard,
}: QuestsViewProps) {
  const owner = !guest
  const refNow = overrideNow ?? Date.now()
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [query, setQuery] = useState("")
  const [stateFilter, setStateFilter] = useState<StateFilter>("all")
  const [leaderFilter, setLeaderFilter] = useState<string>("all")
  const [selectedId, setSelectedId] = useState<string | undefined>(chosen || undefined)

  // Localized change tracking: highlight ONLY the specific card whose state/progress/round changed.
  const prevFingerprints = useRef<Map<string, string>>(new Map())
  const [changedIds, setChangedIds] = useState<Record<string, true>>({})

  const projectById = useMemo(() => {
    const m = new Map<string, Project>()
    if (project) m.set(project.id, project)
    for (const p of projects ?? []) m.set(p.id, p)
    return m
  }, [project, projects])

  const leaderById = useMemo(() => new Map((leaders ?? []).map(l => [l.id, l])), [leaders])

  const tasksByQuest = useMemo(() => {
    const m = new Map<string, Task[]>()
    for (const t of tasks) {
      let arr = m.get(t.quest)
      if (!arr) m.set(t.quest, arr = [])
      arr.push(t)
    }
    return m
  }, [tasks])

  const titleByProject = useMemo(() => {
    const byP = new Map<string, Map<number, string>>()
    for (const q of allQuests ?? quests) {
      if (q.n === undefined) continue
      let m = byP.get(q.project)
      if (!m) byP.set(q.project, m = new Map())
      m.set(q.n, q.title)
    }
    return byP
  }, [allQuests, quests])

  const usualByProject = useMemo(() => {
    if (guest) return new Map<string, Usual>()
    const source = allQuests ?? quests
    const pids = new Set(quests.map(q => q.project))
    if (project) pids.add(project.id)
    const m = new Map<string, Usual>()
    for (const pid of pids) m.set(pid, usual(source, tasks, pid))
    return m
  }, [guest, allQuests, quests, tasks, project])

  const etaModelByProject = useMemo(() => {
    if (guest) return new Map<string, EtaModel>()
    const source = allQuests ?? quests
    const pids = new Set(quests.map(q => q.project))
    if (project) pids.add(project.id)
    const m = new Map<string, EtaModel>()
    for (const pid of pids) m.set(pid, etaModel(source, tasks, pid))
    return m
  }, [guest, allQuests, quests, tasks, project])

  // Track localized per-quest state changes without re-rendering or jumping untouched cards.
  useEffect(() => {
    const next = new Map<string, string>()
    const newlyChanged: string[] = []
    for (const q of quests) {
      const qTasks = tasksByQuest.get(q.id) ?? []
      const doneT = qTasks.filter(t => t.state === "done").length
      const runT = qTasks.filter(t => t.state === "running").length
      const fp = `${q.state}|${q.round}|${doneT}/${qTasks.length}|${runT}|${q.wants?.model ?? ""}|${q.anyway ? 1 : 0}`
      next.set(q.id, fp)
      const prev = prevFingerprints.current.get(q.id)
      if (prev !== undefined && prev !== fp) newlyChanged.push(q.id)
    }
    prevFingerprints.current = next
    if (!newlyChanged.length) return
    setChangedIds(cur => {
      const copy = { ...cur }
      for (const id of newlyChanged) copy[id] = true
      return copy
    })
    const timer = setTimeout(() => {
      setChangedIds(cur => {
        const copy = { ...cur }
        for (const id of newlyChanged) delete copy[id]
        return copy
      })
    }, 1600)
    return () => clearTimeout(timer)
  }, [quests, tasksByQuest])

  // Open owner suggestions (never shown to guests or in rooms)
  const openSuggestions = useMemo(
    () => (guest || inRoom ? [] : suggestions.filter(m => m.suggest?.state === "open")),
    [guest, inRoom, suggestions],
  )

  // Unfiltered grouping for counts, telemetry, and summary sentence
  const allGrouped = useMemo(() => {
    const latest = (a: Quest, b: Quest) => (b.n ?? 0) - (a.n ?? 0)
    const doneNewest = (a: Quest, b: Quest) =>
      (b.ended ?? b.at ?? 0) - (a.ended ?? a.at ?? 0) || (b.n ?? 0) - (a.n ?? 0)

    const buckets: Record<StatusGroup, Quest[]> = { you: [], run: [], wait: [], done: [] }
    const statusById = new Map<string, Status>()
    for (const q of quests) {
      const p = projectById.get(q.project)
      const tMap = titleByProject.get(q.project)
      const st = say(q, tasksByQuest.get(q.id) ?? [], {
        guest: !!guest,
        ask: p ? p.push === "ask" : undefined,
        live: !!p?.live,
        archived: !!p?.archived,
        title: tMap ? n => tMap.get(n) : undefined,
        now: overrideNow,
      })
      statusById.set(q.id, st)
      buckets[st.group].push(q)
    }
    buckets.you.sort(latest)
    buckets.run.sort(latest)
    buckets.wait.sort(latest)
    buckets.done.sort(doneNewest)
    return { buckets, statusById }
  }, [quests, projectById, titleByProject, tasksByQuest, guest, overrideNow])

  // Developer telemetry (owner only)
  const telemetry = useMemo(() => {
    if (guest) return undefined
    return computeBoardTelemetry({
      quests,
      tasksByQuest,
      servers,
      project,
      notes,
      usualMap: project ? usualByProject.get(project.id) : undefined,
      model: project ? etaModelByProject.get(project.id) : undefined,
      now: refNow,
    })
  }, [guest, quests, tasksByQuest, servers, project, notes, usualByProject, etaModelByProject, refNow])

  // Leader filter options (owner only)
  const leaderOptions = useMemo(() => {
    if (guest) return []
    const counts = new Map<string, number>()
    let unassigned = 0
    for (const q of quests) {
      if (q.hero) counts.set(q.hero, (counts.get(q.hero) ?? 0) + 1)
      else unassigned++
    }
    const items = [...counts.entries()]
      .map(([id, count]) => ({ id, name: leaderById.get(id)?.name ?? id, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    if (unassigned > 0) items.push({ id: "__none__", name: "Unassigned", count: unassigned })
    return items
  }, [guest, quests, leaderById])

  // Apply text + state + leader filters
  const qNorm = query.trim().toLowerCase()
  const isFiltered = !!qNorm || stateFilter !== "all" || leaderFilter !== "all"

  const matchesFilter = useCallback(
    (q: Quest, group: StatusGroup) => {
      if (stateFilter !== "all" && group !== stateFilter) return false
      if (owner && leaderFilter !== "all") {
        if (leaderFilter === "__none__") {
          if (q.hero) return false
        } else if (q.hero !== leaderFilter) {
          return false
        }
      }
      if (!qNorm) return true
      const st = allGrouped.statusById.get(q.id)
      const heroName = owner && q.hero ? leaderById.get(q.hero)?.name ?? "" : ""
      const hay = [
        `#${q.n}`,
        `quest ${q.n}`,
        q.title,
        q.goal,
        q.state,
        st?.now ?? "",
        st?.next ?? "",
        heroName,
      ]
        .join(" ")
        .toLowerCase()
      return hay.includes(qNorm)
    },
    [stateFilter, owner, leaderFilter, qNorm, allGrouped.statusById, leaderById],
  )

  const filtered = useMemo(() => {
    const pick = (g: StatusGroup) => allGrouped.buckets[g].filter(q => matchesFilter(q, g))
    return {
      you: pick("you"),
      run: pick("run"),
      wait: pick("wait"),
      done: pick("done"),
    }
  }, [allGrouped.buckets, matchesFilter])

  const waitGroups = useMemo(
    () => buildChainGroups(filtered.wait, allQuests ?? quests),
    [filtered.wait, allQuests, quests],
  )

  const allWaitGroups = useMemo(
    () => buildChainGroups(allGrouped.buckets.wait, allQuests ?? quests),
    [allGrouped.buckets.wait, allQuests, quests],
  )

  const { todayWins, olderDone } = useMemo(
    () => splitDoneQuests(filtered.done, refNow),
    [filtered.done, refNow],
  )

  const allTodayWins = useMemo(
    () => splitDoneQuests(allGrouped.buckets.done, refNow).todayWins,
    [allGrouped.buckets.done, refNow],
  )

  const chosenInOlderDone = !!chosen && olderDone.some(q => q.id === chosen)
  const [doneOpen, setDoneOpen] = useState(() => !!(initialDoneOpen || chosenInOlderDone))
  const [allDone, setAllDone] = useState(() => !!initialAllDone)

  useEffect(() => {
    if (chosenInOlderDone) setDoneOpen(true)
  }, [chosenInOlderDone, chosen])

  const effectiveDoneOpen = doneOpen || stateFilter === "done" || (!!qNorm && olderDone.length > 0)
  const showAllDone = allDone || stateFilter === "done" || olderDone.slice(DONE_PAGE).some(q => q.id === chosen)
  const visibleOlderDone = effectiveDoneOpen ? (showAllDone ? olderDone : olderDone.slice(0, DONE_PAGE)) : []
  const hiddenOlderDone = effectiveDoneOpen ? Math.max(0, olderDone.length - visibleOlderDone.length) : 0

  // Ordered flat list of currently navigable quests for j / k / Enter keyboard navigation
  const navigableQuests = useMemo(() => {
    const list: Quest[] = []
    list.push(...filtered.you)
    list.push(...filtered.run)
    for (const g of waitGroups) {
      if (g.kind === "chain") list.push(...g.quests)
      else list.push(g.quest)
    }
    list.push(...todayWins)
    list.push(...visibleOlderDone)
    return list
  }, [filtered.you, filtered.run, waitGroups, todayWins, visibleOlderDone])

  const openQuest = useCallback(
    (q: Quest) => {
      if (!owner) return
      if (onOpenQuest) onOpenQuest(q)
      else go(questPath(q, room))
    },
    [owner, onOpenQuest, room],
  )

  const moveSelection = useCallback(
    (delta: number) => {
      if (!navigableQuests.length) return
      const curIdx = selectedId ? navigableQuests.findIndex(q => q.id === selectedId) : -1
      const nextIdx =
        curIdx < 0
          ? delta > 0
            ? 0
            : navigableQuests.length - 1
          : Math.max(0, Math.min(navigableQuests.length - 1, curIdx + delta))
      const target = navigableQuests[nextIdx]
      if (!target) return
      setSelectedId(target.id)
      feel("switch", { silent: true })
      const el = document.querySelector<HTMLElement>(`[data-quest="${CSS.escape(target.id)}"]`)
      el?.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
    },
    [navigableQuests, selectedId],
  )

  useKeys(
    [
      { key: "j", label: "Next quest", group: "Board", run: () => moveSelection(1) },
      { key: "k", label: "Previous quest", group: "Board", run: () => moveSelection(-1) },
      {
        key: "Enter",
        label: "Open selected quest",
        group: "Board",
        run: () => {
          if (!owner || !selectedId) return false
          const q = navigableQuests.find(x => x.id === selectedId)
          if (!q) return false
          feel("open")
          openQuest(q)
        },
      },
      {
        key: "/",
        label: "Filter quests",
        group: "Board",
        run: () => {
          searchInputRef.current?.focus()
        },
      },
      { key: "1", label: "Show all quests", group: "Filters", run: () => { feel("switch"); setStateFilter("all") } },
      { key: "2", label: "Filter: Needs you", group: "Filters", run: () => { feel("switch"); setStateFilter("you") } },
      { key: "3", label: "Filter: Running", group: "Filters", run: () => { feel("switch"); setStateFilter("run") } },
      { key: "4", label: "Filter: Waiting", group: "Filters", run: () => { feel("switch"); setStateFilter("wait") } },
      { key: "5", label: "Filter: Done", group: "Filters", run: () => { feel("switch"); setStateFilter("done") } },
    ],
    quests.length > 0,
  )

  const summaryLine = useMemo(
    () =>
      buildSummarySentence({
        youCount: allGrouped.buckets.you.length,
        runCount: allGrouped.buckets.run.length,
        waitCount: allGrouped.buckets.wait.length,
        chains: allWaitGroups,
        todayCount: allTodayWins.length,
        guest,
        openSuggestions: openSuggestions.length,
      }),
    [allGrouped.buckets, allWaitGroups, allTodayWins.length, guest, openSuggestions.length],
  )

  const handleTell = useCallback(
    (id: string, what: string, text?: string) => (tell ? tell(id, what, text) : order("quest", { id, what, text })),
    [tell],
  )

  const historyBtn =
    !guest && !room && project && onHistory ? (
      <Button kind="quiet" size="sm" className="board-history" onClick={onHistory}>
        History
      </Button>
    ) : null

  const cardNode = (q: Quest, compact?: boolean) => {
    const p = projectById.get(q.project)
    const tMap = titleByProject.get(q.project)
    const titleOf = (n: number) => tMap?.get(n)
    const usualMap = usualByProject.get(q.project)
    if (renderCard) return renderCard(q, { project: p, usualMap, titleOf })
    return (
      <QuestCardView
        key={q.id}
        q={q}
        tasks={tasksByQuest.get(q.id) ?? []}
        hero={q.hero ? leaderById.get(q.hero) : undefined}
        project={p}
        allQuests={allQuests ?? quests}
        servers={servers}
        etaModel={etaModelByProject.get(q.project)}
        usualMap={usualMap}
        titleOf={titleOf}
        owner={owner}
        locked={!!p?.archived}
        full
        compact={compact}
        chosen={q.id === chosen}
        selected={q.id === selectedId}
        changed={!!changedIds[q.id]}
        room={room}
        tell={(what, text) => handleTell(q.id, what, text)}
        now={overrideNow}
        onSelect={item => setSelectedId(item.id)}
      />
    )
  }

  // Empty board state (still shows developer telemetry & History for owner)
  if (!quests.length && !notes.length && !openSuggestions.length) {
    return (
      <div className="gb-root board-quests">
        {owner && telemetry && (
          <div className="gb-telemetry" aria-label="Board telemetry">
            <div className="gb-telem-items">
              {telemetry.items.map(it => (
                <Tip key={it.key} text={it.tip} title={it.label} tone={it.tone}>
                  <button type="button" className="gb-telem-item" data-tone={it.tone ?? "calm"}>
                    <span className="gb-telem-k">{it.label}</span>
                    <span className="gb-telem-v">{it.value}</span>
                  </button>
                </Tip>
              ))}
            </div>
            {historyBtn && <div className="gb-telem-tools">{historyBtn}</div>}
          </div>
        )}
        <Empty
          title="The board is empty"
          text="Tell the God what you want. Each wish becomes a quest here."
          tone="calm"
        />
      </div>
    )
  }

  const youTitle = guest ? "Waits for the owner" : "Needs you"
  const youTotal = allGrouped.buckets.you.length + openSuggestions.length
  const totalMatches = filtered.you.length + filtered.run.length + filtered.wait.length + filtered.done.length
  const hasMainCol = filtered.you.length > 0 || openSuggestions.length > 0 || notes.length > 0 || filtered.run.length > 0
  const hasSideCol = waitGroups.length > 0 || todayWins.length > 0 || olderDone.length > 0
  const splitDesktop = hasMainCol && hasSideCol
  const hudTone: Tone =
    owner && youTotal > 0
      ? "you"
      : telemetry && telemetry.issues.total > 0
        ? "bad"
        : allGrouped.buckets.run.length > 0
          ? "run"
          : "calm"

  const toggleFilter = (next: StateFilter) => {
    feel("switch")
    setStateFilter(cur => (cur === next ? "all" : next))
  }

  return (
    <div className="gb-root board-quests" data-guest={guest || undefined}>
      {/* 1. Quiet Developer Telemetry Line (owner only, tabular figures with tap/hover tooltips) */}
      {owner && telemetry && (
        <div className="gb-telemetry" role="region" aria-label="Developer telemetry">
          <div className="gb-telem-items">
            {telemetry.items.map(it => (
              <Tip key={it.key} text={it.tip} title={it.label} tone={it.tone}>
                <button
                  type="button"
                  className="gb-telem-item"
                  data-telem={it.key}
                  data-tone={it.tone ?? "calm"}
                >
                  <span className="gb-telem-k">{it.label}</span>
                  <span className="gb-telem-v">{it.value}</span>
                </button>
              </Tip>
            ))}
          </div>
          {historyBtn && <div className="gb-telem-tools">{historyBtn}</div>}
        </div>
      )}

      {/* 2. 5-Second Command Glance HUD + State Counters + Search & Leader Filter */}
      <Plate as="section" tone={hudTone} cut="md" pad="sm" className="gb-hud-bar" aria-label="Board summary">
        <div className="gb-hud-top">
          <div className="gb-hud-copy">
            <p className="gb-hud-line">{summaryLine}</p>
            <div className="gb-hud-sub">
              {owner && telemetry?.nextLive && (
                <Tip
                  text={`Closest to live: Quest #${telemetry.nextLive.quest.n} (${telemetry.nextLive.quest.title}). ${telemetry.nextLive.eta.why ?? ""}`}
                  title="Next live ETA"
                >
                  <span className="gb-next-live">
                    <Glyph name="clock" size={13} />
                    <span>Next live in {formatEta(telemetry.nextLive.eta)}</span>
                  </span>
                </Tip>
              )}
              {owner && telemetry && telemetry.issues.total > 0 && (
                <button
                  type="button"
                  className="gb-alert-btn"
                  onClick={() => {
                    feel("switch")
                    setStateFilter("you")
                  }}
                >
                  <Glyph name="repair" size={13} />
                  <span>{telemetry.issues.summary}</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 4 forged quick-glance counters that also act as 1-tap state filters */}
        <div className="gb-counters" role="group" aria-label="Filter by state">
          <button
            type="button"
            className="gb-counter"
            data-tone={youTotal > 0 ? "you" : "calm"}
            aria-pressed={stateFilter === "you"}
            onClick={() => toggleFilter("you")}
          >
            <span className="gb-counter-n"><CountUp value={youTotal} /></span>
            <span className="gb-counter-l">{guest ? "For owner" : "Needs you"}</span>
          </button>
          <button
            type="button"
            className="gb-counter"
            data-tone={allGrouped.buckets.run.length > 0 ? "run" : "calm"}
            aria-pressed={stateFilter === "run"}
            onClick={() => toggleFilter("run")}
          >
            <span className="gb-counter-n"><CountUp value={allGrouped.buckets.run.length} /></span>
            <span className="gb-counter-l">Running</span>
          </button>
          <button
            type="button"
            className="gb-counter"
            data-tone={allGrouped.buckets.wait.length > 0 ? "wait" : "calm"}
            aria-pressed={stateFilter === "wait"}
            onClick={() => toggleFilter("wait")}
          >
            <span className="gb-counter-n"><CountUp value={allGrouped.buckets.wait.length} /></span>
            <span className="gb-counter-l">Waiting</span>
          </button>
          <button
            type="button"
            className="gb-counter"
            data-tone={allTodayWins.length > 0 ? "done" : "calm"}
            aria-pressed={stateFilter === "done"}
            onClick={() => toggleFilter("done")}
          >
            <span className="gb-counter-n"><CountUp value={allGrouped.buckets.done.length} /></span>
            <span className="gb-counter-l">Done</span>
          </button>
        </div>

        {/* Filter bar: 16px search + Leader select (owner only) + keyboard hint */}
        {quests.length > 0 && (
          <div className="gb-filters">
            <div className="gb-search-wrap">
              <span className="gb-search-icon"><SearchGlyph /></span>
              <input
                ref={searchInputRef}
                type="search"
                className="gb-search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Escape") {
                    if (query) setQuery("")
                    else e.currentTarget.blur()
                  }
                }}
                placeholder="Filter quests…"
                aria-label="Filter quests"
                autoCapitalize="none"
                spellCheck={false}
              />
              {query && (
                <button
                  type="button"
                  className="gb-search-clear"
                  aria-label="Clear filter"
                  onClick={() => {
                    setQuery("")
                    searchInputRef.current?.focus()
                  }}
                >
                  <Glyph name="close" size={14} />
                </button>
              )}
            </div>

            {owner && leaderOptions.length > 0 && (
              <select
                className="gb-select"
                aria-label="Filter by Leader"
                value={leaderFilter}
                onChange={e => {
                  feel("switch")
                  setLeaderFilter(e.target.value)
                }}
              >
                <option value="all">All Leaders</option>
                {leaderOptions.map(l => (
                  <option key={l.id} value={l.id}>
                    {l.name} ({l.count})
                  </option>
                ))}
              </select>
            )}

            {isFiltered && (
              <Button
                kind="quiet"
                size="sm"
                onClick={() => {
                  setQuery("")
                  setStateFilter("all")
                  setLeaderFilter("all")
                }}
              >
                Reset
              </Button>
            )}

            <span className="gb-filter-hint" aria-hidden="true">
              <kbd className="gk-kbd">j</kbd>/<kbd className="gk-kbd">k</kbd> move · <kbd className="gk-kbd">Enter</kbd> open · <kbd className="gk-kbd">?</kbd> keys
            </span>
          </div>
        )}
      </Plate>

      {/* Filtered empty state */}
      {isFiltered && totalMatches === 0 && !openSuggestions.length ? (
        <Empty
          title="No quests match this filter"
          text="Try clearing the search text or switching back to all states."
          action={
            <Button
              kind="quiet"
              size="sm"
              onClick={() => {
                setQuery("")
                setStateFilter("all")
                setLeaderFilter("all")
              }}
            >
              Show all quests
            </Button>
          }
        />
      ) : (
        <div className="gb-deck" data-split={splitDesktop || undefined}>
          {/* PRIMARY COMMAND COLUMN: Needs you (+ suggestions), Open notes, Running */}
          {hasMainCol && (
            <div className="gb-col-main">
              {(filtered.you.length > 0 || (openSuggestions.length > 0 && (stateFilter === "all" || stateFilter === "you"))) && (
                <section className="gb-section" aria-label={youTitle}>
                  <div className="gb-section-head">
                    <h2
                      className="gb-section-title group-head"
                      data-group="you"
                      data-needs={!guest || undefined}
                    >
                      <span>{youTitle}</span>
                      <span className="gk-tab-count" data-tone="you">
                        {filtered.you.length + (stateFilter === "all" || stateFilter === "you" ? openSuggestions.length : 0)}
                      </span>
                    </h2>
                  </div>
                  <div className="gb-cards" data-cols={filtered.you.length + openSuggestions.length >= 2 ? "2" : undefined}>
                    {filtered.you.map(q => cardNode(q))}
                    {(stateFilter === "all" || stateFilter === "you")
                      && openSuggestions.map(m => (
                        <SuggestionCardView
                          key={m.id}
                          m={m}
                          project={projectById.get(m.project)}
                          connected={connected}
                          onAct={onSuggest}
                        />
                      ))}
                  </div>
                </section>
              )}

              {notes.length > 0 && stateFilter === "all" && !qNorm && (
                <OpenNotesSection
                  notes={notes}
                  inRoom={inRoom}
                  projects={projects ?? (project ? [project] : undefined)}
                  rooms={rooms ?? (room ? [room] : undefined)}
                  users={users}
                  me={me}
                  now={overrideNow}
                />
              )}

              {filtered.run.length > 0 && (
                <section className="gb-section" aria-label="Running">
                  <div className="gb-section-head">
                    <h2 className="gb-section-title group-head" data-group="run">
                      <span>Running</span>
                      <span className="gk-tab-count" data-tone="run">{filtered.run.length}</span>
                    </h2>
                    {owner && telemetry?.nextLive && (
                      <span className="gb-section-meta">Next live {formatEta(telemetry.nextLive.eta)}</span>
                    )}
                  </div>
                  <div className="gb-cards" data-cols={filtered.run.length >= 2 ? "2" : undefined}>
                    {filtered.run.map(q => cardNode(q))}
                  </div>
                </section>
              )}
            </div>
          )}

          {/* SECONDARY TACTICAL RAIL: Today's Wins (short row), Waiting & Chains, Folded Older Done */}
          {hasSideCol && (
            <div className="gb-col-side">
              {todayWins.length > 0 && (
                <section className="gb-section" aria-label="Live today">
                  <div className="gb-section-head">
                    <h2 className="gb-section-title" data-group="done">
                      <Glyph name="check" size={13} />
                      <span>Live today</span>
                      <span className="gk-tab-count" data-tone="done">{todayWins.length}</span>
                    </h2>
                  </div>
                  <div className="gb-wins-row">
                    {todayWins.map(q => {
                      const href = `#${questPath(q, room)}`
                      const dur = q.ended && q.at ? formatMs(Math.max(0, q.ended - q.at)) : undefined
                      const isSel = q.id === selectedId || q.id === chosen
                      const inner = (
                        <>
                          <div className="gb-win-top">
                            <span>#{q.n} · Live</span>
                            {owner && dur && <span>{dur}</span>}
                          </div>
                          <span className="gb-win-title">{q.title}</span>
                        </>
                      )
                      return owner ? (
                        <a
                          key={q.id}
                          href={href}
                          className="gb-win-item"
                          data-quest={q.id}
                          data-state={q.state}
                          data-group="done"
                          data-selected={isSel || undefined}
                          onClick={() => setSelectedId(q.id)}
                        >
                          {inner}
                        </a>
                      ) : (
                        <div
                          key={q.id}
                          className="gb-win-item"
                          data-quest={q.id}
                          data-state={q.state}
                          data-group="done"
                        >
                          {inner}
                        </div>
                      )
                    })}
                  </div>
                </section>
              )}

              {waitGroups.length > 0 && (
                <section className="gb-section" aria-label="Waiting">
                  <div className="gb-section-head">
                    <h2 className="gb-section-title group-head" data-group="wait">
                      <span>Waiting</span>
                      <span className="gk-tab-count">{filtered.wait.length}</span>
                    </h2>
                  </div>
                  <div className="gb-cards">
                    {waitGroups.map(item =>
                      item.kind === "chain" ? (
                        <ChainPlate
                          key={item.key}
                          chain={item}
                          owner={owner}
                          locked={!!project?.archived}
                          room={room}
                          chosen={chosen}
                          selectedId={selectedId}
                          forceExpand={!!qNorm}
                          tell={handleTell}
                          onSelect={q => setSelectedId(q.id)}
                        />
                      ) : (
                        cardNode(item.quest, true)
                      ),
                    )}
                  </div>
                </section>
              )}

              {olderDone.length > 0 && (
                <section className="gb-section" aria-label="Done">
                  <button
                    type="button"
                    className="gb-done-toggle group-head done-toggle"
                    data-group="done"
                    aria-expanded={effectiveDoneOpen}
                    onClick={e => {
                      const next = !effectiveDoneOpen
                      feel(next ? "open" : "close", { el: e.currentTarget })
                      setDoneOpen(next)
                    }}
                  >
                    <span className="gb-done-left">
                      <Glyph name="check" size={14} />
                      <span>{todayWins.length > 0 ? "Older done" : "Done"}</span>
                      <span className="gk-tab-count done-count">{olderDone.length}</span>
                    </span>
                    <Glyph name="down" size={14} className="gb-done-chev" />
                  </button>
                  {effectiveDoneOpen && (
                    <div className="gb-cards">
                      {visibleOlderDone.map(q => cardNode(q))}
                      {hiddenOlderDone > 0 && (
                        <Button
                          kind="quiet"
                          size="sm"
                          className="show-older"
                          onClick={() => setAllDone(true)}
                        >
                          Show {hiddenOlderDone} older
                        </Button>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
})

// ==========================================================================
// 9. BOARD SHELL (Drop-in replacement for src/web/board.tsx's Board)
// ==========================================================================

export function Board({
  project,
  room,
  view,
  quest,
}: {
  project?: Project
  room?: Room
  view: string
  quest: string
}) {
  const live = useLive()
  const allTasks = useAllTasks()
  const guest = live.me?.role === "guest"
  const archived = !!(room ? room.archived : project?.archived)
  const tab = guest || room ? "board" : view === "leaders" || view === "tavern" ? view : "board"
  const base = room ? `r/${room.id}` : `w/${project!.id}`
  const roomId = room?.id
  const projectId = project?.id

  // Keep Leaders & Tavern tabs 100% functional until their game pages are plugged in.
  if (tab === "leaders" || tab === "tavern") {
    return <LegacyBoard project={project} room={room} view={view} quest={quest} />
  }

  const notes = useMemo(
    () =>
      live.message
        .filter(m => m.from === "you" && m.note === "open" && (roomId ? m.room === roomId : m.project === projectId))
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
    [live.message, roomId, projectId],
  )

  const suggestions = useMemo(
    () =>
      guest || roomId
        ? []
        : live.message
            .filter(m => m.project === projectId && !m.room && m.suggest?.state === "open")
            .sort((a, b) => b.at - a.at),
    [live.message, guest, roomId, projectId],
  )

  const boardQuests = useMemo(
    () => live.quest.filter(q => (roomId ? q.room === roomId : q.project === projectId)),
    [live.quest, roomId, projectId],
  )

  const boardLeaders = useMemo(
    () => (projectId ? live.leader.filter(l => l.project === projectId) : live.leader),
    [live.leader, projectId],
  )

  return (
    <div className="gb-shell">
      <header className="gb-topbar bar-top">
        <Button
          kind="quiet"
          size="sm"
          className="back"
          aria-label={room ? "Back to the room" : "Back to the God"}
          icon={<Glyph name="back" size={16} />}
          onClick={() => go(base)}
        >
          {room ? "Room" : "God"}
        </Button>
        {!room && !guest && project && (
          <span className="board-brand" role="img" aria-label={project.name} title={project.name}>
            <Tile kind="workspace" id={project.id} size={24} />
          </span>
        )}
        {room || guest ? (
          <h2 className="gb-topbar-title">Quests</h2>
        ) : (
          <div className="gb-topbar-tabs">
            <Tabs
              items={BOARD_TABS}
              value={tab}
              onChange={id => go(`${base}/${id}`)}
              label="Board sections"
            />
          </div>
        )}
      </header>

      <div className="gb-panel panel">
        {archived && (
          <Plate tone="wait" cut="sm" pad="sm" className="gb-archived archived-bar" role="status" style={{ marginBottom: 10 }}>
            <p>
              {room
                ? "This room is archived. Nobody can write here. Quests that were under way go on."
                : "This workspace is archived. Nothing runs."}
            </p>
            {!guest && (
              <Button
                kind="main"
                size="sm"
                onClick={() => order(room ? "room" : "project", { id: room ? room.id : project!.id, archived: false })}
              >
                Bring it back
              </Button>
            )}
          </Plate>
        )}

        <QuestsView
          quests={boardQuests}
          allQuests={live.quest}
          tasks={allTasks}
          leaders={boardLeaders}
          projects={live.project}
          servers={live.server}
          notes={notes}
          suggestions={suggestions}
          users={live.user}
          rooms={live.room}
          me={live.me}
          inRoom={!!room}
          chosen={quest}
          guest={guest}
          room={room}
          project={project}
          connected={live.state === "open"}
          onHistory={project ? () => go(`w/${project.id}/history`) : undefined}
          onOpenQuest={q => go(questPath(q, room))}
        />
      </div>

      <TipAnnouncer />
      <KeysHelp />
    </div>
  )
}
