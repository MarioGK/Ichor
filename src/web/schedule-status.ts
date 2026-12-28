import { recoveryTime } from "../recovery-time.ts"
import type { Project, Routine, Schedule, ScheduleId } from "../types.ts"

export const scheduleKinds = { memory: "tidy", learn: "improve", threads: "threads" } as const

export type ThreadRoutine = Routine & {
  resumes?: string
  threadProgress?: { root: string; completed: string[] }
}

export type ThreadRunStatus =
  | "running"
  | "recovering"
  | "paused_for_update"
  | "waiting"
  | "recovered"
  | "superseded"
  | "unresolved"
  | "failed"
  | "done"
  | "undone"

export type ThreadRunProjection = {
  id: string
  status: ThreadRunStatus
  chainKey: string
  rootId: string
  recoveredBy?: string
  supersededBy?: string
  retryAt?: number
  label: string
  note?: string
}

export type ThreadHistorySummary = {
  total: number
  running: number
  recovering: number
  pausedForUpdate: number
  waiting: number
  recovered: number
  superseded: number
  unresolved: number
  failed: number
  done: number
  undone: number
}

export type ThreadHistoryProjection = {
  byId: Map<string, ThreadRunProjection>
  ordered: ThreadRoutine[]
  summary: ThreadHistorySummary
}

export function interruptedReason(r: Routine) {
  return r.why || (r.pausedForDeploy ? "Paused for an Ichor update." : "Ichor restarted during this run.")
}

function resultAt(r: Routine) {
  return r.ended ?? r.run?.ended ?? r.at
}

function describe(r: Routine) {
  if (r.state === "interrupted") return interruptedReason(r)
  if (r.state === "failed") return r.why ? `Failed: ${r.why}` : "Failed."
  if (r.state === "undone") return "Taken back."
  return r.changes?.join("; ") || r.why || "Nothing had to change."
}

function orderChain(chain: ThreadRoutine[]): ThreadRoutine[] {
  const byId = new Map(chain.map(r => [r.id, r]))
  const base = [...chain].sort((a, b) =>
    a.at - b.at
    || resultAt(a) - resultAt(b)
    || (a.restartAttempt ?? 0) - (b.restartAttempt ?? 0)
    || a.id.localeCompare(b.id),
  )
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: ThreadRoutine[] = []
  let cyclic = false
  const visit = (r: ThreadRoutine) => {
    if (visited.has(r.id)) return
    if (visiting.has(r.id)) {
      cyclic = true
      return
    }
    visiting.add(r.id)
    if (r.resumes && r.resumes !== r.id) {
      const pred = byId.get(r.resumes)
      if (pred) visit(pred)
    }
    visiting.delete(r.id)
    visited.add(r.id)
    ordered.push(r)
  }
  for (const r of base) visit(r)
  // A cycle cannot establish precedence. Keep the newest attempt last.
  return cyclic ? base : ordered
}

