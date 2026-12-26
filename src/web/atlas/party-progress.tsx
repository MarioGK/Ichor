import { memo, useSyncExternalStore } from "react"
import { steps } from "../../status.ts"
import type { Quest, Task } from "../../types.ts"
import { prefs, subscribePrefs } from "../effects/prefs.ts"
import { buildProgress } from "../game/glance/quest-you.ts"
import type { Doing, QuestGlance } from "../game/types.ts"
import { Icon, type IconName } from "../icons.tsx"
import css from "./party-progress.css" with { type: "text" }

const roles: Record<Doing["kind"], { label: string; icon: IconName }> = {
  leader: { label: "Leader", icon: "heroes" },
  builder: { label: "Builder", icon: "repair" },
  checker: { label: "Checker", icon: "tests" },
  judge: { label: "Angel", icon: "judge" },
  ichor: { label: "Ichor", icon: "bolt" },
}

export const PartyProgress = memo(function PartyProgress({ quest, tasks, glance }: {
  quest: Quest
  tasks: readonly Task[]
  glance?: QuestGlance
}) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const parts = tasks.filter(task => task.quest === quest.id)
  const complete = parts.filter(part => part.state === "done").length
  const value = Math.round((glance?.progress ?? buildProgress(quest, parts)) * 100)
  const label = glance?.state
    ?? steps(quest, parts).find(item => item.state === "now" || item.state === "stuck")?.label
    ?? (quest.state === "delivered" ? "Delivered" : "Quest progress")
  const activity = new Map<Doing["kind"], number>()
  if (quest.state !== "paused") {
    for (const person of glance?.now ?? []) activity.set(person.kind, (activity.get(person.kind) ?? 0) + 1)
  }
  const tone = glance?.tone ?? (quest.state === "delivered" ? "done" : "calm")
  return <section className="atlas-party-progress" aria-label="Quest progress and party" data-strength={strength} data-tone={tone}>
    <style>{css}</style>
    <div className="atlas-party-heading">
      <span>{label}</span>
      <strong>{value}%</strong>
    </div>
    <div className="atlas-party-track" role="progressbar" aria-label="Quest progress" aria-valuenow={value}>
      <span style={{ transform: `scaleX(${value / 100})` }} />
    </div>
    <div className="atlas-party-details">
      {parts.length > 0 && <span>{complete}/{parts.length} parts done</span>}
      {activity.size > 0 && <ul aria-label="Active party">
        {[...activity].map(([role, count]) => <li key={role}>
          <Icon name={roles[role].icon} size={14} />
          <span>{count} {roles[role].label}{count === 1 || role === "ichor" ? "" : "s"}</span>
        </li>)}
      </ul>}
    </div>
  </section>
})
