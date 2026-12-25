/**
 * Pure decisions about the line of quests: who waits for whom, how many may run, and in which order. No store, no git.
 */
import { firstGroup, orderGroup } from "./first.ts"
import { WAIT_PLACE } from "./status.ts"
import type { QuestState } from "./types.ts"

export { WAIT_PLACE }

export const MIN_RUNNING = 6
export const HOUR_MS = 60 * 60 * 1_000

export type LineQuest = {
  id: string
  n: number
  project: string
  state: QuestState
  at: number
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
  replanned?: boolean
  anyway?: boolean
  behind?: number[]
  /** Quest numbers named in this quest's wish (buildsOnNumbers). */
  buildsOn?: number[]
  /** Quest numbers that must land on main before this quest (quest.after). */
  after?: number[]
  /** Marked "This one first". */
  first?: { at: number; with: number[] }
  /** Moved up for this marked quest number. */
  firstFor?: number
  /** True when the quest's workspace is archived. */
  archived?: boolean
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

/** Whether a quest really works right now: begun, in an active state, not archived, and not itself held. */
export function reallyWorking(
  q: Pick<LineQuest, "state" | "replanned" | "begun" | "anyway" | "behind" | "archived">,
): boolean {
  return !q.archived && q.begun && isActiveState(q) && !isHeld(q)
}

/** Whether another quest may begin given global running count, server headroom (agentsFit), and begun quests without a live agent yet. */
export function hasPlace(running: number, agentsFit: number, starting: number): boolean {
  return running < MIN_RUNNING || Math.floor(agentsFit / 2) - starting > 0
}

/** Order of waiting quests: one-task quests or waited over an hour since `ready` first, then oldest by `at`, then by number. */
export function compareLine(
  a: Pick<LineQuest, "n" | "at" | "ready" | "tasks">,
  b: Pick<LineQuest, "n" | "at" | "ready" | "tasks">,
  now: number,
): number {
  const pa = a.tasks === 1 || (a.ready !== undefined && now - a.ready > HOUR_MS) ? 0 : 1
  const pb = b.tasks === 1 || (b.ready !== undefined && now - b.ready > HOUR_MS) ? 0 : 1
  return pa - pb || a.at - b.at || a.n - b.n
}

/** Quests named in a quest's wish or `after` that are still open (not delivered, stopped, or stuck after pushing). */
export function namedBlockers<T extends Pick<LineQuest, "id" | "n" | "project" | "state" | "buildsOn" | "after" | "pushed">>(
  q: T,
  allQuests: readonly T[],
): T[] {
  const nums = q.buildsOn
  const after = q.after
  if (!nums?.length && !after?.length) return []
  const byWords = nums?.length ? new Set(nums) : undefined
  const byAfter = after?.length ? new Set(after) : undefined
  return allQuests
    .filter(o =>
      o.project === q.project
      && o.id !== q.id
      && ((byWords?.has(o.n) && o.n < q.n) || (byAfter?.has(o.n) && o.n !== q.n))
      && !isEnded(o.state)
      && !(o.state === "stuck" && !!o.pushed),
    )
    .sort((a, b) => a.n - b.n)
}

/**
 * Decides in one synchronous pass which unbegun `working` quests may begin now,
 * which are held behind a quest that they build on, and which wait for a free place.
 * Shared files are no reason to wait: that made quests stand in line for hours. Git joins most of it by itself, and a clash is solved once, before the Angel.
 */
export function decideLine(
  allQuests: readonly LineQuest[],
  opts: { now: number; agentsFit: (project: string) => number },
): LineDecision[] {
  const rawCandidates = allQuests.filter(q => !q.archived && q.state === "working" && !q.begun && q.tasks > 0)
  if (!rawCandidates.length) return []
  const group = firstGroup(allQuests)
  const cmp = (a: LineQuest, b: LineQuest) => compareLine(a, b, opts.now)
  const inGroup = group.groupIds.size
    ? orderGroup(rawCandidates.filter(q => group.groupIds.has(q.id)), allQuests, cmp)
    : []
  const others = rawCandidates.filter(q => !group.groupIds.has(q.id)).sort(cmp)
  const candidates = [...inGroup, ...others]

  let running = 0
  let starting = 0
  for (const o of allQuests) {
    if (!reallyWorking(o)) continue
    running++
    if (!o.liveAgent) starting++
  }

  const fitCache = new Map<string, number>()
  const fitOf = (project: string) => {
    let f = fitCache.get(project)
    if (f === undefined) { f = opts.agentsFit(project); fitCache.set(project, f) }
    return f
  }

  const decisions: LineDecision[] = []
  const admit = (q: LineQuest) => {
    decisions.push({ id: q.id, action: "admit" })
    running++
    starting++
  }

  for (const q of candidates) {
    if (q.anyway) {
      admit(q)
      continue
    }
    const named = namedBlockers(q, allQuests)
    if (named.length) {
      decisions.push({
        id: q.id,
        action: "named",
        blockers: named.map(o => o.n),
        stuck: named.filter(o => o.state === "stuck").map(o => o.n),
      })
      continue
    }
    if (!hasPlace(running, fitOf(q.project), starting)) {
      decisions.push({ id: q.id, action: "room" })
      continue
    }
    admit(q)
  }

  return decisions
}