// Pure projection over raw thread cleanup history. Never mutates input routines.
// Uses exact predecessor (`resumes`) and root (`threadProgress.root`) identity first,
// then conservative legacy matching by kind, project, explicit slot and manual flag.
export function projectThreadHistory(
  routines: readonly ThreadRoutine[],
  schedule: Schedule | undefined,
  projects: readonly Project[],
): ThreadHistoryProjection {
  const byProject = new Map(projects.map(p => [p.id, p]))
  const runs = routines.filter((r): r is ThreadRoutine => r.kind === "threads")
  const ordered = [...runs].sort((a, b) =>
    b.at - a.at || resultAt(b) - resultAt(a) || b.id.localeCompare(a.id),
  )
  // Keep quest receipts in Take back history as standalone entries. Only schedule
  // attempts can share a slot, resume another attempt or consume a retry.
  const attempts = runs.filter(r => !r.lifecyclePending)
  const byRunId = new Map(attempts.map(r => [r.id, r]))
  // As in recoveries(), a newer timed slot or a later success retires a wait.
  // Neither establishes that the interrupted work itself was completed.
  let newestTimed = -1
  const lastSuccess = new Map<string, number>()
  for (const r of attempts) {
    if (r.manual === false) newestTimed = Math.max(newestTimed, r.slot ?? r.at)
    if (r.state === "done" || r.state === "undone") {
      lastSuccess.set(r.project, Math.max(lastSuccess.get(r.project) ?? -1, r.at))
    }
  }

  // Disjoint set keyed by routine id.
  const parent = new Map<string, string>()
  for (const r of runs) parent.set(r.id, r.id)
  const find = (id: string): string => {
    let cur = id
    while (parent.get(cur) !== cur) cur = parent.get(cur)!
    let walk = id
    while (walk !== cur) {
      const next = parent.get(walk)!
      parent.set(walk, cur)
      walk = next
    }
    return cur
  }
  const union = (a: string, b: string) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(rb, ra)
  }

  // 1. Exact predecessor identity (`resumes`).
  for (const r of attempts) {
    if (!r.resumes || r.resumes === r.id) continue
    const pred = byRunId.get(r.resumes)
    if (pred && pred.project === r.project) union(r.id, pred.id)
  }

  // 2. Exact root identity (`threadProgress.root`).
  const firstByRoot = new Map<string, string>()
  for (const r of attempts) {
    const root = r.threadProgress?.root
    if (!root) continue
    const rootRun = byRunId.get(root)
    if (rootRun && rootRun.project === r.project) union(r.id, rootRun.id)
    const key = `${r.project}\0root:${root}`
    const prev = firstByRoot.get(key)
    if (prev) union(r.id, prev)
    else firstByRoot.set(key, r.id)
  }

  // 3. Conservative legacy matching by kind, project, explicit slot and manual identity.
  // Runs without an explicit `slot` or with conflicting explicit roots stay separate.
  const legacyBySlot = new Map<string, ThreadRoutine>()
  for (const r of attempts) {
    if (r.slot === undefined) continue
    const key = `${r.project}\0slot:${r.slot}\0manual:${r.manual ? 1 : 0}`
    const prev = legacyBySlot.get(key)
    if (!prev) {
      legacyBySlot.set(key, r)
      continue
    }
    const prevRoot = prev.threadProgress?.root
    const curRoot = r.threadProgress?.root
    if (prevRoot && curRoot && prevRoot !== curRoot) continue
    union(prev.id, r.id)
  }

  // Group runs into connected chains.
  const chains = new Map<string, ThreadRoutine[]>()
  for (const r of runs) {
    const key = find(r.id)
    let arr = chains.get(key)
    if (!arr) chains.set(key, arr = [])
    arr.push(r)
  }

  const byId = new Map<string, ThreadRunProjection>()
  const summary: ThreadHistorySummary = {
    total: runs.length,
    running: 0,
    recovering: 0,
    pausedForUpdate: 0,
    waiting: 0,
    recovered: 0,
    superseded: 0,
    unresolved: 0,
    failed: 0,
    done: 0,
    undone: 0,
  }

  for (const [chainKey, members] of chains) {
    const chain = orderChain(members)
    const rooted = chain.find(r => r.threadProgress?.root && chain.some(m => m.id === r.threadProgress?.root))
      ?? chain.find(r => r.threadProgress?.root)
    const rootId = chain[0]!.lifecyclePending ? chain[0]!.id : rooted?.threadProgress?.root ?? chain[0]!.id

    for (let i = 0; i < chain.length; i++) {
      const r = chain[i]!
      const earlier = chain.slice(0, i)
      const later = chain.slice(i + 1)
      const laterDone = later.find(x => x.state === "done")
      const laterRunning = later.find(x => x.state === "running")
      const laterAny = later.at(-1)
      const earlierInterrupted = earlier.filter(x => x.state === "interrupted")
      const hasEarlierInterruption = earlierInterrupted.length > 0
      const hasEarlierFailure = earlier.some(x => x.state === "failed")
      const rawRetryAt = !r.lifecyclePending && (r.state === "interrupted" || r.state === "failed")
        ? recoveryTime(r, attempts, schedule, byProject.get(r.project))
        : undefined
      const displaced = r.at < (lastSuccess.get(r.project) ?? -1)
        || (r.manual === false && (r.slot ?? r.at) < newestTimed)
      const retryAt = !laterAny && !displaced ? rawRetryAt : undefined

      let status: ThreadRunStatus
      let label: string
      let note: string | undefined
      let recoveredBy: string | undefined
      let supersededBy: string | undefined

      if (r.state === "running") {
        const isRecovering = Boolean(r.restartAttempt)
          || Boolean(r.resumes)
          || Boolean(r.threadProgress?.root && r.threadProgress.root !== r.id)
          || hasEarlierInterruption
          || hasEarlierFailure
        if (isRecovering) {
          status = "recovering"
          label = "recovering"
          note = r.pausedForDeploy || earlierInterrupted.at(-1)?.pausedForDeploy
            ? "Resuming after an Ichor update."
            : "Recovering an earlier interrupted run."
          summary.recovering++
        } else {
          status = "running"
          label = "under way"
          summary.running++
        }
      } else if (r.state === "done") {
        status = "done"
        label = "done"
        summary.done++
      } else if (r.state === "undone") {
        status = "undone"
        label = "taken back"
        summary.undone++
      } else if (r.state === "failed") {
        status = "failed"
        summary.failed++
        if (laterRunning) {
          label = "failed"
          note = "A newer recovery attempt is running."
        } else if (retryAt !== undefined) {
          label = "failed · retrying"
          note = "Another try is scheduled."
        } else if (laterDone) {
          label = "failed"
          note = "A later run in this slot succeeded, but this attempt failed."
        } else {
          label = "failed"
        }
      } else if (laterDone) {
        status = "recovered"
        recoveredBy = laterDone.id
        label = "recovered"
        note = "Interrupted run recovered by a later run."
        summary.recovered++
      } else if (laterRunning) {
        status = "superseded"
        supersededBy = laterRunning.id
        label = "superseded"
        note = "Interrupted run is being recovered by a newer attempt."
        summary.superseded++
      } else if (laterAny) {
        status = "superseded"
        supersededBy = laterAny.id
        label = "superseded"
        note = laterAny.state === "failed"
          ? "Interrupted run replaced by a later attempt that failed."
          : "Interrupted run replaced by a later attempt."
        summary.superseded++
      } else if (retryAt !== undefined) {
        if (r.pausedForDeploy) {
          status = "paused_for_update"
          label = "paused for update · retrying"
          note = "Waiting to resume after an Ichor update."
          summary.pausedForUpdate++
        } else {
          status = "waiting"
          label = "interrupted · retrying"
          note = "Waiting to try again."
          summary.waiting++
        }
      } else {
        status = "unresolved"
        label = r.pausedForDeploy ? "paused for update · not retrying" : "interrupted · not retrying"
        note = "No automatic retry is scheduled."
        summary.unresolved++
      }

      byId.set(r.id, {
        id: r.id,
        status,
        chainKey,
        rootId,
        ...(recoveredBy ? { recoveredBy } : {}),
        ...(supersededBy ? { supersededBy } : {}),
        ...(retryAt !== undefined ? { retryAt } : {}),
        label,
        ...(note ? { note } : {}),
      })
    }
  }

  return { byId, ordered, summary }
}

