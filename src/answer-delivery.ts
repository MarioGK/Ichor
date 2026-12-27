/**
 * Delivery revalidation, bounded formatting, and crash-safe correction follow-up logic
 * for automatic answer repeats. Keeps src/ask-run.ts focused on orchestration.
 */
import {
  formatRepeatForAgent,
  isBoundedDecision,
  isLosslessReportLayoutAsk,
  REPORT_LAYOUT_QUESTION,
  repeatEvidence,
  sameEvidence,
} from "./answer-evidence.ts"
import { ensureRepeatMessages, reconcileRepeatWith } from "./answer-repeat.ts"
import { ensureQuestionMessage, formatAnswerForAgent, markQuestionSent, type KeptQuestion } from "./ask.ts"
import { ownerAnswerSourceId, validOwnerAnswer } from "./owner-action.ts"
import { currentQuestion, uniqueQuestion } from "./question-target.ts"
import { get, save } from "./store.ts"
import type { Project, Quest, Question, QuestionAbout, QuestionKind, QuestionPart, QuestionWho, Run } from "./types.ts"

export type DeliveryTarget =
  | { who: "leader"; questId: string }
  | { who: "judge"; questId: string; short?: boolean }
  | { who: "task"; questId: string; taskId: string }
  | { who: "check"; questId: string; taskId: string }

/**
 * Computes `repeatEligible` strictly for lossless, complete, current `report-layout-v1` requests
 * with stable `atRunCount` identity. Never grants authority by itself.
 */
export function computeRepeatEligible(x: {
  raw?: unknown
  lossless: boolean
  kind: QuestionKind
  secret?: boolean
  about: QuestionAbout
  parts: QuestionPart[]
  atRunCount?: number
}): boolean {
  if (!x.lossless) return false
  if (x.atRunCount === undefined || !Number.isFinite(x.atRunCount)) return false
  if (x.kind !== "asked" || x.secret === true || x.about !== "other") return false
  if (x.raw !== undefined && !isLosslessReportLayoutAsk(x.raw)) return false
  return isBoundedDecision({
    id: "draft",
    n: 1,
    who: "leader",
    thread: "draft",
    server: "draft",
    at: 0,
    parts: x.parts,
    about: x.about,
    kind: x.kind,
    state: "open",
  })
}

/**
 * Formats the delivery text sent to the agent.
 * Automatic repeats always use the server-owned bounded presentation formatter.
 * Owner answers and owner corrections use the exact authenticated owner answer.
 */
export function formatDeliveryText(question: KeptQuestion, steerBlock?: string): string {
  if (question.repeat && !question.correction && question.by === "god") {
    const base = formatRepeatForAgent(question.repeat)
    return steerBlock ? `${base}\n\n${steerBlock}` : base
  }
  return formatAnswerForAgent(question, steerBlock)
}

/** Formats a follow-up correction message sent to an agent after an earlier automatic answer was already sent. */
export function formatCorrectionForAgent(question: Question): string {
  const corrected = question.correction?.text ?? question.answer ?? ""
  return [
    `Correction from the owner to the earlier automatic answer for "${REPORT_LAYOUT_QUESTION}":`,
    `Use this answer instead: ${corrected}`,
  ].join("\n")
}

/** Verifies a correction follow-up's receipt and source ID without prefix heuristics. */
export function validCorrectionAuthority(questId: string, question: Question): boolean {
  const q = get("quest", questId)
  if (!q || !question.correction || !currentQuestion(q, question) || get("project", q.project)?.archived) return false
  const sourceId = ownerAnswerSourceId(questId, question.id)
  if (sourceId === undefined) return false
  if (sourceId) return question.correction.note === sourceId
  return !question.correction.note || question.correction.note === question.ownerAction
}

/**
 * Re-reads quest, question, revision, authority, and (for automatic repeats) live evidence
 * right before delivery and inside `SendOpts.guard` before every transport attempt.
 */
export function guardDelivery(x: {
  questId: string
  questionId: string
  expectedRevision: number | undefined
  expectedProject?: string
  expectedThread: string
  expectedStarted: number
  isLiveSlot: () => { q: Quest; run: Run } | undefined
  isCorrection?: boolean
}): boolean {
  const slot = x.isLiveSlot()
  if (!slot) return false
  const { run } = slot
  const q = get("quest", x.questId)
  if (!q || slot.q.id !== q.id || slot.q.project !== q.project
    || (x.expectedProject !== undefined && q.project !== x.expectedProject)) return false
  if (q.state === "paused" || q.state === "delivered" || q.state === "stopped") return false
  if (get("project", q.project)?.archived) return false
  if (run.thread !== x.expectedThread || run.started !== x.expectedStarted) return false
  const question = uniqueQuestion(q, x.questionId)
  if (!question || question.thread !== x.expectedThread || question.server !== run.server) return false
  if ((question.answerRevision ?? 0) !== (x.expectedRevision ?? 0)) return false

  if (x.isCorrection) {
    if (!question.correction || question.correction.sent) return false
    return validCorrectionAuthority(q.id, question)
  }

  if (question.state !== "answered" || question.sent) return false

  // Automatic repeat (not yet overridden or corrected by the owner).
  if (question.repeat && !question.correction && question.by === "god") {
    const fresh = repeatEvidence(q.id, question.id)
    if (!fresh || !sameEvidence(question.repeat, fresh) || question.answer !== fresh.answer) {
      return false
    }
    return true
  }

  // Authenticated owner answer (or owner override beating an unsent repeat).
  if (question.by === "owner") {
    return validOwnerAnswer(q.id, question.id)
  }
  return false
}

