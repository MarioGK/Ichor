/** Orders of the page: quest. */
import type { Orders } from "../orders.ts"
import { act, setQuestModel } from "../quests.ts"
import { text, one, opt, model, quest, WHAT } from "../asked.ts"

export const orders = {
  quest(x, me) { act(quest(x.id), one(x.what, WHAT), opt(x.text, v => text(v, 20_000)) ?? "", me.id) },
  "quest.model"(x) { setQuestModel(quest(x.id), one(x.tier, ["leader", "party", "judge", "helper"] as const), x.model === null ? null : model(x.model)) },
} satisfies Orders
