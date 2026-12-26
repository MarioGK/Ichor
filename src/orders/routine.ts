/** Orders of the page: routine. */
import type { Orders } from "../orders.ts"
import { takeBack } from "../schedules.ts"
import { id } from "../asked.ts"

export const orders = {
  "routine.undo": async x => { await takeBack(id(x.id)) },
} satisfies Orders
