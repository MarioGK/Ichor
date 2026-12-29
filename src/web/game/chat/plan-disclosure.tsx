/**
 * Accessible expand/collapse disclosure for truncated plan summaries in the
 * asking QuestGoldCard. Uses native details/summary so keyboard, touch and
 * screen-reader behavior stay standard and never trigger quest actions.
 */
import { useState } from "react"
import { Icon } from "../../icons.tsx"
import { firstSentenceOf } from "./helpers.ts"

export type PlanDisclosureProps = {
  summary: string
  planCite: Record<string, string | undefined>
}

function comparableText(text: string): string {
  return text.replace(/\r/g, "").replace(/\s+/g, " ").trim()
}

export function planPreviewState(summary: string): {
  full: string
  preview: string
  hasMore: boolean
} {
  const full = summary.replace(/\r/g, "").trim()
  if (!full) return { full: "", preview: "", hasMore: false }
  const preview = firstSentenceOf(full, 180)
  if (!preview) return { full, preview: "", hasMore: false }
  return {
    full,
    preview,
    hasMore: comparableText(preview) !== comparableText(full),
  }
}

export function PlanDisclosure({ summary, planCite }: PlanDisclosureProps) {
  const [open, setOpen] = useState(false)
  const { full, preview, hasMore } = planPreviewState(summary)
  if (!full) return null

  if (!hasMore) {
    return (
      <div className="gchat-qcard-context" {...planCite}>
        <p className="gchat-plan-full">{full}</p>
      </div>
    )
  }

  return (
    <div className="gchat-qcard-context">
      {!open && (
        <p className="gchat-plan-preview" {...planCite}>{preview}</p>
      )}
      <details
        className="gchat-plan-details"
        open={open}
        onToggle={e => setOpen(e.currentTarget.open)}
      >
        <summary className="gchat-plan-summary fold-sum">
          <Icon name="down" size={14} />
          {open ? "Show less" : "Show full plan"}
        </summary>
        <p className="gchat-plan-full" {...planCite}>{full}</p>
      </details>
    </div>
  )
}
