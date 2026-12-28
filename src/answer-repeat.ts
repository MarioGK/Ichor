/**
 * Storage, reconciliation, deterministic conversation messages, and owner correction
 * handling for bounded automatic answer repeats. Keeps src/ask.ts compact.
 */
import {
  isBoundedDecision,
  repeatEvidence,
  repeatEvidenceForDraft,
  sameEvidence,
} from "./answer-evidence.ts"
import { secretQuestion, SECRET_CHOICES } from "./ask-risk.ts"
import { currentQuestion, questionCard, uniqueQuestion } from "./question-target.ts"
import { validOwnerAnswer } from "./owner-action.ts"
import { hide, looksSecret } from "./secret.ts"
import { all, get, save } from "./store.ts"
import type { Happened, Message, Quest, Question, QuestionAbout, QuestionKind, QuestionPart, QuestionWho, RepeatEvidence, Run } from "./types.ts"

/** Answered agent questions of a quest, included in prompts. Never passes unverified automatic repeat history. */
export function answeredQuestions(q: Pick<Quest, "questions"> & Partial<Pick<Quest, "id" | "project">>): string | undefined {
  const list = (q.questions ?? []).filter(x => {
    if (x.state !== "answered" || x.kind !== "asked" || !x.answer) return false
    if (x.by !== "owner") return false
    if (x.repeat || x.ownerAction) {
      const live = q.id && get("quest", q.id)
      if (!live || (q.project && q.project !== live.project) || !currentQuestion(live, x) || !validOwnerAnswer(live.id, x.id)) return false
    }
    const effective = x.correction?.text ?? x.answer
    return !looksSecret(effective) && (!secretQuestion(x) || SECRET_CHOICES.some(c => c === effective))
  })
  if (!list.length) return undefined
  return list.map(x => {
    const qText = x.parts.map(p => p.text).join(" / ")
    const ans = x.correction?.text ?? x.answer
    return `- Q: ${qText}\n  A: ${ans}`
  }).join("\n").slice(-20_000)
}

/** Builds the settled automatic repeat question record for atomic storage in `recordQuestion`. */
export function buildSettledRepeat(draft: KeptQuestionRepeat, evidence: RepeatEvidence, now: number): KeptQuestionRepeat {
  return {
    ...draft,
    state: "answered",
    repeat: evidence,
    by: "god",
    answer: evidence.answer,
    why: evidence.reason,
    ended: now,
    answerRevision: 1,
  }
}

/** Builds the updated question record when an authenticated owner answers, overrides, or corrects. */
export function buildAnsweredUpdate(
  question: KeptQuestionRepeat,
  mode: "ordinary" | "override" | "correction",
  allowedText: string,
  actionId: string,
  noteId: string | undefined,
  now: number,
): KeptQuestionRepeat {
  const nextRevision = (question.answerRevision ?? 0) + 1
  if (mode === "correction") {
    return {
      ...question,
      state: "answered",
      answer: allowedText,
      by: "owner",
      ownerAction: actionId,
      answerRevision: nextRevision,
      ended: now,
      correction: { note: noteId ?? actionId, text: allowedText, revision: nextRevision, sent: false },
    }
  }
  return {
    ...question,
    state: "answered",
    answer: allowedText,
    by: "owner",
    ownerAction: actionId,
    answerRevision: nextRevision,
    ended: now,
  }
}

export const EVENTS_MAX = 400

export function appendQuestionEvent(q: Quest, ev: Omit<Happened, "at">, now = Date.now()): Happened[] {
  const entry: Happened = { at: now, what: ev.what }
  if (ev.n !== undefined) entry.n = ev.n
  if (ev.who) entry.who = ev.who
  if (ev.server) entry.server = ev.server
  if (ev.model) entry.model = ev.model
  if (ev.why) {
    const w = cleanTitle(ev.why, 300)
    if (w) entry.why = w
  }
  return [...(q.events ?? []), entry].slice(-EVENTS_MAX)
}

