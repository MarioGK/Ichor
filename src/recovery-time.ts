import type { Project, Routine, Schedule } from "./types.ts"

export const recoveryLimit = 3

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
  if (r.state !== "failed" || (!restartAttempt && !(r.kind === "threads" && r.resumes))) return
  if (history.some(x => x.id !== r.id && x.kind === r.kind && x.project === r.project
    && x.state === "failed" && (x.slot ?? x.at) === slot)) return
  return due + 5 * 60_000
}
