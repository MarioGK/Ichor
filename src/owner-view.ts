/** What the pages of the owner get of a document: no link of an agent's thread, no list of agents, and no name of the program that runs them. */
import { activityTask } from "./agents/delivered-activity.ts"
import { ownerDecisionView } from "./quest-decision-view.ts"
import { conversationAnswerOf } from "./conversation-answer.ts"
import { godChoices } from "./quick-answer.ts"
import { secretQuestion } from "./ask-risk.ts"
import type { Docs, Kind, Run } from "./types.ts"
import { scrubEngineText } from "./engine-text.ts"
import { verifiedAnswerAttribution } from "./owner-action.ts"
import { carriesRepairBudget, pickupBudgetSpent } from "./failed-repair-attempt.ts"
import { unsentCorrectionForThread } from "./answer-delivery.ts"
import { openQuestionForThread, unsentAnswerForThread } from "./ask.ts"
import { all, get } from "./store.ts"
import { sending } from "./thread-sending.ts"
import { isRecoveryReviewWait, isTechnicalHold, markTechnical, recoveryTaskNumber, type TaskRecoveryHold } from "./recovery-hold.ts"
import { activeLaunchBackoff, isLaunchEscalated, LAUNCH_CANCEL_LIMIT, launchBackoffState } from "./engine/launch-backoff.ts"
import type { Kept, KeptTask } from "./engine/kept.ts"

export { scrubEngineText } from "./engine-text.ts"

const INTERNAL_PROVENANCE_KEYS = ["posting", "inferredSender", "conversationAnswer", "ownerAction", "answerActions", "answerAttribution", "repeat", "answerRevision", "correction", "repeatEligible", "repeatDispatchRevision", "routineLaunch", "review", "reviewed", "lanes", "lanesOff", "sharedProgress", "releaseBuilds", "mainRefresh"] as const

/** Strips internal owner-action and repeat metadata from a question or message. */
export function stripInternalProvenance<T extends object>(item: T): T {
  const rec = item as Record<string, unknown>
  let has = false
  for (const k of INTERNAL_PROVENANCE_KEYS) {
    if (k in rec) { has = true; break }
  }
  if (!has) return item
  const out = { ...rec }
  for (const k of INTERNAL_PROVENANCE_KEYS) delete out[k]
  return out as T
}

function ownerMessage(m: Docs["message"]) {
  let stripped = stripInternalProvenance(m)
  if (m.options !== undefined || m.multi !== undefined) {
    const { options, multi, answers, ...rest } = stripped
    stripped = { ...rest, ...godChoices(m.text, m, m.from === "god" && !!m.asks && !m.question && !m.notice) }
  }
  const conversationAnswer = conversationAnswerOf(m)
  return conversationAnswer ? { ...stripped, conversationAnswer } : stripped
}
export function hasPersonalFields(user: Docs["user"]) {
  return user.inboxSnoozes !== undefined || user.inboxPriority !== undefined || user.godCaptionStyle !== undefined
}

/** Only the signed-in account gets its own preferences. Shared feeds have no viewer. */
function personalView(user: Docs["user"], viewer?: string): Docs["user"] {
  if (!hasPersonalFields(user)) return user
  // Even the account itself must go through the live eligibility check in shared.ts.
  const { inboxSnoozes, ...preferences } = user
  if (user.id === viewer) return preferences
  const { inboxPriority, godCaptionStyle, ...rest } = preferences
  return rest
}

/** Strips internal owner-action and repeat metadata for bearer API responses without stripping Run.link or agents. */
export function forOwnerApi<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind === "user") return personalView(doc as Docs["user"]) as Docs[K]
  if (kind === "message") return ownerMessage(doc as Docs["message"]) as Docs[K]
  if (kind === "quest") {
    const q = ownerDecisionView(stripInternalProvenance(doc as Docs["quest"]))
    if (!q.questions?.length) return q as Docs[K]
    let changed = false
    const questions = q.questions.map(item => {
      const cleaned = stripInternalProvenance(item)
      if (cleaned !== item) changed = true
      return cleaned
    })
    return (changed ? { ...q, questions } : q) as Docs[K]
  }
  return doc
}

function stripRun(r?: Run): Run | undefined {
  if (!r) return undefined
  const { link: _, told: _t, ...rest } = r
  return rest as Run
}

