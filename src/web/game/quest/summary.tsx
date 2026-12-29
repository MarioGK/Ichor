/** Plain-language Quest summary rendered outside closed folds on active and finished quest pages. */
import { isRecoveryReviewWait, isTechnicalHold } from "../../../recovery-hold.ts"
import type { Status } from "../../../status.ts"
import type { Quest, Task } from "../../../types.ts"
import type { QuestGlance } from "../types.ts"
import { angelWords, normProse } from "./helpers.ts"
import { questSummary } from "./summary.ts"
import summaryCss from "./summary.css" with { type: "text" }

export type QuestSummaryProps = {
  q: Quest
  tasks: Task[]
  glance?: QuestGlance
  status?: Status
  guest?: boolean
  connected: boolean
  /** Text already rendered prominently by the surrounding heading to avoid verbatim repetition. */
  shown?: readonly (string | undefined)[]
  /** Presentation variant for active HUD vs victory/report surfaces. */
  variant?: "hud" | "victory"
}

type SummaryField = keyof ReturnType<typeof questSummary>

function toneOfBlocker(text: string, recoveryHold?: boolean): "you" | "bad" | "wait" {
  if (recoveryHold || isRecoveryReviewWait(text) || /approval|permission|question|confirmation/i.test(text)) return "you"
  if (/failed|stuck|problem|required fix/i.test(text)) return "bad"
  return "wait"
}

function toneOfProof(text: string): "done" | "bad" | "wait" | "calm" {
  if (/failed/i.test(text)) return "bad"
  if (/verified\.$/i.test(text) && !/incomplete|pending|needed|failed|unrecorded|partial|not recorded|not run|couldn't run|timed out|missing|not opened|extra check|optional check|wish link/i.test(text)) return "done"
  if (/pending|needed/i.test(text)) return "wait"
  return "calm"
}

export function QuestSummary({
  q,
  tasks,
  glance,
  status,
  guest,
  connected,
  shown,
  variant = "hud",
}: QuestSummaryProps) {
  const s = questSummary({ q, tasks, glance, status, guest, connected })
  const recoveryHold = !guest && q.may === undefined && !isTechnicalHold(q.why) && (isRecoveryReviewWait(q.why) || isRecoveryReviewWait(status?.now))
  const seen = new Set((shown ?? []).map(normProse).filter(Boolean))

  const rawRows: { field: SummaryField; label: string; value: string; tone?: string; dedupe?: boolean }[] = [
    { field: "blocker", label: "Blocker", value: s.blocker, tone: s.blocker ? toneOfBlocker(s.blocker, recoveryHold) : undefined },
    { field: "wish", label: "Wish", value: s.wish, dedupe: true },
    { field: "changed", label: "Changed", value: s.changed },
    { field: "progress", label: "Progress", value: s.progress, dedupe: true },
    { field: "proof", label: "Proof", value: s.proof, tone: s.proof ? toneOfProof(s.proof) : undefined },
    { field: "remaining", label: "Left", value: s.remaining },
    { field: "next", label: "Next", value: s.next },
  ]

  const rows = rawRows
    .map(row => ({ ...row, value: angelWords(row.value).trim() }))
    .filter(row => {
      if (!row.value) return false
      if (row.dedupe && seen.has(normProse(row.value))) return false
      return true
    })

  if (!rows.length) return null

  return (
    <>
      <style>{summaryCss}</style>
      <section
        className="gq-summary"
        aria-label="Quest summary"
        data-variant={variant}
        data-connected={connected ? undefined : "false"}
      >
        <dl className="gq-summary-list">
          {rows.map(row => (
            <div
              key={row.field}
              className="gq-summary-item"
              data-field={row.field}
              data-tone={row.tone}
            >
              <dt className="gq-summary-term">{row.label}</dt>
              <dd className="gq-summary-val">{row.value}</dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  )
}
