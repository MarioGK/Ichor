/**
 * Clearing ended Ichor threads and quiet owner threads, removing safe worktrees of ended quests
 * and old care/God runs, and taking back settled threads without touching owner worktrees.
 */
import { sending } from "./thread-sending.ts"
import { eligibility, type Lifecycle } from "./thread-eligibility.ts"
import { checkSavedThread } from "./thread-safety.ts"
import { runWorktreeCleanup } from "./cleanup.ts"
import type { Kept, KeptTask } from "./quests.ts"
import { hide } from "./secret.ts"
import { run, type Ran } from "./servers.ts"
import { all, confirmWrite, get, save } from "./store.ts"
import * as t3 from "./t3.ts"
import { prepareSettlement, reconcile, reconcileAll, withQuestThread } from "./thread-pending.ts"
import type { LeftOver, Project, Quest, Routine, Run, ScheduleOwn, Server } from "./types.ts"

export const MIN_AGE_MS = 30 * 60_000
export const DAY_MS = 86_400_000
export const KEEP_LIMIT = 500
export const OWNER_LIST_CONCURRENCY = 4

const ENDED_STATUSES = new Set(["completed", "idle", "failed", "stopped", "interrupted", "cancelled"])
const ICHOR_TITLE = /^(?:\[Q\d+\]|\[GOD\]|\[CARE\])/
const QUEST_TITLE = /^\[Q(\d+)\]/
const QUEST_BRANCH = /^ichor\/q(\d+)-/

const sanitize = (text: string, max = 240) => hide(text.slice(0, max * 2)).replace(/\s+/g, " ").trim().slice(0, max)
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Whether a thread title carries an Ichor tag ([Q<n>], [GOD] or [CARE]). */
export function isIchorTitle(title: string): boolean {
  return ICHOR_TITLE.test(title)
}

/** Extracts the quest number from an Ichor quest title or branch, if any. */
export function questNumberFromThread(title: string, branch?: string | null): number | undefined {
  const tm = QUEST_TITLE.exec(title)
  if (tm) return Number(tm[1])
  if (branch) {
    const bm = QUEST_BRANCH.exec(branch)
    if (bm) return Number(bm[1])
  }
  return undefined
}

export type StoreThreads = ReturnType<typeof eligibility> & {
  knownIds: Set<string>
  activeRunIds: Set<string>
  godPresentIds: Set<string>
  openQuestNamedIds: Set<string>
  pendingTitles: Map<string, Set<string>>
  uncleanedQuestThreadIds: Set<string>
  openQuestNums: Map<string, Set<number>>
  uncleanedQuestNums: Map<string, Set<number>>
  endedCleanedQuests: Map<string, Map<number, Quest>>
  threadQuestMap: Map<string, { project: string; questId: string; questN: number }>
  activeBranchesByProject: Map<string, Set<string>>
  unknownActiveBranchProjects: Set<string>
}

const addMapSet = <K, V>(map: Map<K, Set<V>>, key: K, val: V) => {
  let set = map.get(key)
  if (!set) { set = new Set(); map.set(key, set) }
  set.add(val)
}

/** Builds a pure index of every Ichor thread, active run, quest membership and protected branch in the store. */
export function collectStoreThreads(docs: {
  projects: readonly Project[]
  quests: readonly Kept[]
  tasks: readonly KeptTask[]
  routines: readonly Routine[]
}, lifecycle?: Lifecycle): StoreThreads {
  const evidence = eligibility(docs, lifecycle)
  const knownIds = new Set(evidence.claims.keys())
  const activeRunIds = new Set<string>()
  const godPresentIds = new Set<string>()
  const pendingTitles = new Map<string, Set<string>>()
  const openQuestNamedIds = new Set<string>()
  const uncleanedQuestThreadIds = new Set<string>()
  const openQuestNums = new Map<string, Set<number>>()
  const uncleanedQuestNums = new Map<string, Set<number>>()
  const endedCleanedQuests = new Map<string, Map<number, Quest>>()
  const threadQuestMap = new Map<string, { project: string; questId: string; questN: number }>()
  const activeBranchesByProject = new Map<string, Set<string>>()
  const unknownActiveBranchProjects = new Set<string>()

  const trackRun = (projectId: string | undefined, r: Run | undefined, alwaysKeepBranch = false, forceActive = false) => {
    if (!r) return
    if (r.thread) knownIds.add(r.thread)
    const active = forceActive || !r.ended
    if (active && r.thread) activeRunIds.add(r.thread)
    if ((active || alwaysKeepBranch) && projectId && r.branch) {
      addMapSet(activeBranchesByProject, projectId, r.branch)
    }
  }

  for (const p of docs.projects) {
    if (p.god) {
      if (p.god.thread) godPresentIds.add(p.god.thread)
      trackRun(p.id, p.god, true)
    }
    if (p.memberGod) {
      if (p.memberGod.thread) godPresentIds.add(p.memberGod.thread)
      trackRun(p.id, p.memberGod, true)
    }
    for (const lr of p.leaving ?? []) {
      trackRun(p.id, lr)
    }
  }

  const questById = new Map<string, Kept>()
  for (const q of docs.quests) {
    questById.set(q.id, q)
    const ended = q.state === "delivered" || q.state === "stopped"
    const uncleaned = ended && q.cleaned !== true
    if (q.workerStart) {
      addMapSet(pendingTitles, q.project, q.workerStart.title)
      addMapSet(activeBranchesByProject, q.project, q.workerStart.branch)
    }
    if (!ended) {
      addMapSet(openQuestNums, q.project, q.n)
    } else if (uncleaned) {
      addMapSet(uncleanedQuestNums, q.project, q.n)
    } else {
      let byN = endedCleanedQuests.get(q.project)
      if (!byN) { byN = new Map(); endedCleanedQuests.set(q.project, byN) }
      byN.set(q.n, q)
    }

    const linkQuestThread = (tid: string | undefined) => {
      if (!tid) return
      knownIds.add(tid)
      threadQuestMap.set(tid, { project: q.project, questId: q.id, questN: q.n })
      if (uncleaned) uncleanedQuestThreadIds.add(tid)
    }

    for (const r of [q.leader, q.judge, q.short?.by]) {
      if (!r) continue
      const passed = r === q.judge && evidence.completions.get(r.thread)?.passedReview
      trackRun(q.project, r, !ended && !passed)
      linkQuestThread(r.thread)
      if (!ended && !passed && r.thread) openQuestNamedIds.add(r.thread)
    }
    for (const a of q.agents ?? []) {
      linkQuestThread(a.thread)
      if (a.state === "running" || !a.ended) activeRunIds.add(a.thread)
    }
    for (const tid of q.threads ?? []) linkQuestThread(tid)
    for (const lt of q.lostTasks ?? []) {
      for (const r of [lt.run, lt.check]) {
        if (!r) continue
        trackRun(q.project, r, true)
        linkQuestThread(r.thread)
      }
    }
    for (const left of q.cleanup?.left ?? []) {
      if (left.kind === "thread") linkQuestThread(left.thread)
    }
  }

  for (const t of docs.tasks) {
    const q = questById.get(t.quest)
    const ended = q ? (q.state === "delivered" || q.state === "stopped") : false
    const uncleaned = q ? (ended && q.cleaned !== true) : false
    const linkTaskThread = (tid: string | undefined) => {
      if (!tid) return
      knownIds.add(tid)
      if (q) {
        threadQuestMap.set(tid, { project: q.project, questId: q.id, questN: q.n })
        if (uncleaned) uncleanedQuestThreadIds.add(tid)
      }
    }
    for (const r of [t.run, t.check]) {
      if (!r) continue
      trackRun(q?.project, r)
      linkTaskThread(r.thread)
      if (q && !ended && r.thread && !evidence.completions.has(r.thread)) openQuestNamedIds.add(r.thread)
    }
    if (q && t.workerStart) {
      addMapSet(pendingTitles, q.project, t.workerStart.title)
      addMapSet(activeBranchesByProject, q.project, t.workerStart.branch)
    }
    if (t.parked?.thread) {
      if (q && t.parked.branch) addMapSet(activeBranchesByProject, q.project, t.parked.branch)
      linkTaskThread(t.parked.thread)
      if (!ended) openQuestNamedIds.add(t.parked.thread)
    }
  }

  for (const r of docs.routines) {
    const running = r.state === "running"
    trackRun(r.project || undefined, r.run, false, running)
    if ((r.kind === "tidy" || r.kind === "improve") && running && r.project && (!r.run || !r.run.branch)) {
      unknownActiveBranchProjects.add(r.project)
    }
    for (const item of [...(r.threads ?? []), ...(r.pendingThread ? [r.pendingThread] : [])]) {
      if (!item.own && item.thread) knownIds.add(item.thread)
    }
  }

  for (const id of evidence.blocked) {
    const claim = evidence.claims.get(id)
    if (claim?.branch) addMapSet(activeBranchesByProject, claim.project, claim.branch)
  }
  return {
    ...evidence,
    knownIds,
    activeRunIds,
    godPresentIds,
    openQuestNamedIds,
    pendingTitles,
    uncleanedQuestThreadIds,
    openQuestNums,
    uncleanedQuestNums,
    endedCleanedQuests,
    threadQuestMap,
    activeBranchesByProject,
    unknownActiveBranchProjects,
  }
}