const PICKUP_STOPPED = "Automatic recovery stopped after three attempts. Saved work could not be verified."
const nonEmpty = (v: unknown): v is string => typeof v === "string" && !!v.trim()

function taskAttemptKey(q: Kept, t: KeptTask) {
  return JSON.stringify([q.project, q.id, q.starts ?? 0, [t.id, t.role, t.tries, t.run?.thread, t.branchRetry ?? 0]])
}

function taskWorkerRepairs(q: Kept, t: KeptTask) {
  const prior = t.workerRepairs
  if (prior && carriesRepairBudget(t)) return prior.count
  return prior?.key === taskAttemptKey(q, t) ? prior.count : 0
}

function isDetachedRepair(t: KeptTask) {
  const a = t.parked
  return t.role === "repair" && t.tries === 0 && a?.unsentRepair === true && nonEmpty(a.thread) &&
    nonEmpty(a.branch) && nonEmpty(a.from) && nonEmpty(a.said) &&
    Object.keys(a).every(k => ["thread", "branch", "from", "said", "unsentRepair"].includes(k)) &&
    !t.run && !t.together && !t.providerRecovery && !t.sleepCopy && !t.retainedRental &&
    !t.retryRun && !t.retryMerge && !t.retryProof && !t.moves && !t.slow && !t.gotMain &&
    !t.check && !t.checked && !t.checkStarts && !t.checkTries && !t.merge && !t.mergeOk && !t.mergeTries &&
    !t.commit && !t.proved && !t.base && !t.proofTarget && !t.proofs?.length && !t.agentProve?.length &&
    !t.notes?.length && !t.shots?.length && !t.tried?.length && !t.result && !t.summary
}

function hasBlockingWork(q: Kept, t: KeptTask): boolean {
  if (t.workerStart) return true
  if (t.run && !t.run.ended) return true
  if (t.check && !t.check.ended) return true
  if (t.providerRecovery?.stop) return true
  const threads = [...new Set([t.parked?.thread, t.run?.thread, t.providerRecovery?.thread].filter((x): x is string => !!x))]
  const branches = [...new Set([t.parked?.branch, t.run?.branch, t.providerRecovery?.branch].filter((x): x is string => !!x))]
  for (const thread of threads) {
    if (sending.has(thread)) return true
    if (openQuestionForThread(q, thread)) return true
    if (unsentAnswerForThread(q, thread)) return true
    if (unsentCorrectionForThread(q, thread)) return true
  }
  for (const other of all("task") as KeptTask[]) {
    if (other.quest !== q.id || other.id === t.id || !other.run || other.run.ended) continue
    if (threads.includes(other.run.thread)) return true
    if (other.run.branch && branches.includes(other.run.branch)) return true
  }
  return false
}

/** Leaf projection matching taskRecoveryHold() without pulling engine cycles into owner-view.ts. */
function projectTaskRecoveryHold(q: Kept, t: KeptTask): TaskRecoveryHold | undefined {
  const hold = storedRecoveryHold(q, t)
  // The quest names one protected repair. Its reason belongs in that task's details.
  const reason = isTechnicalHold(q.why) && recoveryTaskNumber(q.why) === t.n ? q.why : undefined
  if (hold) return markTechnical(hold, q.why, t.n)
  if (!reason || t.state !== "waiting" || !t.parked || t.workerStart || t.role !== "repair") return undefined
  return {
    kind: "parked",
    attempts: taskWorkerRepairs(q, t) + (t.providerRecovery?.attempts ?? 0),
    maxAttempts: 3,
    ...(t.parked.branch && { branch: t.parked.branch }),
    hasReceipt: !!t.failedRepair,
    reason,
    technical: true,
  }
}

