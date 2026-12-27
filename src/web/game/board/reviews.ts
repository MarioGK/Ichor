/**
 * Pure live Angel review selection and stuck recovery classification for the workspace board.
 * Replaces atlas/cathedral-model.ts without any map or city dependencies.
 */
import { failedProof, proofProgress, provenRows } from "../../../proven.ts"
import { inferStuckCause } from "../../../status.ts"
import type { Quest, Task } from "../../../types.ts"

export type WorkspaceReviewState = "reviewing" | "waiting" | "failed"

export type WorkspaceReview = {
  quest: Quest
  state: WorkspaceReviewState
  active: boolean
  round: number
  proven: number
  total: number
  pending: number
  failed: number
  missingEvidence: number
  detail: string
}

export type StuckRecoveryKind = "delivery" | "review" | "other"

const REVIEW_PRIORITY: Record<WorkspaceReviewState, number> = {
  failed: 0,
  reviewing: 1,
  waiting: 2,
}

/**
 * Distinguishes release/delivery recovery troubles from Angel review failures
 * and other stuck causes so the UI can route the owner to the right destination.
 */
export function classifyStuckRecovery(quest: Quest): StuckRecoveryKind {
  if (quest.state !== "stuck") return "other"
  const cause = inferStuckCause(quest)
  if (cause === "send" || cause === "live" || (cause === "error" && quest.pushed !== undefined)) {
    return "delivery"
  }
  const hasOpenMust = quest.findings?.some(f => f.open && f.weight === "must")
  const hasFailedProof = !quest.asked?.length && quest.proofs?.some(failedProof)
  if (cause === "rounds" || hasOpenMust || hasFailedProof || !!quest.left?.findings?.length) {
    return "review"
  }
  return "other"
}

/**
 * Selects all concurrent Angel reviews visible in the caller's records for `projectId`.
 * Excludes short helper runs, already-passed rounds, and delivery-only stuck quests.
 */
export function workspaceReviews(
  projectId: string,
  quests: readonly Quest[],
  tasks: readonly Task[],
): WorkspaceReview[] {
  const byQuest = new Map<string, Task[]>()
  for (const task of tasks) {
    const group = byQuest.get(task.quest)
    if (group) group.push(task)
    else byQuest.set(task.quest, [task])
  }

  const reviews: WorkspaceReview[] = []
  const seen = new Set<string>()
  const runs = new Set<string>()
  const candidates = quests.filter(q =>
    q.project === projectId
    && q.id
    && !q.short
    && (q.state === "judging" || q.state === "working" || q.state === "stuck" || q.state === "paused"),
  )
  candidates.sort((a, b) => a.n - b.n || a.id.localeCompare(b.id))

  for (const quest of candidates) {
    if (seen.has(quest.id)) continue
    // Release trouble can outlast the pass event in the retained history.
    if (quest.state === "stuck" && classifyStuckRecovery(quest) === "delivery") continue

    // An early pass can remain in judging while a merge waits its turn.
    const last = quest.events?.findLast(e =>
      e.what === "passed"
      || e.what === "back"
      || e.what === "judge"
      || e.what === "again"
      || e.what === "added"
      || e.what === "large",
    )
    if (last?.what === "passed" && (last.n === undefined || last.n === quest.round)) continue

    const judging = quest.state === "judging"
    const run = quest.judge
    const key = run?.thread ? `${run.server || ""}\0${run.thread}` : undefined
    const active = judging && !!run && run.ended === undefined && (!key || !runs.has(key))
    const rows = provenRows(quest, byQuest.get(quest.id) ?? [])
    const { proven, pending, failed: failures } = proofProgress(rows)

    // Repairs advance the round immediately. An old finding remains open until
    // the next verdict, but is not itself a failure of the new review.
    const must = quest.findings?.some(f =>
      f.open
      && f.weight === "must"
      && (!judging || !f.rounds?.length || f.rounds.includes(quest.round)),
    )
    const bad = failures > 0 || (!quest.asked?.length && quest.proofs?.some(failedProof))
    const failed = bad || must || !!quest.left?.findings?.length
    if (!failed && (!judging || (run && !active))) continue

    if (active && key) runs.add(key)
    seen.add(quest.id)

    const total = rows.length
    const missingEvidence = total > 0 ? Math.max(0, total - proven - failures - pending) : 0
    reviews.push({
      quest,
      active,
      round: quest.round ?? 0,
      proven,
      total,
      pending,
      failed: failures,
      missingEvidence,
      state: failed ? "failed" : active ? "reviewing" : "waiting",
      detail: bad
        ? "A proof check failed"
        : failed
          ? "A required fix is still open"
          : active
            ? "The Angel is reviewing"
            : "Waiting for Angel review",
    })
  }

  return reviews.sort((a, b) => REVIEW_PRIORITY[a.state] - REVIEW_PRIORITY[b.state])
}

/** Counts reviewing, waiting, failed, and total failed checks across a review list. */
export function summarizeReviews(reviews: readonly WorkspaceReview[]) {
  let reviewing = 0
  let waiting = 0
  let failed = 0
  let failedChecks = 0
  let missingEvidence = 0
  for (const r of reviews) {
    if (r.state === "reviewing") reviewing++
    else if (r.state === "waiting") waiting++
    else failed++
    failedChecks += Math.max(0, r.failed)
    missingEvidence += Math.max(0, r.missingEvidence)
  }
  return {
    total: reviews.length,
    reviewing,
    waiting,
    failed,
    failedChecks,
    missingEvidence,
    hasActive: reviews.some(r => r.active || r.state === "reviewing"),
    hasFailed: failed > 0 || failedChecks > 0,
  }
}