export type ThreadOwner = "ichor" | "own" | "unknown"

/**
 * Classifies each listed thread as Ichor's, the owner's, or unknown (when a lost-start title could not have its
 * branch checked). A child thread inherits Ichor ownership from its parent chain.
 */
export function classifyThreads(
  list: readonly t3.Listed[],
  branches: ReadonlyMap<string, string | null | undefined>,
  knownIds: ReadonlySet<string>,
): Map<string, ThreadOwner> {
  const byId = new Map<string, t3.Listed>()
  const base = new Map<string, ThreadOwner>()

  for (const t of list) {
    byId.set(t.threadId, t)
    if (knownIds.has(t.threadId)) {
      base.set(t.threadId, "ichor")
    } else if (isIchorTitle(t.title)) {
      const b = branches.get(t.threadId)
      if (typeof b === "string" && b.startsWith("ichor/")) base.set(t.threadId, "ichor")
      else if (branches.has(t.threadId) && b !== undefined) base.set(t.threadId, "own")
      else base.set(t.threadId, "unknown")
    } else {
      base.set(t.threadId, "own")
    }
  }

  const out = new Map<string, ThreadOwner>()
  const resolve = (id: string, visiting = new Set<string>()): ThreadOwner => {
    const cached = out.get(id)
    if (cached) return cached
    if (knownIds.has(id)) {
      if (byId.has(id)) out.set(id, "ichor")
      return "ichor"
    }
    const direct = base.get(id) ?? "own"
    if (direct === "ichor") { out.set(id, "ichor"); return "ichor" }
    const item = byId.get(id)
    if (!item?.parentThreadId || visiting.has(id)) {
      out.set(id, direct)
      return direct
    }
    visiting.add(id)
    const parentCls = resolve(item.parentThreadId, visiting)
    const final: ThreadOwner = parentCls === "ichor"
      ? "ichor"
      : (direct === "unknown" || parentCls === "unknown")
        ? "unknown"
        : "own"
    out.set(id, final)
    return final
  }

  for (const t of list) resolve(t.threadId)
  return out
}

/** God thread title used by t3.start() for a workspace's owner chat or member chat. */
export function expectedGodTitle(p: Project, members = false): string {
  const freshId = p.fresh?.at(-1)?.id ?? ""
  if (members) return `${t3.titles.god(p).slice(0, 100).trimEnd()} · members${freshId && ` #${freshId.slice(-6)}`}`
  return t3.titles.god(p, freshId || undefined)
}

/** Thread IDs of the God's present thread(s) on one server: project.god, memberGod, and newest unsettled [GOD] fallback. */
export function protectedGodIds(p: Project, list: readonly t3.Listed[]): Set<string> {
  const out = new Set<string>()
  if (p.god?.thread) out.add(p.god.thread)
  if (p.memberGod?.thread) out.add(p.memberGod.thread)

  const newestUnsettled = (title: string) =>
    list
      .filter(t => !t.settled && t.title === title)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]

  if (!p.god) {
    const newest = newestUnsettled(expectedGodTitle(p, false))
    if (newest) out.add(newest.threadId)
  }
  if (!p.memberGod && p.members?.length) {
    const newest = newestUnsettled(expectedGodTitle(p, true))
    if (newest) out.add(newest.threadId)
  }
  return out
}

export type QuietCheckInput = {
  threadId?: string
  status?: unknown
  settled?: unknown
  waitingForInput?: unknown
  blockedOnThreadWait?: unknown
  pendingRequestCount?: unknown
  pendingBackgroundTasks?: unknown
  pinned?: unknown
  snoozed?: unknown
  createdAt?: unknown
  updatedAt?: unknown
}

export type QuietCheckResult = { ok: true } | { ok: false; unknown?: boolean; why: string }

