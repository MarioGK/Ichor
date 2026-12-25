/**
 * Pure line and overlap decisions for quests: common files by counting, who waits for whom,
 * place limits, ordering, and consecutive-conflict pairs. No store, no git.
 */
import { cleanPath, covers, IGNORED_PATH, touches } from "./leaders.ts"
import { WAIT_PLACE } from "./status.ts"
import type { QuestState } from "./types.ts"

export { WAIT_PLACE }

export const MIN_RUNNING = 6
export const MIN_SAMPLE = 12
export const MIN_COMMON_PLANS = 4
export const HOUR_MS = 60 * 60 * 1_000

export type ConflictRecord = { at: number; files: string[] }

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
  /** Quest numbers kept apart from this quest after consecutive conflicts. */
  apart?: number[]
  /** Files that caused an apart pair, keyed by the other quest's number. */
  apartFiles?: Record<number, string[]>
  /** Most recent conflicted join with main on this quest. */
  conflict?: ConflictRecord
  /** True when the quest's workspace is archived. */
  archived?: boolean
  /** True when the quest only waits on open agent questions (holds back no overlapping quests). */
  onlyQuestions?: boolean
}

export type LineDecision =
  | { id: string; action: "admit" }
  | { id: string; action: "named"; blockers: number[]; stuck: number[] }
  | { id: string; action: "apart"; blockers: { n: number; files: string[] }[] }
  | { id: string; action: "files"; blockers: { n: number; files: string[] }[] }
  | { id: string; action: "room" }

/** Cleans paths and drops empty, dot, and ignored (README, tests, trial, smoke) paths. */
export function cleanNonIgnored(files: readonly string[] | undefined): string[] {
  return [...new Set((files ?? []).map(cleanPath).filter(p => p && p !== "." && !IGNORED_PATH.test(p)))]
}

/** Shared non-ignored paths between two plans, using the deeper path when a folder covers a file. */
export function sharedPaths(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
  const left = cleanNonIgnored(a), right = cleanNonIgnored(b)
  if (!left.length || !right.length) return []
  return [...new Set([
    ...left.filter(x => right.some(y => covers(y, x))),
    ...right.filter(y => left.some(x => x !== y && covers(x, y))),
  ])]
}

const isEnded = (state: QuestState) => state === "delivered" || state === "stopped"

/**
 * Common files of a workspace, found by counting without a fixed list.
 * Sample = open quests of the workspace that have non-ignored files; if fewer than 12,
 * filled up to 12 with the most recently ended quests of the workspace that have files.
 * A path is common when more than a third of the sample AND at least 4 plans touch it.
 */
export function commonFiles(
  quests: readonly Pick<LineQuest, "project" | "state" | "files" | "ended" | "at" | "n">[],
  project: string,
): Set<string> {
  const open: { paths: string[] }[] = []
  const ended: { paths: string[]; ended: number; n: number }[] = []
  for (const q of quests) {
    if (q.project !== project) continue
    const paths = cleanNonIgnored(q.files)
    if (!paths.length) continue
    if (isEnded(q.state)) ended.push({ paths, ended: q.ended ?? q.at, n: q.n })
    else open.push({ paths })
  }
  const sample: { paths: string[] }[] = [...open]
  if (sample.length < MIN_SAMPLE && ended.length) {
    ended.sort((a, b) => b.ended - a.ended || b.n - a.n)
    for (const e of ended.slice(0, MIN_SAMPLE - sample.length)) sample.push({ paths: e.paths })
  }
  if (sample.length < MIN_COMMON_PLANS) return new Set()
  const candidates = new Set<string>()
  for (const s of sample) for (const p of s.paths) candidates.add(p)
  const common = new Set<string>()
  for (const p of candidates) {
    let count = 0
    for (const s of sample) if (s.paths.some(f => touches(f, p))) count++
    if (count >= MIN_COMMON_PLANS && count * 3 > sample.length) common.add(p)
  }
  return common
}

/** Special files shared by two plans: shared non-ignored paths minus common ones. */
export function specialFiles(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
  common: ReadonlySet<string>,
): string[] {
  return sharedPaths(a, b).filter(p => !common.has(p))
}

export function isActiveState(q: Pick<LineQuest, "state" | "replanned">): boolean {
  return q.state === "working" || q.state === "judging" || q.state === "pushing" || (q.state === "planning" && !!q.replanned)
}

export function isHeld(q: Pick<LineQuest, "anyway" | "behind">): boolean {
  return !q.anyway && !!(q.behind?.length)
}

