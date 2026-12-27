/**
 * Workspace progress, level, specialties, release policy, stuck recovery,
 * and live Angel reviews for the Quest Board.
 * Replaces atlas/growth.tsx, atlas/cathedral-panel.tsx, and the useful parts
 * of atlas/sheet.tsx without city growth, map styles, or simulated travel.
 */
import type { Leader, Project, Quest, Task } from "../../../types.ts"
import { proofHref, questHref } from "../../places.ts"
import { Icon } from "../../ui.tsx"
import { Tag } from "../kit.tsx"
import type { Tone } from "../types.ts"
import { angelWords } from "./art.tsx"
import css from "./progress.css" with { type: "text" }
import { classifyStuckRecovery, summarizeReviews, workspaceReviews, type WorkspaceReview } from "./reviews.ts"

const LEVEL_THRESHOLDS = [0, 5, 15, 30, 60, 100] as const

export function workspaceLevel(delivered: number): number {
  const safe = Math.max(0, delivered)
  return safe < 100
    ? LEVEL_THRESHOLDS.filter(threshold => threshold <= safe).length
    : LEVEL_THRESHOLDS.length + Math.floor((safe - 100) / 50)
}

export type WorkspaceSpecialty = {
  id: string
  name: string
  delivered: number
  active: number
}

export type WorkspaceGrowthInfo = {
  level: number
  delivered: number
  nextAt: number
  specialty: string
  specialties: WorkspaceSpecialty[]
}

/**
 * Computes workspace progression strictly from delivered and active quests
 * and their Leaders — no city slots, forts, or map appearance themes.
 */
export function workspaceGrowth(
  project: Pick<Project, "id">,
  quests: readonly Quest[],
  leaders: readonly Leader[] = [],
): WorkspaceGrowthInfo {
  const projectQuests = quests.filter(q => q.project === project.id)
  const delivered = projectQuests.filter(q => q.state === "delivered").length
  const level = workspaceLevel(delivered)
  const nextAt = LEVEL_THRESHOLDS[level] ?? 100 + (level - LEVEL_THRESHOLDS.length + 1) * 50

  const leaderNames = new Map<string, string>()
  for (const l of leaders) {
    if (l.project === project.id) leaderNames.set(l.id, l.name)
  }

  const byLeader = new Map<string, WorkspaceSpecialty>()
  for (const q of projectQuests) {
    if (!q.hero || q.state === "stopped") continue
    const existing = byLeader.get(q.hero) ?? {
      id: q.hero,
      name: leaderNames.get(q.hero) ?? q.hero,
      delivered: 0,
      active: 0,
    }
    if (q.state === "delivered") existing.delivered++
    else existing.active++
    byLeader.set(q.hero, existing)
  }

  const specialties = [...byLeader.values()]
    .sort((a, b) => b.delivered - a.delivered || b.active - a.active || a.name.localeCompare(b.name))
    .slice(0, 4)

  return {
    level,
    delivered,
    nextAt,
    specialty: specialties[0]?.name ?? "",
    specialties,
  }
}

export function releasePolicyLabel(project: Pick<Project, "push" | "live" | "archived">): string {
  if (project.archived) return "Archived · Read only"
  if (project.push !== "alone") return "Ask before release"
  return project.live ? "Auto deploy" : "Auto merge"
}

function reviewStateLabel(state: WorkspaceReview["state"]): string {
  if (state === "reviewing") return "Reviewing"
  if (state === "waiting") return "Waiting"
  return "Failed"
}

function reviewStateTone(state: WorkspaceReview["state"]): Tone {
  if (state === "reviewing") return "run"
  if (state === "waiting") return "wait"
  return "bad"
}

