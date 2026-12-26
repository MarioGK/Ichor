/** Orders of the page: care. */
import type { Orders } from "../orders.ts"
import { careNow } from "../care.ts"
import { one, workspace } from "../asked.ts"

export const orders = {
  care: async x => { await careNow(workspace(x.project), one(x.kind, ["tidy", "improve"])) },
} satisfies Orders
