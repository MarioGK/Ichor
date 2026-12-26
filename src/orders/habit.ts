/** Orders of the page: habit. */
import type { Orders } from "../orders.ts"
import { removeHabit, setHabit } from "../habits.ts"
import { save } from "../store.ts"
import { id } from "../asked.ts"

export const orders = {
  habit(x, me) {
    const h = setHabit(x, me.id)
    // The God trusts a routine as much as whoever wrote it, so words of a member never go out as the owner's.
    if (!me.owner && h.by !== me.id) save("habit", { ...h, by: me.id })
  },
  "habit.gone"(x) { removeHabit(id(x.id)) },
} satisfies Orders
