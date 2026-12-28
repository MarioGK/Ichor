import type { Project, Routine, Schedule } from "./types.ts"

export const recoveryLimit = 3

// The scheduler and the page must agree even when a failed retry has no stored deadline.
export function recoveryTime(
  r: Routine,
  history: readonly Routine[],
  schedule: Schedule | undefined,
  project: Project | undefined,
  { slot = r.at, manual, restartAttempt = 0 }: Pick<Routine, "slot" | "manual" | "restartAttempt"> = r,
): number | undefined {
  if (restartAttempt >= recoveryLimit && !r.pausedForDeploy) return
  if (!manual && (!schedule?.on || schedule.from > slot)) return
  if (r.kind !== "threads" && (!project || project.archived || (!manual && project.care === false))) return
  const due = r.retryAt ?? r.ended ?? r.at
  if (r.state === "interrupted") return due
  // A deployment can resume the original attempt without spending a crash retry.
  if (r.state !== "failed" || (!restartAttempt && !(r.kind === "threads" && r.resumes))) return
  // Only the first genuine failure in this workspace and slot gets another try.
  if (history.some(x => x.id !== r.id && x.kind === r.kind && x.project === r.project
    && x.state === "failed" && (x.slot ?? x.at) === slot)) return
  return due + 5 * 60_000
}
