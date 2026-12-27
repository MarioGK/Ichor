/** Orders of the page: answer. */
import type { Orders } from "../orders.ts"
import { answerQuestion } from "../ask.ts"
import { uniqueQuestion } from "../question-target.ts"
import { no, text, id, quest } from "../asked.ts"

export const orders = {
  answer(x) {
    const q = quest(x.quest)
    const question = id(x.question)
    // Cards submit open requests only. A late tap must never correct a settled repeat.
    if (uniqueQuestion(q, question)?.repeat) no("This question was already answered.")
    const res = answerQuestion(q.id, question, text(x.text, 20_000), "owner")
    if (!res.ok) no(res.why ?? "That could not be answered.")
  },
} satisfies Orders
