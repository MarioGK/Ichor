/** Only recordQuestion commits a repeat. No caller-supplied answer or reason enters that path. */
import { repeatEvidence, sameEvidence } from "./answer-evidence.ts"
import { ownerActionFor, validOwnerAnswer } from "./owner-action.ts"
import { allowedAnswer, ensureQuestionMessage, secretQuestion, type KeptQuestion } from "./ask.ts"
import { all, get, save } from "./store.ts"
import type { Quest, Question, Run } from "./types.ts"

type Recorded = KeptQuestion & {
  repeatRun?: {
    project: string
    started: number
    thread: string
    server: string
    who: Question["who"]
    task?: number
    count?: number
    hash?: string
  }
  sentHeard?: number
}

function slot(q: Quest, x: Question): Run | undefined {
  const project = get("project", q.project)
  if (!project || project.archived) return
  if (x.who === "leader") return q.state === "planning" && x.task === undefined ? q.leader : undefined
  if (x.who === "judge") return q.state === "judging" && x.task === undefined ? q.judge : undefined
  if (q.state !== "working" || (x.who !== "task" && x.who !== "check")) return
  const tasks = all("task").filter(t => t.quest === q.id && t.n === x.task)
  const t = tasks[0]
  if (tasks.length !== 1 || !t || t.state !== "running") return
  return x.who === "task" ? t.run : t.check
}

function current(q: Quest, x: Recorded) {
  const r = slot(q, x), stamp = x.repeatRun
  return !!r && !!stamp && !r.ended && !!r.thread && !!r.server && Number.isFinite(r.started)
    && stamp.project === q.project && stamp.started === r.started
    && stamp.thread === x.thread && x.thread === r.thread
    && stamp.server === x.server && x.server === r.server
    && stamp.who === x.who && stamp.task === x.task
    && stamp.count === x.atRunCount && stamp.hash === x.atTextHash
    && x.kind === "asked" && x.about === "other" && !secretQuestion(x)
    && !("settleRun" in x) && !("hold" in x)
}

export function sameRecording(x: Recorded, input: { run: Run; who: Question["who"]; task?: number; atRunCount?: number; atTextHash?: string }) {
  const stamp = x.repeatRun
  return !!stamp && x.state === "answered" && stamp.thread === input.run.thread && stamp.server === input.run.server
    && stamp.who === input.who && stamp.task === input.task && stamp.started === input.run.started
    && stamp.count === input.atRunCount && stamp.hash === input.atTextHash
}

// Evidence resolution reads the quietly recorded question by id. No await, listener,
// or model turn intervenes before the caller publishes the single final snapshot.
export function automaticAnswer(q: Quest, question: KeptQuestion, run: Run): Recorded | undefined {
  if (run.ended || question.state !== "open" || q.questions?.at(-1) !== question) return
  const repeatRun = {
    project: q.project, started: run.started, thread: run.thread, server: run.server,
    who: question.who, task: question.task, count: question.atRunCount, hash: question.atTextHash,
  }
  const x = { ...question, repeatRun }
  if (!current(q, x)) return
  try {
    const repeat = repeatEvidence(q.id, x.id)
    if (!repeat) return
    const checked = allowedAnswer(x, repeat.answer)
    if (!checked.ok || checked.text !== repeat.answer) return
    const fresh = repeatEvidence(q.id, x.id)
    if (!fresh || !sameEvidence(repeat, fresh) || get("quest", q.id) !== q || !current(q, x)) return
    return {
      ...x, state: "answered", by: "god", repeat: structuredClone(fresh),
      answer: fresh.answer, why: fresh.why, ended: Date.now(), answerRevision: 1,
    }
  } catch {
    // Missing or unreadable authority is an ordinary owner question.
    return
  }
}

function verified(q: Quest, x: Recorded) {
  if (!x.repeat || x.by !== "god" || x.answerRevision !== 1 || x.ownerAction || x.correction || !current(q, x)) return false
  try {
    const evidence = repeatEvidence(q.id, x.id)
    if (!evidence || !sameEvidence(x.repeat, evidence)) return false
    const checked = allowedAnswer(x, evidence.answer)
    return checked.ok && checked.text === x.answer && x.answer === evidence.answer && x.why === evidence.why
  } catch {
    return false
  }
}

/** Re-read on retry and immediately before sending. Never reopen a delivered answer. */
export function reconcileRepeat(questId: string, questionId: string): boolean {
  const q = get("quest", questId)
  const x: Recorded | undefined = q?.questions?.find(item => item.id === questionId)
  if (!q || !x || x.state !== "answered" || x.sent) return false
  if (x.by === "owner") return validOwnerAnswer(questId, questionId)
  if (verified(q, x)) return true
  if (get("quest", questId) !== q) return false
  const { answer, by, why, ended, sent, sentHeard, repeat, repeatRun, correction, ownerAction, ...rest } = x
  const open: Recorded = { ...rest, state: "open", answerRevision: (x.answerRevision ?? 0) + 1 }
  const saved = save("quest", { ...q, questions: q.questions!.map(item => item === x ? open : item) })
  ensureQuestionMessage(saved, open)
  return false
}

/** The question field would render an interactive card in place of the explanation. */
export function ensureRepeatMessages(quest: Quest): void {
  const q = get("quest", quest.id)
  if (!q || get("project", q.project)?.archived) return
  for (const x of q.questions ?? []) {
    const id = "settled-" + x.id
    if (!x.repeat || x.state !== "answered" || get("message", id)) continue
    if (x.by === "god" && !x.sent && !reconcileRepeat(q.id, x.id)) continue
    if (x.by === "owner" && !validOwnerAnswer(q.id, x.id)) continue
    const at = Math.max(x.ended ?? x.at, get("project", q.project)?.fresh?.at(-1)?.at ?? 0)
    save("message", {
      id, project: q.project, quest: q.id, from: "god", at,
      text: `Quest ${q.n} — I answered “${x.repeat.answer}” because the owner already settled this exact question. Reply here to correct it.`,
    })
  }
}

export function ownerAnswer(q: Quest, x: Recorded, text: string, now: number, noteId?: string): Recorded | undefined {
  const ownerAction = ownerActionFor(q.id, x.id, text, noteId)
  if (!ownerAction || get("quest", q.id) !== q) return
  const revision = (x.answerRevision ?? 0) + 1
  const correction = x.by === "god" && x.repeat && (x.sent || x.sentHeard !== undefined)
    ? { note: noteId ?? x.id, text, revision } : undefined
  return {
    ...x, state: "answered", answer: text, by: "owner", ended: now, ownerAction,
    answerRevision: revision, why: undefined, sent: undefined, sentHeard: undefined, correction,
  }
}

/** A completion from an earlier send cannot acknowledge an owner's newer answer. */
export function markQuestionSent(questId: string, questionId: string, revision?: number) {
  const cur = get("quest", questId)
  const x = cur?.questions?.find(item => item.id === questionId)
  if (!cur || !x || x.state !== "answered" || x.sent || x.answerRevision !== revision) return
  const correction = x.correction && { ...x.correction, sent: true }
  save("quest", { ...cur, questions: cur.questions!.map(item => item === x ? { ...item, sent: true, correction } : item) })
}
