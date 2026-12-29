/**
 * Pure glance, ETA, chain-grouping, done-splitting, and telemetry logic for the Quest Board.
 */
import { pickFirst } from "../../../first.ts"
import { isMultiRepo } from "../../../repos.ts"
import type { ModelNames } from "../../../model-words.ts"
import {
  eta,
  say,
  steps,
  type EtaPresentation,
  type QuestEta,
  type QuestStep,
  type Status,
  type StatusGroup,
  type Usual,
} from "../../../status.ts"
import type {
  Leader,
  Message,
  Project,
  Quest,
  Routine,
  Server,
  Task,
} from "../../../types.ts"
import { counts, type AgentEntry } from "../../counts.ts"
import { over } from "../../ui.tsx"
import { confirmedDelivery, deliveryLabel } from "../delivery.ts"
import { questGlance, type EtaModel, passedFirstTry } from "../glance.ts"
import {
  formatEta,
  formatMs,
  type ProgressParts,
  type QuestGlance,
  type Tone,
} from "../kit.tsx"
import { angelWords } from "./art.tsx"
import { capacityDelayed } from "./capacity.ts"
import { multiRepoCountLabel, repoSummaryTip } from "../repo-ui.ts"

export type StateFilter = "all" | StatusGroup

export const formatAboutEta = formatEta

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

export function toneFor(q: Quest, status: Status, owner: boolean, live?: string): Tone {
  if (owner && status.needs) return "you"
  if (q.state === "stuck") return !owner ? "bad" : status.group === "run" ? "run" : status.group === "wait" ? "wait" : "bad"
  if (q.state === "delivered") return confirmedDelivery(q, live) ? "done" : "calm"
  if (q.state === "stopped") return "calm"
  if (status.group === "run") return "run"
  if (status.group === "wait") return "wait"
  return status.group === "you" ? "you" : "calm"
}

