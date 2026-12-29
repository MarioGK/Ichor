import type { Orders } from "../orders.ts"
import { removeHabit, setHabit } from "../habits.ts"
import { save } from "../store.ts"
import { id } from "../asked.ts"

export const orders = {
  habit(x, me) {
    if (x.tidyOnly !== undefined && !me.owner) throw new Error("Only the owner can restrict a routine to cleanup.")
    const h = setHabit(x, me.id)
    if (!me.owner && h.by !== me.id) save("habit", { ...h, by: me.id })
  },
  "habit.gone"(x) { removeHabit(id(x.id)) },
} satisfies Orders
