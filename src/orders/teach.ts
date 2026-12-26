/** Orders of the page: teach. */
import type { Orders } from "../orders.ts"
import { allowModel, setTeach } from "../taught.ts"
import { tryTeach } from "../teach-try.ts"

export const orders = {
  teach: setTeach, "teach.allow": allowModel, "teach.try": x => tryTeach(x),
} satisfies Orders
