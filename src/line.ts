/**
 * Pure decisions about the line of quests: who waits for whom, how many may run, and in which order. No store, no git.
 */
import { firstGroup, orderGroup } from "./first.ts"
import { cleanPath, covers, IGNORED_PATH, touches } from "./leaders.ts"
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
  /** Already started, but must reclaim its files after Pause. */
  resuming?: boolean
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
  /** True when the quest is in the fast lane (never waits behind others and never holds others). */
  small?: boolean
  /** Made by Ichor out of leftovers. Every wish of a person goes first. */
  low?: boolean
}

export type LineDecision =
  | { id: string; action: "admit" }
  | { id: string; action: "named"; blockers: number[]; stuck: number[] }
  | { id: string; action: "files"; blockers: number[] }
  | { id: string; action: "room" }

const isEnded = (state: QuestState) => state === "delivered" || state === "stopped"

export function isActiveState(q: Pick<LineQuest, "state" | "replanned">): boolean {
  return q.state === "working" || q.state === "judging" || q.state === "pushing" || (q.state === "planning" && !!q.replanned)
}

export function isHeld(q: Pick<LineQuest, "anyway" | "behind">): boolean {
  return !q.anyway && !!(q.behind?.length)
}

/** Pause, stop and stuck let any still-live writer finish before releasing its files. */
export function reallyWorking(
  q: Pick<LineQuest, "state" | "replanned" | "begun" | "liveAgent" | "resuming" | "anyway" | "behind" | "archived" | "small">,
): boolean {
  if (q.archived || q.small || q.state === "delivered") return false
  if (q.state === "paused" || q.state === "stopped" || q.state === "stuck") return !!q.liveAgent
  return q.begun && !q.resuming && isActiveState(q) && !isHeld(q)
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

const sameFiles = (a: readonly string[], b: readonly string[]) =>
  a.length > 0 && b.length > 0
  && a.every(x => b.some(y => touches(x, y)))
  && b.every(x => a.some(y => touches(x, y)))

/** Only the last twelve delivered plans establish common paths. */
function fileConflicts(quests: readonly LineQuest[]) {
  const rawPaths = new Map<LineQuest, string[]>()
  const rawFiles = (q: LineQuest) => {
    let list = rawPaths.get(q)
    if (!list) {
      list = [...new Set((q.files ?? []).map(cleanPath).filter(f => f && f !== "."))]
      rawPaths.set(q, list)
    }
    return list
  }
  const paths = new Map<LineQuest, string[]>()
  const files = (q: LineQuest) => {
    let list = paths.get(q)
    if (!list) {
      list = rawFiles(q).filter(f => !IGNORED_PATH.test(f))
      paths.set(q, list)
    }
    return list
  }
  const samples = new Map<string, LineQuest[]>()
  const commonPaths = new Map<string, Map<string, boolean>>()
  const common = (project: string, path: string) => {
    let cached = commonPaths.get(project)
    if (!cached) {
      cached = new Map()
      commonPaths.set(project, cached)
    }
    const known = cached.get(path)
    if (known !== undefined) return known
    let sample = samples.get(project)
    if (!sample) {
      sample = quests.filter(q => q.project === project && q.state === "delivered" && files(q).length)
        .sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at) || b.n - a.n)
        .slice(0, 12)
      samples.set(project, sample)
    }
    const matching = sample.filter(q => files(q).some(f => touches(f, path)))
    // A queue targeting the same files cannot make them common, even as its first writers finish.
    const oldest = Math.min(...quests.filter(q => q.project === project && !isEnded(q.state)
      && files(q).some(f => touches(f, path))).map(q => q.at))
    const sameQueue = matching.length > 0
      && matching.every(q => sameFiles(files(q), files(matching[0]!)) && q.ended !== undefined && q.ended >= oldest)
    const result = !sameQueue && matching.length >= 4 && matching.length * 3 > sample.length
      && matching.some(q => files(q).some(f => !touches(f, path))
        || q.ended === undefined || q.ended < oldest)
    cached.set(path, result)
    return result
  }
  return (q: LineQuest, other: LineQuest) => {
    if (q.project !== other.project) return false
    const left = files(q), right = files(other)
    if (!left.length && !right.length) return rawFiles(q).some(a => rawFiles(other).some(b => touches(a, b)))
    if (!left.length || !right.length) return false
    if (sameFiles(left, right)) return true
    return left.some(a => right.some(b => touches(a, b) && !common(q.project, covers(a, b) ? b : a)))
  }
}

