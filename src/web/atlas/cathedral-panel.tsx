/**
 * Cathedral review dialog: shows where Angels live and every concurrent quest review,
 * its round, active status, waiting/failed reasons, check totals, and missing evidence.
 * Navigates through existing questHref/proofHref links to preserve workspace scope, access, and Back.
 */
import type { Project } from "../../types.ts"
import { Button, Dialog, SigilFrame, Tag } from "../game/kit.tsx"
import type { Tone } from "../game/types.ts"
import { proofHref, questHref } from "../places.ts"
import { Icon } from "../ui.tsx"
import type { CathedralReview } from "./cathedral-model.ts"
import css from "./cathedral-panel.css" with { type: "text" }
import { angelCopy } from "./model.ts"

export type CathedralPanelProps = {
  project: Project
  reviews: readonly CathedralReview[]
  onClose: () => void
  portalTarget?: HTMLElement | null
}

function stateLabel(state: CathedralReview["state"]): string {
  if (state === "reviewing") return "Reviewing"
  if (state === "waiting") return "Waiting"
  return "Failed"
}

function stateTone(state: CathedralReview["state"]): Tone {
  if (state === "reviewing") return "run"
  if (state === "waiting") return "wait"
  return "bad"
}

export function CathedralPanel({ project, reviews, onClose, portalTarget }: CathedralPanelProps) {
  const scope = { at: "w" as const, id: project.id }
  const reviewingCount = reviews.filter(r => r.state === "reviewing").length
  const waitingCount = reviews.filter(r => r.state === "waiting").length
  const failedCount = reviews.filter(r => r.state === "failed").length
  const failedChecksTotal = reviews.reduce((sum, r) => sum + Math.max(0, r.failed), 0)
  const hasActive = reviews.some(r => r.active || r.state === "reviewing")
  const hasFailed = failedCount > 0 || failedChecksTotal > 0

  const dialogTone: Tone = hasFailed ? "bad" : hasActive ? "run" : reviews.length > 0 ? "wait" : "calm"
  const judgeState = hasActive || hasFailed ? "fighting" : "waiting"

  return (
    <Dialog
      open
      portalTarget={portalTarget}
      onClose={onClose}
      title={`${project.name} Cathedral`}
      tone={dialogTone}
      footer={
        <Button kind="quiet" size="lg" className="atlas-cathedral-close" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="atlas-cathedral-panel" data-place="cathedral" data-count={reviews.length}>
        <style>{css}</style>

        <section className="atlas-cathedral-hero" aria-label="About the Cathedral">
          <SigilFrame
            kind="angel"
            size={64}
            judgeState={judgeState}
            tone={dialogTone}
            label={`${project.name} Angels`}
          />
          <div className="atlas-cathedral-hero-copy">
            <p className="atlas-cathedral-lead">
              {reviews.length === 0
                ? "Angels live and verify quests here."
                : `${reviews.length} ${reviews.length === 1 ? "quest" : "quests"} in the Cathedral.`}
            </p>
            {reviews.length > 0 && (
              <div className="atlas-cathedral-summary" role="status" aria-live="polite">
                {reviewingCount > 0 && (
                  <span className="atlas-cathedral-summary-item gk-num" data-tone="run">
                    <Icon name="judge" size={14} />
                    <span>{reviewingCount} reviewing</span>
                  </span>
                )}
                {waitingCount > 0 && (
                  <span className="atlas-cathedral-summary-item gk-num" data-tone="wait">
                    <Icon name="clock" size={14} />
                    <span>{waitingCount} waiting</span>
                  </span>
                )}
                {failedCount > 0 && (
                  <span className="atlas-cathedral-summary-item gk-num" data-tone="bad">
                    <Icon name="alert" size={14} />
                    <span>{failedCount} failed</span>
                  </span>
                )}
                {failedCount === 0 && failedChecksTotal > 0 && (
                  <span className="atlas-cathedral-summary-item gk-num" data-tone="bad">
                    <Icon name="alert" size={14} />
                    <span>{failedChecksTotal} failed {failedChecksTotal === 1 ? "check" : "checks"}</span>
                  </span>
                )}
              </div>
            )}
          </div>
        </section>

        {reviews.length === 0 ? (
          <div className="atlas-cathedral-empty" data-state="empty">
            <p className="atlas-cathedral-empty-title">No Angels are reviewing quests right now.</p>
            <p className="atlas-cathedral-empty-sub">
              When a quest enters verification, its Angel, round, check totals and evidence appear here.
            </p>
          </div>
        ) : (
          <ul className="atlas-cathedral-list" role="list" aria-label="Angel reviews">
            {reviews.map(review => {
              const { quest, state, active, round, proven, total, pending, failed } = review
              const detail = angelCopy(review.detail.trim())
              const missingEvidence = total > 0 ? Math.max(0, total - proven - failed - pending) : 0
              const hasFailedChecks = failed > 0
              const tone = stateTone(state)
              const qHref = questHref(scope, quest.id)
              const pHref = proofHref(scope, quest.id)

              return (
                <li
                  key={quest.id}
                  className="atlas-cathedral-row"
                  data-place={quest.id}
                  data-review-state={state}
                  data-active={active || undefined}
                  data-has-failed={hasFailedChecks || undefined}
                >
                  <div className="atlas-cathedral-row-head">
                    <span className="atlas-cathedral-num gk-num">#{quest.n}</span>
                    <h3 className="atlas-cathedral-title">{quest.title}</h3>
                  </div>

                  <div className="atlas-cathedral-meta">
                    <Tag
                      tone={tone}
                      size="sm"
                      pulse={state === "reviewing" && active}
                      shape={state === "failed" ? "repair" : "dot"}
                    >
                      {stateLabel(state)}
                    </Tag>
                    {active && state !== "reviewing" && (
                      <Tag tone="run" size="sm" pulse>
                        Angel active
                      </Tag>
                    )}
                    {round > 0 && (
                      <span className="atlas-cathedral-round gk-num">
                        <Icon name="round" size={14} />
                        <span>Round {round}</span>
                      </span>
                    )}
                  </div>

                  {detail && <p className="atlas-cathedral-detail">{detail}</p>}

                  <div className="atlas-cathedral-checks">
                    {total === 0 ? (
                      <span className="atlas-cathedral-stat" data-kind="missing">
                        <Icon name="alert" size={14} />
                        <span>No checks recorded yet</span>
                      </span>
                    ) : (
                      <span className="atlas-cathedral-stat gk-num" data-kind="proven">
                        <Icon name="check" size={14} />
                        <span>{proven}/{total} proven</span>
                      </span>
                    )}

                    {hasFailedChecks && (
                      <span className="atlas-cathedral-stat gk-num" data-kind="failed">
                        <Icon name="alert" size={14} />
                        <span>{failed} failed</span>
                      </span>
                    )}

                    {pending > 0 && (
                      <span className="atlas-cathedral-stat gk-num" data-kind="pending">
                        <Icon name="clock" size={14} />
                        <span>{pending} pending</span>
                      </span>
                    )}

                    {missingEvidence > 0 && (
                      <span className="atlas-cathedral-stat gk-num" data-kind="missing">
                        <Icon name="tests" size={14} />
                        <span>{missingEvidence} missing evidence</span>
                      </span>
                    )}
                  </div>

                  <div className="atlas-cathedral-actions">
                    <a
                      className="gk-btn atlas-cathedral-link"
                      data-kind="quiet"
                      data-size="md"
                      href={qHref}
                      aria-label={`Open quest #${quest.n}`}
                    >
                      <Icon name="open-quest" size={16} />
                      <span>Open quest</span>
                    </a>
                    <a
                      className="gk-btn atlas-cathedral-link"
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
        )}
      </div>
    </Dialog>
  )
}
