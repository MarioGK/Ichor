/** A system repair is a continuation of the asking thread, never an answer to a tool. */
import { canResumeReview } from "../angel-review.ts"
import type { AskEngineDeps, AskEngineQuest, AskEngineTask, AttendTarget, RunStamp } from "../ask-run.ts"
import { ensureQuestionMessage, type KeptQuestion } from "../ask.ts"
import { isFlash } from "../model-sets.ts"
import { allow } from "../models.ts"
import { finishRepair, pendingRepair } from "../repair-ledger.ts"
import { diagnoseRepair } from "../repair-policy.ts"
import { angelHost } from "../server-role.ts"
import { allowed } from "../servers.ts"
import { automationPaused, get, manualOnly, save } from "../store.ts"
import * as t3 from "../t3.ts"
import type { Quest, Run } from "../types.ts"

type Slot<Q, T> = { q: Q; task?: T; run: Run }
export type WorkContext = { extra?: string; heard?: number; clearRetry?: boolean; clearShorter?: boolean }

export function systemPending(x: KeptQuestion) {
  return x.state === "closed" && x.why === "System repair pending" && !x.sent
}

const tokenFor = (x: KeptQuestion) => `agent:${x.id}:${x.atRunCount}`
const sending = new Set<string>()

function update(q: Quest, x: KeptQuestion, next: KeptQuestion) {
  return save("quest", { ...q, questions: q.questions?.map(item => item.id === x.id ? next : item) })
}

/** Never replace a concurrent answer, including a new revision of the same question. */
function current(id: string, x: KeptQuestion) {
  const q = get("quest", id)
  const item = q?.questions?.find(i => i.id === x.id)
  if (!q || !item || !systemPending(item) || item.answer !== undefined || item.by || item.ownerAction ||
      item.sent || item.correction || item.repeat || item.answerRevision !== x.answerRevision ||
      item.thread !== x.thread || item.server !== x.server || item.who !== x.who || item.task !== x.task ||
      tokenFor(item) !== tokenFor(x)) return
  return { q, item: item as KeptQuestion }
}

export function cancelRepair(q: Quest, x: KeptQuestion, orphan = false, diagnosis = diagnoseRepair(q, x), crossed = false) {
  // finishRepair identifies the original intent even if an owner replaced the quest.
  if (diagnosis) finishRepair(q, diagnosis, tokenFor(x), crossed ? "uncertain" : "cancelled")
  const after = current(q.id, x)
  if (!after) return
  const next: KeptQuestion = {
    ...after.item, state: orphan ? "closed" : "open",
    why: crossed ? "System repair delivery uncertain" : orphan ? "The agent changed" : undefined,
    ended: orphan ? Date.now() : undefined, answerRevision: (x.answerRevision ?? 0) + 1,
  }
  ensureQuestionMessage(update(after.q, x, next), next)
}

