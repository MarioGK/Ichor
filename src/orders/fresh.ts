/** Orders of the page: fresh. */
import type { Orders } from "../orders.ts"
import { startFresh } from "../god.ts"
import { id, list, flag, opt, workspace } from "../asked.ts"

export const orders = {
  fresh(x) {
    startFresh({ project: workspace(x.project).id, after: x.after === "" ? "" : id(x.after), drop: opt(x.drop, v => list(v, 500, id)), forget: opt(x.forget, flag) })
  },
} satisfies Orders
