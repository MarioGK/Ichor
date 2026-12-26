/**
 * Forged Quest Board & Command View for a God (Round 2).
 * Drop-in replacement for src/web/board.tsx (quests part), src/web/quest.tsx (card),
 * src/web/suggestion.tsx, and open notes, built on src/web/game/kit.tsx, glance.ts,
 * sigil/being.ts (Leader beings at work), and sigil/quest.ts (compositional quest sigils).
 *
 * Design laws:
 * - Phone (390x844) & desktop (1440x900) without scrolling: one plain summary line,
 *   compact Needs You rows with the one gold button, then Running rows (Leader being +
 *   quest sigil + who works with it + filling crimson line), then Waiting chains,
 *   then Live today (lit red). Clicking any row unfolds it in place.
 * - Quiet unframed developer line in plain words ("5 agents on 3 servers", "usually 35 min")
 *   with tooltips; counts live in the compact filter tabs.
 * - Gold strictly for what the owner must do; arterial red for running & live; green only for proof.
 * - Real-event feedback: small sound & bar fill when a part finishes; one big lit-red moment
 *   when a quest moves into Live today.
 */
import boardCss from "./board.css" with { type: "text" }
import { sends } from "../device.ts"
import { can, isOwner } from "../../rights.ts"
import heroesCss from "./heroes.css" with { type: "text" }
import trophiesCss from "./trophies.css" with { type: "text" }
import { Leaders } from "./heroes.tsx"
import { TrophyHall } from "./trophies.tsx"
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
import { pickFirst } from "../../first.ts"
import { overAt } from "../../clock.ts"
import { sortsThroughGod } from "../../additions.ts"
import { noticeOf } from "../../notice.ts"
import type { ModelNames } from "../../model-words.ts"
import { hide } from "../../secret.ts"
import {
  badge,
  canBeFirst,
  eta,
  needsYou,
  say,
  shownQuestions,
  steps,
  usual,
  type QuestEta,
  type QuestStep,
  type Status,
  type StatusGroup,
  type Usual,
} from "../../status.ts"
import type {
  Leader,
  Message,
  Project,
  Quest,
  Routine,
  Settings,
  Server,
  Suggest,
  Task,
  Tier,
  Todo,
  User,
} from "../../types.ts"
import { dueCount } from "../../todowords.ts"
import { TodoTab, wakeTodoTitle } from "../todo.tsx"
import type { Need } from "../../needs.ts"
import { counts, liveCounts, needsLabel, type AgentEntry, type Counts } from "../counts.ts"
import { feel, vibrateMoment } from "../effects/feel.ts"
import { reducedMotion } from "../effects/prefs.ts"
import { playMomentSound } from "../effects/sound.ts"
import { order, useAllTasks, useLeader, useLive, useOwner, useProjectArchived, useRole, useTasks, type State } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { EtaLine } from "../now.tsx"
import { LimitModels, useLimitNames } from "../model-places.tsx"
import { changesHref } from "../places.ts"
import { Dictation, notifySent, useQuestVoice } from "../dictation.tsx"
import { useKeptText } from "../kept-text.ts"
import { canOrderSmall, shortModel } from "../promises.tsx"
import { questAdditions, type QuestAddition } from "../quest.tsx"
import { questPath } from "../ui.tsx"
import { busy, clock, go, Icon, isShortCheck, over, safeLink, span, Tile, WorkspaceLogo } from "../ui.tsx"
import { roleNames } from "../way.tsx"
import { etaModel, questGlance, type EtaModel, passedFirstTry } from "./glance.ts"
import { GoLiveCard } from "./golive.tsx"
import { useGlide } from "./glide.ts"
import { QuestionCard } from "./question.tsx"
import {
  Button,
  CountUp,
  Empty,
  FirstMark,
  formatMs,
  formatSince,
  Glyph,
  KeysHelp,
  Meter,
  SigilFrame,
  Tabs,
  Tag,
  Tip,
  TipAnnouncer,
  useClock,
  useKeys,
  type Doing,
  type Eta,
  type Move,
  type ProgressParts,
  type QuestGlance,
  type Tone,
  formatEta,
  useSlowClock,
} from "./kit.tsx"
import type { BeingState } from "./sigil/being.ts"
import type { QuestState as ArtQuestState } from "./sigil/quest.ts"

export { questPath }

const DONE_PAGE = 6
const CHAIN_PREVIEW = 3
export const BOARD_TABS = [
  { id: "board", label: "Quests" },
  { id: "todo", label: "To-do" },
  { id: "leaders", label: "Heroes" },
  { id: "trophies", label: "Trophies" },
] as const

export type StateFilter = "all" | StatusGroup

// ==========================================================================
// 1. ART ADAPTERS (delegated to kit.tsx SigilFrame)
// ==========================================================================

/** Translates user-facing "Judge" wording to "Angel" while keeping data/code names intact. */
export function angelWords(s: string): string {
  if (!/judg/i.test(s)) return s
  return s
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudging\b/g, "with the Angel")
    .replace(/\bA Judge\b/g, "An Angel")
    .replace(/\ba Judge\b/g, "an Angel")
    .replace(/\bJudge\b/g, "Angel")
    .replace(/\bjudge\b/g, "Angel")
}

function artStateForQuest(q: Quest): ArtQuestState {
  if (q.state === "delivered") return "live"
  if (q.state === "judging" || q.state === "push?") return "judge"
  if (q.state === "working" || q.state === "planning" || q.state === "pushing" || q.state === "going") return "building"
  return "planned"
}

function beingStateForQuest(q: Quest): BeingState {
  if (q.state === "delivered") return "won"
  if (q.state === "judging" || q.state === "stuck") return "fighting"
  if (busy(q)) return "working"
  return "resting"
}

const QuestArt = memo(function QuestArt({
  q,
  size = 36,
}: {
  q: Quest
  size?: number
}) {
  const artState = artStateForQuest(q)
  const tone: Tone =
    artState === "live"
      ? "done"
      : q.state === "asking" || q.state === "push?" || q.state === "stuck"
        ? "you"
        : artState === "building" || artState === "judge"
          ? "run"
          : "wait"
  return (
    <SigilFrame
      kind="quest"
      quest={{ id: q.id, n: q.n, title: q.title, sigil: q.plan?.sigil, state: artState, tone }}
      tone={tone}
      size={size}
      className="gb-art-svg"
    />
  )
})

const BeingArt = memo(function BeingArt({
  hero,
  state,
  size = 24,
  className,
}: {
  hero?: Leader
  state: BeingState
  size?: number
  className?: string
}) {
  const being = hero?.avatar || 1
  const lv = Math.max(1, Math.min(5, hero?.level ?? 1))
  const tone: Tone = state === "won" ? "done" : state === "working" || state === "fighting" ? "run" : "calm"
  return (
    <span data-being={hero?.name ?? String(being)} data-being-state={state} className={className} style={{ display: "inline-flex", lineHeight: 0 }}>
      <SigilFrame
        kind="leader"
        being={being}
        beingState={state}
        level={lv}
        tone={tone}
        size={size}
        active={state === "working" || state === "fighting"}
      />
    </span>
  )
})

// ==========================================================================
// 2. PURE GLANCE, ETA ("about X min"), CHAINS, DONE-SPLIT & TELEMETRY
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

export const formatAboutEta = formatEta

