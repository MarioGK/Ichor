/** Orders of the page: routine. */
import type { Orders } from "../orders.ts"
import { undo } from "../care.ts"
import { id } from "../asked.ts"

export const orders = {
  "routine.undo": async x => { await undo(id(x.id)) },
} satisfies Orders