export function WorkspaceReviewsList({
  project,
  reviews,
}: {
  project: Pick<Project, "id">
  reviews: readonly WorkspaceReview[]
}) {
  const scope = { at: "w" as const, id: project.id }
  const summary = summarizeReviews(reviews)

  if (reviews.length === 0) {
    return (
      <div className="gb-reviews-empty" data-state="empty">
        <p>No Angels are reviewing quests right now.</p>
        <p>When a quest enters verification, its Angel, round, check totals and evidence appear here.</p>
      </div>
    )
  }

  return (
    <>
      <div className="gb-reviews-summary" role="status" aria-live="polite">
        <span>{summary.total} {summary.total === 1 ? "review" : "reviews"}</span>
        {summary.reviewing > 0 && (
          <span className="gb-reviews-summary-item gk-num" data-tone="run">
            <Icon name="judge" size={14} />
            <span>{summary.reviewing} reviewing</span>
          </span>
        )}
        {summary.waiting > 0 && (
          <span className="gb-reviews-summary-item gk-num" data-tone="wait">
            <Icon name="clock" size={14} />
            <span>{summary.waiting} waiting</span>
          </span>
        )}
        {summary.failed > 0 && (
          <span className="gb-reviews-summary-item gk-num" data-tone="bad">
            <Icon name="alert" size={14} />
            <span>{summary.failed} failed</span>
          </span>
        )}
        {summary.failed === 0 && summary.failedChecks > 0 && (
          <span className="gb-reviews-summary-item gk-num" data-tone="bad">
            <Icon name="alert" size={14} />
            <span>{summary.failedChecks} failed {summary.failedChecks === 1 ? "check" : "checks"}</span>
          </span>
        )}
      </div>

      <ul className="gb-reviews-list" role="list" aria-label="Angel reviews">
        {reviews.map(review => {
          const { quest, state, active, round, proven, total, pending, failed, missingEvidence } = review
          const detail = angelWords(review.detail.trim())
          const hasFailedChecks = failed > 0
          const tone = reviewStateTone(state)
          const qHref = questHref(scope, quest.id)
          const pHref = proofHref(scope, quest.id)

          return (
            <li
              key={quest.id}
              className="gb-review-row"
              data-review-quest={quest.id}
              data-review-state={state}
              data-active={active || undefined}
              data-has-failed={hasFailedChecks || undefined}
            >
              <div className="gb-review-row-head">
                <span className="gb-review-num gk-num">#{quest.n}</span>
                <h3 className="gb-review-title">{quest.title}</h3>
              </div>

              <div className="gb-review-meta">
                <Tag
                  tone={tone}
                  size="sm"
                  pulse={state === "reviewing" && active}
                  shape={state === "failed" ? "repair" : "dot"}
                >
                  {reviewStateLabel(state)}
                </Tag>
                {active && state !== "reviewing" && (
                  <Tag tone="run" size="sm" pulse>
                    Angel active
                  </Tag>
                )}
                {round > 0 && (
                  <span className="gb-review-stat gk-num">
                    <Icon name="round" size={14} />
                    <span>Round {round}</span>
                  </span>
                )}
              </div>

              {detail && <p className="gb-review-detail">{detail}</p>}

              <div className="gb-review-checks">
                {total === 0 ? (
                  <span className="gb-review-stat" data-kind="missing">
                    <Icon name="alert" size={14} />
                    <span>No checks recorded yet</span>
                  </span>
                ) : (
                  <span className="gb-review-stat gk-num" data-kind="proven">
                    <Icon name="check" size={14} />
                    <span>{proven}/{total} proven</span>
                  </span>
                )}

                {hasFailedChecks && (
                  <span className="gb-review-stat gk-num" data-kind="failed">
                    <Icon name="alert" size={14} />
                    <span>{failed} failed</span>
                  </span>
                )}

                {pending > 0 && (
                  <span className="gb-review-stat gk-num" data-kind="pending">
                    <Icon name="clock" size={14} />
                    <span>{pending} pending</span>
                  </span>
                )}

                {missingEvidence > 0 && (
                  <span className="gb-review-stat gk-num" data-kind="missing">
                    <Icon name="tests" size={14} />
                    <span>{missingEvidence} missing evidence</span>
                  </span>
                )}
              </div>

              <div className="gb-review-actions">
                <a
                  className="gk-btn gb-review-link"
                  data-kind="quiet"
                  data-size="md"
                  href={qHref}
                  aria-label={`Open quest #${quest.n}`}
                >
                  <Icon name="open-quest" size={16} />
                  <span>Open quest</span>
                </a>
                <a
                  className="gk-btn gb-review-link"
                  data-kind={hasFailedChecks || state === "failed" ? "main" : "quiet"}
                  data-size="md"
                  href={pHref}
                  aria-label={`Proof for quest #${quest.n}`}
                >
                  <Icon name="shield" size={16} />
                  <span>Proof</span>
                </a>
              </div>
            </li>
          )
        })}
      </ul>
    </>
  )
}