function projectServersFor(project: Project | undefined, servers: readonly Server[]): Server[] {
  const enabled = servers.filter(s => s.on)
  if (!project || project.rule === "any") return enabled
  const set = new Set(project.servers ?? [])
  if (project.rule === "only") return enabled.filter(s => set.has(s.id))
  return enabled.filter(s => !set.has(s.id))
}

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
  if (owner && status.needs) return "you"
  if (q.state === "stuck") return !owner ? "bad" : status.group === "run" ? "run" : status.group === "wait" ? "wait" : "bad"
  if (q.state === "delivered") return "run" // Live is lit red, not green
  if (q.state === "stopped") return "calm"
  if (status.group === "run") return "run"
  if (status.group === "wait") return "wait"
  return status.group === "you" ? "you" : "calm"
}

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
    modelNames?: ModelNames
    usualMap?: Usual
    titleOf?: (n: number) => string | undefined
    owner: boolean
    locked?: boolean
    now: number
  },
): { glance: QuestGlance; status: Status; qSteps: QuestStep[]; parts: ProgressParts } {
  const rawStatus = say(q, [...qTasks], {
    modelNames: opts.modelNames,
    guest: !opts.owner,
    ask: opts.project ? opts.project.push === "ask" : undefined,
    live: !!opts.project?.live,
    archived: !!opts.locked,
    title: opts.titleOf,
    now: opts.now,
  })
  const status: Status = {
    ...rawStatus,
    now: angelWords(rawStatus.now),
    next: angelWords(rawStatus.next),
    you: angelWords(rawStatus.you),
  }
  const qSteps = steps(q, [...qTasks], opts.now).map(s =>
    s.step === "judge" ? { ...s, label: "Angel" } : s,
  )
  const { parts } = questProgress(q, qTasks, qSteps)
  const rawGlance = questGlance(q, {
    modelNames: opts.modelNames,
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
    ? rawGlance.eta
    : undefined
  const glance: QuestGlance = {
    ...rawGlance,
    gets: angelWords(rawGlance.gets),
    state: angelWords(rawGlance.state),
    now: rawGlance.now.map(w => ({ ...w, who: angelWords(w.who), does: angelWords(w.does) })),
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

function resolveActiveFirst(allQuests?: readonly Quest[], archived?: ReadonlySet<string>): Quest | undefined {
  return allQuests?.length ? pickFirst(allQuests, archived ? { archived } : undefined) : undefined
}

function isFirstActive(q: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): boolean {
  if (!owner || !q.first || over(q)) return false
  if (allQuests?.length && allQuests.some(x => x.id === q.id)) return activeFirst?.id === q.id
  return true
}

function isMovedUpActive(q: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): boolean {
  if (!owner || q.firstFor === undefined || q.first || over(q)) return false
  if (activeFirst && allQuests?.some(x => x.id === q.id)) {
    return activeFirst.project === q.project && activeFirst.n === q.firstFor
  }
  return true
}

function waitingPriority(q: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): number {
  if (isFirstActive(q, owner, activeFirst, allQuests)) return 0
  if (isMovedUpActive(q, owner, activeFirst, allQuests)) return 1
  return 2
}

function compareWaiting(a: Quest, b: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): number {
  const pa = waitingPriority(a, owner, activeFirst, allQuests)
  const pb = waitingPriority(b, owner, activeFirst, allQuests)
  if (pa !== pb) return pa - pb
  if (pa === 1) return (a.n ?? 0) - (b.n ?? 0)
  return (b.n ?? 0) - (a.n ?? 0)
}

export function buildChainGroups(
  waitingQuests: readonly Quest[],
  allQuests: readonly Quest[],
  opts?: { owner?: boolean; archived?: ReadonlySet<string> },
): WaitChainGroup[] {
  const owner = opts?.owner ?? true
  const activeFirst = owner ? resolveActiveFirst(allQuests, opts?.archived) : undefined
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

  type RankedGroup = { group: WaitChainGroup; rank: number; movedN: number; size: number; keyN: number }
  const ranked: RankedGroup[] = []

  for (const [blockerN, bucket] of chains.entries()) {
    if (bucket.quests.length >= 2) {
      const ordered = [...bucket.quests].sort((a, b) => compareWaiting(a, b, owner, activeFirst, allQuests))
      const hasFirst = ordered.some(q => isFirstActive(q, owner, activeFirst, allQuests))
      const movedNums = ordered
        .filter(q => isMovedUpActive(q, owner, activeFirst, allQuests))
        .map(q => q.n ?? Number.MAX_SAFE_INTEGER)
      const rank = hasFirst ? 0 : movedNums.length > 0 ? 1 : 2
      ranked.push({
        group: {
          kind: "chain",
          key: `chain:${blockerN}`,
          blockerN,
          blockerQuest: byN.get(blockerN),
          extraBlockers: [...bucket.extras].sort((a, b) => a - b),
          quests: ordered,
        },
        rank,
        movedN: movedNums.length ? Math.min(...movedNums) : Number.MAX_SAFE_INTEGER,
        size: ordered.length,
        keyN: blockerN,
      })
    } else {
      singles.push(bucket.quests[0]!)
    }
  }

  for (const q of singles) {
    const prio = waitingPriority(q, owner, activeFirst, allQuests)
    const rank = prio === 0 ? 0 : prio === 1 ? 1 : 3
    ranked.push({
      group: { kind: "single", key: `wait:${q.id}`, quest: q },
      rank,
      movedN: q.n ?? Number.MAX_SAFE_INTEGER,
      size: 1,
      keyN: q.n ?? 0,
    })
  }

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank
    if (a.rank === 1) return a.movedN - b.movedN
    if (a.rank === 2) return b.size - a.size || a.keyN - b.keyN
    return b.keyN - a.keyN
  })

  return ranked.map(r => r.group)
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
  text: string
  title: string
  tip: string
  tone?: Tone
}

export type BoardTelemetry = {
  items: TelemetryItem[]
  activeAgents: number
  todayLiveCount: number
  firstTryPct?: number
  medianMs?: number
  nextLive?: { short: string; middle: number; quest: Quest }
  issues: {
    stuck: number
    failedNotes: number
    offlineServers: number
    modelLimits: number
    total: number
    summary: string
  }
}


/** Computes plain-word developer telemetry ("5 agents on 3 servers", "usually 35 min") + calibrated next-live ETA. */
export function computeBoardTelemetry({
  quests,
  tasksByQuest,
  servers,
  project,
  notes,
  usualMap,
  model,
  agents,
  runningQuests,
  routines,
  now,
}: {
  quests: readonly Quest[]
  tasksByQuest: ReadonlyMap<string, Task[]>
  servers: readonly Server[]
  project?: Project
  notes: readonly Message[]
  usualMap?: Usual
  model?: EtaModel
  agents?: readonly AgentEntry[]
  runningQuests?: readonly Quest[]
  routines?: readonly Routine[]
  now: number
}): BoardTelemetry {
  // 1. Active agents by server & model (taken from src/web/counts.ts)
  const fallbackCounts = agents && runningQuests
    ? undefined
    : counts({
        projects: project ? [project] : [],
        quests,
        tasks: [...tasksByQuest.values()].flat(),
        routines,
        now,
      })
  const fallbackScope = fallbackCounts ? (project ? fallbackCounts.forProject(project.id) : fallbackCounts.all) : undefined
  const activeAgentList = agents ?? fallbackScope!.agents
  const runningList = runningQuests ?? fallbackScope!.runningQuests
  const byServer = new Map<string, { count: number; models: Map<string, number> }>()
  for (const a of activeAgentList) {
    const srv = a.server || "local"
    let entry = byServer.get(srv)
    if (!entry) byServer.set(srv, entry = { count: 0, models: new Map() })
    entry.count++
    const m = a.model || "default"
    entry.models.set(m, (entry.models.get(m) ?? 0) + 1)
  }
  const activeAgents = activeAgentList.length

  const serverPairs = [...byServer.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
  const agentsText = activeAgents === 0
    ? "0 agents"
    : serverPairs.length === 1
      ? `${activeAgents} ${activeAgents === 1 ? "agent" : "agents"} on ${serverPairs[0]![0]}`
      : `${activeAgents} agents on ${serverPairs.length} servers`
  const agentsTip = activeAgents === 0
    ? "No agents working on this board right now."
    : serverPairs
        .map(([s, d]) => `${s} (${d.count}): ${[...d.models.entries()].map(([m, c]) => `${m} ×${c}`).join(", ")}`)
        .join(" · ")

  // 2. Server load
  const relevantServers = projectServersFor(project, servers)
  const onlineServers = relevantServers.filter(s => (s.load ? s.load.online : true))
  const offlineServers = relevantServers.filter(s => s.load && !s.load.online)
  const loadedServers = onlineServers.filter(s => s.load && s.load.cores > 0)
  let loadPct: number | undefined
  if (loadedServers.length) {
    const sumLoad = loadedServers.reduce((acc, s) => acc + (s.load!.load1 ?? 0), 0)
    const sumCores = loadedServers.reduce((acc, s) => acc + Math.max(1, s.load!.cores), 0)
    loadPct = Math.round((sumLoad / sumCores) * 100)
  }
  const loadText = !relevantServers.length
    ? "no servers"
    : offlineServers.length > 0
      ? `${offlineServers.length} offline`
      : loadPct !== undefined
        ? `load ${loadPct}%`
        : `${onlineServers.length} servers up`
  const loadTip = !relevantServers.length
    ? "No servers reported."
    : relevantServers
        .map(s => {
          if (!s.load) return `${s.id}: enabled`
          if (!s.load.online) return `${s.id}: offline${s.load.error ? ` (${s.load.error})` : ""}`
          const pct = Math.round((s.load.load1 / Math.max(1, s.load.cores)) * 100)
          const srvAgents = byServer.get(s.id)?.count ?? 0
          return `${s.id}: ${pct}% (${s.load.load1.toFixed(1)} of ${s.load.cores} cores, ${s.load.freeGb}/${s.load.totalGb} GB free${srvAgents > 0 ? `, ${srvAgents} ${srvAgents === 1 ? "agent" : "agents"}` : ""})`
        })
        .join(" · ")
  const loadTone: Tone = offlineServers.length > 0 || (loadPct !== undefined && loadPct >= 85) ? "bad" : "calm"

  // 3. Live today
  const delivered = quests.filter(q => q.state === "delivered")
  const todayDelivered = delivered.filter(q => isSameDay(q.ended ?? q.at, now))
  const todayText = `${todayDelivered.length} live today`
  const todayTip = todayDelivered.length
    ? `Went live today: ${todayDelivered.slice(0, 6).map(q => `#${q.n} ${q.title}`).join(", ")}${todayDelivered.length > 6 ? ` (+${todayDelivered.length - 6} more)` : ""}`
    : "No quests have gone live today yet."

  // 4. First try pass rate
  const firstTryCount = delivered.filter(passedFirstTry).length
  const firstTryPct = delivered.length > 0 ? Math.round((firstTryCount / delivered.length) * 100) : undefined
  const firstTryText = firstTryPct !== undefined ? `${firstTryPct}% first try` : "no trials yet"
  const firstTryTip = delivered.length > 0
    ? `${firstTryCount} of ${delivered.length} delivered quests passed the Angel on the first try.`
    : "No delivered quests yet."

  // 5. Usual (median) duration
  const durations = delivered
    .map(q => (q.ended !== undefined && q.at ? Math.max(0, q.ended - q.at) : undefined))
    .filter((d): d is number => d !== undefined && d > 0)
  const medianMs = median(durations)
  const medianMin = medianMs !== undefined ? Math.max(1, Math.round(medianMs / 60_000)) : undefined
  const medianText = medianMin !== undefined
    ? `usually ${medianMin < 60 ? `${medianMin} min` : formatMs(medianMs!)}`
    : "time unknown"
  const medianTip = medianMs !== undefined
    ? `Median time from wish to live across ${durations.length} delivered quests.`
    : "Not enough delivered quests to measure usual time."

  // 6. Soonest ETA among actively running quests (src/web/counts.ts), from status.ts eta()
  let nextLive: { short: string; middle: number; quest: Quest } | undefined
  for (const q of runningList) {
    const qTasks = tasksByQuest.get(q.id) ?? []
    const est = eta(q, qTasks, usualMap, { now, live: !!project?.live })
    if (!est?.known || !est.short) continue
    if (!nextLive || est.middle < nextLive.middle) {
      nextLive = { short: est.short, middle: est.middle, quest: q }
    }
  }

  // 7. Problems
  const stuck = quests.filter(q => q.state === "stuck").length
  const modelLimits = quests.filter(q => !over(q) && !!q.wants).length
  const failedNotes = notes.filter(m => m.state === "failed").length
  const issueParts: string[] = []
  if (stuck > 0) issueParts.push(`${stuck} stuck`)
  if (modelLimits > 0) issueParts.push(`${modelLimits} at model limit`)
  if (offlineServers.length > 0) issueParts.push(`${offlineServers.length} server offline`)
  if (failedNotes > 0) issueParts.push(`${failedNotes} note unanswered`)

  const items: TelemetryItem[] = [
    { key: "agents", text: agentsText, title: "Agents at work", tip: agentsTip, tone: activeAgents > 0 ? "run" : "calm" },
    { key: "load", text: loadText, title: "Server load", tip: loadTip, tone: loadTone },
    { key: "today", text: todayText, title: "Live today", tip: todayTip, tone: "calm" },
    { key: "first", text: firstTryText, title: "First-try passes", tip: firstTryTip, tone: "calm" },
    { key: "median", text: medianText, title: "Usual time", tip: medianTip, tone: "calm" },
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
      summary: issueParts.join(", "),
    },
  }
}

function buildSummarySentence({
  youCount,
  runCount,
  waitCount,
  todayCount,
  nextLive,
  guest,
}: {
  youCount: number
  runCount: number
  waitCount: number
  chains?: readonly WaitChainGroup[]
  todayCount: number
  nextLive?: { short: string; middle: number; quest: Quest }
  guest?: boolean
  openSuggestions?: number
  limitWaits?: number
}): string {
  const parts: string[] = []
  if (youCount > 0) {
    parts.push(guest ? `${youCount} for the owner` : needsLabel(youCount))
  }
  if (runCount > 0) parts.push(`${runCount} running`)
  if (waitCount > 0) parts.push(`${waitCount} waiting`)
  if (!guest && nextLive && runCount > 0) {
    parts.push(`next live in ${nextLive.short}`)
  } else if (parts.length < 3 && todayCount > 0) {
    parts.push(`${todayCount} live today`)
  }
  if (!parts.length) return "All quiet on this board."
  if (!guest && !youCount) parts.push("nothing for you to do")
  const joined = parts.join(", ")
  return `${joined[0]!.toUpperCase()}${joined.slice(1)}.`
}

// ==========================================================================
// 4. SUGGESTION ROW / CARD (Drop-in replacement for src/web/suggestion.tsx)
// ==========================================================================

const tierLabel = (t: Tier): string =>
  t === "god" ? "God" : t === "leader" ? "Leader" : t === "party" ? "Party" : t === "judge" ? "Angel" : "Helpers"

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
  if (s.kind === "rule") return `Rule in ${s.place}`
  if (s.kind === "skill") return `Skill "${s.name}"`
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
  compact?: boolean
  onAct?: (id: string, what: "do" | "no") => boolean
}

export function SuggestionCardView({ m, project, connected = true, compact, onAct }: SuggestionCardViewProps) {
  const s = m.suggest
  const [busyAct, setBusyAct] = useState<"do" | "no" | null>(null)
  const [open, setOpen] = useState(!compact)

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
        : s.kind === "rule"
          ? s.old
          : undefined

  const toValue =
    s.kind === "model"
      ? s.model
      : s.kind === "servers"
        ? describeServers(s.rule, s.servers)
        : s.kind === "rule"
          ? s.text || "Would be removed"
          : s.text

  const doLabel = s.kind === "skill" ? "Add the skill" : "Do it"
  const doBusyLabel = s.kind === "skill" ? "Adding…" : "Doing it…"
  const noLabel = s.kind === "rule" ? "Keep my words" : "No"
  const noBusyLabel = s.kind === "rule" ? "Keeping…" : "Declining…"

  const outcome =
    s.result || (s.state === "done" ? "Done." : "Declined. Ichor will not suggest this again.")

  const shortLine =
    s.kind === "wish"
      ? toValue
      : s.kind === "skill"
        ? s.description
        : `${fromValue} → ${toValue}`

  return (
    <article
      className="gb-row suggest-card"
      data-row={s.state === "open" ? "wait" : "done"}
      data-state={s.state}
      data-kind={s.kind}
      data-expanded={open || undefined}
      aria-label={`${suggestStateLabel(s.state)}: ${suggestTitleOf(s)}`}
    >
      <div className="gb-row-top">
        <span className="gb-art-svg" aria-hidden="true" style={{ width: 32, height: 32, color: s.state === "open" ? "var(--silver)" : "var(--dim)" }}>
          <Glyph name="bolt" size={18} />
        </span>

        <button
          type="button"
          className="gb-row-main"
          aria-expanded={open}
          onClick={() => {
            feel(open ? "close" : "open")
            setOpen(v => !v)
          }}
        >
          <span className="gb-row-head">
            <span className="gb-row-title">{suggestTitleOf(s)}</span>
          </span>
          <span className="gb-row-why">{s.why || shortLine}</span>
        </button>

        {s.state === "open" && (
          <div className="gb-row-act">
            <Button
              kind="main"
              size="sm"
              loading={busyAct === "do"}
              disabled={!connected || !!busyAct}
              onClick={() => send("do")}
            >
              {busyAct === "do" ? doBusyLabel : doLabel}
            </Button>
          </div>
        )}
      </div>

      {open && (
        <div className="gb-row-detail">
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
          ) : s.kind === "rule" ? (
            <div className="gb-suggest-diff">
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Your words now</span>
                <span className="gb-suggest-val">{s.old}</span>
              </div>
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">{s.text ? "New words" : "Change"}</span>
                <span className="gb-suggest-val gb-suggest-to">{toValue}</span>
              </div>
            </div>
          ) : s.kind === "skill" ? (
            <div className="gb-suggest-diff" data-wish="">
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Name</span>
                <span className="gb-suggest-val">{s.name}</span>
              </div>
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">What it is for</span>
                <span className="gb-suggest-val">{s.description}</span>
              </div>
              {s.from?.length > 0 && (
                <div className="gb-suggest-row">
                  <span className="gb-suggest-label">From</span>
                  <span className="gb-suggest-val">{s.from.join(", ")}</span>
                </div>
              )}
              <details className="suggest-fold">
                <summary className="fold-sum"><Icon name="down" size={14} />Read the skill</summary>
                <pre className="suggest-skill-text">{toValue}</pre>
              </details>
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
                kind="quiet"
                size="sm"
                loading={busyAct === "no"}
                disabled={!connected || !!busyAct}
                onClick={() => send("no")}
              >
                {busyAct === "no" ? noBusyLabel : noLabel}
              </Button>
              {!connected && <small className="gb-suggest-wait" role="status">Waiting for connection…</small>}
            </div>
          ) : (
            <p className="gb-suggest-result" role="status">{outcome}</p>
          )}
        </div>
      )}
    </article>
  )
}

