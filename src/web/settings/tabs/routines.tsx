import { Own, Section, useRole } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  schedules: {
    name: "Schedules",
    what: "Routines and care live together on the Schedules page.",
    help: "Tightening memory, learning, clearing away threads and your own recurring wishes are all set, run and taken back on Schedules.",
    words: "habit schedule cron repeat every day recurring tidy improve nightly clean undo care",
  },
})

function View({ p }: ViewProps) {
  const owner = useRole() === "owner"
  if (!p) return null
  return <Section>
    <Own s={S.schedules}>
      {!owner && <p className="dim">Only the owner changes schedules and care.</p>}
      <div className="orders">
        {owner && <a className="button" href="#schedules">Open Schedules</a>}
        <a className="button" href={`#w/${p.id}/history`}>See the history</a>
      </div>
    </Own>
  </Section>
}

export const routines: Tab = {
  id: "routines",
  place: "god",
  name: "Routines and care",
  what: "What happens again and again by itself.",
  icon: "schedule",
  who: "member",
  items: S,
  now: ({ live, p }) => {
    const n = live.habit.filter(h => h.project === p?.id && h.on).length
    return n ? `${n} ${n === 1 ? "routine" : "routines"} on` : "On Schedules"
  },
  View,
}
