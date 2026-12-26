import type { TimelineItem } from "../../../quest-timeline.ts"
import type { QuestStep } from "../../../status.ts"
import { angelWords, humanDuration } from "./helpers.ts"

/** The status model owns the stages. Look-only and small quests have shorter routes. */
export function QuestJourney({ steps, progress, live }: {
  steps: readonly QuestStep[]
  progress: number
  live: boolean
}) {
  const percent = Math.round(progress * 100)
  return (
    <div className="gq-journey">
      <ol className="gq-stages" data-way="" aria-label="Quest stages">
        {steps.map(({ step, state, label }) => {
          const name = step === "live" && !live ? "Ship" : angelWords(label)
          return (
            <li key={step} data-state={state} aria-current={state === "now" || state === "stuck" ? "step" : undefined}
              aria-label={`${name}, ${state}`}>
              <span>{name}</span>
            </li>
          )
        })}
      </ol>
      <strong role="progressbar" aria-label="Quest progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        {percent}%
      </strong>
    </div>
  )
}

/** Use event titles only, leaving explanations and server details in full history. */
export function RecentMilestones({ items, start }: { items: readonly TimelineItem[]; start: number }) {
  if (!items.length) return null
  return (
    <ol className="gq-recent" aria-label="Latest quest milestones">
      {items.slice(-3).reverse().map(item => (
        <li key={item.key}>
          <span className="gq-elapsed">+{humanDuration(item.at - start)}</span>
          <span>{angelWords(item.text)}</span>
        </li>
      ))}
    </ol>
  )
}