/** Reserve special files in priority order, including dependencies and starts in this pass. */
export function decideLine(
  allQuests: readonly LineQuest[],
  opts: { now: number; agentsFit: (project: string) => number },
): LineDecision[] {
  const rawCandidates = allQuests.filter(q => !q.archived && !q.small && !q.resuming && q.state === "working" && !q.begun && q.tasks > 0)
  const rawResumes = allQuests.filter(q => !q.archived && !q.small && q.resuming && isActiveState(q))
  if (!rawCandidates.length && !rawResumes.length) return []
  const group = firstGroup(allQuests)
  const cmp = (a: LineQuest, b: LineQuest) => compareLine(a, b, opts.now)
  const resumes = [
    ...rawResumes.filter(q => group.groupIds.has(q.id)).sort(cmp),
    ...rawResumes.filter(q => !group.groupIds.has(q.id)).sort(cmp),
  ]
  const inGroup = group.groupIds.size
    ? orderGroup(rawCandidates.filter(q => group.groupIds.has(q.id)), allQuests, cmp)
    : []
  const others = rawCandidates.filter(q => !group.groupIds.has(q.id)).sort(cmp)
  const candidates = [...inGroup, ...others]

  const reserved = allQuests.filter(reallyWorking)
  const conflicts = fileConflicts(allQuests)
  const decisions: LineDecision[] = []
  // Reclaim files before new starts, without restarting a partially built branch.
  for (const q of resumes) {
    const inPriority = group.groupIds.has(q.id)
    if (inPriority) reserved.push(q)
    const blockers = reserved.filter(o => o !== q && conflicts(q, o)).map(o => o.n).sort((a, b) => a - b)
    if (blockers.length) decisions.push({ id: q.id, action: "files", blockers })
    else {
      if (!inPriority) reserved.push(q)
      decisions.push({ id: q.id, action: "admit" })
    }
  }
  let starting = reserved.filter(o => !o.liveAgent && (o.state === "working" || o.state === "judging")).length

  const fitCache = new Map<string, number>()
  const fitOf = (project: string) => {
    let f = fitCache.get(project)
    if (f === undefined) { f = opts.agentsFit(project); fitCache.set(project, f) }
    return f
  }

  for (const q of candidates) {
    const named = q.anyway ? [] : namedBlockers(q, allQuests)
    const inPriority = group.groupIds.has(q.id)
    if (inPriority) reserved.push(q)
    if (named.length) {
      const namedIds = new Set(named.map(o => o.id))
      if (
        inPriority
        && named.every(o => o.state === "pushing")
        && !reserved.some(o => o !== q && !namedIds.has(o.id) && conflicts(q, o))
        && hasPlace(fitOf(q.project), starting)
      ) {
        starting++
      }
      decisions.push({
        id: q.id,
        action: "named",
        blockers: named.map(o => o.n),
        stuck: named.filter(o => o.state === "stuck").map(o => o.n),
      })
      continue
    }
    const blockers = reserved.filter(o => o !== q && conflicts(q, o))
    if (blockers.length) {
      if (inPriority && blockers.every(o => o.state === "pushing") && hasPlace(fitOf(q.project), starting)) {
        starting++
      }
      decisions.push({ id: q.id, action: "files", blockers: blockers.map(o => o.n).sort((a, b) => a - b) })
      continue
    }
    if (!q.anyway && !hasPlace(fitOf(q.project), starting)) {
      decisions.push({ id: q.id, action: "room" })
      continue
    }
    if (!inPriority) reserved.push(q)
    decisions.push({ id: q.id, action: "admit" })
    starting++
  }

  return decisions
}
