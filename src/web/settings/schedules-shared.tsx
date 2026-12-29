import type { ReactNode } from "react"
import type { Item } from "./tab.ts"

export const SCHEDULES_ITEM: Item = {
  name: "Schedules",
  what: "Manage built-in care schedules, care proposals and your own recurring wishes.",
  help: "Tightening memory, learning, clearing away threads and your own recurring wishes are all set, run and taken back on Schedules.",
  words: "habit schedule cron repeat every day recurring routines recurring wishes tidy improve nightly clean undo care nightly care schedules",
}

export function SchedulesLauncher({
  owner,
  historyHref,
  children,
}: {
  owner: boolean
  historyHref?: string
  children?: ReactNode
}) {
  return <>
    {!owner && <p className="dim">Only the owner changes schedules and care.</p>}
    {children}
    <div className="orders">
      {owner && <a className="button" href="#schedules">Open Schedules</a>}
      {historyHref && <a className="button" href={historyHref}>See the history</a>}
    </div>
  </>
}