/** Checks whether a thread satisfies every quietness and age rule of points 2 and 4. */
export function checkQuiet(
  t: QuietCheckInput,
  opts: {
    now: number
    minAgeMs: number
    minUpdatedMs: number
    checkSnoozed: boolean
    activeRunIds?: ReadonlySet<string>
    keepIds?: ReadonlySet<string>
  },
): QuietCheckResult {
  if (t.settled) return { ok: false, why: "already settled" }
  if (t.threadId && opts.keepIds?.has(t.threadId)) return { ok: false, why: "kept after take back" }
  if (t.threadId && opts.activeRunIds?.has(t.threadId)) return { ok: false, why: "run is still active in Ichor" }

  if (typeof t.status !== "string" || !t.status) return { ok: false, unknown: true, why: "thread status is unknown" }
  if (!ENDED_STATUSES.has(t.status)) return { ok: false, why: `status is ${t.status}` }

  if (t.waitingForInput) return { ok: false, why: "waiting for input" }
  if (t.blockedOnThreadWait) return { ok: false, why: "waiting on another thread" }

  if (t.pendingRequestCount !== undefined && t.pendingRequestCount !== null) {
    if (typeof t.pendingRequestCount !== "number" || !Number.isFinite(t.pendingRequestCount)) {
      return { ok: false, unknown: true, why: "pending request count is unknown" }
    }
    if (t.pendingRequestCount > 0) return { ok: false, why: "waiting for an answer" }
  }

  if (t.pendingBackgroundTasks !== undefined && t.pendingBackgroundTasks !== null) {
    const bgCount = Array.isArray(t.pendingBackgroundTasks)
      ? t.pendingBackgroundTasks.length
      : typeof t.pendingBackgroundTasks === "number" && Number.isFinite(t.pendingBackgroundTasks) && t.pendingBackgroundTasks >= 0
        ? t.pendingBackgroundTasks
        : undefined
    if (bgCount === undefined) {
      return { ok: false, unknown: true, why: "background task count is unknown" }
    }
    if (bgCount > 0) return { ok: false, why: "background tasks are still running" }
  }

  if (t.pinned) return { ok: false, why: "thread is pinned" }
  if (opts.checkSnoozed && t.snoozed) return { ok: false, why: "thread is snoozed" }

  const updatedMs = typeof t.updatedAt === "string" ? Date.parse(t.updatedAt) : NaN
  if (Number.isNaN(updatedMs)) return { ok: false, unknown: true, why: "last change time is unknown" }
  if (opts.now - updatedMs < opts.minUpdatedMs) return { ok: false, why: "changed too recently" }

  const createdMs = typeof t.createdAt === "string" ? Date.parse(t.createdAt) : NaN
  if (Number.isNaN(createdMs)) return { ok: false, unknown: true, why: "creation time is unknown" }
  if (opts.now - createdMs < opts.minAgeMs) return { ok: false, why: "started too recently" }

  return { ok: true }
}

export type IchorCategory = "ended-quest" | "open-quest" | "care" | "god" | "lost"
export type IchorDecision =
  | { action: "settle"; category: IchorCategory; questN?: number }
  | { action: "skip"; unknown?: boolean; why: string }

/** Finds which quest number a thread (or an ancestor in the same list) belongs to for one project. */
export function threadQuestNumber(
  t: t3.Listed,
  projectId: string,
  byId: ReadonlyMap<string, t3.Listed>,
  branches: ReadonlyMap<string, string | null | undefined>,
  snapshot: StoreThreads,
): number | undefined {
  const seen = new Set<string>()
  let cur: t3.Listed | undefined = t
  while (cur && !seen.has(cur.threadId)) {
    seen.add(cur.threadId)
    const mapped = snapshot.threadQuestMap.get(cur.threadId)
    if (mapped && mapped.project === projectId) return mapped.questN
    const fromText = questNumberFromThread(cur.title, branches.get(cur.threadId))
    if (fromText !== undefined) return fromText
    cur = cur.parentThreadId ? byId.get(cur.parentThreadId) : undefined
  }
  return undefined
}

/** Pure decision for one already-classified Ichor thread in one workspace. */
export function chooseIchorThread(
  t: t3.Listed,
  ctx: {
    now: number
    project: Project
    byId: ReadonlyMap<string, t3.Listed>
    branches: ReadonlyMap<string, string | null | undefined>
    snapshot: StoreThreads
    lifecycle?: Lifecycle
    godProtected: ReadonlySet<string>
    keepIds: ReadonlySet<string>
  },
): IchorDecision {
  const immediate = ctx.lifecycle && ctx.snapshot.claims.get(t.threadId)?.quest === ctx.lifecycle.questId &&
    ctx.snapshot.completions.has(t.threadId)
  const age = immediate ? 0 : MIN_AGE_MS
  const quiet = checkQuiet(t, {
    now: ctx.now,
    minAgeMs: age,
    minUpdatedMs: age,
    checkSnoozed: !!immediate,
    activeRunIds: ctx.snapshot.activeRunIds,
    keepIds: ctx.keepIds,
  })
  if (!quiet.ok) return { action: "skip", unknown: quiet.unknown, why: quiet.why }

  if (ctx.godProtected.has(t.threadId) || ctx.snapshot.godPresentIds.has(t.threadId)) {
    return { action: "skip", why: "God's present thread" }
  }

  if (ctx.snapshot.uncleanedQuestThreadIds.has(t.threadId)) {
    return { action: "skip", why: "cleanQuest still works on this quest" }
  }
  const branchName = ctx.branches.get(t.threadId)
  if (ctx.snapshot.taskIds.has(t.threadId) && ctx.snapshot.openQuestNamedIds.has(t.threadId)) {
    return { action: "skip", why: "task is still reserved for work or lacks saved completion evidence" }
  }
  if (ctx.snapshot.pendingTitles.get(ctx.project.id)?.has(t.title) ||
      (branchName && ctx.snapshot.activeBranchesByProject.get(ctx.project.id)?.has(branchName))) {
    return { action: "skip", why: "worker launch or branch still in use" }
  }
  const claim = ctx.snapshot.claims.get(t.threadId)
  const proof = ctx.snapshot.completions.get(t.threadId)
  if (ctx.snapshot.blocked.has(t.threadId) || (claim && claim.project !== ctx.project.id) ||
      (claim?.branch && ctx.branches.has(t.threadId) && branchName !== claim.branch)) {
    return { action: "skip", why: "protected work or conflicting thread identity" }
  }
  if (proof && (branchName !== proof.branch || !t.title.startsWith(proof.tag) || proof.ended > ctx.now - age)) {
    return { action: "skip", why: "task identity or end time could not be confirmed" }
  }
  if (ctx.snapshot.openQuestNamedIds.has(t.threadId)) {
    return { action: "skip", why: "open quest or task still names this thread" }
  }

  const questN = threadQuestNumber(t, ctx.project.id, ctx.byId, ctx.branches, ctx.snapshot)
  if (questN !== undefined) {
    if (ctx.snapshot.uncleanedQuestNums.get(ctx.project.id)?.has(questN)) {
      return { action: "skip", why: "cleanQuest still works on this quest" }
    }
    if (ctx.snapshot.openQuestNums.get(ctx.project.id)?.has(questN)) {
      if (!proof && (/^\[Q\d+\]\[T\d+\]/.test(t.title) || /^ichor\/q\d+-\d+-/.test(branchName ?? ""))) {
        return { action: "skip", why: "no matching completed task" }
      }
      return { action: "settle", category: "open-quest", questN }
    }
    if (ctx.snapshot.endedCleanedQuests.get(ctx.project.id)?.has(questN)) {
      return { action: "settle", category: "ended-quest", questN }
    }
  }

  const branch = ctx.branches.get(t.threadId)
  if (t.title.startsWith("[CARE]") || (typeof branch === "string" && branch.startsWith("ichor/care-"))) {
    return { action: "settle", category: "care" }
  }
  if (t.title.startsWith("[GOD]") || (typeof branch === "string" && branch.startsWith("ichor/god-"))) {
    return { action: "settle", category: "god" }
  }
  return { action: "settle", category: "lost", ...(questN !== undefined ? { questN } : {}) }
}

/** Merges newly kept thread IDs into Schedule.keep, deduplicating and keeping at most the newest `limit` IDs. */
export function mergeKeep(existing: readonly string[] | undefined, added: readonly string[], limit = KEEP_LIMIT): string[] {
  const uniqueAdded: string[] = []
  const addedSet = new Set<string>()
  for (const id of added) {
    if (id && !addedSet.has(id)) {
      addedSet.add(id)
      uniqueAdded.push(id)
    }
  }
  const kept = (existing ?? []).filter(id => id && !addedSet.has(id))
  return [...kept, ...uniqueAdded].slice(-limit)
}

