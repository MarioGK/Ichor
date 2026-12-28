import { eta, usual } from "./status.ts"
import { displayedFinish } from "./status/eta.ts"
import { all, get } from "./store.ts"
import type { Quest } from "./types.ts"

export function deadlineForecast(q: Quest, now: number): { finishAt: number; blockerN?: number } | undefined {
  const workspace = get("project", q.project)
  if (!workspace || workspace.archived || q.wait?.owner) return
  const allTasks = all("task")
  const tasks = allTasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  const peers = all("quest").filter(peer => peer.project === q.project)
  const live = !!workspace.live
  const history = usual(peers, allTasks, q.project, { live })
  const estimate = eta(q, tasks, history, { now, live })
  const finishAt = displayedFinish(estimate?.presentation, now)
  if (finishAt === undefined) return
  const blockerN = estimate?.blockerN
  return { finishAt, ...(blockerN !== undefined && { blockerN }) }
}

export function deadlineStep(
  previous: { late: boolean; episode: number } | undefined,
  deadlineAt: number,
  finishAt: number | undefined,
): { late: boolean; episode: number; notify: boolean } {
  const wasLate = previous?.late ?? false
  const late = finishAt !== undefined && Number.isFinite(finishAt) ? finishAt > deadlineAt : wasLate
  const notify = late && !wasLate
  return { late, episode: (previous?.episode ?? 0) + Number(notify), notify }
}
