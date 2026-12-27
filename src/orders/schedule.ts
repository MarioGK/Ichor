/** Orders of the page: schedule. */
import * as v from "valibot"
import type { Orders } from "../orders.ts"
import { runNow, SCHEDULE_IDS, setSchedule } from "../schedules.ts"
import { parse, vMatch, vOne, text, one, flag, opt, workspace } from "../asked.ts"

const vRunScheduleId = v.union([
  vOne(SCHEDULE_IDS, "There is no such schedule."),
  vMatch(/^habit:[\w.-]{1,80}$/, "There is no such schedule."),
], "There is no such schedule.")

export const orders = {
  schedule(x) {
    const sid = one(x.id, SCHEDULE_IDS)
    const on = opt(x.on, flag)
    const tz = opt(x.tz, v => text(v, 80))
    setSchedule({ id: sid, model: x.model, ...(on !== undefined && { on }), ...(tz !== undefined && { tz }), ...(x.when !== undefined && { when: x.when }) })
  },
  "schedule.run": async x => {
    const sid = parse(vRunScheduleId, x.id)
    const project = opt(x.project, v => workspace(v).id)
    await runNow(sid, project)
  },
} satisfies Orders