/** Takes settled threads and removed/gone worktrees on `hostServers` out of `quest.cleanup.left`. */
export function pruneQuestCleanupLeft(
  left: readonly LeftOver[],
  hostServers: ReadonlySet<string>,
  settledThreads: ReadonlySet<string>,
  removedPaths: ReadonlySet<string>,
  keptPaths?: ReadonlySet<string>,
): LeftOver[] {
  return left.filter(item => {
    if (!hostServers.has(item.server)) return true
    if (item.kind === "thread") return !settledThreads.has(item.thread)
    if (item.kind === "worktree") {
      if (removedPaths.has(item.path)) return false
      if (keptPaths && !keptPaths.has(item.path)) return false
    }
    return true
  })
}

const PROJECTS_MISSING = "The list of projects was not found."
const PROJECTS_UNREADABLE = "Could not read the list of projects."

/** Parses `@projects <json>` or `@err <reason>` output from the read-only SQLite project lister. */
export function parseSqliteProjects(out: string): { ok: true; projects: { id: string; dir: string }[] } | { ok: false; why: string } {
  const lines = out.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.startsWith("@projects ")) {
      try {
        const parsed = JSON.parse(line.slice("@projects ".length))
        if (!Array.isArray(parsed)) return { ok: false, why: PROJECTS_UNREADABLE }
        const seen = new Set<string>()
        const projects: { id: string; dir: string }[] = []
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue
          const id = typeof (item as { id?: unknown }).id === "string" ? (item as { id: string }).id.trim() : ""
          const dir = typeof (item as { dir?: unknown }).dir === "string" ? (item as { dir: string }).dir : ""
          if (!id || seen.has(id)) continue
          seen.add(id)
          projects.push({ id, dir })
        }
        return { ok: true, projects }
      } catch {
        return { ok: false, why: PROJECTS_UNREADABLE }
      }
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.startsWith("@err ")) {
      const reason = line.slice("@err ".length).trim()
      const missing = reason === PROJECTS_MISSING || reason === "T3 Code database was not found."
      return { ok: false, why: missing ? PROJECTS_MISSING : PROJECTS_UNREADABLE }
    }
  }
  return { ok: false, why: PROJECTS_UNREADABLE }
}

/** Runs `fn` over `items` with at most `concurrency` in flight at once, preserving result order. */
export async function poolLimit<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i]!)
    }
  })
  await Promise.all(workers)
  return out
}

const PROJECTS_SQL = "SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL OR deleted_at = ''"
const PROJECTS_SQL_JSON = "SELECT project_id AS id, COALESCE(workspace_root, '') AS dir FROM projection_projects WHERE deleted_at IS NULL OR deleted_at = '';"

/** Strictly read-only project list from T3 Code's SQLite database (mode=ro, busy timeout 5 s: python3 -I, sqlite3, node). */
const LIST_PROJECTS_SCRIPT = `db="\${T3CODE_HOME:-$HOME/.t3}/userdata/statev2.sqlite"
if [ ! -e "$db" ]; then
  echo "@err ${PROJECTS_MISSING}"
  exit 0
fi
if [ ! -r "$db" ]; then
  echo "@err ${PROJECTS_UNREADABLE}"
  exit 0
fi
if command -v python3 >/dev/null 2>&1; then
  if out=$(python3 -I -c 'import json, os, sqlite3, sys
from urllib.parse import quote
uri = "file:" + quote(os.path.abspath(sys.argv[1]), safe="/") + "?mode=ro"
con = sqlite3.connect(uri, uri=True, timeout=5.0)
try:
  con.execute("PRAGMA query_only = ON")
  con.execute("PRAGMA busy_timeout = 5000")
  rows = con.execute(sys.argv[2]).fetchall()
  print("@projects " + json.dumps([{"id": r[0], "dir": r[1] or ""} for r in rows if r[0]]))
finally:
  con.close()' "$db" "$SQL" 2>&1); then
    printf '%s\\n' "$out"
    exit 0
  fi
fi
if command -v sqlite3 >/dev/null 2>&1; then
  if out=$(sqlite3 -readonly -cmd ".timeout 5000" -cmd "PRAGMA query_only = ON;" -json "$db" "$SQL_JSON" 2>&1); then
    printf '@projects %s\\n' "\${out:-[]}"
    exit 0
  fi
fi
if command -v node >/dev/null 2>&1; then
  if out=$(node -e 'const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true, timeout: 5000 });
try {
  db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
  const rows = db.prepare(process.argv[2]).all();
  console.log("@projects " + JSON.stringify(rows.filter(r => r.project_id).map(r => ({ id: r.project_id, dir: r.workspace_root || "" }))));
} finally {
  db.close();
}' "$db" "$SQL" 2>&1); then
    printf '%s\\n' "$out"
    exit 0
  fi
fi
echo "@err ${PROJECTS_UNREADABLE}"`

async function readT3Projects(s: Server): Promise<{ ok: true; projects: { id: string; dir: string }[]; answered: boolean } | { ok: false; why: string; answered: boolean }> {
  const r = await run(s, LIST_PROJECTS_SCRIPT, { SQL: PROJECTS_SQL, SQL_JSON: PROJECTS_SQL_JSON }, "", 30_000)
    .catch((e): Ran => ({ ok: false, out: "", err: String(e) }))
  if (!r.ok && !r.out.includes("@projects ") && !r.out.includes("@err ")) {
    return { ok: false, why: PROJECTS_UNREADABLE, answered: false }
  }
  const parsed = parseSqliteProjects(r.out)
  if (parsed.ok) return { ok: true, projects: parsed.projects, answered: true }
  return { ok: false, why: parsed.why, answered: r.out.includes("@err ") }
}

/** Finds threads whose branch must be fetched to classify lost starts (including settled ancestors of unsettled threads). */
function needBranchForClassification(list: readonly t3.Listed[], knownIds: ReadonlySet<string>): t3.Listed[] {
  const byId = new Map(list.map(t => [t.threadId, t]))
  const wanted = new Set<string>()
  const mark = (t: t3.Listed) => {
    const seen = new Set<string>()
    let cur: t3.Listed | undefined = t
    while (cur && !seen.has(cur.threadId)) {
      seen.add(cur.threadId)
      if (!knownIds.has(cur.threadId) && isIchorTitle(cur.title)) wanted.add(cur.threadId)
      cur = cur.parentThreadId ? byId.get(cur.parentThreadId) : undefined
    }
  }
  for (const t of list) if (!t.settled) mark(t)
  return [...wanted].map(id => byId.get(id)!).filter(Boolean)
}

export function mergeListAndShow(listed: t3.Listed, shown: Extract<t3.ThreadInfo, { ok: true }>["thread"]): QuietCheckInput {
  return {
    threadId: listed.threadId,
    status: shown.status,
    settled: shown.settled ?? listed.settled,
    waitingForInput: shown.waitingForInput ?? listed.waitingForInput,
    blockedOnThreadWait: shown.blockedOnThreadWait ?? listed.blockedOnThreadWait,
    pendingRequestCount: shown.pendingRequestCount || shown.pendingApprovalCount || shown.pendingRequests?.length ||
      shown.pendingQuestionRequestIds?.length || shown.pendingApprovalRequestIds?.length,
    pendingBackgroundTasks: shown.pendingBackgroundTasks !== undefined ? shown.pendingBackgroundTasks : listed.pendingBackgroundTasks,
    pinned: shown.pinned ?? listed.pinned,
    snoozed: shown.snoozed ?? listed.snoozed,
    createdAt: shown.createdAt ?? listed.createdAt,
    updatedAt: shown.updatedAt,
  }
}