export async function deliverRepair<Q extends AskEngineQuest, T extends AskEngineTask>(
  d: AskEngineDeps<Q, T>, target: AttendTarget, initial: Slot<Q, T>, x: KeptQuestion,
  read: () => Slot<Q, T> | undefined,
  context: (slot: Slot<Q, T>) => Promise<WorkContext>,
  stamp: (patch: RunStamp, work: WorkContext) => void,
) {
  const { q, run } = initial
  const token = tokenFor(x)
  if (sending.has(token) || q.state === "paused") return
  const diagnosis = diagnoseRepair(q, x)
  let crossed = false
  const cancel = () => {
    const latest = read()
    const replaced = !!latest && (latest.run.thread !== run.thread || latest.run.started !== run.started ||
      latest.run.server !== run.server || latest.task?.n !== x.task)
    cancelRepair(q, x, replaced, diagnosis, crossed)
  }
  const count = x.atRunCount
  if (!diagnosis || count === undefined || !Number.isSafeInteger(count) || count < 0) return cancel()
  const sameSlot = () => {
    const slot = read()
    if (!slot || slot.q.project !== q.project || slot.q.state !== q.state || slot.task?.n !== x.task ||
        x.who !== target.who || slot.run.thread !== x.thread || slot.run.server !== x.server ||
        slot.run.started !== run.started || slot.run.model !== run.model || slot.run.branch !== run.branch ||
        slot.run.picked !== run.picked || run.started > x.at || !current(q.id, x)) return
    return slot
  }
  const eligible = (requirePending = true) => {
    const slot = sameSlot()
    const p = get("project", q.project)
    const s = d.serverOf(run)
    if (!slot || !p || p.archived || automationPaused || manualOnly || !s?.on || s.id !== run.server || s.load?.online === false ||
        (s.rented && s.rented.state !== "awake") || slot.run.toolAsking || slot.q.wants ||
        slot.q.help?.pending?.do === "owner" || x.kind !== "asked" || x.secret || x.about !== "other" ||
        !x.atTextHash) return
    if (target.who === "judge" ? !isFlash(run.model) || !canResumeReview(run, s) || !angelHost(p, s) : !allowed(p, s)) return
    const tier = target.who === "task" ? "party" : target.who === "check" ? "helper" : target.who
    if (!allow(p, tier, run.picked ?? run.model)) return
    if (slot.q.questions?.some(i => i.thread === run.thread && i.id !== x.id &&
        (i.state === "open" || i.state === "answered" && !i.sent || i.correction && !i.correction.sent || i.n > x.n))) return
    const item = slot.q.questions?.find(i => i.id === x.id) as KeptQuestion
    const fresh = diagnoseRepair(slot.q, item)
    if (item.atTextHash !== x.atTextHash || item.at !== x.at || JSON.stringify(item.parts) !== JSON.stringify(x.parts) ||
        !fresh || fresh.key !== diagnosis.key || fresh.cause !== diagnosis.cause || fresh.action !== diagnosis.action ||
        fresh.evidence !== diagnosis.evidence || (requirePending && !pendingRepair(slot.q, fresh, token))) return
    return slot
  }
  const matches = (l: t3.Look) => l.state === "done" && !l.gone && l.runCount === count &&
    !l.pendingRequestCount && !l.pendingQuestionRequestIds?.length && !l.pendingRequests?.length &&
    !l.pendingApprovalCount && !l.pendingApprovalRequestIds?.length && !l.approval && d.hash(l.text) === x.atTextHash
  let work: WorkContext = {}
  let completed = false
  const complete = (patch: RunStamp) => {
    const slot = sameSlot()
    if (!slot) return
    stamp({ ...patch, heard: work.heard, toolAsking: undefined }, work)
    const cur = current(q.id, x)
    if (!cur) return
    const saved = update(cur.q, x, { ...cur.item, why: "System repair dispatched", ended: Date.now() })
    finishRepair(saved, diagnosis, token, "sent")
    completed = true
    d.clearLook(run.thread)
  }
  sending.add(token)
  try {
    // A restart can turn a reservation into an uncertain attempt. Observe the
    // actual thread even then, but never authorize a send from that observation.
    if (!eligible(false)) return
    const probe = await t3.look(run, true)
    if (!eligible(false)) return
    if (probe.state === "busy" || (probe.runCount !== undefined && probe.runCount > count)) {
      complete({ started: Date.now(), ended: undefined, seen: x.atTextHash, seenCount: count })
      return
    }
    if (!matches(probe) || !eligible()) return
    await d.tellRun(run, async () => {
      const slot = eligible()
      if (!slot) return ""
      work = await context(slot)
      if (!eligible()) return ""
      return [
        "System repair instruction from Ichor. No owner answer or approval was given.",
        "Investigate the root cause first. Verify the evidence before one bounded repair attempt within your existing role and scope.",
        "Use the current task context and applicable prior replies only within their original scope. Stop if they conflict.",
        "Keep existing dependencies and model rules. Stop for spending, deletion, credentials, access, releases or scope changes.",
        "Preserve the original proof requirements and independent review. A retry is not proof of recovery.",
        "Return the requested result with observed evidence in the original format. If blocked, report why without retrying.",
        JSON.stringify({ cause: diagnosis.cause, evidence: diagnosis.evidence, action: diagnosis.action }),
        work.extra,
      ].filter(Boolean).join("\n\n")
    }, next => complete({ started: next.started, ended: undefined, seen: next.seen, seenCount: next.seenCount, repairTurns: next.repairTurns }), {
      source: target.who === "task" ? { ...target, kind: "system", question: x.id } : undefined,
      // Leave answers off. T3 refuses any tool request that appears after the probe.
      guard: async actual => {
        if (crossed || actual !== count || !eligible()) return false
        if (!matches(await t3.look(run, true)) || !eligible()) return false
        crossed = true
        return true
      },
    })
  } catch {
    // A transport failure after the guard may mean the message arrived.
  } finally {
    sending.delete(token)
    if (!completed) cancel()
  }
}
