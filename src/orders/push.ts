/** Orders of the page: push. */
import type { Orders } from "../orders.ts"
import * as push from "../push.ts"
import { text, flag } from "../asked.ts"

export const orders = {
  "push.look"(x, me, ws) { push.look(me, text(x.endpoint, 2_000), flag(x.visible), ws) },
} satisfies Orders