/** Even a settled intermediate child can have a live descendant. */
export function hasLiveDescendant(id: string, list: readonly t3.Listed[], snap: StoreThreads, now: number, lifecycle?: Lifecycle) {
  const parents = new Map(list.map(t => [t.threadId, t.parentThreadId]))
  for (const t of list) {
    if (!t.parentThreadId) continue
    const pending = lifecycle && (("activeRunId" in t && t.activeRunId != null) || t3.pendingTurn(t))
    if (t.settled && !pending && !snap.blocked.has(t.threadId) && checkQuiet({ ...t, settled: false }, {
      now, minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true, activeRunIds: snap.activeRunIds,
    }).ok) continue
    const seen = new Set<string>()
    let parent: string | null | undefined = t.parentThreadId
    while (parent && !seen.has(parent)) {
      if (parent === id) return true
      seen.add(parent)
      parent = parents.get(parent)
    }
  }
  return false
}

export function liveSnapshot(checking?: Routine["pendingThread"], lifecycle?: Lifecycle): StoreThreads {
  const snap = collectStoreThreads({
    projects: all("project"),
    quests: all("quest") as Kept[],
    tasks: all("task") as KeptTask[],
    // Ignore only this candidate's own reservation, retaining every other protection.
    routines: all("routine").map(r => checking && r.pendingThread === checking ? { ...r, pendingThread: undefined } : r),
  }, lifecycle)
  for (const id of sending.keys()) {
    snap.activeRunIds.add(id)
    const claim = snap.claims.get(id)
    if (claim?.branch) addMapSet(snap.activeBranchesByProject, claim.project, claim.branch)
  }
  return snap
}

/**
 * Clears ended Ichor threads across all own servers and active workspaces, cleans safe worktrees of ended quests
 * and old care/God threads, and counts (and optionally settles) quiet owner threads without touching their worktrees.
 */