/** Stores a newly accepted automatic repeat atomically and publishes its one deterministic `settled-*` message. */
export function commitSettledRepeat(
  cur: Quest,
  draft: KeptQuestionRepeat,
  evidence: RepeatEvidence,
  events: Happened[],
  now: number,
): { quest: Quest; question: KeptQuestionRepeat } {
  const settled = buildSettledRepeat(draft, evidence, now)
  const saved = save("quest", { ...cur, questions: [...(cur.questions ?? []), settled], events })
  ensureRepeatMessage(saved, settled, now)
  return { quest: saved, question: settled }
}

export type KeptQuestionRepeat = Question & {
  atRunCount?: number
  atTextHash?: string
  sentHeard?: number
  repeatDispatchRevision?: number
}

const cleanTitle = (x: unknown, max = 120): string =>
  typeof x === "string" ? hide(x.trim().slice(0, max * 2)).trim().slice(0, max) : ""

/** Deterministic room-safe text for one settled automatic repeat message (`settled-<question.id>`). */
export function repeatMessageText(q: Quest, question: Question): string {
  const title = cleanTitle(q.title, 120) || "Quest"
  const ev = question.repeat
  const answer = ev?.answer ?? question.answer ?? ""
  const reason = ev?.reason ?? "You already settled this choice."
  return [
    `Quest ${q.n}: ${title}`,
    `Answered "${answer}" automatically (${reason})`,
    "Reply to this message to correct it.",
  ].join("\n")
}

/**
 * Posts one deterministic non-asking message (`settled-${question.id}`) in the originating God's chat.
 * Never creates a duplicate and never exposes private source contents.
 */
export function ensureRepeatMessage(q: Quest, question: Question, now = Date.now()): Message | undefined {
  if (!question.repeat || question.repeat.project !== q.project || question.repeat.quest !== q.id || !currentQuestion(q, question)) return undefined
  const id = `settled-${question.id}`
  const existing = get("message", id)
  if (existing) return questionCard(existing, q, question, true) ? existing : undefined
  const lineAt = get("project", q.project)?.fresh?.at(-1)?.at ?? 0
  return save("message", {
    id,
    project: q.project,
    from: "god",
    text: repeatMessageText(q, question),
    quest: q.id,
    question: question.id,
    at: Math.max(now, lineAt),
  })
}

/** Crash-recovery helper: repairs any missing `settled-<question.id>` message without creating duplicates. */
export function ensureRepeatMessages(q: Quest, now = Date.now()): void {
  if (q.state === "delivered" || q.state === "stopped") return
  if (get("project", q.project)?.archived) return
  for (const question of q.questions ?? []) {
    if (question.repeat) ensureRepeatMessage(q, question, now)
  }
}

/** True only when the live quest/task slot matches the recording request's role, task, thread, and server. */
export function matchesLiveSlot(
  q: Quest,
  x: { who: QuestionWho; task?: number; run: Run },
): boolean {
  if (q.state === "delivered" || q.state === "stopped") return false
  if (get("project", q.project)?.archived) return false
  if (x.who === "leader") {
    return q.state === "planning"
      && !!q.leader && !q.leader.ended
      && q.leader.thread === x.run.thread
      && q.leader.server === x.run.server
      && q.leader.started === x.run.started
  }
  if (x.who === "judge") {
    return q.state === "judging"
      && !!q.judge && !q.judge.ended
      && q.judge.thread === x.run.thread
      && q.judge.server === x.run.server
      && q.judge.started === x.run.started
  }
  if (q.state !== "working" && q.state !== "paused") return false
  if (x.task === undefined) return false
  const task = all("task").find(t => t.quest === q.id && t.n === x.task)
  if (!task || task.state !== "running") return false
  if (x.who === "task") {
    return !!task.run && !task.run.ended
      && task.run.thread === x.run.thread
      && task.run.server === x.run.server
      && task.run.started === x.run.started
  }
  return !!task.check && !task.check.ended
    && task.check.thread === x.run.thread
    && task.check.server === x.run.server
    && task.check.started === x.run.started
}

