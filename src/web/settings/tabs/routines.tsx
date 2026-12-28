import { later } from "../../game/later.tsx"
import { change } from "../../live.ts"
import { Own, Section, Switch, useRole } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const Policies = later(async () => (await import("../../game/policies.tsx")).PoliciesPanel, "div")

const S = items({
  schedules: {
    name: "Schedules",
    what: "Routines and care live together on the Schedules page.",
    help: "Tightening memory, learning, clearing away threads and your own recurring wishes are all set, run and taken back on Schedules.",
    words: "habit schedule cron repeat every day recurring tidy improve nightly clean undo care",
  },
  night: { name: "Care at night", what: "Ichor tidies the memory and improves the skills by itself.", help: "It happens at the times on Schedules when there is something to do, and uses a little of your quota. Off, it runs only when you press Run now there.", words: "tidy improve nightly automatic off quota", who: "owner" },
  policies: {
    name: "Standing policies",
    what: "Review, authorize, pause and revoke private rules for autonomous God actions.",
    help: "Nothing is enabled by default. Every policy binds exact workspace, evidence, Party routes, limits, budget and expiry, and editing stops existing authority until re-reviewed.",
    words: "policy policies autonomous god budget limit pause revoke undo quota fallback",
    who: "owner",
  },
})

function View({ p }: ViewProps) {
  const owner = useRole() === "owner"
  if (!p) return null
  return <>
    <Section>
      <Own s={S.schedules}>
        {!owner && <p className="dim">Only the owner changes schedules and care.</p>}
        <div className="orders">
          {owner && <a className="button" href="#schedules">Open Schedules</a>}
          <a className="button" href={`#w/${p.id}/history`}>See the history</a>
        </div>
      </Own>
      <Switch s={S.night} value={p.care !== false} usual={true} save={care => change("project", { id: p.id, care })} />
    </Section>
    {owner && (
      <Section who="owner" wide>
        <Own s={S.policies}>
          <Policies projectId={p.id} projectName={p.name} />
        </Own>
      </Section>
    )}
  </>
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