/** Keep older rows and Priorities on the same release terms as today's results. */
export function boardState(q: Quest, state: string, live?: string): string {
  if (q.state === "delivered") return deliveryLabel(q, live)
  if (!live && q.state === "push?" && state === "Ready for live") return "Ready to deliver"
  if (!live && q.state === "pushing" && state === "Going live") return "Delivering"
  return angelWords(state)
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
    precomputedStatus?: Status
    compact?: boolean
    owner: boolean
    locked?: boolean
    now: number
  },
): { glance: QuestGlance; status: Status; qSteps: QuestStep[]; parts: ProgressParts } {
  const rawStatus = (opts.precomputedStatus && !opts.modelNames)
    ? opts.precomputedStatus
    : say(q, [...qTasks], {
        modelNames: opts.modelNames,
        guest: !opts.owner,
        ask: opts.project ? opts.project.push === "ask" : undefined,
        live: opts.project?.live,
        archived: !!opts.locked,
        title: opts.titleOf,
        now: opts.now,
      })
  const status: Status = {
    ...rawStatus,
    now: angelWords(rawStatus.now),
    next: angelWords(rawStatus.next),
    you: angelWords(rawStatus.you),
    ...(rawStatus.act?.what === "go" && {
      act: { ...rawStatus.act, label: "Start" },
      next: q.small ? "The builder starts once you approve." : "The team starts building once you approve.",
      you: q.small ? "Choose Start to approve." : "Review the plan and choose Start.",
    }),
  }
  const doneCompact = opts.compact && (q.state === "delivered" || q.state === "stopped")
  const live = q.state === "delivered" ? confirmedDelivery(q, opts.project?.live) : !!opts.project?.live
  const qSteps = doneCompact
    ? []
    : steps(q, [...qTasks], opts.now).map(s => {
        if (s.step === "judge") return { ...s, label: "Angel" }
        if (s.step === "live" && !live) return { ...s, label: q.report ? "Answer" : "Deliver" }
        return s
      })
  const { parts } = doneCompact
    ? { parts: { done: 1, active: 0, repair: 0, total: 1 } }
    : questProgress(q, qTasks, qSteps)
  const tone = toneFor(q, status, opts.owner, opts.project?.live)
  if (doneCompact) {
    return {
      glance: {
        id: q.id,
        n: q.n,
        title: q.title,
        gets: angelWords(status.now),
        state: boardState(q, "Stopped", opts.project?.live),
        tone,
        progress: 1,
        now: [],
        left: [],
        done: [],
        stats: [],
      },
      status,
      qSteps,
      parts,
    }
  }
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
  const etaVal = opts.owner && status.group === "run" ? rawGlance.eta : undefined
  const glance: QuestGlance = {
    // A spread would build the full history and stats for every collapsed card.
    id: rawGlance.id,
    n: rawGlance.n,
    title: rawGlance.title,
    ...(rawGlance.sigil && { sigil: rawGlance.sigil }),
    ...(rawGlance.you && { you: rawGlance.you }),
    ...(rawGlance.why && { why: rawGlance.why }),
    progress: rawGlance.progress,
    get left() { return rawGlance.left },
    get done() { return rawGlance.done },
    get stats() { return rawGlance.stats },
    gets: angelWords(rawGlance.gets),
    state: boardState(q, rawGlance.state, opts.project?.live),
    now: rawGlance.now.map(w => ({ ...w, who: angelWords(w.who), does: angelWords(w.does) })),
    tone,
    eta: etaVal,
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

export function resolveActiveFirst(allQuests?: readonly Quest[], archived?: ReadonlySet<string>): Quest | undefined {
  return allQuests?.length ? pickFirst(allQuests, archived ? { archived } : undefined) : undefined
}

export function isFirstActive(q: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): boolean {
  if (!owner || !q.first || over(q)) return false
  if (allQuests?.length && allQuests.some(x => x.id === q.id)) return activeFirst?.id === q.id
  return true
}

export function isMovedUpActive(q: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): boolean {
  if (!owner || q.firstFor === undefined || q.first || over(q)) return false
  if (activeFirst && allQuests?.some(x => x.id === q.id)) {
    return activeFirst.project === q.project && activeFirst.n === q.firstFor
  }
  return true
}

export function waitingPriority(q: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): number {
  if (isFirstActive(q, owner, activeFirst, allQuests)) return 0
  if (isMovedUpActive(q, owner, activeFirst, allQuests)) return 1
  return 2
}

export function compareWaiting(a: Quest, b: Quest, owner: boolean, activeFirst?: Quest, allQuests?: readonly Quest[]): number {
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
  if (!waitingQuests.length) return []
  const owner = opts?.owner ?? true
  const activeFirst = owner ? resolveActiveFirst(allQuests, opts?.archived) : undefined
  // The priority override is global, but blocker numbers are local to a workspace.
  const byProject = new Map<string, Map<number, Quest>>()
  for (const q of waitingQuests) {
    if (!byProject.has(q.project)) byProject.set(q.project, new Map())
  }
  for (const q of allQuests) {
    if (q.n !== undefined) byProject.get(q.project)?.set(q.n, q)
  }

  const chains = new Map<string, { blockerN: number; blockerQuest?: Quest; quests: Quest[]; extras: Set<number> }>()
  const singles: Quest[] = []

  for (const q of waitingQuests) {
    const behind = !q.anyway && q.behind?.length ? [...new Set(q.behind)].filter(Number.isFinite) : []
    if (!behind.length) {
      singles.push(q)
      continue
    }
    const byN = byProject.get(q.project)!
    const openBlockers = behind.filter(n => {
      const bq = byN.get(n)
      return !bq || !over(bq)
    })
    const effective = (openBlockers.length ? openBlockers : behind).sort((a, b) => a - b)
    const primary = effective[0]!
    const key = `chain:${q.project}:${primary}`
    let bucket = chains.get(key)
    if (!bucket) chains.set(key, bucket = { blockerN: primary, blockerQuest: byN.get(primary), quests: [], extras: new Set() })
    bucket.quests.push(q)
    for (const other of effective.slice(1)) bucket.extras.add(other)
  }

  type RankedGroup = { group: WaitChainGroup; rank: number; movedN: number; size: number; keyN: number }
  const ranked: RankedGroup[] = []

  for (const [key, bucket] of chains.entries()) {
    const { blockerN, blockerQuest } = bucket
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
          key,
          blockerN,
          blockerQuest,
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

export type BoardForecast = {
  short: string
  middle: number
  target: EtaPresentation["target"]
  quest: Quest
  atMostOnly?: boolean
}

const SHORT_ETA_RE = /^(?:about|at most) (?:(?:[1-9]|[1-5]\d) min|[1-9]\d* h(?: (?:[1-9]|[1-5]\d))?)$/

function formatEtaMinutes(mins: number): string {
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const rem = mins % 60
  return rem ? `${h} h ${rem}` : `${h} h`
}

function validBoardForecast(q: Quest, est: QuestEta | undefined): BoardForecast | undefined {
  if (!est || est.known !== true) return undefined
  if (!Number.isFinite(est.middle) || est.middle <= 0) return undefined
  if (typeof est.short !== "string") return undefined
  const short = est.short.trim()
  if (!short || short !== est.short) return undefined
  const pres = est.shortPresentation
  if (!pres || pres.quest !== q.id || pres.start !== "shown") return undefined
  if (pres.target !== "live" && pres.target !== "done") return undefined
  const atMost = est.atMostOnly === true
  const mins = atMost ? pres.upperMin : pres.middleMin
  if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0 || !Number.isInteger(mins)) return undefined
  if (atMost && pres.middleMin !== undefined) return undefined
  if (!atMost && pres.upperMin !== undefined) return undefined
  if (short !== `${atMost ? "at most" : "about"} ${formatEtaMinutes(mins)}`) return undefined
  return { short, middle: est.middle, target: pres.target, quest: q, ...(atMost && { atMostOnly: true }) }
}

export type BoardTelemetry = {
  items: TelemetryItem[]
  activeAgents: number
  activeChecks: number
  activeHostSteps: number
  todayLiveCount: number
  firstTryPct?: number
  medianMs?: number
  nextLive?: BoardForecast
  issues: {
    stuck: number
    failedNotes: number
    modelLimits: number
    total: number
    summary: string
  }
}

/** True when a running quest is actively compiling/testing in Ichor without an active Angel thread. */
function isActiveHostCheck(q: Quest, qTasks: readonly Task[]): boolean {
  const judgeActive = !!(q.judge && q.judge.ended === undefined)
  const last = q.events?.at(-1)
  if (!judgeActive && (q.state === "judging" || q.state === "pushing") && last?.what === "step" && last.step === "test") {
    return true
  }
  if (q.proofs?.some(p => p.state === "runs")) return true
  return qTasks.some(t => t.proofs?.some(p => p.state === "runs"))
}

/** Computes plain-word developer telemetry ("5 agents active", "usually 35 min"), conditional capacity delay warning, and calibrated next-live ETA. */
export function computeBoardTelemetry({
  quests,
  tasksByQuest,
  project,
  projectById,
  notes,
  usualMap,
  agents,
  runningQuests,
  routines,
  now,
}: {
  quests: readonly Quest[]
  tasksByQuest: ReadonlyMap<string, Task[]>
  servers?: readonly Server[]
  project?: Project
  projectById?: ReadonlyMap<string, Project>
  notes: readonly Message[]
  usualMap?: Usual
  model?: EtaModel
  agents?: readonly AgentEntry[]
  runningQuests?: readonly Quest[]
  routines?: readonly Routine[]
  now: number
}): BoardTelemetry {
  const scopedQuests = project ? quests.filter(q => q.project === project.id) : quests
  const fallbackCounts = agents && runningQuests
    ? undefined
    : counts({
        projects: project ? [project] : [],
        quests: scopedQuests,
        tasks: [...tasksByQuest.values()].flat(),
        routines,
        now,
      })
  const fallbackScope = fallbackCounts ? (project ? fallbackCounts.forProject(project.id) : fallbackCounts.all) : undefined
  const activeAgentList = agents ?? fallbackScope!.agents
  const runningList = runningQuests ?? fallbackScope!.runningQuests
  const byModel = new Map<string, number>()
  for (const a of activeAgentList) {
    const m = a.model || "default"
    byModel.set(m, (byModel.get(m) ?? 0) + 1)
  }
  const activeAgents = activeAgentList.length
  const activeAgentQuestIds = new Set<string>()
  for (const a of activeAgentList) {
    if (a.questId) activeAgentQuestIds.add(a.questId)
  }
  let activeChecks = 0
  let activeHostSteps = 0
  for (const q of runningList) {
    const qTasks = tasksByQuest.get(q.id) ?? []
    if (isActiveHostCheck(q, qTasks)) activeChecks++
    else if (!activeAgentQuestIds.has(q.id)) activeHostSteps++
  }

  const modelPairs = [...byModel.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const agentWord = `${activeAgents} ${activeAgents === 1 ? "agent" : "agents"}`
  const checkWord = `${activeChecks} ${activeChecks === 1 ? "check" : "checks"}`
  const hostWord = `${activeHostSteps} in Ichor`
  const agentsText = activeAgents > 0
    ? (activeChecks > 0 ? `${agentWord} · ${checkWord}` : `${agentWord} active`)
    : activeChecks > 0
      ? `${checkWord} · 0 agents`
      : activeHostSteps > 0
        ? `${hostWord} · 0 agents`
        : "0 agents"
  const agentsTitle = activeAgents > 0 && activeChecks > 0
    ? "Agents and checks"
    : activeAgents === 0 && activeChecks > 0
      ? "Active checks"
      : activeAgents === 0 && activeHostSteps > 0
        ? "Active Ichor steps"
        : "Agents at work"
  const tipParts: string[] = []
  if (activeAgents > 0) tipParts.push(modelPairs.map(([m, c]) => `${m} ×${c}`).join(" · "))
  else if (activeChecks > 0 || activeHostSteps > 0) tipParts.push("No agents running right now.")
  if (activeChecks > 0) {
    tipParts.push(`${activeChecks} ${activeChecks === 1 ? "quest" : "quests"} compiling and testing in Ichor.`)
  }
  if (activeHostSteps > 0) {
    tipParts.push(`${activeHostSteps} ${activeHostSteps === 1 ? "quest" : "quests"} in an Ichor join or release step.`)
  }
  const agentsTip = tipParts.length
    ? tipParts.join(" ")
    : "No agents working on this board right now."
  const agentsTone: Tone = activeAgents > 0 || activeChecks > 0 || activeHostSteps > 0 ? "run" : "calm"

  const capacityWaiting = scopedQuests.some(capacityDelayed)

  const delivered = scopedQuests.filter(q => q.state === "delivered")
  const todayDelivered = delivered.filter(q =>
    confirmedDelivery(q, (project ?? projectById?.get(q.project))?.live) && isSameDay(q.ended!, now))
  const todayText = `${todayDelivered.length} live today`
  const todayTip = todayDelivered.length
    ? `Went live today: ${todayDelivered.slice(0, 6).map(q => `#${q.n} ${q.title}`).join(", ")}${todayDelivered.length > 6 ? ` (+${todayDelivered.length - 6} more)` : ""}`
    : "No quests have gone live today yet."

  const firstTryCount = delivered.filter(passedFirstTry).length
  const firstTryPct = delivered.length > 0 ? Math.round((firstTryCount / delivered.length) * 100) : undefined
  const firstTryText = firstTryPct !== undefined ? `${firstTryPct}% first try` : "no trials yet"
  const firstTryTip = delivered.length > 0
    ? `${firstTryCount} of ${delivered.length} delivered quests passed the Angel on the first try.`
    : "No delivered quests yet."

  const durations = delivered
    .map(q => (q.ended !== undefined && q.at ? Math.max(0, q.ended - q.at) : undefined))
    .filter((d): d is number => d !== undefined && d > 0)
  const medianMs = median(durations)
  const medianMin = medianMs !== undefined ? Math.max(1, Math.round(medianMs / 60_000)) : undefined
  const medianText = medianMin !== undefined
    ? `usually ${medianMin < 60 ? `${medianMin} min` : formatMs(medianMs!)}`
    : "time unknown"
  const medianTip = medianMs !== undefined
    ? `Median time from wish to completion across ${durations.length} delivered quests.`
    : "Not enough delivered quests to measure usual time."

  // The estimator floors remaining time at one minute, even for malformed live samples.
  const invalidLiveDurs = usualMap?.forecast?.model.liveDurs.some(d => !Number.isFinite(d) || d <= 0)
  let nextLive: BoardForecast | undefined
  for (const q of runningList) {
    const qTasks = tasksByQuest.get(q.id) ?? []
    const est = eta(q, qTasks, usualMap, { now, live: !!project?.live, archived: !!project?.archived })
    if (invalidLiveDurs && est?.step?.step === "live") continue
    const forecast = validBoardForecast(q, est)
    if (!forecast) continue
    if (!nextLive || forecast.middle < nextLive.middle) {
      nextLive = forecast
    }
  }

  const stuck = scopedQuests.filter(q => q.state === "stuck").length
  const modelLimits = scopedQuests.filter(q => !over(q) && !!q.wants).length
  const failedNotes = notes.filter(m => m.state === "failed").length
  const issueParts: string[] = []
  if (stuck > 0) issueParts.push(`${stuck} stuck`)
  if (modelLimits > 0) issueParts.push(`${modelLimits} at model limit`)
  if (failedNotes > 0) issueParts.push(`${failedNotes} ${failedNotes === 1 ? "note" : "notes"} unanswered`)

  const items: TelemetryItem[] = [
    { key: "agents", text: agentsText, title: agentsTitle, tip: agentsTip, tone: agentsTone },
    ...(project && isMultiRepo(project) ? [{
      key: "repos",
      text: multiRepoCountLabel(project),
      title: "Repositories",
      tip: repoSummaryTip(project),
      tone: "calm" as Tone,
    }] : []),
    ...(capacityWaiting ? [{
      key: "capacity",
      text: "Work is waiting for server capacity",
      title: "Capacity delay",
      tip: "Some work on this board is delayed because not enough server capacity is available right now.",
      tone: "bad" as Tone,
    }] : []),
    { key: "today", text: todayText, title: "Live today", tip: todayTip, tone: "calm" },
    { key: "first", text: firstTryText, title: "First-try passes", tip: firstTryTip, tone: "calm" },
    { key: "median", text: medianText, title: "Usual time", tip: medianTip, tone: "calm" },
  ]

  return {
    items,
    activeAgents,
    activeChecks,
    activeHostSteps,
    todayLiveCount: todayDelivered.length,
    firstTryPct,
    medianMs,
    nextLive,
    issues: {
      stuck,
      failedNotes,
      modelLimits,
      total: stuck + failedNotes + modelLimits,
      summary: issueParts.join(", "),
    },
  }
}

export function buildSummarySentence({
  nextLive,
  guest,
}: {
  youCount?: number
  runCount?: number
  waitCount?: number
  chains?: readonly WaitChainGroup[]
  todayCount?: number
  nextLive?: BoardForecast
  guest?: boolean
  openSuggestions?: number
  limitWaits?: number
}): string {
  if (guest || !nextLive) return ""
  if (!Number.isFinite(nextLive.middle) || nextLive.middle <= 0) return ""
  if (nextLive.target !== "live" && nextLive.target !== "done") return ""
  if (typeof nextLive.short !== "string") return ""
  const short = nextLive.short.trim()
  if (short !== nextLive.short || !SHORT_ETA_RE.test(short)) return ""
  const goal = nextLive.target === "done" ? "done" : "live"
  if (short.startsWith("at most ")) {
    const event = goal === "live" ? "release" : "completion"
    return `Next ${event} estimated within ${short.slice("at most ".length)}.`
  }
  return `Next ${goal} in ${short}.`
}
