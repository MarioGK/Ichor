/** Orders of the page: quest. */
import type { Orders } from "../orders.ts"
import { act, setQuestModel } from "../quests.ts"
import { isCaseStillActive } from "../stuck/reasons.ts"
import { no, text, one, opt, model, quest, WHAT } from "../asked.ts"

export const orders = {
  quest(x, me) {
    const q = quest(x.id)
    const what = one(x.what, WHAT)
    // A late reply must never become a new instruction on a quest that already moved on.
    if (x.helpWake !== undefined || x.helpQuestion !== undefined) {
      const h = q.help
      if (!me.owner || h?.state !== "asked" || !h.question || h.n !== x.helpWake || h.question !== x.helpQuestion
        || (what !== "say" && !(what === "again" && q.state === "stuck"))
        || (q.state !== "stuck" && (!h.case || !isCaseStillActive(q, h.case)))) {
        no("This question has changed. Open the current question to answer.")
      }
    }
    act(q, what, opt(x.text, v => text(v, 20_000)) ?? "", me.id)
  },
  "quest.model"(x) { setQuestModel(quest(x.id), one(x.tier, ["leader", "party", "judge", "helper"] as const), x.model === null ? null : model(x.model)) },
} satisfies Orders
