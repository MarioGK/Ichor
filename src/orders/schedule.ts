/** Orders of the page: schedule. */
import type { Orders } from "../orders.ts"
import { runNow, SCHEDULE_IDS, setSchedule } from "../schedules.ts"
import { no, text, one, flag, opt, workspace } from "../asked.ts"

export const orders = {
  schedule(x) {
    const sid = one(x.id, SCHEDULE_IDS)
    const on = opt(x.on, flag)
    const tz = opt(x.tz, v => text(v, 80))
    setSchedule({ id: sid, ...(on !== undefined && { on }), ...(tz !== undefined && { tz }), ...(x.when !== undefined && { when: x.when }) })
  },
  "schedule.run": async x => {
    const sid = typeof x.id === "string" && ((SCHEDULE_IDS as readonly string[]).includes(x.id) || /^habit:[\w.-]{1,80}$/.test(x.id))
      ? x.id
      : no("There is no such schedule.")
    const project = opt(x.project, v => workspace(v).id)
    await runNow(sid, project)
  },
} satisfies Orders
