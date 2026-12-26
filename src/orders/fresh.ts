/** Orders of the page: fresh. */
import type { Orders } from "../orders.ts"
import { startFresh } from "../god.ts"
import { dropFits, maxDropIds } from "../fresh-notes.ts"
import { id, list, flag, no, opt, workspace } from "../asked.ts"

export const orders = {
  fresh(x) {
    const drop = opt(x.drop, v => list(v, maxDropIds, id))
    if (drop && !dropFits(drop)) no("Too many messages to drop at once.")
    startFresh({
      project: workspace(x.project).id,
      after: x.after === "" ? "" : id(x.after),
      drop,
      forget: opt(x.forget, flag),
    })
  },
} satisfies Orders
