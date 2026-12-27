import { provenRows } from "../../proven.ts"
import { inferStuckCause } from "../../status.ts"
import type { Quest, Task } from "../../types.ts"

export type CathedralReview = {
  quest: Quest
  state: "reviewing" | "waiting" | "failed"
  active: boolean
  round: number
  proven: number
  total: number
  pending: number
  failed: number
  detail: string
}

// Keep the same unit and precedence as ProofOverview, including picture-only rows.
function progress(quest: Quest, tasks: Task[]) {
  const rows = provenRows(quest, tasks)
  let proven = 0
  let pending = 0
  let failed = 0
  for (const row of rows) {
    if (row.state === "proven") proven++
    else if (row.state === "picture") continue
    else if (row.proofs.some(p => p.state === "bad")) failed++
    else if (row.state === "waits" || row.state === "runs" ||
      row.proofs.some(p => p.state === "waits" || p.state === "runs")) pending++
  }
  return { proven, total: rows.length, pending, failed }
}

const priority = { failed: 0, reviewing: 1, waiting: 2 }

/** Only use the caller's visible records. A city or party selection would hide parallel reviews. */
export function cathedralReviews(projectId: string, quests: readonly Quest[], tasks: readonly Task[]): CathedralReview[] {
  const byQuest = new Map<string, Task[]>()
  for (const task of tasks) {
    const group = byQuest.get(task.quest)
    if (group) group.push(task)
    else byQuest.set(task.quest, [task])
  }

  const reviews: CathedralReview[] = []
  const seen = new Set<string>()
  const runs = new Set<string>()
  const candidates = quests.filter(q => q.project === projectId && q.id && !q.short &&
    (q.state === "judging" || q.state === "working" || q.state === "stuck" || q.state === "paused"))
  candidates.sort((a, b) => a.n - b.n || a.id.localeCompare(b.id))
  for (const quest of candidates) {
    if (seen.has(quest.id)) continue
    // Release trouble can outlast the pass event in the retained history.
    if (quest.state === "stuck") {
      const cause = inferStuckCause(quest)
      if (cause === "send" || cause === "live" || (cause === "error" && quest.pushed !== undefined)) continue
    }
    // An early pass can remain in judging while a merge waits its turn.
    const last = quest.events?.findLast(e => e.what === "passed" || e.what === "back" || e.what === "judge" ||
      e.what === "again" || e.what === "added" || e.what === "large")
    if (last?.what === "passed" && (last.n === undefined || last.n === quest.round)) continue

    const judging = quest.state === "judging"
    const run = quest.judge
    const key = run?.thread ? `${run.server || ""}\0${run.thread}` : undefined
    const active = judging && !!run && run.ended === undefined && (!key || !runs.has(key))
    const counts = progress(quest, byQuest.get(quest.id) ?? [])
    // Repairs advance the round immediately. An old finding remains open until
    // the next verdict, but is not itself a failure of the new review.
    const must = quest.findings?.some(f => f.open && f.weight === "must" &&
      (!judging || !f.rounds?.length || f.rounds.includes(quest.round)))
    const bad = counts.failed > 0 || (!quest.asked?.length && quest.proofs?.some(p => p.state === "bad"))
    const failed = bad || must || !!quest.left?.findings?.length
    if (!failed && (!judging || (run && !active))) continue
    if (active && key) runs.add(key)
    seen.add(quest.id)
    reviews.push({
      quest, active, round: quest.round ?? 0, ...counts,
      state: failed ? "failed" : active ? "reviewing" : "waiting",
      detail: bad ? "A proof check failed" : failed ? "A required fix is still open"
        : active ? "The Angel is reviewing" : "Waiting for Angel review",
    })
  }
  return reviews.sort((a, b) => priority[a.state] - priority[b.state])
}