export async function clearThreads(r: Routine, opts?: { now?: number; paused?: () => boolean }): Promise<Partial<Routine>> {
  const checkActive = () => {
    if (opts?.paused?.()) throw new Error("Paused for an Ichor update.")
  }
  const now = opts?.now ?? Date.now()
  // Historical direct callers predate schedule identity. Timed retries retain the original manual flag.
  const direct = r.slot === undefined && r.manual === undefined && r.restartAttempt === undefined
  const allowOwn = direct || r.manual === true
  const ownServers = all("server").filter(s => s.on && !s.rented).sort((a, b) => a.id.localeCompare(b.id))
  const activeProjects = all("project").filter(p => !p.archived).sort((a, b) => a.id.localeCompare(b.id))

  const serversByHost = new Map<string, Set<string>>()
  for (const s of all("server").filter(x => !x.rented)) {
    const key = s.ssh ?? "@local"
    addMapSet(serversByHost, key, s.id)
  }

  // What an earlier run was settling when it was cut off is counted on its own record first.
  await reconcileAll()

  const settled: NonNullable<Routine["threads"]> = []
  let unsure = !!get("routine", r.id)?.pendingThread
  /** Settles one thread and counts it. Resolves to why it was not cleared, or nothing. */
  const clear = async (pending: Awaited<ReturnType<typeof prepareSettlement>>): Promise<string | undefined> => {
    checkActive()
    const res = await pending.settle()
    if (res.ok) {
      settled.push(pending.item)
      return
    }
    if (res.unsure) unsure = true
    return sanitize(res.why || "could not be settled") + (res.unsure ? " (the server did not say whether it was cleared, so no more threads were cleared in this run)" : "")
  }
  const changes: string[] = []
  const quietNotes: string[] = []
  const ownResults: Record<string, ScheduleOwn> = { ...(get("schedule", "threads")?.own ?? {}) }
  const visitedHosts = new Set<string>()

  for (const s of ownServers) {
    checkActive()
    const days = s.quietThreads?.days ?? 7
    const ownQuietMs = days * DAY_MS + 1 // Personal threads must be older than the selected number of days.
    const hostKey = s.ssh ?? "@local"
    if (visitedHosts.has(hostKey)) continue
    const hostServers = serversByHost.get(hostKey) ?? new Set([s.id])

    const available = () => {
      const current = get("server", s.id)
      return current?.on && !current.rented && (current.ssh ?? "@local") === hostKey
    }
    if (!available()) continue
    let serverAnswered = false
    const settledOnServer = new Set<string>()
    const settledCounts = { endedQuest: 0, openQuest: 0, care: 0, god: 0, lost: 0, own: 0 }
    let removedFolders = 0
    const keptReasons = new Map<string, number>()
    const failedLines: string[] = []
    const cachedInfo = new Map<string, t3.ThreadInfo>()
    const cachedByProjectId = new Map<string, t3.Listed[]>()
    const allBranchMap = new Map<string, string | null | undefined>()

    const inspect = (id: string) => t3.threadInfo(s, id).catch((): t3.ThreadInfo =>
      ({ ok: false, gone: false, why: "thread details unavailable" }))
    const readList = async (p: Project) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const rows = await Promise.race([
          t3.listThreads(s, p, 8_000).catch(() => undefined),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 10_000) }),
        ])
        if (!rows) return
        const ids = new Set<string>()
        let projectId: string | undefined
        for (const t of rows) {
          if (!t || typeof t.threadId !== "string" || !t.threadId.trim() || ids.has(t.threadId) ||
              typeof t.title !== "string" || (projectId && t.projectId && projectId !== t.projectId)) return
          ids.add(t.threadId)
          projectId ??= t.projectId
        }
        return rows
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    const fetchInfo = async (threadId: string): Promise<t3.ThreadInfo> => {
      const hit = cachedInfo.get(threadId)
      if (hit) return hit
      const info = await inspect(threadId)
      cachedInfo.set(threadId, info)
      if (info.ok) allBranchMap.set(threadId, info.thread.branch ?? null)
      else if (info.gone) allBranchMap.set(threadId, null)
      else allBranchMap.set(threadId, undefined)
      return info
    }

    const probeDeadline = Date.now() + 10_000
    // --- Part A: Ichor's own threads & worktrees across non-archived workspaces ---
    for (const p of activeProjects) {
      checkActive()
      if (!available()) break
      const list = await readList(p)
      if (!list) {
        failedLines.push(`Could not list threads for ${p.name} on ${s.id}`)
        if (!serverAnswered && Date.now() >= probeDeadline) break
        continue
      }
      serverAnswered = true
      const pidInList = list.find(t => t.projectId)?.projectId
      if (pidInList) cachedByProjectId.set(pidInList, list)

      const snap0 = liveSnapshot()
      const keepIds = new Set(get("schedule", "threads")?.keep ?? [])
      const branchMap = new Map<string, string | null | undefined>()
      for (const t of list) {
        if (t.settled || (!snap0.completions.has(t.threadId) && !(direct && isIchorTitle(t.title)))) continue
        const info = await fetchInfo(t.threadId)
        branchMap.set(t.threadId, info.ok ? (info.thread.branch ?? null) : info.gone ? null : undefined)
      }

      const byId = new Map(list.map(t => [t.threadId, t]))
      const classes = classifyThreads(list, branchMap, snap0.knownIds)
      const godProtected = protectedGodIds(p, list)
      const touchedEndedQuests = new Set<number>()

      for (const t of list) {
        if (t.settled) continue
        const cls = classes.get(t.threadId)
        if (!direct && !snap0.claims.has(t.threadId)) continue
        if (cls === "unknown") {
          failedLines.push(`Left ${sanitize(t.title, 80) || t.threadId} (${t.threadId}) on ${s.id}: could not verify its branch`)
          continue
        }
        if (cls !== "ichor" || unsure || settledOnServer.has(t.threadId)) continue

        const decision = chooseIchorThread(t, { now, project: p, byId, branches: branchMap, snapshot: snap0, godProtected, keepIds })
        if (decision.action === "skip") {
          if (decision.unknown || (snap0.taskIds.has(t.threadId) && t.status === "completed")) {
            failedLines.push(`Left thread ${t.threadId} on ${s.id}: ${sanitize(decision.why)}`)
          }
          continue
        }

        const id = t.threadId
        const left = (why: string) => failedLines.push(`Left thread ${id} on ${s.id}: ${sanitize(why)}`)
        const before = await fetchInfo(id)
        if (!before.ok) {
          if (!before.gone) left(before.why)
          continue
        }
        const { branch, worktreePath } = before.thread
        const proof = snap0.completions.get(id)
        checkActive()
        using pending = await prepareSettlement(r.id, { server: s.id, thread: id, title: sanitize(t.title, 120) })
        if (!direct || snap0.claims.has(id)) {
          if (!branch?.startsWith("ichor/") || (proof && proof.branch !== branch)) {
            left("work branch could not be confirmed")
            continue
          }
          const saved = await checkSavedThread(s, p.id, branch, worktreePath, proof?.commit)
            .catch(() => ({ ok: false as const, why: "could not verify saved work" }))
          if (!saved.ok) { left(saved.why); continue }
        }

        // A child, a new turn or a launch reservation can appear during the Git check.
        const freshList = await readList(p)
        const matches = freshList?.filter(x => x.threadId === id)
        if (!freshList || matches?.length !== 1) {
          left("thread identity or descendants could not be confirmed quiet")
          continue
        }
        const current = matches[0]!
        const freshInfo = await inspect(id)
        if (!freshInfo.ok) { if (!freshInfo.gone) left(freshInfo.why); continue }
        const shown = freshInfo.thread
        const freshSnap = liveSnapshot(pending.item)
        const freshKeep = new Set(get("schedule", "threads")?.keep ?? [])
        const curProj = get("project", p.id)
        const claim = freshSnap.claims.get(id)
        if (hasLiveDescendant(id, freshList, freshSnap, now)) {
          left("a descendant thread may still be active")
          continue
        }
        if (!available() || !curProj || curProj.archived || curProj.url !== p.url || curProj.branch !== p.branch ||
            (!direct && (!claim || current.parentThreadId)) ||
            (claim?.quest && !claim.branch && !branch?.startsWith(`ichor/q${freshSnap.threadQuestMap.get(id)?.questN}-`)) ||
            (claim?.server && (!hostServers.has(claim.server) || get("server", claim.server)?.ssh !== s.ssh)) ||
            JSON.stringify(claim) !== JSON.stringify(snap0.claims.get(id)) ||
            JSON.stringify(proof) !== JSON.stringify(freshSnap.completions.get(id)) ||
            current.projectId !== t.projectId || current.title !== t.title ||
            (shown.threadId !== undefined && shown.threadId !== id) || (shown.title !== undefined && shown.title !== current.title) ||
            (shown.projectId && current.projectId && shown.projectId !== current.projectId) ||
            shown.branch !== branch || shown.worktreePath !== worktreePath) {
          left("worker, workspace or task changed during inspection")
          continue
        }
        branchMap.set(id, branch)
        const recheckDecision = chooseIchorThread(current, {
          now, project: curProj, byId: new Map(freshList.map(x => [x.threadId, x])),
          branches: branchMap, snapshot: freshSnap, godProtected: protectedGodIds(curProj, freshList), keepIds: freshKeep,
        })
        if (recheckDecision.action === "skip") { left(recheckDecision.why); continue }
        const quiet = checkQuiet(mergeListAndShow(current, shown), {
          now, minAgeMs: MIN_AGE_MS, minUpdatedMs: MIN_AGE_MS, checkSnoozed: true,
        })
        if (!quiet.ok) { left(quiet.why); continue }

        const why = await clear(pending)
        if (why === undefined) {
          settledOnServer.add(t.threadId)
          if (recheckDecision.category === "ended-quest") {
            settledCounts.endedQuest++
            if (recheckDecision.questN !== undefined) touchedEndedQuests.add(recheckDecision.questN)
          } else if (recheckDecision.category === "open-quest") {
            settledCounts.openQuest++
          } else if (recheckDecision.category === "care") {
            settledCounts.care++
          } else if (recheckDecision.category === "god") {
            settledCounts.god++
          } else {
            settledCounts.lost++
          }
        } else {
          failedLines.push(`Could not settle ${sanitize(t.title, 80) || t.threadId} (${t.threadId}) on ${s.id}: ${why}`)
        }
      }

      // Ended quests (cleaned === true): re-run WORKTREE_SCRIPT and remove gone items from quest.cleanup.left.
      const snapAfter = liveSnapshot()
      const endedQuests = [...(snapAfter.endedCleanedQuests.get(p.id)?.values() ?? [])]
        .filter(q =>
          touchedEndedQuests.has(q.n)
          || (q.cleanup?.left ?? []).some(l => (l.kind === "worktree" || l.kind === "thread") && hostServers.has(l.server)),
        )
        .sort((a, b) => a.n - b.n)

      // Never reuse classification reads for deletion. Even a personal thread with
      // an unrelated title can hold a branch matching the worktree script's prefix.
      const sweep = async (q?: Quest) => {
        if (unsure || !available()) return
        const rows = await readList(p)
        if (!rows) return
        const snapshot = liveSnapshot()
        const protectedIds = new Set(get("schedule", "threads")?.keep ?? [])
        const needsBranch = (t: t3.Listed, snap: StoreThreads, keep: Set<string>) =>
          !t.settled || !checkQuiet({ ...t, settled: false }, {
            now, minAgeMs: MIN_AGE_MS, minUpdatedMs: MIN_AGE_MS, checkSnoozed: true,
          }).ok || snap.claims.get(t.threadId)?.project !== p.id || snap.blocked.has(t.threadId) ||
          snap.activeRunIds.has(t.threadId) || snap.godPresentIds.has(t.threadId) || keep.has(t.threadId)
        const details = new Map<string, string | null>()
        await poolLimit(rows.filter(t => needsBranch(t, snapshot, protectedIds)), OWNER_LIST_CONCURRENCY, async t => {
          const info = await inspect(t.threadId)
          if (!info.ok) return
          const x = info.thread
          if ((x.threadId && x.threadId !== t.threadId) || (x.projectId && t.projectId && x.projectId !== t.projectId)) return
          if (!x.branch && (x.branch === undefined || x.worktreePath || x.status === "preparing" || isIchorTitle(t.title))) return
          details.set(t.threadId, x.branch ?? null)
        })
        const latest = await readList(p)
        checkActive()
        const project = get("project", p.id)
        const snap = liveSnapshot()
        const keep = new Set(get("schedule", "threads")?.keep ?? [])
        if (!latest || !available() || !project || project.archived || project.url !== p.url || project.branch !== p.branch ||
            snap.unknownActiveBranchProjects.has(p.id)) return
        const branches = new Set(snap.activeBranchesByProject.get(p.id))
        for (const id of keep) {
          const claim = snap.claims.get(id)
          if (claim?.project === p.id && claim.branch) branches.add(claim.branch)
        }
        const byThread = new Map(rows.map(t => [t.threadId, t]))
        for (const t of latest) {
          if (!needsBranch(t, snap, keep)) continue
          const old = byThread.get(t.threadId)
          if (!old || old.updatedAt !== t.updatedAt || old.title !== t.title || !details.has(t.threadId)) return
        }
        for (const branch of details.values()) if (branch) branches.add(branch.replace(/^refs\/heads\//, ""))
        for (const god of [project.god, project.memberGod]) {
          if (god && hostServers.has(god.server) && !god.branch && !details.get(god.thread)) return
        }
        if (q) {
          const current = snap.endedCleanedQuests.get(p.id)?.get(q.n)
          if (current?.id !== q.id || current.state !== q.state || current.ended !== q.ended ||
              snap.openQuestNums.get(p.id)?.has(q.n) || snap.uncleanedQuestNums.get(p.id)?.has(q.n)) return
        }
        const wt = await runWorktreeCleanup(s, p.id, q
          ? { mode: "quest", questN: q.n, unsettled: [...branches] }
          : { mode: "other", keep: [...branches] })
        return { wt, latest }
      }

      for (const q of endedQuests) {
        const result = await sweep(q)
        if (!result) { failedLines.push(`Left quest ${q.n} folders on ${s.id}: protections changed or could not be verified`); continue }
        const { wt, latest } = result
        if (!wt.ok) {
          failedLines.push(`Could not clean quest ${q.n} folders on ${s.id}: ${wt.err || "worktree cleanup failed"}`)
          continue
        }
        removedFolders += wt.removed.length
        for (const k of wt.kept) keptReasons.set(k.why, (keptReasons.get(k.why) ?? 0) + 1)

        const latestQ = get("quest", q.id)
        if (latestQ && (latestQ.state === "delivered" || latestQ.state === "stopped") && latestQ.cleaned && latestQ.cleanup) {
          const removedSet = new Set(wt.removed.map(x => x.path))
          const keptSet = new Set(wt.kept.map(x => x.path))
          const nowSettled = new Set(settledOnServer)
          for (const t of latest) if (t.settled) nowSettled.add(t.threadId)
          const nextLeft = pruneQuestCleanupLeft(latestQ.cleanup.left, hostServers, nowSettled, removedSet, keptSet)
          if (nextLeft.length !== latestQ.cleanup.left.length) {
            save("quest", { ...latestQ, cleanup: { ...latestQ.cleanup, left: nextLeft } })
          }
        }
      }

      const other = await sweep()
      if (!other) {
        failedLines.push(`Left care and God folders on ${s.id}: protections changed or could not be verified`)
      } else if (!other.wt.ok) {
        failedLines.push(`Could not clean care and God folders for ${p.name} on ${s.id}: ${sanitize(other.wt.err || "worktree cleanup failed")}`)
      } else {
        removedFolders += other.wt.removed.length
        for (const k of other.wt.kept) keptReasons.set(k.why, (keptReasons.get(k.why) ?? 0) + 1)
      }
    }

    // --- Part B: The owner's threads (strictly read-only SQLite, never touching any worktree, never logging titles) ---
    checkActive()
    if (activeProjects.length && !serverAnswered) {
      const why = "Worker did not return a workspace thread list. Will retry on the next pass."
      changes.push(`Could not reach ${s.id}: ${why}`)
      ownResults[s.id] = { at: now, quiet: 0, days, why }
      continue
    }
    const dbRes = await readT3Projects(s)
    if (!activeProjects.length && dbRes.ok) serverAnswered = true

    if (!dbRes.ok) {
      ownResults[s.id] = { at: now, quiet: 0, days, why: dbRes.why }
    } else {
      const lists = await poolLimit(dbRes.projects, OWNER_LIST_CONCURRENCY, async proj => {
        const cached = cachedByProjectId.get(proj.id)
        if (cached) return cached
        return await t3.listProjectThreads(s, proj.id).catch(() => undefined)
      })
      if (lists.some(l => !l)) {
        ownResults[s.id] = { at: now, quiet: 0, days, why: "Could not list threads of all projects." }
      } else {
        const combinedMap = new Map<string, t3.Listed>()
        for (const l of lists) {
          for (const t of l!) if (!combinedMap.has(t.threadId)) combinedMap.set(t.threadId, t)
        }
        const combined = [...combinedMap.values()]
        const snapOwn = liveSnapshot()
        const keepIds = new Set(get("schedule", "threads")?.keep ?? [])

        for (const t of needBranchForClassification(combined, snapOwn.knownIds)) {
          if (!allBranchMap.has(t.threadId)) await fetchInfo(t.threadId)
        }
        const classes = classifyThreads(combined, allBranchMap, snapOwn.knownIds)

        const quietOwn: t3.Listed[] = []
        for (const t of combined) {
          if (t.settled || settledOnServer.has(t.threadId)) continue
          if (classes.get(t.threadId) !== "own") continue
          const q = checkQuiet(t, {
            now,
            minAgeMs: MIN_AGE_MS,
            minUpdatedMs: ownQuietMs,
            checkSnoozed: true,
            activeRunIds: snapOwn.activeRunIds,
            keepIds,
          })
          if (q.ok) quietOwn.push(t)
        }

        if (!allowOwn || !s.quietThreads?.on) {
          ownResults[s.id] = { at: now, quiet: quietOwn.length, days }
          if (quietOwn.length > 0) {
            quietNotes.push(`${quietOwn.length} of your own threads on ${s.id} are older than ${plural(days, "day", "days")} and quiet.`)
          }
        } else {
          let remainingQuiet = quietOwn.length
          for (const t of quietOwn) {
            if (unsure) break
            checkActive()
            using pending = await prepareSettlement(r.id, { server: s.id, thread: t.threadId, title: "", own: true })
            const freshInfo = await inspect(t.threadId)
            if (!freshInfo.ok) {
              if (freshInfo.gone) { remainingQuiet--; continue }
              failedLines.push(`Left your thread ${t.threadId} on ${s.id}: ${sanitize(freshInfo.why)}`)
              continue
            }
            const freshSnap = liveSnapshot(pending.item)
            const freshKeep = new Set(get("schedule", "threads")?.keep ?? [])
            const settings = get("server", s.id)?.quietThreads
            if (!available() || !settings?.on || (settings.days ?? 7) !== days || freshSnap.knownIds.has(t.threadId) ||
                freshSnap.blocked.has(t.threadId) || (freshInfo.thread.title && freshInfo.thread.title !== t.title) ||
                (freshInfo.thread.threadId && freshInfo.thread.threadId !== t.threadId) ||
                [...freshSnap.pendingTitles.values()].some(titles => titles.has(t.title)) ||
                [...freshSnap.activeBranchesByProject.values()].some(branches => branches.has(freshInfo.thread.branch ?? "")) ||
                hasLiveDescendant(t.threadId, combined, freshSnap, now)) continue
            const merged = mergeListAndShow(t, freshInfo.thread)
            const recheck = checkQuiet(merged, {
              now,
              minAgeMs: MIN_AGE_MS,
              minUpdatedMs: ownQuietMs,
              checkSnoozed: true,
              activeRunIds: freshSnap.activeRunIds,
              keepIds: freshKeep,
            })
            if (!recheck.ok) {
              if (!recheck.unknown) remainingQuiet--
              else failedLines.push(`Left your thread ${t.threadId} on ${s.id}: ${recheck.why}`)
              continue
            }
            const why = await clear(pending)
            if (why === undefined) {
              settledOnServer.add(t.threadId)
              settledCounts.own++
              remainingQuiet--
            } else {
              failedLines.push(`Could not settle your thread ${t.threadId} on ${s.id}: ${why}`)
            }
          }
          ownResults[s.id] = { at: now, quiet: Math.max(0, remainingQuiet), days }
        }
      }
    }

    if (serverAnswered) visitedHosts.add(hostKey)

    if (settledCounts.endedQuest) changes.push(`Settled ${plural(settledCounts.endedQuest, "thread", "threads")} of ended quests on ${s.id}`)
    if (settledCounts.openQuest) changes.push(`Settled ${plural(settledCounts.openQuest, "old thread", "old threads")} of open quests on ${s.id}`)
    if (settledCounts.care) changes.push(`Settled ${plural(settledCounts.care, "care thread", "care threads")} on ${s.id}`)
    if (settledCounts.god) changes.push(`Settled ${plural(settledCounts.god, "old God thread", "old God threads")} on ${s.id}`)
    if (settledCounts.lost) changes.push(`Settled ${plural(settledCounts.lost, "lost Ichor thread", "lost Ichor threads")} on ${s.id}`)
    if (settledCounts.own) changes.push(`Settled ${settledCounts.own} of your own quiet threads on ${s.id}`)
    if (removedFolders) changes.push(`Removed ${plural(removedFolders, "folder", "folders")} on ${s.id} whose work is on origin (removed folders do not come back)`)
    for (const [reason, count] of keptReasons) {
      changes.push(`Left ${count} on ${s.id}: ${reason}`)
    }
    changes.push(...failedLines)
  }

  checkActive()
  const sched = get("schedule", "threads")
  if (sched) {
    save("schedule", { ...sched, own: ownResults })
  }

  const trimmedChanges = changes.slice(0, 100).map(line => sanitize(line, 500))
  const why = trimmedChanges.length === 0
    ? (quietNotes.length ? `Nothing to clear. ${quietNotes.join(" ")}` : "Nothing to clear.")
    : undefined

  return {
    changes: trimmedChanges,
    ...(settled.length ? { threads: settled } : {}),
    ...(why ? { why } : {}),
  }
}

