/**
 * Pure decisions about the line of quests: who waits for whom, how many may run, and in which order. No store, no git.
 */
import { projectOrder } from "./project-first.ts"
import { firstGroup, orderGroup } from "./first.ts"
import { WAIT_PLACE } from "./status.ts"
import type { QuestPriority, QuestState } from "./types.ts"

export { WAIT_PLACE }

export const HOUR_MS = 60 * 60 * 1_000

export type LineQuest = {
  id: string
  n: number
  project: string
  state: QuestState
  at: number
  priority?: QuestPriority
  ended?: number
  ready?: number
  pushed?: number
  files?: string[]
  /** Number of tasks in this quest's plan. */
  tasks: number
  /** How many of its tasks are not done yet. */
  open?: number
  hard?: number
  /** True when the quest has begun work (hasBegun or the `began` mark). */
  begun: boolean
  /** True when the quest currently has at least one live agent (leader, judge, task run or check). */
  liveAgent?: boolean
  waitingOnOwner?: boolean
  /** An earlier builder launch still needs confirmation on its original worker. */
  pendingBuilder?: boolean
  /** Already started, but must reclaim its files after Pause. */
  resuming?: boolean
  replanned?: boolean
  anyway?: boolean
  behind?: number[]
  /** Quest numbers named in this quest's wish (buildsOnNumbers). */
  buildsOn?: number[]
  /** Quest numbers that must land on main before this quest (quest.after). */
  after?: number[]
  projectFirst?: boolean
  /** Marked "This one first" across workspaces. */
  first?: { at: number; with: number[] }
  /** Moved up for this marked quest number. */
  firstFor?: number
  /** True when the quest's workspace is archived. */
  archived?: boolean
  /** True when the quest only waits on open agent questions (holds back no overlapping quests). */
  onlyQuestions?: boolean
  /** True when the quest is in the fast lane (never waits behind others and never holds others). */
  small?: boolean
  /** Made by Ichor out of leftovers. Every wish of a person goes first. */
  low?: boolean
}

export type LineDecision =
  | { id: string; action: "admit" }
  | { id: string; action: "named"; blockers: number[]; stuck: number[] }
  | { id: string; action: "room" }

const isEnded = (state: QuestState) => state === "delivered" || state === "stopped"

export function isActiveState(q: Pick<LineQuest, "state" | "replanned">): boolean {
  return q.state === "working" || q.state === "judging" || q.state === "pushing" || (q.state === "planning" && !!q.replanned)
}

export function isHeld(q: Pick<LineQuest, "anyway" | "behind">): boolean {
  return !q.anyway && !!(q.behind?.length)
}

/** Paused, stopped and stuck quests work as long as an agent of theirs still does. */
export function reallyWorking(
  q: Pick<LineQuest, "state" | "replanned" | "begun" | "onlyQuestions" | "liveAgent" | "resuming" | "anyway" | "behind" | "archived" | "small">,
): boolean {
  if (q.archived || q.small || q.state === "delivered") return false
  if (q.state === "paused" || q.state === "stopped" || q.state === "stuck") return !!q.liveAgent
  return !q.onlyQuestions && q.begun && isActiveState(q) && (!!q.liveAgent || (!q.resuming && !isHeld(q)))
}

/** Whether another quest may begin. Only memory counts: `agentsFit` more agents fit, and quests that have just begun take one each. */
export function hasPlace(agentsFit: number, starting: number): boolean {
  return agentsFit - starting > 0
}

const rank: Record<QuestPriority, number> = { critical: 0, high: 1, normal: 2, low: 3 }
type Request = Pick<LineQuest, "n" | "at" | "ready" | "priority" | "low"> & Partial<Pick<LineQuest, "state" | "tasks">>

export function startRank(q: Request, now: number) {
  // Before a plan exists there is no ready timestamp. Editing priority changes neither clock.
  const since = q.state === "posted" ? q.at : q.ready ?? (q.state === "planning" ? q.at : undefined)
  return since !== undefined && now - since > HOUR_MS ? -1 : rank[q.priority ?? "normal"]
}

/** Generated leftovers stay behind every personal request, including protected and Low requests. */
export function compareLine(a: Request, b: Request, now: number): number {
  return Number(!!a.low) - Number(!!b.low) || startRank(a, now) - startRank(b, now) || a.at - b.at || a.n - b.n
}