/**
 * Evaluates repeat eligibility and verifiable owner evidence immediately before committing a new question.
 * Returns RepeatEvidence only when caller passed `repeatEligible: true`, the live slot matches,
 * the decision is strictly bounded, and unique consistent owner evidence exists.
 */
export function evaluateDraftRepeat(
  cur: Quest,
  draft: KeptQuestionRepeat,
  x: {
    who: QuestionWho
    task?: number
    run: Run
    kind: QuestionKind
    about: QuestionAbout
    secret?: boolean
    repeatEligible?: boolean
    parts: QuestionPart[]
  },
  taskMatchesLive: boolean,
): RepeatEvidence | undefined {
  if (x.repeatEligible !== true) return undefined
  if (!taskMatchesLive) return undefined
  if (x.secret || secretQuestion(draft)) return undefined
  if (x.kind !== "asked" || x.about !== "other") return undefined
  if (!isBoundedDecision(draft)) return undefined
  return repeatEvidenceForDraft(cur, draft)
}

/**
 * Re-validates an unsent automatic repeat against live evidence, answer, and scope.
 * If invalid, revoked, conflicted, or tampered with, immediately reopens through the normal owner path
 * (posting `ask-${question.id}` so the owner sees it at once).
 */
export function reconcileRepeatWith(
  questId: string,
  questionId: string,
  validOwner: (questId: string, questionId: string) => boolean,
  ensureAskMessage: (q: Quest, question: Question) => Message | undefined,
): boolean {
  const cur = get("quest", questId)
  if (!cur || get("project", cur.project)?.archived) return false
  const list = (cur.questions ?? []) as KeptQuestionRepeat[]
  const idx = list.findIndex(x => x.id === questionId)
  if (!uniqueQuestion(cur, questionId)) return false
  const item = list[idx]!
  if (!item.repeat) return false

  // If an authenticated owner took over or corrected the repeat, validate as owner answer.
  if (item.correction || item.by === "owner") {
    return validOwner(questId, questionId)
  }

  if (item.state !== "answered" || item.by !== "god" || item.sent) return false
  const fresh = repeatEvidence(questId, questionId)
  if (!fresh || !sameEvidence(item.repeat, fresh) || item.answer !== fresh.answer || !isBoundedDecision(item)) {
    const {
      answer: _a,
      by: _b,
      why: _w,
      ended: _e,
      sent: _s,
      sentHeard: _h,
      repeatDispatchRevision: _d,
      repeat: _r,
      ownerAction: _o,
      ...rest
    } = item
    const reopened: KeptQuestionRepeat = {
      ...rest,
      state: "open",
      answerRevision: (item.answerRevision ?? 1) + 1,
    }
    const nextQuestions = list.map((qItem, i) => (i === idx ? reopened : qItem))
    const saved = save("quest", { ...cur, questions: nextQuestions })
    ensureAskMessage(saved, reopened)
    return false
  }
  return true
}

/**
 * Classifies an authenticated owner answer against a question that already has `repeat`.
 * Returns:
 * - "override": beats a pending (unsent) automatic repeat in place
 * - "correction": corrects an already-sent repeat (follow-up message to the agent writer)
 * - "duplicate": duplicate correction note or identical pending correction
 * - "ordinary": not a repeat question
 */
export function classifyRepeatOwnerReply(
  question: KeptQuestionRepeat,
  effectiveText: string,
  refNote: string,
): "ordinary" | "override" | "correction" | "duplicate" {
  if (!question.repeat) return "ordinary"
  if (question.correction) {
    if (question.correction.note === refNote) return "duplicate"
    if (!question.correction.sent && question.correction.text === effectiveText) return "duplicate"
    return "correction"
  }
  if (!question.sent && question.by === "god") return "override"
  if (question.sent) return "correction"
  return "duplicate"
}
