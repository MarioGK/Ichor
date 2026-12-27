/** Accessible quest priority display for owner views (never exposes private reasons or invents defaults for restricted viewers). */
import type { Quest, QuestPriority } from "../../../types.ts"
import { Tag } from "../kit.tsx"
import type { Tone } from "../types.ts"

const PRIORITY_META: Record<QuestPriority, { label: string; tone: Tone; shape: "bolt" | "dot" | "none" }> = {
  critical: { label: "Critical", tone: "bad", shape: "bolt" },
  high: { label: "High", tone: "run", shape: "dot" },
  normal: { label: "Normal", tone: "calm", shape: "none" },
  low: { label: "Low", tone: "wait", shape: "none" },
}

export const DEFAULT_PRIORITY_REASON = "Default priority. Starts after higher-priority quests, ordered by age."
const MISSING_PRIORITY_REASON = "Priority set without a reason."

export function QuestPriorityLine({ q, restricted }: { q: Quest; restricted: boolean }) {
  // Restricted viewers (guests and member-projected records with `q.may`) must never see private reasons or invented defaults.
  if (restricted || q.may !== undefined) return null

  const level: QuestPriority = q.priority ?? "normal"
  const meta = PRIORITY_META[level]
  const storedReason = q.priorityReason?.trim()
  const reason = storedReason
    ? storedReason
    : !q.priority || q.priority === "normal"
      ? DEFAULT_PRIORITY_REASON
      : MISSING_PRIORITY_REASON

  return (
    <div
      className="gq-priority"
      role="group"
      aria-label={`Priority: ${meta.label}`}
      data-priority={level}
    >
      <Tag tone={meta.tone} size="sm" shape={meta.shape} className="gq-priority-tag">
        {meta.label}
      </Tag>
      <span className="gq-priority-reason">{reason}</span>
    </div>
  )
}