/** Quests named in a quest's wish or `after` that are still open (not delivered, stopped, small, or stuck after pushing). */
export function namedBlockers<T extends Pick<LineQuest, "id" | "n" | "project" | "state" | "buildsOn" | "after" | "pushed" | "small">>(
  q: T,
  allQuests: readonly T[],
): T[] {
  if (q.small) return []
  const nums = q.buildsOn
  const after = q.after
  if (!nums?.length && !after?.length) return []
  const byWords = nums?.length ? new Set(nums) : undefined
  const byAfter = after?.length ? new Set(after) : undefined
  return allQuests
    .filter(o =>
      o.project === q.project
      && !o.small
      && o.id !== q.id
      && ((byWords?.has(o.n) && o.n < q.n) || (byAfter?.has(o.n) && o.n !== q.n))
      && !isEnded(o.state)
      && !(o.state === "stuck" && !!o.pushed),
    )
    .sort((a, b) => a.n - b.n)
}

/**
 * Who may begin now: a quest that builds on another waits for it, and all others only for memory. The same files are no reason to wait: that
 * held 17 quests, and the oldest wish of the owner, behind quests that were minutes old (26 December 2026). Git joins most of it, and what
 * clashes is solved once, at the end.
 */
export function decideLine(
  allQuests: readonly LineQuest[],
  opts: { now: number; agentsFit: (project: string) => number | { slots: number; workers: ReadonlySet<string> } },
): LineDecision[] {
  const rawCandidates = allQuests.filter(q => !q.archived && !q.small && (
    q.resuming ? !q.liveAgent && isActiveState(q) : q.state === "working" && !q.begun && q.tasks > 0
  ))
  if (!rawCandidates.length) return []
  const group = firstGroup(allQuests)
  const cmp = (a: LineQuest, b: LineQuest) => compareLine(a, b, opts.now)
  const inGroup = group.groupIds.size
    ? orderGroup(rawCandidates.filter(q => group.groupIds.has(q.id)), allQuests, cmp)
    : []
  const others = rawCandidates.filter(q => !group.groupIds.has(q.id)).sort(cmp)
  const candidates = [...inGroup, ...projectOrder(others, allQuests)]

  const decisions: LineDecision[] = []
  const starting = new Map<string, number>()
  const reserve = (project: string) => starting.set(project, (starting.get(project) ?? 0) + 1)
  for (const o of allQuests) {
    if (!reallyWorking(o) || o.liveAgent) continue
    // Neither an owner decision nor checking an earlier launch needs a new
    // builder slot. Ready siblings still compete in the normal builder round.
    if (o.state === "working" && (o.waitingOnOwner || o.pendingBuilder)) continue
    if (o.state === "working" || o.state === "judging") reserve(o.project)
  }

  const fitCache = new Map<string, ReturnType<typeof opts.agentsFit>>()
  const fitOf = (project: string) => {
    let f = fitCache.get(project)
    if (f === undefined) { f = opts.agentsFit(project); fitCache.set(project, f) }
    return f
  }
  // Until dispatch chooses a worker, count each start against every pool it
  // could use. A numeric capacity (as in a replay) means one shared pool.
  // Capacity is fixed for this pass and reservations only grow.
  const full = new Set<string>()
  const roomFor = (project: string) => {
    if (full.has(project)) return false
    const fit = fitOf(project)
    const slots = typeof fit === "number" ? fit : fit.slots
    let held = 0
    for (const [other, count] of starting) {
      const pool = fitOf(other)
      if (project === other || typeof fit === "number" || typeof pool === "number" ||
          !pool.workers.isDisjointFrom(fit.workers)) held += count
      if (held >= slots) break
    }
    if (hasPlace(slots, held)) return true
    full.add(project)
    return false
  }

  for (const q of candidates) {
    const named = q.anyway ? [] : namedBlockers(q, allQuests)
    const inPriority = group.groupIds.has(q.id)
    if (named.length) {
      if (
        inPriority
        && named.every(o => o.state === "pushing")
        && roomFor(q.project)
      ) {
        reserve(q.project)
      }
      decisions.push({
        id: q.id,
        action: "named",
        blockers: named.map(o => o.n),
        stuck: named.filter(o => o.state === "stuck").map(o => o.n),
      })
      continue
    }
    if (!q.anyway && !roomFor(q.project)) {
      decisions.push({ id: q.id, action: "room" })
      continue
    }
    decisions.push({ id: q.id, action: "admit" })
    reserve(q.project)
  }

  return decisions
}
