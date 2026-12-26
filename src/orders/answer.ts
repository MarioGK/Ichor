/** Orders of the page: answer. */
import type { Orders } from "../orders.ts"
import { answerQuestion } from "../ask.ts"
import { no, text, id, quest } from "../asked.ts"

export const orders = {
  answer(x) {
    const q = quest(x.quest)
    const res = answerQuestion(q.id, id(x.question), text(x.text, 20_000), "owner")
    if (!res.ok) no(res.why ?? "That could not be answered.")
  },
} satisfies Orders
