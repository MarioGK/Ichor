/** Orders of the page: quest. */
import { allow } from "../allow.ts"
import { id, no, text, one, opt, model, quest, WHAT } from "../asked.ts"
import type { Me } from "../auth.ts"
import { tasksOf, type Kept, type KeptTask } from "../engine/kept.ts"
import { planWait, staging, stagingMessage } from "../engine/plan-release.ts"
import { hasOwnerRecoveryHold, recoverHeldTasks } from "../engine/recovery-retry.ts"
import { retryPreview } from "../engine/retry-preview.ts"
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
import { all, get } from "../store.ts"
import { isCaseStillActive } from "../stuck/reasons.ts"

const stale = "This quest has changed. Open it again to review it."
const CLIENT_ID = /^[A-Za-z0-9]{16,40}$/
const DEDUPE_LIMIT = 2_000
const DEDUPE_TTL_MS = 30 * 60_000
const seenSay = new Map<string, number>()

function checkClientId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string" || !CLIENT_ID.test(raw)) throw new Error("Invalid clientId.")
  return raw
}

function seenRecently(key: string, now = Date.now()): boolean {
  const at = seenSay.get(key)
  if (at === undefined) return false
  if (now - at > DEDUPE_TTL_MS) {
    seenSay.delete(key)
    return false
  }
  return true
}

function rememberSay(key: string, now = Date.now()): void {
  if (seenSay.has(key)) seenSay.delete(key)
  seenSay.set(key, now)
  if (seenSay.size <= DEDUPE_LIMIT) return
  for (const [k, at] of seenSay) {
    if (now - at > DEDUPE_TTL_MS || seenSay.size > DEDUPE_LIMIT) seenSay.delete(k)
    else break
  }
}

function current(name: "quest" | "quest.model" | "quest.retryPreview", x: Record<string, unknown>, me: Me) {
  const user = get("user", me.id)
  if (me.trying || !user || me.owner !== (user.role === "owner")) no("Sign in again.")
  if (!me.owner) allow(me, name, x)
  const fields = name === "quest.retryPreview" ? ["id", "what", "ticket"]
    : name === "quest.model" ? ["id", "tier", "model"]
    : ["id", "what", "text", "clientId", "rejectState", "rejectQuestion", "helpWake", "helpQuestion", "confirmation"]
  if (Object.keys(x).some(k => !fields.includes(k))) no("Unexpected quest field.")
  const q = quest(x.id) as Kept
  const p = get("project", q.project) ?? no("There is no such workspace.")
  if (p.archived) no("This workspace is archived. Bring it back first.")
  const isOwnerRecovery = () => me.owner && q.state === "working" && hasOwnerRecoveryHold(q, tasksOf(q) as KeptTask[])
  const preview = () => {
    if (x.what !== "again" || (q.state !== "stuck" && q.state !== "stopped" && !isOwnerRecovery())) return no(stale)
    if (q.undo) return no("Say what has to be repaired.")
    if (staging(q)) return no(stagingMessage)
    const shown = view(me, "quest", q) ?? no(stale)
    const tasks = tasksOf(q) as KeptTask[]
    const titles = new Map(tasks.map(t => [t.id, view(me, "task", t)?.title ?? ""]))
    const into = q.joined === undefined ? undefined : all("quest").find(o => o.project === q.project && o.n === q.joined)
    return retryPreview(p, q, tasks, shown, titles, me.id, into, planWait(q))
  }
  if (x.confirmation !== undefined) {
    // Older help cards confirm the quest and identify the exact question below.
    const helpCard = x.helpWake !== undefined && x.helpQuestion !== undefined
    const reviewed = x.what !== "again" || helpCard
    const shown = reviewed && view(me, "quest", q)
    if (!(shown && x.confirmation === questConfirmation(shown, p))
      && !(x.what === "again" && x.confirmation === preview().confirmation)) no(stale)
  }
  const actor = decisionActor(q.project, me.id) ?? no("There is no such quest.")
  return { p, q, actor, preview, isOwnerRecovery }
}

export const orders = {
  "quest.retryPreview"(x, me) {
    const { preview } = current("quest.retryPreview", x, me)
    return { retryPreview: { ticket: id(x.ticket), output: JSON.stringify(preview()) } }
  },
  quest(x, me) {
    const { p, q, actor, isOwnerRecovery } = current("quest", x, me)
    const what = one(x.what, WHAT)
    const words = opt(x.text, v => text(v, 20_000)) ?? ""
    const recovery = what === "again" && isOwnerRecovery()
    if (what === "again" && q.state === "working" && (!recovery || x.confirmation === undefined)) no(stale)
    const reject = x.rejectState !== undefined || x.rejectQuestion !== undefined
    if (reject && (!me.owner || what !== "stop" || !canRejectQuest(q) || q.state !== x.rejectState
      || (x.rejectQuestion !== undefined && !q.questions?.some(item => item.id === x.rejectQuestion && item.state === "open")))) no(stale)
    if (((what === "go" || what === "change") && (q.state !== "asking" || q.wants))
      || (what === "push" && (q.state !== "push?" || q.wants))
      || (what === "stop" && (q.state === "stopped" || q.state === "delivered"))
      || (what === "model" && !q.wants)
      || (what === "again" && q.state !== "stuck" && q.state !== "stopped" && !recovery)) no(stale)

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
    const clientId = checkClientId(x.clientId)
    const dedupeKey = what === "say" && clientId ? `${me.id}\0${q.id}\0${clientId}` : undefined
    if (dedupeKey && seenRecently(dedupeKey)) return
    if (recovery) {
      return recoverHeldTasks(p, q, { by: me.id, decision, text: words }).then(res => {
        if (!res.ok) no(res.why)
      })
    }
    act(q, what, words, me.id, decision)
    if (dedupeKey) rememberSay(dedupeKey)
  },
  "quest.model"(x, me) {
    const { q, actor } = current("quest.model", x, me)
    const tier = one(x.tier, ["leader", "party", "judge", "helper"] as const)
    const chosen = x.model === null ? null : model(x.model)
    setQuestModel(q, tier, chosen, { actor, action: "quest.model" })
  },
} satisfies Orders
