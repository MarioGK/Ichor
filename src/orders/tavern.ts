/** Orders of the page: tavern. */
import type { Orders } from "../orders.ts"
import { speak } from "../leaders.ts"
import { no, text, workspace } from "../asked.ts"

export const orders = {
  tavern(x, me) {
    const p = workspace(x.project)
    if (p.archived) no("This workspace is archived. Bring it back first.")
    speak(p.id, { from: me.id, kind: "you", text: text(x.text, 2_000) })
  },
} satisfies Orders
