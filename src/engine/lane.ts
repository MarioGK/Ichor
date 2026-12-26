/** The fast lane for small wishes, and leaving it. */
import { remove } from "../store.ts"
import type { Happened, Quest, Run } from "../types.ts"
import { type Kept, type KeptTask, clean, tasksOf, fresh } from "./kept.ts"
import { writeQuest, closeWait } from "./record.ts"
import { settle, halt } from "./threads.ts"
import { taskWaits } from "./waits.ts"
import { fails } from "../quests.ts"

export function eventsAfterLarge(q: Pick<Quest, "events">): Happened[] {
  const ev = q.events ?? []
  for (let i = ev.length - 1; i >= 0; i--) {
    if (ev[i]!.what === "large") return ev.slice(i + 1)
  }
  return ev
}

export function lastTryBranch(q: Quest): string | undefined {
  return tasksOf(q).filter(t => t.run?.branch).at(-1)?.run?.branch
}

/** Leaves the fast lane cleanly and hands the quest to the normal planning flow. */
export function leaveLane(q: Kept, why: string, branch?: string) {
  const now = fresh(q)
  if (!now || now.state === "delivered" || now.state === "stopped") return
  const tasks = tasksOf(now) as KeptTask[]
  const runs = [now.leader, now.judge, now.short?.by, ...tasks.flatMap(t => [t.run, t.check])].filter((r): r is Run => !!r)
  const threadIds = [...new Set([...(now.threads ?? []), ...runs.map(r => r.thread), ...tasks.flatMap(t => t.parked ? [t.parked.thread] : [])])]
  for (const r of runs) void (r.ended ? settle(r) : halt(r))
  const tryBranch = branch || tasks.filter(t => t.run?.branch).at(-1)?.run?.branch
  for (const t of tasks) {
    taskWaits.delete(t.id)
    remove("task", t.id)
  }
  for (const k of [...fails.keys()]) if (k.includes(now.id)) fails.delete(k)
  const reason = clean(why, 1_500) || "Left the fast lane."
  const paused = now.state === "paused"
  writeQuest(
    now,
    {
      small: undefined,
      smallChecked: undefined,
      plan: undefined,
      leader: undefined,
      judge: undefined,
      short: undefined,
      commit: undefined,
      tip: undefined,
      provedCommit: undefined,
      tested: undefined,
      trying: undefined,
      slow: undefined,
      passed: undefined,
      alone: undefined,
      rest: undefined,
      scope: undefined,
      files: undefined,
      findings: undefined,
      found: undefined,
      left: undefined,
      ready: undefined,
      began: undefined,
      resetBranch: undefined,
      behind: undefined,
      behindStuck: undefined, behindStopped: undefined,
      waited: undefined,
      replanned: undefined,
      lostTasks: undefined,
      advice: undefined,
      moved: undefined,
      onto: undefined,
      proofs: undefined,
      asked: undefined,
      evidence: undefined,
      built: undefined,
      look: undefined,
      learned: undefined,
      shots: undefined,
      absentAsked: undefined,
      tries: 0,
      merges: 0,
      round: 1,
      why: undefined,
      large: { why: reason, ...(tryBranch && { branch: tryBranch }), at: Date.now() },
      ...(threadIds.length && { threads: threadIds }),
      ...(paused ? { state: "paused", before: "planning" } : { state: "planning", before: undefined }),
    },
    ...closeWait(now),
    { what: "large", why: clean(reason, 300) },
    ...(paused ? [] : [{ what: "step" as const, step: "branch" as const }]),
  )
}

export function questFilesOf(q: Quest): string[] {
  if (q.files?.length) return q.files
  return tasksOf(q).flatMap(t => t.role === "scout" ? [] : (t.files ?? []))
}

export function keptParked(t: KeptTask, parkWork = false): KeptTask["parked"] {
  if (parkWork && t.run?.branch) return { thread: t.run.thread, branch: t.run.branch }
  if (t.parked) return t.parked
  if (t.run?.branch && t.why === "It ended without a result.") {
    return { thread: t.run.thread, branch: t.run.branch }
  }
  return undefined
}
