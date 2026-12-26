/** Orders of the page: fresh. */
import * as v from "valibot"
import type { Orders } from "../orders.ts"
import { startFresh } from "../god.ts"
import { dropFits, maxDropIds } from "../fresh-notes.ts"
import { parse, vId, vList, vFlag, no, workspace } from "../asked.ts"

const vFreshAfter = v.union([v.literal(""), vId], "That is not there.")
const vFreshDrop = v.optional(vList(maxDropIds, vId))
const vFreshForget = v.optional(vFlag)

export const orders = {
  fresh(x) {
    const drop = parse(vFreshDrop, x.drop)
    if (drop && !dropFits(drop)) no("Too many messages to drop at once.")
    startFresh({
      project: workspace(x.project).id,
      after: parse(vFreshAfter, x.after),
      drop,
      forget: parse(vFreshForget, x.forget),
    })
  },
} satisfies Orders