function storedRecoveryHold(q: Kept, t: KeptTask): TaskRecoveryHold | undefined {
  if (t.state !== "waiting" || t.workerStart || hasBlockingWork(q, t)) return undefined
  if (t.parked) {
    const repairs = t.workerRepairs
    const count = taskWorkerRepairs(q, t)
    const prior = t.providerRecovery?.attempts ?? 0
    const collisionQueued = t.collisionRetry && isDetachedRepair(t) && count === 3 &&
      t.collisionRetry.count === count && t.branchRetry === 1 && !repairs?.pickup && !repairs?.scoutQueuedAt
    if (!collisionQueued) {
      if (count === 3 && t.parked.siblingMerge && t.parked.unsentRepair &&
          !t.run && !t.providerRecovery && t.tries === 0 && !q.events?.some(e => e.n === t.n && e.what === "begun")) {
        return {
          kind: "siblingMerge",
          attempts: count,
          maxAttempts: 3,
          zeroStart: true,
          ...(t.parked.branch && { branch: t.parked.branch }),
          hasReceipt: true,
          reason: `Q${q.n} task ${t.n} used all three attempts at automatic recovery (3/3). ` +
            "The detached repair has zero tries, no recorded start and no pending launch. Keep the receipt and branches. " +
            "Review the launch and cancellation records before any further work.",
        }
      }
      if (pickupBudgetSpent(t, taskAttemptKey(q, t), count)) {
        const isSiblingMerge = !!(t.parked.siblingMerge && t.parked.unsentRepair && t.tries === 0 && !t.run)
        return {
          kind: isSiblingMerge ? "siblingMerge" : "parked",
          attempts: isSiblingMerge ? count : count + prior,
          maxAttempts: 3,
          ...(isSiblingMerge && { zeroStart: true }),
          ...(t.parked.branch && { branch: t.parked.branch }),
          hasReceipt: isSiblingMerge || !!t.failedRepair || !!t.parked.siblingMerge,
          reason: PICKUP_STOPPED,
        }
      }
    }
  }
  if (t.providerRecovery?.phase === "blocked" &&
      (t.providerRecovery.attempts >= 3 || isRecoveryReviewWait(t.providerRecovery.why))) {
    const branch = t.parked?.branch ?? t.run?.branch
    return {
      kind: "provider",
      attempts: t.providerRecovery.attempts,
      maxAttempts: 3,
      ...(branch && { branch }),
      hasReceipt: !!t.failedRepair,
      reason: t.providerRecovery.why,
    }
  }
  const key = taskAttemptKey(q, t)
  if (isLaunchEscalated(key)) {
    const state = launchBackoffState(key)!
    const wait = activeLaunchBackoff(key)!
    const branch = t.parked?.branch
    return {
      kind: "launch",
      attempts: state.count,
      maxAttempts: LAUNCH_CANCEL_LIMIT,
      ...(branch && { branch }),
      hasReceipt: !!t.parked?.siblingMerge || !!t.failedRepair,
      reason: wait.wait,
    }
  }
  return undefined
}

/**
 * Browser border for the owner: strips Run.link (including Project.leaving), cleanup.left[].link, Quest.agents,
 * Project.turns and Project.godTurns, and scrubs legacy engine-written mentions of T3 Code without mutating stored
 * documents or a person's words. Server documents stay untouched so server settings keep their T3 Code diagnostics.
 */