const restoring = new Map<string, Promise<Routine>>()

/**
 * Unsettles exactly the threads settled by `r`, records any failures, and adds unsettled thread IDs to
 * `Schedule.keep` (newest 500) so the next run leaves them alone. Removed folders never come back.
 * A run that was cut off, or still has a thread in doubt, keeps its state and its retry: only what came back
 * leaves its list.
 */
export function takeBackThreads(r: Routine): Promise<Routine> {
  const active = restoring.get(r.id)
  if (active) return active
  const work = restoreThreads(r).finally(() => restoring.delete(r.id))
  restoring.set(r.id, work)
  return work
}

async function restoreThreads(r: Routine): Promise<Routine> {
  const takeable = () => {
    const found = get("routine", r.id)
    if (!found || found.kind !== "threads" || !["done", "failed", "interrupted"].includes(found.state)) {
      throw new Error("There is nothing to take back here.")
    }
    return found
  }
  takeable()
  await reconcile(r.id)
  const cur = takeable()
  if (!cur.threads?.length) {
    throw new Error(cur.pendingThread || cur.lifecyclePending?.length
      ? "Its server does not answer, so it is not known yet whether a thread was cleared. Try again later."
      : "There are no settled threads to take back here. Removed folders do not come back.")
  }

  const restored = new Set<string>()
  const key = (item: NonNullable<Routine["threads"]>[number]) => JSON.stringify([item.server, item.thread])
  const failed: string[] = []

  for (const item of cur.threads) {
    const res = await withQuestThread(item.server, item.thread, async () => {
      if (!takeable().threads?.some(x => key(x) === key(item))) return { ok: false, why: "Already restored" }
      const result = await t3.unsettle({ server: item.server, thread: item.thread })
      if (result.ok) {
        const sched = get("schedule", "threads")
        if (sched) {
          save("schedule", { ...sched, keep: mergeKeep(sched.keep, [item.thread], KEEP_LIMIT) })
          await confirmWrite("schedule", "threads")
        }
      }
      return result
    })
    if (res.ok) {
      restored.add(key(item))
    } else {
      const label = item.own
        ? `your thread ${item.thread} on ${item.server}`
        : `${item.title ? `${sanitize(item.title, 80)} (${item.thread})` : item.thread} on ${item.server}`
      failed.push(`${label}: ${sanitize(res.why || "could not be unsettled")}`)
    }
  }

  const parts: string[] = []
  if (restored.size === cur.threads.length) {
    parts.push(`Brought back ${plural(restored.size, "thread", "threads")}.`)
  } else if (restored.size > 0) {
    parts.push(`Brought back ${restored.size} of ${cur.threads.length} threads.`)
    parts.push(`Could not bring back: ${failed.join("; ")}.`)
  } else {
    parts.push(`Could not bring back: ${failed.join("; ")}.`)
  }

  const latest = get("routine", r.id) ?? cur
  // Taking back a recovery attempt must not turn its failure into a successful schedule slot.
  const remaining = (latest.threads ?? []).filter(item => !restored.has(key(item)))
  const failedRecovery = latest.state === "failed" && (latest.restartAttempt ?? 0) > 0
  const open = latest.state === "interrupted" || failedRecovery || !!latest.pendingThread || !!latest.lifecyclePending?.length
  // Why it was cut off stays in front of what Take back says.
  const history = open ? (latest.why ?? "").split(/ ?(?:Brought back|Could not bring back)/)[0] : ""
  const warning = " Removed folders do not come back."
  const report = [history, ...parts].filter(Boolean).join(" ")
  const limit = 600 - warning.length

  return save("routine", {
    ...latest,
    ...(latest.lifecyclePending && restored.size ? { undoneAt: Date.now() } : {}),
    ...(open || remaining.length
      ? { threads: remaining }
      : { state: "undone" as const }),
    why: (report.length > limit ? report.slice(0, limit - 1) + "…" : report) + warning,
  })
}