/** Drop-in live replacement for src/web/suggestion.tsx. */
export function SuggestionCard({ m }: { m: Message }) {
  const live = useLive()
  const project = live.project.find(p => p.id === m.project)
  return <SuggestionCardView m={m} project={project} connected={live.state === "open"} />
}

// ==========================================================================
// 5. QUEST ROW & UNFOLDED DETAIL SUB-PIECES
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
      {items.slice(0, 4).map(d => {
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
      {items.length > 4 && (
        <small className="gk-num" style={{ color: "var(--dim)" }}>+{items.length - 4} more {items.length - 4 === 1 ? "agent" : "agents"}</small>
      )}
    </div>
  )
})

/** Compact live party summary on a running row: Leader + who works with it + ticking time. */
const RunningPartySummary = memo(function RunningPartySummary({
  hero,
  workers,
  statusNow,
  etaShort,
  owner,
  now: overrideNow,
}: {
  hero?: Leader
  workers: readonly Doing[]
  statusNow: string
  etaShort?: string
  owner: boolean
  now?: number
}) {
  const now = useClock(overrideNow)
  if (!owner) {
    return <span className="gb-row-why">{statusNow}</span>
  }
  const oldestSince = workers.length ? Math.min(...workers.map(w => w.since)) : undefined
  const helpers = workers.filter(w => w.kind !== "leader")
  const partyNames = [
    hero?.name,
    helpers.length === 1
      ? helpers[0]!.who
      : helpers.length > 1
        ? `${helpers.length} at work`
        : undefined,
  ].filter(Boolean)
  // Keep compact status crisp when badge already shows With the Angel / Planning / Going live
  const compactNow = statusNow
    .replace(/^(?:The Angel|An Angel|A Judge) is trying the whole quest(?: \(round \d+\))?\.?$/i, "Trial in progress")
    .replace(/^A Leader is writing the plan\.?$/i, "Writing plan")
    .replace(/^The work is added and the live site is updating\.?$/i, "Updating live site")
  const tip = workers.length
    ? workers
        .map(w => `${w.who}: ${w.does}${w.server ? ` on ${w.server}` : ""}${w.model ? ` (${shortModel(w.model)})` : ""}`)
        .join(" · ")
    : undefined

  const content = (
    <span className="gb-row-party">
      <span className="gb-row-party-who">
        <span className="gk-live-pulse" aria-hidden="true" />
        <span>{partyNames.length ? `${partyNames.join(" + ")} · ${compactNow}` : compactNow}</span>
      </span>
      {oldestSince !== undefined && <span className="gb-row-time">{formatSince(oldestSince, now)}</span>}
      {etaShort && <span className="gb-row-eta">· {etaShort}</span>}
    </span>
  )
  return tip ? <Tip text={tip} title="At work now">{content}</Tip> : content
})

function CardAge({ q, now: overrideNow }: { q: Quest; now?: number }) {
  const liveNow = useClock(over(q) && q.ended !== undefined ? q.ended : overrideNow)
  if (!q.at) return null
  const end = q.ended ?? liveNow
  return <small className="gb-age">{span(Math.max(0, end - q.at))}</small>
}

