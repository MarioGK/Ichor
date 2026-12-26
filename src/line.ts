/**
 * Pure decisions about the line of quests: who waits for whom, how many may run, and in which order. No store, no git.
 */
import { WAIT_PLACE } from "./status.ts"
import type { QuestState } from "./types.ts"

export { WAIT_PLACE }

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

/** Whether a quest really works right now: begun, in an active state, not archived, not small, not itself held, and not waiting only on questions. */
export function reallyWorking(
  q: Pick<LineQuest, "state" | "replanned" | "begun" | "anyway" | "behind" | "archived" | "onlyQuestions" | "small">,
): boolean {
  return !q.archived && !q.small && q.begun && isActiveState(q) && !isHeld(q) && !q.onlyQuestions
}

/** Whether another quest may begin. Only memory counts: `agentsFit` more agents fit, and quests that have just begun take one each. */
export function hasPlace(agentsFit: number, starting: number): boolean {
  return agentsFit - starting > 0
}

/** Order of waiting quests: one-task quests or waited over an hour since `ready` first, then oldest by `at`, then by number. */
export function compareLine(
  a: Pick<LineQuest, "n" | "at" | "ready" | "tasks" | "low">,
  b: Pick<LineQuest, "n" | "at" | "ready" | "tasks" | "low">,
  now: number,
): number {
  const pa = a.tasks === 1 || (a.ready !== undefined && now - a.ready > HOUR_MS) ? 0 : 1
  const pb = b.tasks === 1 || (b.ready !== undefined && now - b.ready > HOUR_MS) ? 0 : 1
  return Number(!!a.low) - Number(!!b.low) || pa - pb || a.at - b.at || a.n - b.n
}

/** Quests named in a quest's wish that are still open (not delivered, stopped, small, or stuck after pushing). */
export function namedBlockers<T extends Pick<LineQuest, "id" | "n" | "project" | "state" | "buildsOn" | "pushed" | "small">>(
  q: T,
  allQuests: readonly T[],
): T[] {
  if (q.small) return []
  const nums = q.buildsOn
  if (!nums?.length) return []
  const wanted = new Set(nums)
  return allQuests
    .filter(o =>
      o.project === q.project
      && !o.small
      && o.n < q.n
      && wanted.has(o.n)
      && !isEnded(o.state)
      && !(o.state === "stuck" && !!o.pushed),
    )
    .sort((a, b) => a.n - b.n)
}

/**
 * Decides in one synchronous pass which unbegun `working` quests may begin now,
 * which are held behind a quest that they build on, and which wait because memory is short on every server.
 * Shared files are no reason to wait: that made quests stand in line for hours. Git joins most of it by itself, and a clash is solved once, before the Angel.
 */
export function decideLine(
  allQuests: readonly LineQuest[],
  opts: { now: number; agentsFit: (project: string) => number },
): LineDecision[] {
  const candidates = allQuests
    .filter(q => !q.archived && !q.small && q.state === "working" && !q.begun && q.tasks > 0)
    .sort((a, b) => compareLine(a, b, opts.now))
  if (!candidates.length) return []

  let starting = allQuests.filter(o => reallyWorking(o) && !o.liveAgent && o.state === "working").length

  const fitCache = new Map<string, number>()
  const fitOf = (project: string) => {
    let f = fitCache.get(project)
    if (f === undefined) { f = opts.agentsFit(project); fitCache.set(project, f) }
    return f
  }

  const decisions: LineDecision[] = []
  const admit = (q: LineQuest) => {
    decisions.push({ id: q.id, action: "admit" })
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
    if (!hasPlace(fitOf(q.project), starting)) {
      decisions.push({ id: q.id, action: "room" })
      continue
    }
    admit(q)
  }

  return decisions
}