/** Whether a quest really works right now: begun, in an active state, not archived, not itself held, and not waiting only on questions. */
export function reallyWorking(
  q: Pick<LineQuest, "state" | "replanned" | "begun" | "anyway" | "behind" | "archived" | "onlyQuestions">,
): boolean {
  return !q.archived && q.begun && isActiveState(q) && !isHeld(q) && !q.onlyQuestions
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

/** Quests named in a quest's wish that are still open (not delivered, stopped, or stuck after pushing). */
export function namedBlockers<T extends Pick<LineQuest, "id" | "n" | "project" | "state" | "buildsOn" | "pushed">>(
  q: T,
  allQuests: readonly T[],
): T[] {
  const nums = q.buildsOn
  if (!nums?.length) return []
  const wanted = new Set(nums)
  return allQuests
    .filter(o =>
      o.project === q.project
      && o.n < q.n
      && wanted.has(o.n)
      && !isEnded(o.state)
      && !(o.state === "stuck" && !!o.pushed),
    )
    .sort((a, b) => a.n - b.n)
}

/** Quests that really work right now in the same workspace and share at least one special file. */
export function fileBlockers<T extends LineQuest>(
  q: T,
  activeInProject: readonly T[],
  common: ReadonlySet<string>,
): { q: T; files: string[] }[] {
  if (!q.files?.length || (q.tasks === 1 && q.hard === 1)) return []
  const out: { q: T; files: string[] }[] = []
  for (const o of activeInProject) {
    if (o.id === q.id || o.project !== q.project || !reallyWorking(o)) continue
    const files = specialFiles(q.files, o.files, common)
    if (files.length) out.push({ q: o, files })
  }
  return out.sort((a, b) => a.q.n - b.q.n)
}

/**
 * Older quests in `q.apart` that really work right now.
 * The older quest never waits for the younger one, and a held quest holds nobody, so there is no circle.
 * A quest whose tasks are all done goes first while the older one is still being built: it is nearly live, and the older one joins it later anyway.
 */
export function apartBlockers<T extends LineQuest>(
  q: T,
  allQuests: readonly T[],
): { q: T; files: string[] }[] {
  if (q.anyway || !q.apart?.length) return []
  const want = new Set(q.apart)
  const out: { q: T; files: string[] }[] = []
  for (const o of allQuests) {
    if (o.id === q.id || o.project !== q.project || o.n >= q.n || !want.has(o.n) || !reallyWorking(o)) continue
    if (q.open === 0 && o.open !== 0) continue
    const saved = q.apartFiles?.[o.n]
    const files = saved?.length ? saved : sharedPaths(q.conflict?.files, o.conflict?.files)
    out.push({ q: o, files: files.length ? files : sharedPaths(q.files, o.files) })
  }
  return out.sort((a, b) => a.q.n - b.q.n)
}

/**
 * Checks whether a conflicted join with main on `q` in `files` immediately follows another open quest's
 * conflicted join in the same workspace touching at least one of the same non-ignored files (common files DO count).
 */
export function conflictPair<T extends Pick<LineQuest, "id" | "n" | "project" | "state" | "conflict">>(
  q: Pick<LineQuest, "id" | "n" | "project">,
  files: readonly string[],
  allQuests: readonly T[],
): { other: T; files: string[] } | undefined {
  const cleaned = cleanNonIgnored(files)
  if (!cleaned.length) return undefined
  let latest: T | undefined
  for (const o of allQuests) {
    if (o.project !== q.project || !o.conflict) continue
    if (!cleanNonIgnored(o.conflict.files).length) continue
    if (!latest || o.conflict.at > latest.conflict!.at || (o.conflict.at === latest.conflict!.at && o.n > latest.n)) {
      latest = o
    }
  }
  if (!latest || latest.id === q.id || isEnded(latest.state)) return undefined
  const shared = sharedPaths(cleaned, latest.conflict!.files)
  if (!shared.length) return undefined
  return { other: latest, files: shared }
}

/**
 * Decides in one synchronous pass which unbegun `working` quests may begin now,
 * which are held behind named, apart or file blockers, and which wait for a free place.
 */
export function decideLine(
  allQuests: readonly LineQuest[],
  opts: { now: number; agentsFit: (project: string) => number },
): LineDecision[] {
  const candidates = allQuests
    .filter(q => !q.archived && q.state === "working" && !q.begun && q.tasks > 0)
    .sort((a, b) => compareLine(a, b, opts.now))
  if (!candidates.length) return []

  let running = 0
  let starting = 0
  const activeByProject = new Map<string, LineQuest[]>()
  for (const o of allQuests) {
    if (!reallyWorking(o)) continue
    running++
    if (!o.liveAgent) starting++
    const list = activeByProject.get(o.project)
    if (list) list.push(o)
    else activeByProject.set(o.project, [o])
  }

  const commonCache = new Map<string, Set<string>>()
  const commonOf = (project: string) => {
    let c = commonCache.get(project)
    if (!c) { c = commonFiles(allQuests, project); commonCache.set(project, c) }
    return c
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
    const active = activeByProject.get(q.project)
    const started: LineQuest = { ...q, begun: true, behind: undefined }
    if (active) active.push(started)
    else activeByProject.set(q.project, [started])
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
    const active = activeByProject.get(q.project) ?? []
    const apart = apartBlockers(q, active)
    if (apart.length) {
      decisions.push({ id: q.id, action: "apart", blockers: apart.map(b => ({ n: b.q.n, files: b.files })) })
      continue
    }
    const fb = fileBlockers(q, active, commonOf(q.project))
    if (fb.length) {
      decisions.push({ id: q.id, action: "files", blockers: fb.map(b => ({ n: b.q.n, files: b.files })) })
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