/** Readable step words (>=12.5px) — rendered ONLY inside unfolded rows or standalone full cards. */
function CardStepLine({
  qSteps,
  questEta,
  guest,
}: {
  qSteps: readonly QuestStep[]
  questEta?: QuestEta
  guest?: boolean
}) {
  return (
    <div className="gb-steps-wrap">
      <ol className="gb-steps" data-way="" data-steps={qSteps.length} aria-label="Quest steps">
        {qSteps.map((s, idx) => {
          const isCurrent = s.state === "now" || s.state === "stuck"
          const showMs = !guest && s.ms !== undefined && (s.state === "done" || isCurrent)
          return (
            <li
              key={s.step}
              className="gb-step"
              data-step={s.step}
              data-step-state={s.state}
              data-way-start={idx === 0 ? "" : undefined}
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
      {!guest && questEta && <EtaLine eta={questEta} />}
    </div>
  )
}

function AdditionLines({ additions }: { additions: readonly QuestAddition[] }) {
  if (!additions.length) return null
  return (
    <div className="quest-additions" role="status" aria-live="polite">
      {additions.map(a =>
        a.kind === "sorting" ? (
          <p key={a.id} className="quest-addition">
            Addition arrived, sorting now: <span className="quest-addition-words">{a.text}</span>
          </p>
        ) : (
          <p key={a.id} className="quest-addition">
            {a.href && a.quest ? (
              <a href={a.href}>
                Became next quest #{a.quest.n}: {a.quest.title}
              </a>
            ) : (
              <>
                Became the next quest: <span className="quest-addition-words">{a.text}</span>
              </>
            )}
          </p>
        ),
      )}
    </div>
  )
}

/** The lines of a card that waits for Go live: it has no row of orders, which shows them otherwise. */
function GoLiveAdditions({ q, pending }: { q: Quest; pending: readonly string[] }) {
  const live = useLive()
  return <AdditionLines additions={questAdditions(q, live.message, live.quest, pending)} />
}

function CardActionRow({
  q,
  tasks,
  status,
  full,
  tell,
  hidePrimary,
}: {
  q: Quest
  tasks: readonly Task[]
  status: Status
  full?: boolean
  tell: (what: string, text?: string) => boolean
  hidePrimary?: boolean
}) {
  const live = useLive()
  const [write, setWrite] = useState<"change" | "add">()
  const [draft, setDraft] = useKeptText(`quest ${q.id}`)
  const [pending, setPending] = useState<string[]>([])
  useEffect(() => { setPending([]) }, [q.id])
  const draftRef = useRef(draft)
  draftRef.current = draft
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const type = (t: string) => { draftRef.current = t; setDraft(t) }
  const mainAction = status.act?.what

  const additions = useMemo(
    () => (full ? questAdditions(q, live.message, live.quest, pending) : []),
    [full, q, live.message, live.quest, pending],
  )

  const hasModelPicker = can(q, "model") && !!q.wants && !over(q)
  const act = status.act

  const canOrders = q.state !== "delivered" && (full || canOrderSmall(q, tasks))
  const showResume = canOrders && can(q, "resume") && q.state === "paused" && mainAction !== "resume" && full
  const showAgain = canOrders && can(q, "again") && ((q.state === "stuck" && mainAction !== "again") || (full && q.state === "stopped" && !q.undo))
  const changes = canOrders && (q.state === "asking" || q.state === "push?" || q.state === "stuck")
  const adds = canOrders && full && (busy(q) || q.state === "posted" || q.state === "paused")
  const showPause = canOrders && can(q, "pause") && full && ["posted", "planning", "working", "judging"].includes(q.state)
  const showStop = canOrders && can(q, "stop") && ((full && q.state !== "stopped") || q.state === "stuck")

  const voice = useQuestVoice(q, write, setWrite, changes, !!adds)

  const showMainHere = !!act && !hidePrimary
  const hasAny = showMainHere || hasModelPicker || showResume || showAgain || changes || adds || showPause || showStop
  if (!hasAny && !write && !additions.length) return voice.offers

  const send = () => {
    const text = draftRef.current.trim()
    const what = write === "change" && q.state === "asking" ? "change" : "say"
    if (write && text && tell(what, text)) {
      if (what === "say" && sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question) setPending(p => [...p, hide(text).trim()])
      notifySent(voice.field, text)
      type("")
      setWrite(undefined)
    }
  }
  const submit = (e: FormEvent) => { e.preventDefault(); send() }

  return (
    <>
      {hasAny && <div className="gb-actions" data-needs={status.needs || undefined}>
        {showMainHere && (
          <Button
            kind={status.needs ? "you" : act.what === "first" ? "quiet" : "main"}
            data-main-button=""
            tip={status.next}
            onClick={() => tell(act.what, act.text)}
          >
            {act.label}
          </Button>
        )}
        {showResume && (
          <Button kind="quiet" size="sm" onClick={() => tell("resume")}>
            Go on
          </Button>
        )}
        {showAgain && (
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
      </div>}

      <LimitModels q={q} hasMain={!!act} />

      {write && (
        <form className="gb-inline-form" onSubmit={submit}>
          <textarea
            ref={areaRef}
            name="text"
            rows={3}
            autoFocus
            maxLength={8000}
            value={draft}
            onChange={e => type(e.target.value)}
            aria-label={write === "change" ? "What to change" : "What to add"}
            placeholder={write === "change" ? "What should be different?" : q.small ? "What else should the builder know or do?" : "What else should the Leader know or do?"}
            onKeyDown={e => {
              if (sends(e)) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
              if (e.key === "Escape") {
                e.stopPropagation()
                setWrite(undefined)
              }
            }}
          />
          <Dictation field={voice.field} target={voice.target} value={draft} onChange={type} textarea={areaRef} hideOffer />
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
      {voice.offers}

      <AdditionLines additions={additions} />
    </>
  )
}

function CardDetails({ q, tasks }: { q: Quest; tasks: readonly Task[] }) {
  const hasWhy = !!q.why?.trim()
  const hasCommit = !!q.commit
  if (!hasWhy && !hasCommit) return null
  const scope = { at: "w" as const, id: q.project }

  return (
    <details className="gb-details quest-details">
      <summary>
        <Glyph name="down" size={13} />
        <span>Details</span>
      </summary>
      <div className="gb-details-body">
        {hasWhy && <p className="gb-details-why">{q.why}</p>}
        {hasCommit && (
          <div className="gb-details-commit">
            <span>Commit </span>
            {q.may ? <code>{q.commit!.slice(0, 7)}</code> : <a className="qp-commit-link" href={changesHref(scope, q.id, "quest")}>
              <code>{q.commit!.slice(0, 7)}</code>
            </a>}
          </div>
        )}
      </div>
    </details>
  )
}

// ==========================================================================
// 6. QUEST ROW / CARD (Compact row on the board that unfolds in place;
//    full card when rendered standalone in chat or SSR)
// ==========================================================================

export type QuestCardViewProps = {
  q: Quest
  tasks: Task[]
  hero?: Leader
  project?: Project
  allQuests?: readonly Quest[]
  servers?: readonly Server[]
  etaModel?: EtaModel
  modelNames?: ModelNames
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  owner: boolean
  locked?: boolean
  /** Overrides say().group when counts.ts classifies an archived-room quest as waiting. */
  groupOverride?: StatusGroup
  full?: boolean
  chosen?: boolean
  selected?: boolean
  changed?: boolean
  partDone?: boolean
  /** When true (on the board), renders as a compact row that unfolds in place on click. */
  expandable?: boolean
  defaultExpanded?: boolean
  hideBuilt?: boolean
  connected?: boolean
  wrong?: string
  tell: (what: string, text?: string) => boolean
  onAnswer?: (questionId: string, text: string) => boolean
  now?: number
  onSelect?: (q: Quest) => void
}

export const QuestCardView = memo(function QuestCardView({
  q,
  tasks,
  hero,
  project,
  allQuests,
  servers,
  etaModel: modelProp,
  modelNames: providedNames,
  usualMap,
  titleOf,
  owner,
  locked,
  groupOverride,
  full,
  chosen,
  selected,
  changed,
  partDone,
  expandable = false,
  defaultExpanded,
  hideBuilt,
  connected = true,
  wrong,
  tell,
  onAnswer,
  now: overrideNow,
  onSelect,
}: QuestCardViewProps) {
  const canAct = owner && !locked
  const rowRef = useRef<HTMLElement | null>(null)
  const refNow = useSlowClock(overrideNow ?? q.ended)
  const visibleQuestions = useMemo(
    () => (q.questions ?? []).filter(x => x.state !== "open" || (q.state !== "delivered" && q.state !== "stopped")),
    [q.questions, q.state],
  )
  const openQuestions = useMemo(
    () => visibleQuestions.filter(x => x.state === "open"),
    [visibleQuestions],
  )
  const orderedQuestions = useMemo(
    () => [...openQuestions, ...visibleQuestions.filter(x => x.state !== "open")],
    [openQuestions, visibleQuestions],
  )
  const [expanded, setExpanded] = useState(() => defaultExpanded ?? (!expandable || !!chosen || openQuestions.length > 0))
  const [goLiveChange, setGoLiveChange] = useState(false)
  const [goLiveDraft, setGoLiveDraft] = useState("")
  const [goLiveSent, setGoLiveSent] = useState<string[]>([])
  const showGoLive = useRef(false)

  useEffect(() => {
    if (chosen) {
      if (expandable) setExpanded(true)
      // The picture and Details can make the card taller than the panel.
      // Start at the answers so the decision stays together above the bar.
      const card = rowRef.current?.querySelector('[data-golive-card="true"]')
      if (!card) showGoLive.current = true
      ;(card ?? rowRef.current)?.scrollIntoView({ block: card ? "start" : "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
    }
  }, [chosen, expandable])

  useEffect(() => {
    if (!expanded || !showGoLive.current) return
    showGoLive.current = false
    rowRef.current?.querySelector('[data-golive-card="true"]')?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
  }, [expanded])

  const liveNames = useLimitNames(q, canAct && !providedNames)
  const modelNames = providedNames ?? liveNames
  const activeFirst = useMemo(
    () => (canAct ? resolveActiveFirst(allQuests) : undefined),
    [canAct, allQuests],
  )
  const isFirst = isFirstActive(q, canAct, activeFirst, allQuests)
  const isMovedUp = isMovedUpActive(q, canAct, activeFirst, allQuests)
  const effectiveQ = useMemo(
    () => ((q.first && !isFirst) || (q.firstFor !== undefined && !isMovedUp) ? { ...q, first: undefined, firstFor: undefined } : q),
    [q, isFirst, isMovedUp],
  )

  const { glance, status, qSteps, parts } = useMemo(
  () =>
    questToGlance(effectiveQ, tasks, {
      hero,
      project,
      allQuests,
      servers,
      model: modelProp,
      modelNames,
      usualMap,
      titleOf,
      owner,
      locked,
      now: refNow,
    }),
  [effectiveQ, tasks, hero, project, allQuests, servers, modelProp, modelNames, usualMap, titleOf, owner, locked, refNow],
)

  const questEta = useMemo(
    () => eta(q, tasks, usualMap, { now: refNow, guest: !owner, live: !!project?.live, archived: !!locked }),
    [q, tasks, usualMap, refNow, owner, project?.live, locked],
  )

  const href = `#${questPath(q)}`
  const rowKind: StatusGroup = groupOverride ?? status.group
  const showNeeds = canAct && status.needs && rowKind === "you"
  const isPushAsk = canAct && rowKind === "you" && q.state === "push?" && !q.wants && can(q, "push")
  const isOpen = !expandable || expanded
  const primaryAct = canAct && rowKind === "you" ? status.act : (canAct && !status.needs ? status.act : undefined)
  const showPrimaryOnRow = expandable && !!primaryAct && !(isOpen && isPushAsk)
  const pushMainLabel = project?.live ? "Go live" : (primaryAct?.label ?? "Add it to the project")
  const pushMainTip = project?.live ? "Put the finished work live." : "Add the finished work to the project."
  const goLiveMoves: Move[] = isPushAsk
    ? [
        { id: "push", say: pushMainLabel, tip: pushMainTip, main: true },
        { id: "change", say: "Change something", tip: "Tell the Leader what to adjust." },
        { id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true },
      ]
    : []
  const rowTone: Tone = showNeeds ? "you" : rowKind === "run" ? "run" : rowKind === "wait" ? "wait" : "calm"

  const toggleOpen = () => {
    onSelect?.(q)
    if (!expandable) return
    const next = !expanded
    feel(next ? "open" : "close")
    showGoLive.current = next && isPushAsk
    setExpanded(next)
  }

  const helpView = owner && (
    (q.state === "stuck" && (q.help?.state === "looking" || q.help?.state === "asked"))
    || (q.state !== "stuck" && !!q.help?.case && (q.help.state === "looking" || q.help.state === "asked"))
  ) ? q.help!.state : undefined

  const rowSummary = (
    <>
      <div className="gb-row-head">
        {q.n !== undefined && <span className="gb-qnum">#{q.n}</span>}
        {isFirst && <FirstMark />}
        <span className="gb-row-title">{q.title}</span>
      </div>

      {rowKind === "run" && !helpView ? (
        <RunningPartySummary
          hero={owner ? hero : undefined}
          workers={owner ? glance.now : []}
          statusNow={status.now}
          etaShort={questEta?.short}
          owner={owner}
          now={overrideNow}
        />
      ) : (
        <span className="gb-row-why">{isPushAsk ? noticeOf(q).line : status.now}</span>
      )}
    </>
  )

  return (
    <article
      ref={rowRef}
      className="gb-row"
      data-quest={q.id}
      data-state={q.state}
      data-group={status.group}
      data-row={rowKind}
      data-needs={showNeeds || undefined}
      data-first={isFirst || undefined}
      data-moved-up={isMovedUp || undefined}
      data-help={helpView}
      data-full={full || undefined}
      data-chosen={chosen || undefined}
      data-selected={selected || chosen || undefined}
      data-changed={changed || undefined}
      data-part-done={partDone || undefined}
      data-expanded={isOpen || undefined}
      data-guest={!owner || undefined}
    >
      {changed && <span className="gb-row-flash" aria-hidden="true" />}

      {/* Compact Row Top: Quest Art (+ Leader Being on Running) | Title & 1-line status | Primary Action */}
      <div className="gb-row-top">
        <div className="gb-row-art">
          <QuestArt q={q} size={rowKind === "run" ? 36 : 34} />
          {owner && rowKind === "run" && !q.small && (
            <span className="gb-being-badge" title={hero ? `${hero.name} (Lv ${hero.level})` : "Leader at work"}>
              <BeingArt hero={hero} state={beingStateForQuest(q)} size={22} />
            </span>
          )}
          {owner && rowKind !== "run" && !isOpen && !q.small && (
            <span className="face" aria-hidden="true" />
          )}
        </div>

        {expandable && owner ? (
          <button
            type="button"
            className="gb-row-main"
            aria-expanded={isOpen}
            onClick={toggleOpen}
          >
            {rowSummary}
          </button>
        ) : (
          <div className="gb-row-main" onClick={expandable ? toggleOpen : () => onSelect?.(q)}>
            {rowSummary}
          </div>
        )}

        <div className="gb-row-act">
          {showPrimaryOnRow ? (
            <Button
              kind={showNeeds ? "you" : primaryAct.what === "first" ? "quiet" : "main"}
              size="sm"
              data-main-button=""
              tip={isPushAsk ? pushMainTip : status.next}
              onClick={() => tell(primaryAct.what, primaryAct.text)}
            >
              {isPushAsk ? pushMainLabel : primaryAct.label}
            </Button>
          ) : rowKind === "run" ? (
            <Tag tone="run" pulse shape="dot">{glance.state}</Tag>
          ) : !isOpen ? (
            <Tag tone={rowTone} shape={showNeeds ? "bolt" : "dot"}>{glance.state}</Tag>
          ) : null}
        </div>
      </div>

      {/* In compact row mode: ONLY the thin filling line (no tiny unreadable step words!) */}
      {rowKind !== "done" && (
        <div className="gb-row-bar">
          <Meter value={glance.progress} parts={parts} tone={rowTone} size="sm" />
        </div>
      )}

      {/* Unfolded in-place detail card (or always open for standalone QuestCardView) */}
      {isOpen && (
        <div className="gb-row-detail">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)", flexWrap: "wrap" }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)" }}>
              {owner && !q.small && (
                <BeingArt hero={hero} state={beingStateForQuest(q)} size={28} />
              )}
              <Tag tone={rowTone} pulse={rowKind === "run"} shape={showNeeds ? "bolt" : "dot"}>
                {glance.state}
              </Tag>
              {owner && !q.small && hero && <small style={{ color: "var(--silver)", fontWeight: 600 }}>{hero.name}</small>}
            </div>
            {owner && <CardAge q={q} now={overrideNow} />}
          </div>

          {!isPushAsk && (
            <div className="gb-status" aria-live="polite" aria-atomic="true">
              <p className="gb-status-now">{status.now}</p>
              <p className="gb-status-next">{status.next}</p>
              <p className="gb-status-you" data-calm={!status.needs || undefined}>{status.you}</p>
            </div>
          )}

          {orderedQuestions.length > 0 && (
            <div className="gb-questions" style={{ display: "grid", gap: "var(--space-2)" }}>
              {orderedQuestions.map(item => (
                <QuestionCard
                  key={item.id}
                  question={item}
                  quest={q}
                  questHref={owner ? href : undefined}
                  owner={owner}
                  connected={connected}
                  archived={!!locked}
                  error={wrong}
                  compact
                  onAnswer={(questionId, text) =>
                    onAnswer
                      ? onAnswer(questionId, text)
                      : order("answer", { quest: q.id, question: questionId, text })
                  }
                />
              ))}
            </div>
          )}

          {owner && glance.now.length > 0 && <LiveWorkers items={glance.now} now={overrideNow} />}

          <CardStepLine qSteps={qSteps} questEta={questEta} guest={!owner} />

          {q.state === "asking" && q.plan?.summary && (
            <Clamp text={q.plan.summary} className="gb-summary" limit={full ? 360 : 180} />
          )}

          {owner && q.state === "asking" && q.plan && (q.plan.assumed.length > 0 || q.plan.risks.length > 0) && (
            <div className="gb-decide">
              <ClampList title="Taken for granted" items={q.plan.assumed} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
              <ClampList title="What can go wrong" items={q.plan.risks} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
            </div>
          )}

          {isPushAsk && (
            <GoLiveCard
              quest={q}
              moves={goLiveMoves}
              expandedMoveId={goLiveChange ? "change" : undefined}
              onMove={m => {
                if (m.id === "change") {
                  setGoLiveChange(v => !v)
                  return
                }
                if (m.id === "push") tell("push")
                else if (m.id === "stop") tell("stop")
              }}
              composer={goLiveChange ? (
                <form
                  className="gb-inline-form"
                  onSubmit={e => {
                    e.preventDefault()
                    const text = goLiveDraft.trim()
                    if (text && tell("say", text)) {
                      if (sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question) setGoLiveSent(p => [...p, hide(text).trim()])
                      setGoLiveDraft("")
                      setGoLiveChange(false)
                    }
                  }}
                >
                  <textarea
                    name="text"
                    rows={3}
                    autoFocus
                    maxLength={8000}
                    value={goLiveDraft}
                    onChange={e => setGoLiveDraft(e.target.value)}
                    aria-label="What to change"
                    placeholder="What should be different?"
                    onKeyDown={e => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        e.currentTarget.form?.requestSubmit()
                      }
                      if (e.key === "Escape") {
                        e.stopPropagation()
                        setGoLiveChange(false)
                      }
                    }}
                  />
                  <div className="gb-actions">
                    <Button type="submit" kind="main" size="sm" disabled={!goLiveDraft.trim()}>
                      Send
                    </Button>
                    <Button kind="quiet" size="sm" onClick={() => setGoLiveChange(false)}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : undefined}
            />
          )}
          {isPushAsk && full && <GoLiveAdditions q={q} pending={goLiveSent} />}

          {q.state === "delivered" && !hideBuilt && q.built && (
            <Clamp text={q.built} className="gb-summary" limit={full ? 360 : 180} />
          )}

          {canAct && !isPushAsk && (
            <CardActionRow
              q={effectiveQ}
              tasks={tasks}
              status={status}
              full={full}
              tell={tell}
              hidePrimary={showPrimaryOnRow}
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
        </div>
      )}
    </article>
  )
})

/** Live drop-in replacement for src/web/quest.tsx's QuestCard. */
export const QuestCard = memo(function QuestCard({
  q,
  full,
  chosen,
  selected,
  changed,
  partDone,
  expandable,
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
  partDone?: boolean
  expandable?: boolean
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
    () => usualProp ?? (owner ? usual(live.quest, allTasks, q.project, { live: !!project?.live }) : undefined),
    [usualProp, owner, live.quest, allTasks, q.project, project?.live],
  )
  const titleOf = useMemo(() => {
    if (titleProp) return titleProp
    const byN = new Map(live.quest.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [titleProp, live.quest, q.project])
  const tell = useCallback((what: string, text?: string) => order("quest", { id: q.id, what, text }), [q.id])
  const handleAnswer = useCallback((questionId: string, text: string) => order("answer", { quest: q.id, question: questionId, text }), [q.id])

  return (
    <QuestCardView
      q={q}
      tasks={tasks}
      hero={hero}
      project={project}
      allQuests={live.quest}
      servers={live.server}
      usualMap={usualMap}
      titleOf={titleOf}
      owner={owner}
      locked={locked}
      full={full}
      chosen={chosen}
      selected={selected}
      changed={changed}
      partDone={partDone}
      expandable={expandable}
     
      hideBuilt={hideBuilt}
      connected={live.state === "open"}
      wrong={live.wrong}
      tell={tell}
      onAnswer={handleAnswer}
      onSelect={onSelect}
    />
  )
})

// ==========================================================================
// 7. DEPENDENCY CHAIN ("8 wait for Quest 11")
// ==========================================================================

const ChainPlate = memo(function ChainPlate({
  chain,
  allQuests,
  tasksByQuest,
  statusById,
  projectById,
  activeFirst,
  owner,
  locked,
  chosen,
  selectedId,
  forceExpand,
  tell,
  onSelect,
}: {
  chain: Extract<WaitChainGroup, { kind: "chain" }>
  allQuests: readonly Quest[]
  tasksByQuest: ReadonlyMap<string, Task[]>
  statusById: ReadonlyMap<string, Status>
  projectById?: ReadonlyMap<string, Project>
  activeFirst?: Quest
  owner: boolean
  locked?: boolean
  chosen: string
  selectedId?: string
  forceExpand?: boolean
  tell: (id: string, what: string, text?: string) => boolean
  onSelect?: (q: Quest) => void
}) {
  const containsFocus = chain.quests.some(q => q.id === chosen || q.id === selectedId)
  const [expanded, setExpanded] = useState(() => !!(forceExpand || containsFocus))
  const isOpen = expanded || forceExpand || containsFocus
  const priorityCount = owner
    ? chain.quests.filter(q => {
        const qLocked = !!(locked || projectById?.get(q.project)?.archived)
        const canAct = owner && !qLocked
        return isFirstActive(q, canAct, activeFirst, allQuests) || isMovedUpActive(q, canAct, activeFirst, allQuests)
      }).length
    : 0
  const previewCount = Math.max(CHAIN_PREVIEW, priorityCount)
  const shown = isOpen ? chain.quests : chain.quests.slice(0, previewCount)
  const hiddenCount = Math.max(0, chain.quests.length - shown.length)
  const bq = chain.blockerQuest
  const blockerHref = owner && bq ? `#${questPath(bq)}` : undefined
  const blockerTone: Tone = bq
    ? needsYou(bq)
      ? "you"
      : bq.state === "stuck"
        ? !owner ? "bad" : bq.help?.state === "looking" ? "run" : bq.help?.state === "waiting" ? "wait" : "bad"
        : busy(bq)
          ? "run"
          : "wait"
    : "wait"

  const chainSet = useMemo(() => new Set([chain.blockerN, ...chain.extraBlockers]), [chain.blockerN, chain.extraBlockers])

  return (
    <section className="gb-chain" data-chain={chain.blockerN}>
      <div className="gb-chain-head">
        {bq && <QuestArt q={bq} size={28} />}
        <div className="gb-chain-main">
          <div className="gb-chain-title">
            <Icon name="queue" size={14} />
            <span>
              <strong className="gk-num">{chain.quests.length}</strong> wait for Quest {chain.blockerN}
            </span>
            {bq && (
              <Tag tone={blockerTone} pulse={blockerTone === "run"}>
                {angelWords(badge(bq, { guest: !owner }))}
              </Tag>
            )}
          </div>
          {(bq || chain.extraBlockers.length > 0) && (
            <p className="gb-chain-blocker">
              {bq && (blockerHref ? <a href={blockerHref}>{bq.title}</a> : <span>{bq.title}</span>)}
              {chain.extraBlockers.length > 0 && (
                <span>
                  {bq ? " · " : ""}Also behind {chain.extraBlockers.slice(0, 4).map(n => `#${n}`).join(", ")}
                  {chain.extraBlockers.length > 4 ? ` +${chain.extraBlockers.length - 4}` : ""}
                </span>
              )}
            </p>
          )}
        </div>
        {chain.quests.length > previewCount && (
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
          const href = `#${questPath(q)}`
          const isSel = q.id === selectedId || q.id === chosen
          const qLocked = !!(locked || projectById?.get(q.project)?.archived)
          const qCanAct = owner && !qLocked
          const isFirst = isFirstActive(q, qCanAct, activeFirst, allQuests)
          const isMovedUp = isMovedUpActive(q, qCanAct, activeFirst, allQuests)
          const qTasks = tasksByQuest.get(q.id) ?? []
          const effectiveQ = (q.first && !isFirst) || (q.firstFor !== undefined && !isMovedUp)
            ? { ...q, first: undefined, firstFor: undefined }
            : q
          const canFirst = qCanAct && canBeFirst(effectiveQ, qTasks, { guest: !owner, archived: qLocked })
          const st = statusById.get(q.id)
          const extraForRow = (q.behind ?? []).filter(n => !chainSet.has(n))
          return (
            <div
              key={q.id}
              className="gb-wait-row"
              data-quest={q.id}
              data-state={q.state}
              data-group="wait"
              data-first={isFirst || undefined}
              data-moved-up={isMovedUp || undefined}
              data-selected={isSel || undefined}
              onClick={e => {
                if ((e.target as Element)?.closest("button, a")) return
                onSelect?.(q)
              }}
            >
              <div className="gb-wait-row-body">
                <div className="gb-wait-row-title">
                  <span className="gb-qnum">#{q.n}</span>
                  {isFirst && <FirstMark />}
                  {owner ? <a href={href}>{q.title}</a> : <span>{q.title}</span>}
                </div>
                {(isFirst || isMovedUp) && st ? (
                  <span className="gb-wait-row-sub gb-wait-row-first">{angelWords(st.now)}</span>
                ) : extraForRow.length > 0 ? (
                  <span className="gb-wait-row-sub">
                    Also waits for {extraForRow.map(n => `#${n}`).join(", ")}
                  </span>
                ) : null}
              </div>
              {canFirst && (
                <div className="gb-wait-row-acts">
                  <Button
                    kind="quiet"
                    size="sm"
                    tip="Move this quest and what it waits for to the front of the line."
                    onClick={() => tell(q.id, "first")}
                  >
                    This one first
                  </Button>
                </div>
              )}
            </div>
          )
        })}
        {hiddenCount > 0 && (
          <Button kind="quiet" size="sm" onClick={() => setExpanded(true)}>
            +{hiddenCount} more waiting for Quest {chain.blockerN}
          </Button>
        )}
      </div>
    </section>
  )
})

// ==========================================================================
// 8. OPEN NOTES SECTION
// ==========================================================================

export function OpenNotesSection({
  notes,
  projects,
  users,
  todos,
  me,
  now: overrideNow,
}: {
  notes: readonly Message[]
  projects?: readonly Project[]
  users?: readonly User[]
  todos?: readonly Todo[]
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
          <span className="gb-ftab-n">{notes.length}</span>
        </h2>
      </div>
      <ul className="gb-notes open-notes">
        {notes.map(m => {
          const proj = projects?.find(p => p.id === m.project)
          const fromProject = projects?.find(p => p.id === m.by)
          const user = users?.find(u => u.id === m.by)
          const who = m.todo
            ? "Ichor"
            : fromProject
              ? `The God of ${fromProject.name}`
              : !m.by || m.by === me?.id
                ? "You"
                : user?.name ?? "Somebody"
          const reading = !!proj?.reading?.includes(m.id)
          const state = reading ? "reading" : m.state === "failed" ? "failed" : "waiting"
          const label = reading ? "The God is reading" : m.state === "failed" ? "Not answered" : "Waits"
          const to = `w/${m.project}/chat/${m.id}`
          const text = m.todo ? `Due: ${wakeTodoTitle(m, todos)}` : (m.text.trim() || (m.cites?.length ? "Cited a passage" : "Attached a file"))
          return (
            <li key={m.id}>
              <a className="gb-note open-note" href={`#${to}`} data-state={state}>
                <header className="gb-note-head">
                  <b>{who}</b>
                  <small className="gb-age" style={{ marginLeft: "auto" }}>{span(Math.max(0, now - m.at))} ago</small>
                </header>
                <p className="gb-note-text">{text}</p>
                <small className="gb-note-state" data-state={state}>{label}</small>
              </a>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function BoardNeedRow({
  need,
  projectName,
  onGo,
}: {
  need: Need
  projectName?: string
  onGo?: (to: string) => void
}) {
  const hash = need.url.indexOf("#")
  const routePath = hash >= 0 ? need.url.slice(hash + 1) : need.url.replace(/^\/+/, "")
  const prefix = projectName ? `${projectName}: ` : ""
  const title = prefix && need.title.startsWith(prefix) ? need.title.slice(prefix.length) : need.title
  const actionLabel = need.kind === "question" ? "Answer" : "Open"
  const open = () => {
    feel("open")
    if (onGo) onGo(routePath)
    else go(routePath)
  }

  return (
    <article
      className="gb-row gb-need-item"
      data-row="you"
      data-needs="true"
      data-need={need.key}
      data-need-kind={need.kind}
    >
      <div className="gb-row-top">
        <span className="gb-art-svg" aria-hidden="true" style={{ width: 32, height: 32, color: "var(--silver)" }}>
          <Glyph name="bolt" size={18} />
        </span>

        <button type="button" className="gb-row-main" onClick={open}>
          <span className="gb-row-head">
            <span className="gb-row-title">{title}</span>
          </span>
          {need.body && <span className="gb-row-why">{need.body}</span>}
        </button>

        <div className="gb-row-act">
          <Button kind="you" size="sm" tip={need.body || need.title} onClick={open}>
            {actionLabel}
          </Button>
        </div>
      </div>
    </article>
  )
}

// ==========================================================================
// 9. PURE QUESTS BOARD VIEW (QuestsView)
// ==========================================================================

export type QuestsViewProps = {
  quests: Quest[]
  allQuests?: Quest[]
  tasks: Task[]
  leaders?: Leader[]
  projects?: Project[]
  servers?: Server[]
  notes: Message[]
  todos?: Todo[]
  messages?: Message[]
  suggestions?: Message[]
  routines?: Routine[]
  settings?: Settings
  counts?: Counts
  users?: User[]
  me?: User
  chosen: string
  guest?: boolean
  project?: Project
  connected?: boolean
  wrong?: string
  initialDoneOpen?: boolean
  initialAllDone?: boolean
  now?: number
  onHistory?: () => void
  onOpenQuest?: (q: Quest) => void
  onGo?: (to: string) => void
  onSuggest?: (id: string, what: "do" | "no") => boolean
  onAnswer?: (questId: string, questionId: string, text: string) => boolean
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
  todos,
  messages,
  suggestions = [],
  routines,
  settings,
  counts: countsProp,
  users,
  me,
  chosen,
  guest,
  project,
  connected = true,
  wrong,
  initialDoneOpen,
  initialAllDone,
  now: overrideNow,
  onHistory,
  onOpenQuest,
  onGo,
  onSuggest,
  onAnswer,
  tell,
  renderCard,
}: QuestsViewProps) {
  const owner = !guest, isOwnerHere = useOwner()
  const refNow = useSlowClock(overrideNow)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [query, setQuery] = useState("")
  const [stateFilter, setStateFilter] = useState<StateFilter>("all")
  const [leaderFilter, setLeaderFilter] = useState<string>("all")
  const [selectedId, setSelectedId] = useState<string | undefined>(chosen || undefined)

  // Real-event transition tracking: localized card flash, part-done sound, and live-victory moment!
  const prevStateRef = useRef<Map<string, { state: Quest["state"]; doneTasks: number; fp: string }>>(new Map())
  const [changedIds, setChangedIds] = useState<Record<string, true>>({})
  const [partDoneIds, setPartDoneIds] = useState<Record<string, true>>({})
  const [justLiveIds, setJustLiveIds] = useState<Record<string, true>>({})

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
    for (const pid of pids) {
      const p = projectById.get(pid) ?? (project?.id === pid ? project : undefined)
      m.set(pid, usual(source, tasks, pid, { live: !!p?.live }))
    }
    return m
  }, [guest, allQuests, quests, tasks, project, projectById])

  const etaModelByProject = useMemo(() => {
    if (guest) return new Map<string, EtaModel>()
    const source = allQuests ?? quests
    const pids = new Set(quests.map(q => q.project))
    if (project) pids.add(project.id)
    const m = new Map<string, EtaModel>()
    for (const pid of pids) m.set(pid, etaModel(source, tasks, pid))
    return m
  }, [guest, allQuests, quests, tasks, project])

  // Detect live changes: part done (small sound + bar fill), quest goes live (ONE big lit-red moment), localized card flash.
  useEffect(() => {
    const next = new Map<string, { state: Quest["state"]; doneTasks: number; fp: string }>()
    const newlyChanged: string[] = []
    const newlyPartDone: string[] = []
    const newlyLive: string[] = []

    for (const q of quests) {
      const qTasks = tasksByQuest.get(q.id) ?? []
      const doneT = qTasks.filter(t => t.state === "done").length
      const runT = qTasks.filter(t => t.state === "running").length
      const fp = `${q.state}|${q.round}|${doneT}/${qTasks.length}|${runT}|${q.wants?.model ?? ""}|${q.anyway ? 1 : 0}|${q.first?.at ?? 0}|${q.firstFor ?? 0}`
      next.set(q.id, { state: q.state, doneTasks: doneT, fp })
      const prev = prevStateRef.current.get(q.id)
      if (!prev) continue
      if (prev.fp !== fp) newlyChanged.push(q.id)
      if (doneT > prev.doneTasks) newlyPartDone.push(q.id)
      if (prev.state !== "delivered" && q.state === "delivered") newlyLive.push(q.id)
    }
    prevStateRef.current = next

    if (newlyLive.length) {
      setJustLiveIds(cur => {
        const copy = { ...cur }
        for (const id of newlyLive) copy[id] = true
        return copy
      })
    } else if (newlyPartDone.length) {
      setPartDoneIds(cur => {
        const copy = { ...cur }
        for (const id of newlyPartDone) copy[id] = true
        return copy
      })
    }

    if (!newlyChanged.length && !newlyPartDone.length && !newlyLive.length) return
    if (newlyChanged.length) {
      setChangedIds(cur => {
        const copy = { ...cur }
        for (const id of newlyChanged) copy[id] = true
        return copy
      })
    }
    const timer = setTimeout(() => {
      if (newlyChanged.length) {
        setChangedIds(cur => {
          const copy = { ...cur }
          for (const id of newlyChanged) delete copy[id]
          return copy
        })
      }
      if (newlyPartDone.length) {
        setPartDoneIds(cur => {
          const copy = { ...cur }
          for (const id of newlyPartDone) delete copy[id]
          return copy
        })
      }
      if (newlyLive.length) {
        setJustLiveIds(cur => {
          const copy = { ...cur }
          for (const id of newlyLive) delete copy[id]
          return copy
        })
      }
    }, 2000)
    return () => clearTimeout(timer)
  }, [quests, tasksByQuest])

  const openSuggestions = useMemo(
    () => (guest || !isOwnerHere ? [] : suggestions.filter(m => m.suggest?.state === "open")),
    [guest, isOwnerHere, suggestions],
  )

  const archivedProjects = useMemo(() => {
    const s = new Set<string>()
    for (const p of projectById.values()) if (p.archived) s.add(p.id)
    return s
  }, [projectById])

  const questPool = allQuests ?? quests
  const activeFirst = useMemo(
    () => (owner ? resolveActiveFirst(questPool, archivedProjects) : undefined),
    [owner, questPool, archivedProjects],
  )

  const allCounts = useMemo(() => {
    if (countsProp) return countsProp
    const projList = projects ?? (project ? [project] : [])
    const viewerOwner = me ? isOwner(me) : !guest
    const viewerMember = !guest && !viewerOwner ? me?.id : undefined
    return counts({
      projects: projList,
      quests: allQuests ?? quests,
      tasks,
      messages: messages ?? notes,
      users: users ?? (me ? [me] : []),
      leaders,
      routines,
      settings,
      guest,
      owner: viewerOwner,
      ...(viewerMember ? { member: viewerMember } : {}),
      now: refNow,
    })
  }, [countsProp, projects, project, allQuests, quests, tasks, messages, notes, users, me, leaders, routines, settings, guest, refNow])

  const scope = useMemo(() => {
    if (project) return allCounts.forProject(project.id)
    return allCounts.all
  }, [allCounts, project])

  const otherNeeds = useMemo(() => (guest ? [] : scope.otherNeeds), [guest, scope.otherNeeds])

  const remainingNotes = useMemo(() => {
    if (!otherNeeds.length) return notes
    const unreadIds = new Set(
      otherNeeds
        .filter(n => n.kind === "unread" && n.key.startsWith("note:"))
        .map(n => n.key.slice(5)),
    )
    if (!unreadIds.size) return notes
    return notes.filter(m => !unreadIds.has(m.id))
  }, [notes, otherNeeds])

  const allGrouped = useMemo(() => {
    const latest = (a: Quest, b: Quest) => (b.n ?? 0) - (a.n ?? 0)
    const doneNewest = (a: Quest, b: Quest) =>
      (overAt(b) ?? b.at ?? 0) - (overAt(a) ?? a.at ?? 0) || (b.n ?? 0) - (a.n ?? 0)

    const buckets: Record<StatusGroup, Quest[]> = { you: [], run: [], wait: [], done: [] }
    const statusById = new Map<string, Status>()
    const groupById = new Map<string, StatusGroup>()
    for (const q of quests) {
      const p = projectById.get(q.project)
      const tMap = titleByProject.get(q.project)
      const canAct = owner && !p?.archived
      const qFirst = isFirstActive(q, canAct, activeFirst, questPool)
      const qMoved = isMovedUpActive(q, canAct, activeFirst, questPool)
      const effQ = (q.first && !qFirst) || (q.firstFor !== undefined && !qMoved)
        ? { ...q, first: undefined, firstFor: undefined }
        : q
      const st = say(effQ, tasksByQuest.get(q.id) ?? [], {
        guest: !!guest,
        ask: p ? p.push === "ask" : undefined,
        live: !!p?.live,
        archived: !!p?.archived,
        title: tMap ? n => tMap.get(n) : undefined,
        now: overrideNow,
      })
      const group: StatusGroup = allCounts.questGroup.get(q.id) ?? (q.state === "delivered" || q.state === "stopped" ? "done" : "wait")
      statusById.set(q.id, st)
      groupById.set(q.id, group)
      buckets[group].push(q)
    }
    buckets.you.sort(latest)
    buckets.run.sort(latest)
    buckets.wait.sort((a, b) => compareWaiting(a, b, owner, activeFirst, questPool))
    buckets.done.sort(doneNewest)
    return { buckets, statusById, groupById }
  }, [quests, projectById, titleByProject, tasksByQuest, guest, owner, activeFirst, questPool, overrideNow, allCounts.questGroup])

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
      agents: scope.agents,
      runningQuests: scope.runningQuests,
      routines,
      now: refNow,
    })
  }, [guest, quests, tasksByQuest, servers, project, notes, usualByProject, etaModelByProject, scope.agents, scope.runningQuests, routines, refNow])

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

  const deckRef = useRef<HTMLDivElement>(null)
  const groupOf = useMemo(() => new Map(Object.entries(allGrouped.buckets).flatMap(([g, list]) => list.map(q => [q.id, g] as const))), [allGrouped.buckets])
  useGlide(deckRef, groupOf)

  const waitGroups = useMemo(
    () => buildChainGroups(filtered.wait, questPool, { owner, archived: archivedProjects }),
    [filtered.wait, questPool, owner, archivedProjects],
  )

  const allWaitGroups = useMemo(
    () => buildChainGroups(allGrouped.buckets.wait, questPool, { owner, archived: archivedProjects }),
    [allGrouped.buckets.wait, questPool, owner, archivedProjects],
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
      else go(questPath(q))
    },
    [owner, onOpenQuest],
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
        key: "f",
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

  const filteredOtherNeeds = useMemo(() => {
    if (guest || (stateFilter !== "all" && stateFilter !== "you") || leaderFilter !== "all") return []
    if (!qNorm) return otherNeeds
    return otherNeeds.filter(n => `${n.title} ${n.body}`.toLowerCase().includes(qNorm))
  }, [guest, stateFilter, leaderFilter, qNorm, otherNeeds])

  const summaryLine = useMemo(
    () =>
      buildSummarySentence({
        youCount: guest ? scope.forOwner : scope.needsYou,
        runCount: scope.running,
        waitCount: scope.waiting,
        todayCount: allTodayWins.length,
        nextLive: telemetry?.nextLive,
        guest,
      }),
    [scope.forOwner, scope.needsYou, scope.running, scope.waiting, allTodayWins.length, telemetry?.nextLive, guest],
  )

  const handleTell = useCallback(
    (id: string, what: string, text?: string) => (tell ? tell(id, what, text) : order("quest", { id, what, text })),
    [tell],
  )

  const historyBtn =
    !guest && project && onHistory ? (
      <Button size="sm" feelKind={false} type="button" className="gb-history-link board-history" onClick={onHistory}>
        History
      </Button>
    ) : null

  const rowNode = (q: Quest) => {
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
        groupOverride={allGrouped.groupById.get(q.id)}
        full
        expandable
        defaultExpanded={q.id === chosen || shownQuestions(q, overrideNow).length > 0}
        chosen={q.id === chosen}
        selected={q.id === selectedId}
        changed={!!changedIds[q.id]}
        partDone={!!partDoneIds[q.id]}
        connected={connected}
        wrong={wrong}
        tell={(what, text) => handleTell(q.id, what, text)}
        onAnswer={(questionId, text) => (onAnswer ? onAnswer(q.id, questionId, text) : order("answer", { quest: q.id, question: questionId, text }))}
        now={overrideNow}
        onSelect={item => setSelectedId(item.id)}
      />
    )
  }

  // Empty board state
  if (!quests.length && !notes.length && !otherNeeds.length && !openSuggestions.length) {
    return (
      <div className="gb-root board-quests">
        {owner && telemetry && (
          <div className="gb-dev-line" role="region" aria-label="Developer telemetry">
            <div className="gb-dev-items">
              {telemetry.items.map(it => (
                <Tip key={it.key} text={it.tip} title={it.title} tone={it.tone}>
                  <button type="button" className="gb-dev-item" data-telem={it.key} data-tone={it.tone ?? "calm"}>
                    {it.text}
                  </button>
                </Tip>
              ))}
            </div>
            {historyBtn}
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
  const youTotal = guest ? scope.forOwner : scope.needsYou
  const totalMatches = filtered.you.length + filteredOtherNeeds.length + filtered.run.length + filtered.wait.length + filtered.done.length
  const hasMainCol = filtered.you.length > 0 || filteredOtherNeeds.length > 0 || openSuggestions.length > 0 || remainingNotes.length > 0 || filtered.run.length > 0
  const hasSideCol = waitGroups.length > 0 || todayWins.length > 0 || olderDone.length > 0
  const splitDesktop = hasMainCol && hasSideCol

  const filterTabs: { id: StateFilter; label: string; count?: number; tone?: Tone }[] = [
    { id: "all", label: "All", count: quests.length + otherNeeds.length },
    { id: "you", label: guest ? "For owner" : "Needs you", count: youTotal, tone: youTotal > 0 ? "you" : undefined },
    { id: "run", label: "Running", count: scope.running, tone: scope.running > 0 ? "run" : undefined },
    { id: "wait", label: "Waiting", count: scope.waiting },
    { id: "done", label: "Done", count: allGrouped.buckets.done.length },
  ]

  return (
    <div className="gb-root board-quests" data-guest={guest || undefined}>
      {/* UNFRAMED TOP COMMAND HEAD (zero gold, zero frame) */}
      <header className="gb-head" aria-label="Board summary">
        {/* 1. Quiet developer line without a frame, plain words with tooltips */}
        {owner && telemetry && (
          <div className="gb-dev-line" role="region" aria-label="Developer telemetry">
            <div className="gb-dev-items">
              {telemetry.items.map(it => (
                <Tip key={it.key} text={it.tip} title={it.title} tone={it.tone}>
                  <button
                    type="button"
                    className="gb-dev-item"
                    data-telem={it.key}
                    data-tone={it.tone ?? "calm"}
                  >
                    {it.text}
                  </button>
                </Tip>
              ))}
            </div>
            {historyBtn}
          </div>
        )}

        {/* 2. One line for the whole board */}
        <div className="gb-summary-row">
          <p className="gb-summary-line">{summaryLine}</p>
          {owner && telemetry && telemetry.issues.total > 0 && (
            <button
              type="button"
              className="gb-alert-inline"
              onClick={() => {
                feel("switch")
                setStateFilter("you")
              }}
            >
              <Glyph name="repair" size={12} />
              <span>{telemetry.issues.summary}</span>
            </button>
          )}
        </div>

        {/* 3. Filter tabs (counts live here!) + 16px search + Leader select */}
        <div className="gb-filter-bar">
          <div className="gb-state-tabs" role="group" aria-label="Filter by state">
            {filterTabs.map(t => (
              <button
                key={t.id}
                type="button"
                className="gb-ftab"
                data-group={t.id}
                aria-pressed={stateFilter === t.id}
                onClick={() => {
                  feel("switch")
                  setStateFilter(cur => (cur === t.id && t.id !== "all" ? "all" : t.id))
                }}
              >
                <span>{t.label}</span>
                {t.count !== undefined && t.count > 0 && (
                  <span className="gb-ftab-n" data-tone={t.tone}><CountUp value={t.count} /></span>
                )}
              </button>
            ))}
          </div>

          <div className="gb-filter-inputs">
            <div className="gb-search-wrap">
              <span className="gb-search-icon"><Icon name="search" size={14} /></span>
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
                placeholder="Filter…"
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
                <option value="all">Leaders</option>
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
              <kbd className="gk-kbd">j</kbd>/<kbd className="gk-kbd">k</kbd> · <kbd className="gk-kbd">Enter</kbd> · <kbd className="gk-kbd">?</kbd>
            </span>
          </div>
        </div>
      </header>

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
        <div className="gb-deck" ref={deckRef} data-split={splitDesktop || undefined}>
          {/* PRIMARY COMMAND COLUMN: Needs you, Suggestions (own section), Running, Open notes */}
          {hasMainCol && (
            <div className="gb-col-main">
              {(filtered.you.length > 0 || filteredOtherNeeds.length > 0) && (
                <section className="gb-section" aria-label={youTitle}>
                  <div className="gb-section-head">
                    <h2
                      className="gb-section-title group-head"
                      data-group="you"
                      data-needs={!guest || undefined}
                    >
                      <span>{youTitle}</span>
                      <span className="gb-ftab-n" data-tone="you">
                        {filtered.you.length + filteredOtherNeeds.length}
                      </span>
                    </h2>
                  </div>
                  <div className="gb-rows">
                    {filtered.you.map(q => rowNode(q))}
                    {filteredOtherNeeds.map(n => (
                      <BoardNeedRow
                        key={n.key}
                        need={n}
                        projectName={n.project ? projectById.get(n.project)?.name : project?.name}
                        onGo={onGo}
                      />
                    ))}
                  </div>
                </section>
              )}

              {openSuggestions.length > 0 && stateFilter === "all" && !qNorm && (
                <section className="gb-section" aria-label="Suggestions">
                  <div className="gb-section-head">
                    <h2 className="gb-section-title group-head" data-group="suggestions">
                      <span>Suggestions</span>
                      <span className="gb-ftab-n">{openSuggestions.length}</span>
                    </h2>
                  </div>
                  <div className="gb-rows">
                    {openSuggestions.map(m => (
                      <SuggestionCardView
                        key={m.id}
                        m={m}
                        project={projectById.get(m.project)}
                        connected={connected}
                        compact
                        onAct={onSuggest}
                      />
                    ))}
                  </div>
                </section>
              )}

              {filtered.run.length > 0 && (
                <section className="gb-section" aria-label="Running">
                  <div className="gb-section-head">
                    <h2 className="gb-section-title group-head" data-group="run">
                      <span>Running</span>
                      <span className="gb-ftab-n" data-tone="run"><CountUp value={filtered.run.length} /></span>
                    </h2>
                  </div>
                  <div className="gb-rows" data-cols={filtered.run.length >= 2 ? "2" : undefined}>
                    {filtered.run.map(q => rowNode(q))}
                  </div>
                </section>
              )}

              {remainingNotes.length > 0 && stateFilter === "all" && !qNorm && (
                <OpenNotesSection
                  notes={remainingNotes}
                  projects={projects ?? (project ? [project] : undefined)}
                  users={users}
                  todos={todos}
                  me={me}
                  now={overrideNow}
                />
              )}
            </div>
          )}

          {/* SECONDARY TACTICAL RAIL: Waiting & Chains, Today's Wins (lit red!), Folded Older Done */}
          {hasSideCol && (
            <div className="gb-col-side">
              {waitGroups.length > 0 && (
                <section className="gb-section" aria-label="Waiting">
                  <div className="gb-section-head">
                    <h2 className="gb-section-title group-head" data-group="wait">
                      <span>Waiting</span>
                      <span className="gb-ftab-n"><CountUp value={filtered.wait.length} /></span>
                    </h2>
                  </div>
                  <div className="gb-rows">
                    {waitGroups.map(item =>
                      item.kind === "chain" ? (
                        <ChainPlate
                          key={item.key}
                          chain={item}
                          allQuests={questPool}
                          tasksByQuest={tasksByQuest}
                          statusById={allGrouped.statusById}
                          projectById={projectById}
                          activeFirst={activeFirst}
                          owner={owner}
                          locked={!!project?.archived}
                         
                          chosen={chosen}
                          selectedId={selectedId}
                          forceExpand={!!qNorm}
                          tell={handleTell}
                          onSelect={q => setSelectedId(q.id)}
                        />
                      ) : (
                        rowNode(item.quest)
                      ),
                    )}
                  </div>
                </section>
              )}

              {/* Live today: LIT ARTERIAL RED (not green!), with the one big moment when a quest goes live */}
              {todayWins.length > 0 && (
                <section className="gb-section" aria-label="Live today">
                  <div className="gb-section-head">
                    <h2 className="gb-section-title" data-group="live">
                      <span className="gk-live-pulse" aria-hidden="true" />
                      <span>Live today</span>
                      <span className="gb-ftab-n" data-tone="run"><CountUp value={todayWins.length} /></span>
                    </h2>
                  </div>
                  <div className="gb-wins-row">
                    {todayWins.map(q => {
                      const href = `#${questPath(q)}`
                      const dur = q.ended && q.at ? formatMs(Math.max(0, q.ended - q.at)) : undefined
                      const isSel = q.id === selectedId || q.id === chosen
                      const justLive = !!justLiveIds[q.id]
                      const inner = (
                        <>
                          <QuestArt q={q} size={26} />
                          <div className="gb-win-body">
                            <div className="gb-win-top">
                              <span>#{q.n} · Live</span>
                              {owner && dur && <span>{dur}</span>}
                            </div>
                            <span className="gb-win-title">{q.title}</span>
                          </div>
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
                          data-just-live={justLive || undefined}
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
                          data-just-live={justLive || undefined}
                        >
                          {inner}
                        </div>
                      )
                    })}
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
                      <span className="gb-ftab-n done-count">{olderDone.length}</span>
                    </span>
                    <Glyph name="down" size={14} className="gb-done-chev" />
                  </button>
                  {effectiveDoneOpen && (
                    <div className="gb-rows">
                      {visibleOlderDone.map(q => rowNode(q))}
                      {hiddenOlderDone > 0 && (
                        <Button kind="quiet" size="sm" className="show-older" onClick={() => setAllDone(true)}>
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
// 10. BOARD SHELL (Drop-in replacement for src/web/board.tsx's Board)
// ==========================================================================

export type BoardProps = {
  project?: Project
  view: string
  quest: string
  live?: State
  tasks?: Task[]
  now?: number
  onGo?: (to: string) => void
}

export function Board({
  project,
  view,
  quest,
  live: propLive,
  tasks: propTasks,
  now: propNow,
  onGo,
}: BoardProps) {
  const liveStore = useLive()
  const allTasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const allTasks = propTasks ?? allTasksStore
  const nav = onGo ?? go
  const guest = live.me?.role === "guest"
  const owner = isOwner(live.me)
  const archived = !!project?.archived
  const visibleTabs = useMemo(
    () => (owner ? BOARD_TABS : BOARD_TABS.filter(t => t.id !== "todo")),
    [owner],
  )
  const tab = !guest && project && visibleTabs.some(t => t.id === view) ? view : "board"
  const base = `w/${project!.id}`
  const projectId = project?.id

  const allCounts = liveCounts(live, allTasks, propNow)

  const notes = useMemo(
    () =>
      live.message
        .filter(m =>
          m.from === "you"
          && m.note === "open"
          && !m.wake
          && (owner || !m.todo)
          && m.project === projectId,
        )
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
    [live.message, projectId, owner],
  )

  const dueTodosCount = useMemo(
    () =>
      !owner || !projectId
        ? 0
        : dueCount(live.todo.filter(t => t.project === projectId)),
    [live.todo, owner, projectId],
  )

  const boardTabs = useMemo(
    () =>
      visibleTabs.map(t =>
        t.id === "todo"
          ? { ...t, count: dueTodosCount > 0 ? dueTodosCount : undefined, tone: "run" as const }
          : t,
      ),
    [visibleTabs, dueTodosCount],
  )

  const suggestions = useMemo(
    () =>
      guest
        ? []
        : live.message
            .filter(m => m.project === projectId && m.suggest?.state === "open")
            .sort((a, b) => b.at - a.at),
    [live.message, guest, projectId],
  )

  const boardQuests = useMemo(
    () => live.quest.filter(q => q.project === projectId),
    [live.quest, projectId],
  )

  const boardLeaders = useMemo(
    () => (projectId ? live.leader.filter(l => l.project === projectId) : live.leader),
    [live.leader, projectId],
  )

  return (
    <div className="gb-shell">
      <style>{boardCss}</style>
      {tab === "leaders" && <style>{heroesCss}</style>}
      {tab === "trophies" && <style>{trophiesCss}</style>}
      <header className="gb-topbar bar-top">
        <Button
          kind="quiet"
          size="sm"
          className="back"
          aria-label="Back to the map"
          icon={<Glyph name="back" size={16} />}
          onClick={() => nav(base)}
        >
          Map
        </Button>
        {!guest && project && (
          <span className="board-brand" role="img" aria-label={project.name} title={project.name}>
            <Tile kind="workspace" id={project.id} size={24} />
          </span>
        )}
        {guest ? (
          <h2 className="gb-topbar-title">Quests</h2>
        ) : (
          <div className="gb-topbar-tabs">
            <Tabs
              items={boardTabs}
              value={tab}
              onChange={id => nav(`${base}/${id}`)}
              label="Board sections"
            />
          </div>
        )}
      </header>

      <div className="gb-panel panel">
        {archived && (
          <div className="gb-archived archived-bar" role="status" style={{ marginBottom: 8 }}>
            <p>
              This workspace is archived. Nothing runs.
            </p>
            {!guest && (
              <Button
                kind="main"
                size="sm"
                onClick={() => order("project", { id: project!.id, archived: false })}
              >
                Bring it back
              </Button>
            )}
          </div>
        )}

        {tab === "todo" && owner && project ? <TodoTab project={project} />
          : tab === "leaders" ? <Leaders project={project!} chosen={quest} />
          : tab === "trophies" ? <TrophyHall project={project!} />
          : <QuestsView
          quests={boardQuests}
          allQuests={live.quest}
          tasks={allTasks}
          leaders={boardLeaders}
          projects={live.project}
          servers={live.server}
          notes={notes}
          todos={owner ? live.todo : undefined}
          messages={live.message}
          suggestions={suggestions}
          routines={live.routine}
          settings={live.settings[0]}
          counts={allCounts}
          users={live.user}
          me={live.me}
          chosen={quest}
          guest={guest}
         
          project={project}
          connected={live.state === "open"}
          wrong={live.wrong}
          now={propNow}
          onGo={nav}
          onHistory={project ? () => nav(`w/${project.id}/history`) : undefined}
          onOpenQuest={q => nav(questPath(q))}
        />}
      </div>

      <TipAnnouncer />
      <KeysHelp />
    </div>
  )
}

export const BoardView = Board
