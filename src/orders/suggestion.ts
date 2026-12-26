/** Orders of the page: suggestion. */
import type { Orders } from "../orders.ts"
import { answer as answerSuggestion } from "../suggest.ts"
import { id, one } from "../asked.ts"

export const orders = {
  suggestion: async x => { await answerSuggestion(id(x.id), one(x.what, ["do", "no"])) },
} satisfies Orders
