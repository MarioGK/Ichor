import { literal, nullable, strictObject, union } from "valibot"
import { parse, vId, vInt, vText } from "../asked.ts"
import { setSnooze } from "../inbox-snooze-store.ts"
import type { Orders } from "../orders.ts"

const epoch = vInt(0, 8_640_000_000_000_000)
const request = strictObject({
  project: vId,
  key: vText(256),
  at: epoch,
  trigger: nullable(union([
    strictObject({ kind: literal("time"), until: epoch }),
    strictObject({ kind: literal("quest"), questId: vId }),
  ], "That reminder is not valid.")),
})

export const orders = {
  "inbox.snooze"(x, me) {
    const { trigger, ...target } = parse(request, x)
    setSnooze(me, target, trigger)
  },
} satisfies Orders
