/** Orders of the page: model. */
import type { Orders } from "../orders.ts"
import { setStar } from "../catalog.ts"
import { MODEL_KEY_RE } from "../model-list.ts"
import { match, flag, no } from "../asked.ts"

export const orders = {
  "model.star"(x) { setStar(match(x.model, MODEL_KEY_RE, "A model is written as provider/model."), flag(x.on)) },
  "model.hear"() { no("Model hearing checks are paused.") },
} satisfies Orders
