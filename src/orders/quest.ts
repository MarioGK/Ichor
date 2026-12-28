/** Orders of the page: quest. */
import { allow } from "../allow.ts"
import { no, text, one, opt, model, quest, WHAT } from "../asked.ts"
import type { Me } from "../auth.ts"
import { decisionActor } from "../engine/decision-actor.ts"
import { approveMissingVerdict } from "../engine/no-verdict.ts"
import { putProjectFirst } from "../engine/project-first.ts"
import { confirmBack } from "../engine/takeback-preview.ts"
import { takeItBack } from "../engine/undo.ts"
import type { Orders } from "../orders.ts"
import { questConfirmation } from "../quest-confirmation.ts"
import type { QuestDecision } from "../quest-decision.ts"
import { act, setQuestModel } from "../quests.ts"
import { canRejectQuest } from "../reject-quest.ts"
import { view } from "../shared.ts"
import { get } from "../store.ts"
import { isCaseStillActive } from "../stuck/reasons.ts"

const stale = "This quest has changed. Open it again to review it."

function current(name: "quest" | "quest.model", x: Record<string, unknown>, me: Me) {
  const user = get("user", me.id)
  if (me.trying || !user || me.owner !== (user.role === "owner")) no("Sign in again.")
  if (!me.owner) allow(me, name, x)
  const fields = name === "quest.model" ? ["id", "tier", "model"]
    : ["id", "what", "text", "rejectState", "rejectQuestion", "helpWake", "helpQuestion", "confirmation"]
  if (Object.keys(x).some(k => !fields.includes(k))) no("Unexpected quest field.")
  const q = quest(x.id)
  const p = get("project", q.project) ?? no("There is no such workspace.")
  if (p.archived) no("This workspace is archived. Bring it back first.")
  if (x.confirmation !== undefined) {
    const shown = view(me, "quest", q)
    if (!shown || x.confirmation !== questConfirmation(shown, p)) no(stale)
  }
  const actor = decisionActor(q.project, me.id) ?? no("There is no such quest.")
  return { q, actor }
}

export const orders = {
  quest(x, me) {
    const { q, actor } = current("quest", x, me)
    const what = one(x.what, WHAT)
    const words = opt(x.text, v => text(v, 20_000)) ?? ""
    const reject = x.rejectState !== undefined || x.rejectQuestion !== undefined
    if (reject && (!me.owner || what !== "stop" || !canRejectQuest(q) || q.state !== x.rejectState
      || (x.rejectQuestion !== undefined && !q.questions?.some(item => item.id === x.rejectQuestion && item.state === "open")))) no(stale)
    if (((what === "go" || what === "change") && (q.state !== "asking" || q.wants))
      || (what === "push" && (q.state !== "push?" || q.wants))
      || (what === "stop" && (q.state === "stopped" || q.state === "delivered"))
      || (what === "model" && !q.wants)
      || (what === "again" && q.state !== "stuck" && q.state !== "stopped")) no(stale)

    // A late reply must never become a new instruction on a quest that already moved on.
    if (x.helpWake !== undefined || x.helpQuestion !== undefined) {
      const h = q.help
      if (!me.owner || h?.state !== "asked" || !h.question || h.n !== x.helpWake || h.question !== x.helpQuestion
        || (what !== "say" && !(what === "again" && q.state === "stuck"))
        || (q.state !== "stuck" && (!h.case || !isCaseStillActive(q, h.case)))) {
        no("This question has changed. Open the current question to answer.")
      }
      if (what === "say" && /^if no verdict approve automatically[.!]?$/i.test(words.trim())) {
        if (!approveMissingVerdict(q, me.id, { actor, action: "approveMissingVerdict" })) no(stale)
        return
      }
    }
    const decision: QuestDecision = { actor, action: reject ? "reject" : what }
    if (what === "first" && !me.owner) {
      if (!putProjectFirst(q, me.id, decision)) no("This quest can no longer be put first.")
      return
    }
    if (what === "back" && /^(yes|quest)\n/.test(words)) {
      const [action, token, extra] = words.split("\n")
      if (!me.owner || !action || !token || extra !== undefined) return no(stale)
      return confirmBack(q, me.id, action, token).then(reviewed => {
        const latest = current("quest", x, me)
        if (latest.q !== q) no(stale)
        takeItBack(q, action, me.id, { action: "back", actor: latest.actor }, reviewed)
      })
    }
    act(q, what, words, me.id, decision)
  },
  "quest.model"(x, me) {
    const { q, actor } = current("quest.model", x, me)
    const tier = one(x.tier, ["leader", "party", "judge", "helper"] as const)
    const chosen = x.model === null ? null : model(x.model)
    setQuestModel(q, tier, chosen, { actor, action: "quest.model" })
  },
} satisfies Orders