/** Reconciles an unsent repeat using the standard owner fallback path when invalid. */
export function revalidateUnsentRepeat(questId: string, questionId: string): boolean {
  return reconcileRepeatWith(questId, questionId, validOwnerAnswer, ensureQuestionMessage)
}

/** Saves `atRunCount` on an unsent correction before transmission so crashes never double-send. */
export function stampCorrectionRunCount(questId: string, questionId: string, revision: number, runCount: number): boolean {
  const cur = get("quest", questId)
  if (!cur?.questions?.length) return false
  let updated = false
  const next = cur.questions.map(item => {
    if (item.id !== questionId || !item.correction || item.correction.sent) return item
    if (item.correction.revision !== revision || !validCorrectionAuthority(questId, item)) return item
    if (item.correction.atRunCount === runCount) return item
    updated = true
    return { ...item, correction: { ...item.correction, atRunCount: runCount } }
  })
  if (updated) save("quest", { ...cur, questions: next })
  return updated
}

/** Marks a correction follow-up as sent only if its revision still matches. */
export function markCorrectionSent(questId: string, questionId: string, revision: number): boolean {
  const cur = get("quest", questId)
  if (!cur?.questions?.length) return false
  let updated = false
  const next = cur.questions.map(item => {
    if (item.id !== questionId || !item.correction || item.correction.sent) return item
    if (item.correction.revision !== revision || !validCorrectionAuthority(questId, item)) return item
    updated = true
    return { ...item, correction: { ...item.correction, sent: true } }
  })
  if (updated) save("quest", { ...cur, questions: next })
  return updated
}

/**
 * Handles the completion race where an automatic repeat was dispatched right as the owner
 * submitted a newer answer/override. Marks the original send complete without losing the
 * owner's newer answer by turning it into a pending correction follow-up.
 */
export function finishOrQueueCorrectionAfterSend(
  questId: string,
  questionId: string,
  sentRevision: number | undefined,
  sentByGodRepeat: boolean,
  sentRunCount?: number,
): "sent" | "queued-correction" | "unchanged" {
  const cur = get("quest", questId)
  if (!cur?.questions?.length) return "unchanged"
  const idx = cur.questions.findIndex(x => x.id === questionId)
  if (!uniqueQuestion(cur, questionId) || get("project", cur.project)?.archived) return "unchanged"
  const item = cur.questions[idx]!
  const curRev = item.answerRevision ?? 0

  if (item.sent || item.state !== "answered") return "unchanged"
  if (curRev === (sentRevision ?? 0)) {
    return markQuestionSent(questId, questionId) ? "sent" : "unchanged"
  }

  // An authenticated owner override arrived while an automatic repeat was in flight.
  if (sentByGodRepeat && curRev === (sentRevision ?? 0) + 1 && item.by === "owner" && item.repeat && !item.correction && typeof item.answer === "string") {
    const sourceId = ownerAnswerSourceId(questId, questionId)
    if (sourceId === undefined) return "unchanged"
    const nextItem: Question = {
      ...item,
      sent: true,
      correction: {
        note: sourceId || item.ownerAction || "",
        text: item.answer,
        revision: curRev,
        sent: false,
        ...(sentRunCount !== undefined && { atRunCount: sentRunCount + 1 }),
      },
    }
    const next = cur.questions.map((x, i) => (i === idx ? nextItem : x))
    save("quest", { ...cur, questions: next })
    return "queued-correction"
  }

  // Never mark a newer revision sent from an older send completion.
  return "unchanged"
}

/** Returns any unsent owner correction follow-up for a thread. */
export function unsentCorrectionForThread(q: Pick<Quest, "questions">, thread: string): Question | undefined {
  return (q.questions ?? []).find(x =>
    x.thread === thread && x.repeat && x.correction && !x.correction.sent && x.by === "owner",
  )
}

/** Returns all unsent owner correction follow-ups on a quest. */
export function unsentCorrections(q: Pick<Quest, "questions">): Question[] {
  return (q.questions ?? []).filter(x =>
    x.repeat && x.correction && !x.correction.sent && x.by === "owner",
  )
}

/** Ensures deterministic `settled-<question.id>` messages exist for every repeat question on active quests. */
export function recoverRepeatMessages(q: Quest): void {
  ensureRepeatMessages(q)
}

/** Helper to check whether a question's live slot matches `who`/`task`/`thread`/`server`. */
export function questionTarget(quest: Quest, question: Question): DeliveryTarget | undefined {
  if (question.who === "leader") return { who: "leader", questId: quest.id }
  if (question.who === "judge") return { who: "judge", questId: quest.id, short: !!quest.short }
  if (question.task === undefined) return undefined
  const t = get("task", `${quest.id}-t${question.task}`)
  if (!t || t.quest !== quest.id) return undefined
  return { who: question.who as "task" | "check", questId: quest.id, taskId: t.id }
}