export function forOwner<K extends Kind>(kind: K, doc: Docs[K], viewer?: string): Docs[K] {
  if (kind === "user") return personalView(doc as Docs["user"], viewer) as Docs[K]
  switch (kind) {
    case "project": {
      const p = doc as Docs["project"]
      if (!p.god && !p.memberGod && !p.turns && !p.godTurns && !p.leaving) return doc
      const { turns: _t, godTurns: _gt, ...rest } = p
      const leaving = p.leaving ? p.leaving.map(run => stripRun(run)!) : undefined
      return {
        ...rest,
        ...(p.god && { god: stripRun(p.god) }),
        ...(p.memberGod && { memberGod: stripRun(p.memberGod) }),
        ...(leaving && { leaving }),
      } as Docs[K]
    }
    case "quest": {
      const q = ownerDecisionView(stripInternalProvenance(doc as Docs["quest"]))
      const { agents: _, retainedCheckouts: _held, ...rest } = q as Kept
      const out: Docs["quest"] = { ...rest }
      if (q.leader) out.leader = stripRun(q.leader)
      if (q.judge) out.judge = stripRun(q.judge)
      if (q.short) out.short = q.short.by ? { ...q.short, by: stripRun(q.short.by) } : q.short
      if (q.why) out.why = scrubEngineText(q.why)
      if (q.replanned) out.replanned = scrubEngineText(q.replanned)
      if (q.help?.blocked?.why) {
        const cleaned = scrubEngineText(q.help.blocked.why)
        if (cleaned !== q.help.blocked.why) out.help = { ...q.help, blocked: { ...q.help.blocked, why: cleaned } }
      }
      if (q.events) {
        let evChanged = false
        const evs = q.events.map(e => {
          if (!e.why) return e
          const cleaned = scrubEngineText(e.why)
          if (cleaned === e.why) return e
          evChanged = true
          return { ...e, why: cleaned }
        })
        if (evChanged) out.events = evs
      }
      if (q.questions?.length) {
        let qChanged = false
        const qs = q.questions.map(item => {
          const rec = item as typeof item & { settleRun?: unknown }
          const verified = item.state === "answered" && typeof item.answer === "string"
            ? verifiedAnswerAttribution(q, item) : []
          const clean = stripInternalProvenance(rec)
          const stripped = verified.length ? {
            ...clean,
            answerAttribution: verified.map(({ name, role, action, at }) => ({ name, role, action, at })),
          } : clean
          const hasInternal = stripped !== rec || "settleRun" in rec
          const why = item.why ? scrubEngineText(item.why) : item.why
          const restricted = item.kind === "asked" && secretQuestion(item)
          let partsChanged = false
          const cleanParts = (item.kind === "unread" || item.kind === "approval")
            ? item.parts.map(part => {
                const text = scrubEngineText(part.text)
                if (text === part.text) return part
                partsChanged = true
                return { ...part, text }
              })
            : item.parts
          if (!restricted && !hasInternal && why === item.why && !partsChanged) return item
          qChanged = true
          const { settleRun: _, ...qRest } = stripped
          if (restricted) return { ...qRest, why, secret: true, parts: item.parts.map(part => ({ ...part, choices: [] })) }
          return { ...qRest, why, parts: cleanParts }
        })
        if (qChanged) out.questions = qs
      }
      if (q.cleanup) {
        out.cleanup = {
          ...q.cleanup,
          left: q.cleanup.left.map(item => {
            const why = scrubEngineText(item.why)
            if (item.kind === "thread") {
              const { link: _, ...tRest } = item
              return { ...tRest, why }
            }
            return why === item.why ? item : { ...item, why }
          }),
        }
      }
      return out as Docs[K]
    }
    case "task": {
      const task = doc as Docs["task"]
      const t = (task.state === "running" ? activityTask(get("quest", task.quest), task) : task) as Docs["task"] & { parked?: { thread: string; branch?: string; from?: string; why?: string; said?: string } }
      const q = t.state === "waiting" ? get("quest", t.quest) as Kept | undefined : undefined
      const hold = q ? projectTaskRecoveryHold(q, t as KeptTask) : undefined
      const recoveryHold = hold ? { ...hold, reason: scrubEngineText(hold.reason) } : undefined
      if (!t.run && !t.check && !t.why && !t.tried?.length && !t.parked?.why && !recoveryHold) return doc
      const out = { ...t }
      if (t.run) out.run = stripRun(t.run)
      if (t.check) out.check = stripRun(t.check)
      if (t.why) out.why = scrubEngineText(t.why)
      if (t.tried?.length) out.tried = t.tried.map(scrubEngineText)
      if (t.parked?.why) out.parked = { ...t.parked, why: scrubEngineText(t.parked.why) }
      if (recoveryHold) out.recoveryHold = recoveryHold
      return out as Docs[K]
    }
    case "routine": {
      const r = doc as Docs["routine"]
      if (!r.run && !r.why) return doc
      return {
        ...r,
        ...(r.run && { run: stripRun(r.run) }),
        ...(r.why && { why: scrubEngineText(r.why) }),
      } as Docs[K]
    }
    case "message": {
      const m = doc as Docs["message"]
      const stripped = ownerMessage(m)
      const text = m.from === "god" ? scrubEngineText(m.text) : m.text
      const becameWhy = m.became?.why ? scrubEngineText(m.became.why) : m.became?.why
      if (stripped === m && text === m.text && becameWhy === m.became?.why) return doc
      return {
        ...stripped,
        text,
        ...(m.became && becameWhy !== m.became.why && { became: { ...m.became, why: becameWhy } }),
      } as Docs[K]
    }
    default:
      return doc
  }
}
