/** Orders of the page: quest. */
import type { Orders } from "../orders.ts"
import { canRejectQuest } from "../reject-quest.ts"
import { approveMissingVerdict } from "../engine/no-verdict.ts"
import { putProjectFirst } from "../engine/project-first.ts"
import { act, setQuestModel } from "../quests.ts"
import { isCaseStillActive } from "../stuck/reasons.ts"
import { no, text, one, opt, model, quest, WHAT } from "../asked.ts"

export const orders = {
  quest(x, me) {
    const q = quest(x.id)
    const what = one(x.what, WHAT)
    // A confirmation belongs to the stage and, when present, the question the owner saw.
    if (x.rejectState !== undefined || x.rejectQuestion !== undefined) {
      if (!me.owner || what !== "stop" || !canRejectQuest(q) || q.state !== x.rejectState
        || (x.rejectQuestion !== undefined && !q.questions?.some(item => item.id === x.rejectQuestion && item.state === "open"))) {
        no("This quest has changed. Open it again to review it.")
      }
    }
    // A late reply must never become a new instruction on a quest that already moved on.
    if (x.helpWake !== undefined || x.helpQuestion !== undefined) {
      const h = q.help
      if (!me.owner || h?.state !== "asked" || !h.question || h.n !== x.helpWake || h.question !== x.helpQuestion
        || (what !== "say" && !(what === "again" && q.state === "stuck"))
        || (q.state !== "stuck" && (!h.case || !isCaseStillActive(q, h.case)))) {
        no("This question has changed. Open the current question to answer.")
      }
      if (what === "say" && typeof x.text === "string" && /^if no verdict approve automatically[.!]?$/i.test(x.text.trim())
        && approveMissingVerdict(q, me.id)) return
    }
    const words = opt(x.text, v => text(v, 20_000)) ?? ""
    if (what === "first" && !me.owner) {
      if (!putProjectFirst(q, me.id)) no("This quest can no longer be put first.")
      return
    }
    act(q, what, words, me.id)
  },
  "quest.model"(x) { setQuestModel(quest(x.id), one(x.tier, ["leader", "party", "judge", "helper"] as const), x.model === null ? null : model(x.model)) },
} satisfies Orders