export type WorkspaceProgressProps = {
  project: Project
  quests: readonly Quest[]
  tasks?: readonly Task[]
  leaders?: readonly Leader[]
  owner?: boolean
  defaultOpen?: boolean
}

/**
 * Accessible disclosure panel exposing workspace level, specialties, release policy,
 * stuck delivery-vs-review recovery links, and concurrent Angel reviews.
 * Closed by default so it never persistently obstructs phones.
 */
export function WorkspaceProgress({
  project,
  quests,
  tasks = [],
  leaders = [],
  owner = true,
  defaultOpen = false,
}: WorkspaceProgressProps) {
  const scope = { at: "w" as const, id: project.id }
  const growth = workspaceGrowth(project, quests, leaders)
  const releaseLabel = releasePolicyLabel(project)
  const reviews = owner ? workspaceReviews(project.id, quests, tasks) : []
  const reviewSummary = summarizeReviews(reviews)
  const deliveryStuck = owner
    ? quests.filter(q => q.project === project.id && classifyStuckRecovery(q) === "delivery")
    : []

  return (
    <details
      className="gb-progress"
      data-workspace-progress={project.id}
      data-level={growth.level}
      open={defaultOpen || undefined}
    >
      <style>{css}</style>
      <summary>
        <Icon name="trophy" size={16} />
        <span>Lv {growth.level}</span>
        <span className="gb-progress-sum-meta">
          {growth.specialty && <span>{growth.specialty}</span>}
          <span>{releaseLabel}</span>
          {owner && reviewSummary.total > 0 && (
            <span>
              {reviewSummary.total} {reviewSummary.total === 1 ? "review" : "reviews"}
              {reviewSummary.failed > 0 ? ` · ${reviewSummary.failed} failed` : ""}
            </span>
          )}
          {owner && deliveryStuck.length > 0 && (
            <span>{deliveryStuck.length} delivery stuck</span>
          )}
        </span>
        <span className="gb-progress-sum-end">
          <Icon name="down" size={14} />
        </span>
      </summary>

      <div className="gb-progress-body">
        <div className="gb-progress-level">
          <div className="gb-progress-level-head">
            <span>Workspace level {growth.level}</span>
            <span className="gk-num">{growth.delivered}/{growth.nextAt} delivered</span>
          </div>
          <progress
            value={growth.delivered}
            max={growth.nextAt}
            aria-label={`Workspace progress to level ${growth.level + 1}`}
          />
          <span className="gb-progress-release" data-auto={(!project.archived && project.push === "alone") || undefined}>
            <Icon name="launch" size={14} />
            <span>{releaseLabel}</span>
          </span>
        </div>

        {growth.specialties.length > 0 && (
          <section className="gb-progress-specialties" aria-label="Workspace specialties">
            <div className="gb-progress-sec-head">
              <span>Specialties</span>
            </div>
            <ul className="gb-progress-chips">
              {growth.specialties.map(s => (
                <li key={s.id} className="gb-progress-chip">
                  <span>{s.name}</span>
                  <small className="gk-num">{s.delivered} live</small>
                </li>
              ))}
            </ul>
          </section>
        )}

        {owner && deliveryStuck.length > 0 && (
          <section className="gb-progress-recovery" aria-label="Delivery recovery">
            <div className="gb-progress-sec-head">
              <span>Delivery recovery</span>
              <span className="gk-num">{deliveryStuck.length}</span>
            </div>
            <ul className="gb-recovery-list">
              {deliveryStuck.map(q => (
                <li key={q.id} className="gb-recovery-row" data-recovery="delivery" data-quest={q.id}>
                  <div className="gb-review-row-head">
                    <span className="gb-review-num gk-num">#{q.n}</span>
                    <h3 className="gb-review-title">{q.title}</h3>
                  </div>
                  <p className="gb-review-detail">Delivery stalled after review. Recover release from the quest page.</p>
                  <div className="gb-review-actions">
                    <a className="gk-btn gb-review-link" data-kind="main" data-size="md" href={questHref(scope, q.id)}>
                      <Icon name="open-quest" size={16} />
                      <span>Recover delivery</span>
                    </a>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {owner && (
          <section className="gb-progress-reviews" aria-label="Angel reviews">
            <div className="gb-progress-sec-head">
              <span>Angel reviews</span>
              <span className="gk-num">{reviewSummary.total}</span>
            </div>
            <WorkspaceReviewsList project={project} reviews={reviews} />
          </section>
        )}
      </div>
    </details>
  )
}
