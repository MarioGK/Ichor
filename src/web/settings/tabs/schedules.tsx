import { later } from "../../game/later.tsx"
import { schedulesMark, schedulesSummary } from "../schedule-summary.ts"
import { SCHEDULES_ITEM } from "../schedules-shared.tsx"
import { items, type Tab } from "../tab.ts"

const SchedulesView = later<{ setting?: string }>(async () => (await import("../../schedules.tsx")).SchedulesPage, "div")

const S = items({
  schedules: SCHEDULES_ITEM,
})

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
  View: () => <SchedulesView setting={S.schedules.id} />,
}
