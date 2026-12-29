import { useLiveSlice } from "../../live.ts"
import { Own, Section, useRole } from "../row.tsx"
import { scheduleAttention, schedulesMark, schedulesSummary } from "../schedule-summary.ts"
import { SCHEDULES_ITEM, SchedulesLauncher } from "../schedules-shared.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  schedules: SCHEDULES_ITEM,
})

function View() {
  const owner = useRole() === "owner"
  const live = useLiveSlice(s => ({
    me: s.me,
    state: s.state,
    schedule: s.schedule,
    routine: s.routine,
    project: s.project,
  }))
  const attention = scheduleAttention(live)
  const note = live.state === "closed"
    ? attention ? `Offline. ${attention.label}.` : "Offline. Schedule status is unavailable right now."
    : live.state !== "open"
      ? attention ? `Connecting. ${attention.label}.` : "Connecting. Schedule status is unavailable right now."
      : attention ? `${attention.label}.` : undefined
  return (
    <Section title="Schedules and routines">
      <Own s={S.schedules}>
        <SchedulesLauncher owner={owner}>
          {note && (
            <p className="st-note" data-bad={attention?.tone === "bad" ? "" : undefined} role="status">
              {note}
            </p>
          )}
        </SchedulesLauncher>
      </Own>
    </Section>
  )
}

export const schedules: Tab = {
  id: "schedules",
  place: "ichor",
  name: "Schedules",
  what: "Manage built-in care schedules and recurring wishes.",
  icon: "schedule",
  who: "owner",
  items: S,
  now: ({ live }) => schedulesSummary(live),
  mark: ({ live }) => schedulesMark(live),
  View,
}