// An attached agent can finish after a more recently started run. The schedule
// summary is only a snapshot and may never have heard about that completion.
export function scheduleStatus(
  id: ScheduleId,
  schedule: Schedule | undefined,
  routines: readonly ThreadRoutine[],
  projects: readonly Project[],
) {
  const byId = new Map(projects.map(p => [p.id, p]))
  const active = (pid: string) => !pid || !byId.get(pid)?.archived
  const workspaceWait = schedule?.on === true && Object.entries(schedule?.places ?? {}).some(([pid, place]) =>
    place.waits && active(pid) && byId.get(pid)?.care !== false,
  )
  const threadHistory = id === "threads" ? projectThreadHistory(routines, schedule, projects) : undefined
  let latest: ThreadRoutine | undefined
  let running = false
  let recovering = false
  const byWorkspace = new Map<string, ThreadRoutine>()
  const busyWorkspaces = new Set<string>()
  for (const r of routines) {
    if (r.lifecyclePending || r.kind !== scheduleKinds[id] || !active(r.project)) continue
    if (r.state === "running") {
      running = true
      busyWorkspaces.add(r.project)
      if (threadHistory ? threadHistory.byId.get(r.id)?.status === "recovering" : r.restartAttempt) {
        recovering = true
      }
    } else {
      const ended = resultAt(r)
      const previous = byWorkspace.get(r.project)
      if (!previous || ended > resultAt(previous) || (ended === resultAt(previous) && r.at > previous.at)) {
        byWorkspace.set(r.project, r)
      }
      if (!latest || ended > resultAt(latest) || (ended === resultAt(latest) && r.at > latest.at)) latest = r
    }
  }

  const paused = schedule?.on === false
  const threadRetry = latest && threadHistory?.byId.get(latest.id)?.retryAt
  const result = latest && (paused ? !!latest.manual
    : threadRetry !== undefined || resultAt(latest) >= (schedule?.last ?? 0)) ? latest : undefined
  const retryAt = result && !running
    ? threadHistory ? threadRetry : recoveryTime(result, routines, schedule, byId.get(result.project))
    : undefined
  const pending = recovering || retryAt !== undefined
  const summary = pending ? undefined : result ? describe(result) : paused ? undefined : schedule?.said
  const failed = !pending && (result
    ? result.state === "failed" || result.state === "interrupted"
    : !!summary?.startsWith("Failed"))
  // A successful run in one workspace should not hide another workspace's failure.
  const workspaceFailures = id === "threads" ? [] : [...byWorkspace.values()].filter(r =>
    (!paused || !!r.manual) && !busyWorkspaces.has(r.project) && (r.state === "failed" || r.state === "interrupted")
    && recoveryTime(r, routines, schedule, byId.get(r.project)) === undefined,
  ).map(r => ({ id: r.project, name: byId.get(r.project)?.name ?? r.project, reason: describe(r) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const retryReason = result?.state === "interrupted" ? interruptedReason(result)
    : result?.why || "The last try did not finish."
  return {
    running,
    recovering,
    failed,
    workspaceWait,
    workspaceFailures,
    retryAt,
    retryReason,
    summary,
    lastAt: result ? resultAt(result) : paused ? undefined : schedule?.last,
    threadHistory,
  }
}
