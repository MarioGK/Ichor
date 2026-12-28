import { nullable, optional, strictObject } from "valibot"
import { parse, vFlag, vId, vInt } from "../asked.ts"
import type { Orders } from "../orders.ts"
import { saveWatch } from "../quest-watch.ts"

const watch = strictObject({
  id: vId,
  watching: optional(vFlag),
  deadlineAt: optional(nullable(vInt(1, 8_640_000_000_000_000))),
})

export const orders = {
  "quest.watch"(x, me) {
    const { id, ...patch } = parse(watch, x)
    return saveWatch(me, id, patch)
  },
} satisfies Orders
