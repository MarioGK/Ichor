/**
 * Single-writer engine runtime for agent questions and unheard quest words.
 * Only the step that reads an agent writes to it; keepers always re-read the stored run
 * and update only stamp/heard/tool fields, never overwriting with a stale Run copy.
 */
import {
  computeRepeatEligible,
  finishOrQueueCorrectionAfterSend,
  formatCorrectionForAgent,
  formatDeliveryText,
  guardDelivery,
  markCorrectionSent,
  recoverRepeatMessages,
  revalidateUnsentRepeat,
  stampCorrectionRunCount,
  unsentCorrectionForThread,
  unsentCorrections,
  validCorrectionAuthority,
} from "./answer-delivery.ts"
import { repeatEvidence, sameEvidence } from "./answer-evidence.ts"
import type { Selection } from "./engine/worker-start.ts"
import type { TellPayload, voiceTurn } from "./engine/threads.ts"
import { addedMedia } from "./quest-media.ts"
import { canResumeReview } from "./angel-review.ts"
import { ownerAnswerSourceId, validOwnerAnswer } from "./owner-action.ts"
import { currentQuestion, requestKey, uniqueQuestion } from "./question-target.ts"
import { secretQuestion } from "./ask-risk.ts"
import {
  allowedAnswer, approvalParts, askTiming, closeQuestions, ensureOpenMessages, ensureQuestionMessage,
  formatAnswerForAgent, hasUnreadAsk, hear, markQuestionSent, normalizeRequestIds,
  openQuestionForThread, parseAsk, parsePendingRequests, recordQuestion, sameRequestIds, setAnswerHandler,
  unheard, unreadParts, unsentAnswerForThread, unsentAnswers, wordsTotal, type KeptQuestion,
} from "./ask.ts"
import { cancelRepair, deliverRepair, systemPending } from "./engine/repair-delivery.ts"
import { isApprovalRequest } from "./pending.ts"
import { TranscriptUnavailable } from "./transcript-unavailable.ts"
import { allowed } from "./server-role.ts"
import { reserveAnswer } from "./servers.ts"
import { limitHit } from "./models.ts"
import * as prompts from "./prompts.ts"
import { get, taskForQuest, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Quest, QuestionAbout, QuestionPart, QuestionWho, Run, Server, Task } from "./types.ts"

export type KeptRun = import("./engine/kept.ts").KeptRun

export type EngineQuestion = KeptQuestion & {
  sentHeard?: number
  /** Revision handed to the transport, which can differ from a later owner override. */
  repeatDispatchRevision?: number
}

export type ShorterPending = {
  tooLong: string[]
  badProof: string[]
}

export type AskEngineQuest = Quest & {
  absentAsked?: boolean
  retryShorter?: ShorterPending
}

export type AskEngineTask = Task & {
  merge?: { other?: string }
  retryRun?: boolean
  retryProof?: boolean
  retryMerge?: { files: string[]; questBranch: string; need?: string }
  together?: boolean
  tested?: boolean
  parked?: { thread: string; branch?: string }
  mergeOk?: string
  checkTries?: number
  checkStarts?: number
}

export type TellOpts = t3.SendOpts & {
  source?: import("./engine/repair-turns.ts").TurnSource
  /** When set, abort sending if the fresh pre-send look is asks/unknown/failed or holds an unread JSON ask for this role. */
  guardAsk?: QuestionWho
}

export type Seen = t3.Look & { lost?: boolean }

export type AttendTarget =
  | { who: "leader"; questId: string }
  | { who: "judge"; questId: string; short?: boolean }
  | { who: "task"; questId: string; taskId: string }
  | { who: "check"; questId: string; taskId: string }

// Merge tasks use the Leader route, including on a later reply.
const voiceRoute = (target: AttendTarget, task?: AskEngineTask) => ({ party: target.who === "task" && !task?.merge })

export type AttendResult<Q extends AskEngineQuest, T extends AskEngineTask> =
  | { handled: true }
  | { handled: false; q: Q; task?: T; run: KeptRun; look: Seen }

export type RunStamp = {
  repairTurns?: KeptRun["repairTurns"]
  started?: number
  ended?: number | undefined
  seen?: string
  seenCount?: number
  heard?: number
  went?: Run["went"]
  toolAsked?: string[]
  toolAsking?: boolean | undefined
  link?: string
}

export type AskEngineDeps<Q extends AskEngineQuest, T extends AskEngineTask> = {
  patient: (r: KeptRun, target: AttendTarget) => Promise<Seen>
  tellRun: (r: Run, text: () => Promise<TellPayload> | TellPayload, keep: (stamp: KeptRun) => void, opts?: TellOpts) => Promise<boolean>
  voiceTurn: typeof voiceTurn
  deliveryFailed?: (q: Quest, error: Error, heard?: number) => void
  halt: (r: Run) => Promise<void>
  settle: (r: Run) => Promise<void>
  over: (r: Run, link?: string) => Run
  fresh: (q: Quest) => Q | undefined
  tasksOf: (q: Quest) => T[]
  serverOf: (r: Run) => Server | undefined
  wakeQuest: (questId: string) => void
  wakeTask: (questId: string, taskId: string) => void
  clearLook: (thread: string) => void
  clearTaskWait: (taskId: string) => void
  branchOf: (q: Quest) => string
  hash: (text: string) => string
  message: (e: unknown) => string
  quietMs: number
}

/** Reads legacy task word counter once for tasks stored before Run.heard existed. */
export function effectiveHeard(t: AskEngineTask | undefined, run: Run): Run {
  if (run.heard !== undefined) return run
  const legacy = (t as Record<string, unknown> | undefined)?.["wordsHad"]
  if (typeof legacy === "number" && Number.isFinite(legacy)) return hear(run, legacy)
  return run
}

/** These words are still in the durable quest and will be included in a
 * verified replacement's prompt. Never acknowledge them on a failed turn. */
export function canCarryWords(q: Quest, t: AskEngineTask, r: Run) {
  const server = get("server", r.server)
  const heard = effectiveHeard(t, r).heard
  const project = get("project", q.project)
  const eligible = server?.rented
    ? t3.rentalTask(r, server) && server.rented.project === q.project && server.rented.state === "awake"
    : !!server && !!project && allowed(project, server) && t.role === "builder" && !t.merge &&
      !!r.branch && new RegExp(`^ichor/q${q.n}-${t.n}-[a-z0-9]+$`).test(r.branch)
  return eligible &&
    heard !== undefined && heard >= (q.wordsCut ?? 0) && !r.toolAsking && r.asked?.state !== "sending" &&
    !(q.help?.pending?.do === "owner" && q.help.case?.thread === r.thread)
}

function applyStamp(stored: KeptRun, patch: RunStamp): KeptRun {
  let next: KeptRun = {
    ...stored,
    // A message was sent: the next end without an answer may be asked about again.
    ...(patch.started !== undefined && { started: patch.started, asked: undefined }),
    ...(patch.started !== undefined && stored.repairTurns && { repairTurns: patch.repairTurns }),
    ...("ended" in patch && { ended: patch.ended }),
    ...(patch.went && { went: patch.went }),
    ...("seen" in patch && { seen: patch.seen }),
    ...("seenCount" in patch && { seenCount: patch.seenCount }),
    ...("toolAsked" in patch && { toolAsked: patch.toolAsked }),
    ...("toolAsking" in patch && { toolAsking: patch.toolAsking }),
    ...(patch.link !== undefined && { link: patch.link }),
  }
  if (patch.heard !== undefined) next = hear(next, patch.heard)
  return next
}

function dropLegacyHad<T extends AskEngineTask>(task: T): T {
  if (!("wordsHad" in (task as Record<string, unknown>))) return task
  const copy = { ...task } as Record<string, unknown>
  delete copy["wordsHad"]
  return copy as T
}

function setQuestionSentHeard(questId: string, questionId: string, heard: number) {
  const cur = get("quest", questId)
  if (!cur?.questions?.length) return
  let changed = false
  const next = (cur.questions as EngineQuestion[]).map(q => {
    if (q.id !== questionId || q.sentHeard === heard) return q
    changed = true
    return { ...q, sentHeard: heard }
  })
  if (changed) save("quest", { ...cur, questions: next })
}

/** Reopens an unsent answered question that is invalid or lacks verified owner authority, without sending or restarting. */
function reopenInvalidAnswer(questId: string, questionId: string) {
  const cur = get("quest", questId)
  if (!cur?.questions?.length) return
  let reopened: EngineQuestion | undefined
  const next = (cur.questions as EngineQuestion[]).map(item => {
    if (item.id !== questionId || item.state !== "answered" || item.sent) return item
    if (item.by === "owner" && allowedAnswer(item, item.answer ?? "").ok && validOwnerAnswer(questId, questionId)) return item
    const {
      answer: _a,
      by: _b,
      why: _w,
      ended: _e,
      sent: _s,
      sentHeard: _h,
      repeatDispatchRevision: _d,
      ownerAction: _o,
      repeat: _r,
      correction: _c,
      ...rest
    } = item
    reopened = {
      ...rest,
      state: "open" as const,
      answerRevision: (item.answerRevision ?? 0) + 1,
    }
    return reopened
  })
  if (!reopened) return
  const saved = save("quest", { ...cur, questions: next })
  ensureQuestionMessage(saved, reopened)
}

export function createAskRunner<Q extends AskEngineQuest, T extends AskEngineTask>(d: AskEngineDeps<Q, T>) {
  const watchedQuestions = new Map<string, number>()
  const toolAskedInProcess = new Set<string>()
  const answerLost = new Map<string, number>()
  const answerRetryAt = new Map<string, number>()

  function readSlot(target: AttendTarget): { q: Q; task?: T; run: KeptRun } | undefined {
    const q = get("quest", target.questId) as Q | undefined
    if (!q || get("project", q.project)?.archived) return undefined
    if (target.who === "leader") {
      if (q.state !== "planning" || !q.leader || q.leader.ended) return undefined
      return { q, run: q.leader }
    }
    if (target.who === "judge") {
      if (q.state !== "judging" || !!q.short !== !!target.short || !q.judge || q.judge.ended) return undefined
      return { q, run: q.judge }
    }
    if (q.state !== "working" && q.state !== "paused") return undefined
    const t = taskForQuest(target.questId, target.taskId) as T | undefined
    if (!t || t.quest !== q.id || t.state !== "running") return undefined
    if (target.who === "task") {
      if (!t.run || t.run.ended) return undefined
      return { q, task: t, run: t.run }
    }
    if (!t.check || t.check.ended) return undefined
    return { q, task: t, run: t.check }
  }

  /** Re-reads the stored run and applies only the explicitly named fields, never storing a run copy it was given. */
  function stampSlot(
    target: AttendTarget,
    thread: string,
    patch: RunStamp,
    extra?: { clearRetry?: boolean; clearShorter?: boolean; selection?: Selection },
  ): boolean {
    const q = get("quest", target.questId) as Q | undefined
    if (!q) return false
    if (get("project", q.project)?.archived) {
      const archivedRun = target.who === "leader" ? q.leader
        : target.who === "judge" ? q.judge
        : target.who === "task" ? (taskForQuest(target.questId, target.taskId) as T | undefined)?.run
        : (taskForQuest(target.questId, target.taskId) as T | undefined)?.check
      if (patch.started !== undefined && archivedRun?.thread === thread) void d.halt(archivedRun)
      return false
    }
    if (target.who === "leader") {
      if (q.leader?.thread !== thread) return false
      const nextRun = applyStamp(q.leader, patch)
      save("quest", { ...q, leader: nextRun, ...(extra?.clearShorter && { retryShorter: undefined }) } as Q)
      return true
    }
    if (target.who === "judge") {
      if (q.judge?.thread !== thread) return false
      const nextRun = applyStamp(q.judge, patch)
      save("quest", { ...q, judge: nextRun } as Q)
      return true
    }
    const t = taskForQuest(target.questId, target.taskId) as T | undefined
    if (!t || t.quest !== q.id) return false
    if (target.who === "task") {
      const canSave = t.state === "running" || (!!extra?.clearRetry && t.state === "waiting" && !!t.retryRun && (q.state === "working" || q.state === "paused"))
      if (!canSave || t.run?.thread !== thread) return false
      const baseRun = effectiveHeard(t, t.run)
      const nextRun = applyStamp(baseRun, patch)
      if (extra?.clearRetry) {
        save("task", dropLegacyHad({
          ...t,
          ...extra.selection,
          state: "running",
          run: nextRun,
          repairEvidence: undefined,
          retryRun: undefined,
          retryProof: undefined,
          retryMerge: undefined,
          tries: t.retryMerge ? t.tries : t.tries + 1,
        } as T))
        return true
      }
      save("task", nextRun.heard !== undefined ? dropLegacyHad({ ...t, run: nextRun } as T) : ({ ...t, run: nextRun } as T))
      return true
    }
    if (t.state !== "running" || t.check?.thread !== thread) return false
    const nextRun = applyStamp(t.check, patch)
    save("task", { ...t, check: nextRun } as T)
    return true
  }

  /** Keeper callback for quest.ts tellRun calls (shorter, absentPrompt) — updates only stamp fields on the fresh stored run. */
  const keepSlot = (target: AttendTarget, thread: string, extraPatch?: Partial<RunStamp>) => (stamp: KeptRun) => {
    stampSlot(target, thread, {
      started: stamp.started,
      ended: undefined,
      seen: stamp.seen,
      seenCount: stamp.seenCount,
      repairTurns: stamp.repairTurns,
      ...extraPatch,
    })
  }

  /** Save the retry selection with its new turn, preserving all other changes since dispatch. */
  const keepSendBack = (questId: string, taskId: string, thread: string, getHeard: () => number, onSaved?: (run: KeptRun) => void, selection?: Selection) => (stamp: KeptRun) => {
    const saved = stampSlot(
      { who: "task", questId, taskId },
      thread,
      {
        started: stamp.started,
        ended: undefined,
        seen: stamp.seen,
        seenCount: stamp.seenCount,
        repairTurns: stamp.repairTurns,
        went: stamp.went,
        heard: getHeard(),
        toolAsking: undefined,
      },
      { clearRetry: true, selection },
    )
    const task = get("task", taskId) as T | undefined
    if (task && task.quest !== questId) return
    if (!saved) void d.halt(task?.run?.thread === thread ? task.run : stamp)
    else if (task?.run) onSaved?.(task.run)
  }

  /** Restarts only the single agent that asked `question`, without counting a try. */
  function restartAgentForQuestion(q: Q, question: Pick<EngineQuestion, "who" | "task" | "thread">) {
    const cur = d.fresh(q)
    if (!cur || cur.project !== q.project || get("project", cur.project)?.archived) return
    if (question.who === "leader") {
      if (cur.leader?.thread === question.thread) save("quest", { ...cur, leader: undefined, absentAsked: undefined, cutAsked: undefined, retryShorter: undefined } as Q)
      return
    }
    if (question.who === "judge") {
      if (cur.judge?.thread === question.thread) save("quest", { ...cur, judge: undefined } as Q)
      return
    }
    const t = d.tasksOf(cur).find(x => x.n === question.task)
    if (!t || t.state !== "running") return
    if (question.who === "task" && t.run?.thread === question.thread) {
      d.clearTaskWait(t.id)
      const fromRetry = !!t.retryRun
      save("task", {
        ...t,
        state: "waiting",
        run: d.over(t.run),
        tries: fromRetry ? t.tries : Math.max(0, t.tries - 1),
        parked: fromRetry ? { thread: t.run.thread, branch: t.run.branch } : t.parked,
        retryRun: undefined,
        retryProof: undefined,
        retryMerge: undefined,
        commit: undefined,
        mergeOk: undefined,
        check: undefined,
        checked: undefined,
        checks: undefined,
        shots: undefined,
        result: undefined,
      } as T)
    } else if (question.who === "check" && t.check?.thread === question.thread) {
      save("task", { ...t, check: undefined } as T)
    }
  }

  function recordAskedQuestion(
    q: Q,
    x: {
      target: AttendTarget
      who: QuestionWho
      task?: number
      run: KeptRun
      asked: { parts: QuestionPart[]; about: QuestionAbout; secret?: boolean }
      raw?: unknown
      l: { text: string; runCount?: number }
    },
  ) {
    if (x.run.toolAsking) stampSlot(x.target, x.run.thread, { toolAsking: undefined })
    const repeatEligible = computeRepeatEligible({
      raw: x.raw,
      lossless: x.raw !== undefined,
      kind: "asked",
      secret: x.asked.secret,
      about: x.asked.about,
      parts: x.asked.parts,
      atRunCount: x.l.runCount,
    })
    const rec = recordQuestion(q, {
      who: x.who,
      ...(x.task !== undefined && { task: x.task }),
      run: x.run,
      ...x.asked,
      kind: "asked",
      atRunCount: x.l.runCount,
      atTextHash: d.hash(x.l.text),
      repeatEligible,
    })
    if (rec.question.state === "open") watchedQuestions.set(rec.question.id, Date.now())
  }

  /**
   * Handles `l.state === "asks"`:
   * - confirmed permission approval -> kind "approval" without calling t3 thread send;
   * - complete structured `pendingRequests` exposed by the provider -> record kind "asked" with all parts & choices;
   * - first opaque tool question (including providers that omit question IDs, or same ids after restart) -> redirect once with ASK_TOOL;
   * - permission refusal from CLI -> kind "approval";
   * - other ids, incomplete/unreadable requests, or other CLI refusal -> explicitly surface kind "unread".
   */
  async function handleToolAsk(
    p: Project,
    q: Q,
    target: AttendTarget,
    r: KeptRun,
    l: Pick<t3.Look, "pendingRequestCount" | "pendingQuestionRequestIds" | "pendingApprovalCount" | "pendingApprovalRequestIds" | "pendingRequests" | "approval" | "runCount">,
  ) {
    const current = () => {
      const slot = readSlot(target)
      return slot && slot.q.id === q.id && slot.q.project === p.id && q.project === p.id
        && slot.run.thread === r.thread && slot.run.server === r.server && slot.run.started === r.started ? slot : undefined
    }
    const slot = current()
    if (!slot) return
    const task = slot.task?.n
    if ((target.who === "task" || target.who === "check") && task === undefined) return
    const qIds = normalizeRequestIds(l.pendingQuestionRequestIds)
    const recordApproval = () => {
      stampSlot(target, r.thread, { toolAsking: undefined })
      const rec = recordQuestion(q, {
        who: target.who, task, run: r, parts: approvalParts(target.who, task), about: "unknown", kind: "approval", atRunCount: l.runCount,
      })
      watchedQuestions.set(rec.question.id, Date.now())
    }
    if (t3.isConfirmedApproval(l) || l.pendingRequests?.some(isApprovalRequest)) return recordApproval()
    const pending = l.pendingRequestCount ?? 1
    const pendingCount = Math.max(pending, qIds.length)
    const recovered = l.pendingRequests && l.pendingRequests.length >= pending
      ? parsePendingRequests(l.pendingRequests, pendingCount)
      : undefined
    if (recovered) {
      if (r.toolAsking) stampSlot(target, r.thread, { toolAsking: undefined })
      const rec = recordQuestion(q, {
        who: target.who,
        ...(task !== undefined && { task }),
        run: r,
        ...recovered,
        kind: "asked",
        atRunCount: l.runCount,
      })
      watchedQuestions.set(rec.question.id, Date.now())
      return
    }
    // Codex can omit every ID. The CLI accepts a redirect for a question and refuses permissions.
    const reqKeys = qIds.length ? qIds : [`opaque:${l.runCount ?? 0}:${pending}`]
    const multiCount = pendingCount > 1 ? pendingCount : undefined
    const procKey = JSON.stringify([p.id, q.id, r.server, r.thread, reqKeys])
    const prior = r.toolAsked
    const sameAsPrior = sameRequestIds(prior, reqKeys)
    if (prior !== undefined && !sameAsPrior) {
      if (r.toolAsking) stampSlot(target, r.thread, { toolAsking: undefined })
      const rec = recordQuestion(q, {
        who: target.who, task, run: r, parts: unreadParts(target.who, task, multiCount), about: "unknown", kind: "unread", atRunCount: l.runCount,
      })
      watchedQuestions.set(rec.question.id, Date.now())
      return
    }
    if (sameAsPrior && toolAskedInProcess.has(procKey)) {
      if (Date.now() - r.started < d.quietMs) return
      if (r.toolAsking) stampSlot(target, r.thread, { toolAsking: undefined })
      const rec = recordQuestion(q, {
        who: target.who, task, run: r, parts: unreadParts(target.who, task, multiCount), about: "unknown", kind: "unread", atRunCount: l.runCount,
      })
      watchedQuestions.set(rec.question.id, Date.now())
      return
    }
    // Store request ids (or opaque turn key when IDs are omitted) BEFORE sending ASK_TOOL so a crash knows which request was redirected.
    stampSlot(target, r.thread, { toolAsked: reqKeys, toolAsking: true })
    toolAskedInProcess.add(procKey)
    try {
      await d.tellRun(
        r,
        () => prompts.ASK_TOOL,
        stamp => {
          if (!current()) return
          stampSlot(target, r.thread, {
            started: stamp.started,
            ended: undefined,
            seen: stamp.seen,
            seenCount: stamp.seenCount,
            repairTurns: stamp.repairTurns,
            toolAsked: reqKeys,
            toolAsking: true,
          })
        },
        { answers: true, guard: () => !!current() },
      )
    } catch (e) {
      if (!current()) return
      if (e instanceof t3.AgentFailure && (e.gone === "agent" || e.gone === "server")) {
        const nowQ = d.fresh(q)
        if (nowQ) restartAgentForQuestion(nowQ, { who: target.who, task, thread: r.thread })
        return
      }
      if (e instanceof t3.AgentFailure && e.refusal === "approval") return recordApproval()
      stampSlot(target, r.thread, { toolAsking: undefined })
      const refusedCount = e instanceof t3.AgentFailure && e.refusal === "questions" ? (e.questionCount ?? 0) : 0
      const totalCount = Math.max(refusedCount, pendingCount)
      const count = totalCount > 1 ? totalCount : undefined
      const rec = recordQuestion(q, {
        who: target.who, task, run: r, parts: unreadParts(target.who, task, count), about: "unknown", kind: "unread", atRunCount: l.runCount,
      })
      watchedQuestions.set(rec.question.id, Date.now())
    }
  }

  /** Handles `t3.Asking` during sendBack: restores the builder run without losing its question or redo findings, and handles the pending question. */
  async function handleSendBackAsking(p: Project, q: Q, t: T, r: KeptRun, e: t3.Asking) {
    d.clearLook(r.thread)
    const cur = taskForQuest(q.id, t.id) as T | undefined
    const nq = d.fresh(q)
    if (!cur || !nq || cur.quest !== q.id || nq.project !== p.id || q.project !== p.id || get("project", p.id)?.archived || cur.state !== "waiting" || cur.run?.thread !== r.thread) return
    const liveRun = applyStamp(effectiveHeard(cur, cur.run), { ended: undefined })
    save("task", { ...cur, state: "running", run: liveRun } as T)
    await handleToolAsk(
      p,
      nq,
      { who: "task", questId: nq.id, taskId: cur.id },
      liveRun,
      { pendingRequestCount: e.pendingRequestCount, pendingQuestionRequestIds: e.pendingQuestionRequestIds, pendingRequests: e.pendingRequests, approval: e.approval },
    )
  }

  /** Handles `t3.Asking` during Leader shorter(): keeps both the shorter findings and the question without counting a try. */
  async function handleShorterAsking(p: Project, q: Q, r: KeptRun, shorter: ShorterPending, e: t3.Asking) {
    d.clearLook(r.thread)
    const nq = d.fresh(q)
    if (!nq || nq.project !== p.id || q.project !== p.id || get("project", p.id)?.archived || nq.state !== "planning" || nq.leader?.thread !== r.thread) return
    const saved = save("quest", { ...nq, retryShorter: shorter } as Q) as Q
    await handleToolAsk(
      p,
      saved,
      { who: "leader", questId: saved.id },
      saved.leader!,
      { pendingRequestCount: e.pendingRequestCount, pendingQuestionRequestIds: e.pendingQuestionRequestIds, pendingRequests: e.pendingRequests, approval: e.approval },
    )
  }

  /** Rarely checks an open question when its server is awake: closes if it went on, restarts without counting a try if gone. */
  async function watchOpenQuestion(p: Project, q: Q, question: EngineQuestion, r: KeptRun) {
    ensureQuestionMessage(q, question)
    if (q.state === "paused") return
    const now = Date.now()
    const last = watchedQuestions.get(question.id) ?? question.at
    if (now - last < askTiming.watchMs) return
    const s = d.serverOf(r)
    if (!s || s.rented?.state === "leaving") {
      const curQ = d.fresh(q)
      if (!curQ || curQ.project !== p.id || !currentQuestion(q, question) || get("project", p.id)?.archived) return
      const curQuestion = openQuestionForThread(curQ, r.thread)
      if (!curQuestion || curQuestion.id !== question.id) return
      watchedQuestions.delete(curQuestion.id)
      closeQuestions(curQ, `The server ${r.server} is gone; trying again.`, x => x.id === curQuestion.id)
      const afterClose = d.fresh(curQ)
      if (afterClose) restartAgentForQuestion(afterClose, curQuestion)
      return
    }
    if (!s.on || !s.load?.online || (s.rented && s.rented.state !== "awake")) return
    watchedQuestions.set(question.id, now)
    let l: t3.Look
    try { l = await t3.look(r) } catch { return }
    const curQ = d.fresh(q)
    if (!curQ || curQ.project !== p.id || !currentQuestion(q, question) || get("project", p.id)?.archived) return
    const curQuestion = openQuestionForThread(curQ, r.thread)
    if (!curQuestion || curQuestion.id !== question.id) return
    if (l.state === "unknown") return
    if (l.gone === "agent" || l.gone === "server") {
      watchedQuestions.delete(curQuestion.id)
      const why = l.gone === "server" ? `The server ${r.server} is gone; trying again.` : "The agent is gone; trying again."
      closeQuestions(curQ, why, x => x.id === curQuestion.id)
      const afterClose = d.fresh(curQ)
      if (afterClose) restartAgentForQuestion(afterClose, curQuestion)
      return
    }
    const wentOn = curQuestion.kind === "asked" && curQuestion.atTextHash
      ? (l.state === "busy" || (l.state === "done" && (
          (curQuestion.atRunCount !== undefined && l.runCount !== undefined && l.runCount > curQuestion.atRunCount)
          || d.hash(l.text) !== curQuestion.atTextHash
        )))
      : (l.state === "busy" || l.state === "done")
    if (wentOn) {
      d.clearLook(r.thread)
      closeQuestions(curQ, "The agent went on", x => x.id === curQuestion.id)
    }
  }

  function answerMedia(q: Q, question: EngineQuestion) {
    if (question.by !== "owner" || secretQuestion(question)) return []
    const id = ownerAnswerSourceId(q.id, question.id)
    const source = id && get("message", id)
    return source && source.project === q.project ? source.media ?? [] : []
  }

  function sameSlot(target: AttendTarget, q: Q, question: EngineQuestion, run: Run) {
    const slot = readSlot(target)
    const item = slot && uniqueQuestion(slot.q, question.id)
    return !!slot && !!item && slot.q.project === q.project && slot.q.state !== "paused"
      && slot.run.thread === run.thread && slot.run.server === run.server && slot.run.started === run.started
      && item.server === run.server && item.thread === run.thread && item.who === target.who
      && item.task === slot.task?.n && requestKey(slot.q, item) === requestKey(q, question)
  }

  /** A repair and an owner answer both carry the step's outstanding instructions. */
  function workContext(target: AttendTarget, slot: { q: Q; task?: T; run: Run }) {
    const { q, task, run } = slot
    const wantsWords = target.who === "leader" || target.who === "task" || (target.who === "judge" && canResumeReview(run))
    const previous = effectiveHeard(task, run)
    const words = wantsWords ? unheard(q, previous) : []
    const added = words.length ? words : undefined
    const clearRetry = target.who === "task" && !!task?.retryRun
    const clearShorter = target.who === "leader" && !!q.retryShorter
    const heard = added || clearRetry ? wordsTotal(q) : undefined
    const project = get("project", q.project)
    function extra(media: string) {
      if (clearRetry && task) {
        const branch = run.branch ?? d.branchOf(q)
        const merge = task.retryMerge
        return merge
          ? merge.need
            ? prompts.tookMain(merge.questBranch, merge.need, branch, added, media)
            : prompts.redoMerge(merge.questBranch, merge.files, branch, added, media)
          : task.together && !task.tries && project
            ? prompts.mend(project, q, task, { questBranch: d.branchOf(q), branch, byAngel: !task.tested, added, files: media })
            : prompts.redo(task.why ?? "The check did not pass.", branch, added, media, !!task.retryProof)
      }
      const shorter = clearShorter && q.retryShorter ? prompts.shorter(q.retryShorter.tooLong, q.retryShorter.badProof) : ""
      const steer = added ? prompts.steer(added.join("\n"), media) : media
      return [shorter, steer].filter(Boolean).join("\n\n") || undefined
    }
    return { extra, added, previous, clearRetry, clearShorter, heard }
  }

  /** Sends a stored answer (plus all unheard words for Leader/builder) from inside the agent's own step. */
  async function deliverAnswer(questId: string, questionId: string, target: AttendTarget) {
    const slot = readSlot(target)
    if (!slot || slot.q.state === "paused" || slot.q.state === "delivered" || slot.q.state === "stopped") return
    const { q, run } = slot
    const question = (q.questions as EngineQuestion[] | undefined)?.find(x => x.id === questionId)
    if (!question || question.state !== "answered" || question.sent || !sameSlot(target, q, question, run)) return

    const isGodRepeat = !!question.repeat && !question.correction && question.by === "god"
    const sentRevision = question.answerRevision ?? 0
    const ready = () => sameSlot(target, q, question, run) && readSlot(target)?.run.model === run.model && guardDelivery({
      questId, questionId, expectedProject: q.project, expectedRevision: sentRevision,
      expectedThread: run.thread, expectedStarted: run.started, isLiveSlot: () => readSlot(target),
    })

    if (isGodRepeat) {
      if (!revalidateUnsentRepeat(q.id, question.id)) {
        answerLost.delete(question.id)
        answerRetryAt.delete(question.id)
        return
      }
      const fresh = repeatEvidence(q.id, question.id)
      if (!fresh || !sameEvidence(question.repeat!, fresh) || question.answer !== fresh.answer) {
        answerLost.delete(question.id)
        answerRetryAt.delete(question.id)
        revalidateUnsentRepeat(q.id, question.id)
        return
      }
    } else {
      const checked = allowedAnswer(question, question.answer ?? "")
      if (question.by !== "owner" || !checked.ok || !validOwnerAnswer(q.id, question.id)) {
        answerLost.delete(question.id)
        answerRetryAt.delete(question.id)
        reopenInvalidAnswer(q.id, question.id)
        return
      }
    }

    if (!secretQuestion(question) && (question.kind === "unread" || question.kind === "approval")) {
      answerLost.delete(question.id)
      answerRetryAt.delete(question.id)
      markQuestionSent(q.id, question.id)
      const curQ = d.fresh(q)
      if (curQ) restartAgentForQuestion(curQ, question)
      void d.halt(run)
      return
    }

    const retryAt = answerRetryAt.get(question.id)
    if (retryAt && Date.now() < retryAt) return

    const restartNow = (alsoHalt: boolean) => {
      answerLost.delete(question.id)
      answerRetryAt.delete(question.id)
      const curQ = d.fresh(q)
      const curQuestion = (curQ?.questions as EngineQuestion[] | undefined)?.find(x => x.id === question.id)
      if (!curQ || !curQuestion || curQuestion.sent || !ready()) return
      markQuestionSent(curQ.id, curQuestion.id)
      const afterMark = d.fresh(curQ)
      if (afterMark) restartAgentForQuestion(afterMark, curQuestion)
      if (alsoHalt) void d.halt(run)
    }

    const deferOrRestart = (why: string) => {
      const first = answerLost.get(question.id) ?? Date.now()
      answerLost.set(question.id, first)
      if (Date.now() - first <= askTiming.lostMs) {
        answerRetryAt.set(question.id, Date.now() + askTiming.retryMs)
        return
      }
      console.warn(`Quest ${q.n}: answer could not reach agent after outage, starting a new one:`, why)
      restartNow(true)
    }

    const s = d.serverOf(run)
    if (!s || s.rented?.state === "leaving") {
      restartNow(false)
      void d.settle(run)
      return
    }
    if (s.rented && (s.rented.state === "asleep" || s.rented.state === "making")) {
      answerLost.delete(question.id)
      answerRetryAt.delete(question.id)
      return
    }
    if (!s.on || (s.load && !s.load.online)) {
      return deferOrRestart(`The server ${s.id} did not answer for three minutes.`)
    }

    // After a restart, check whether the answer already arrived before the crash so it is never sent twice.
    if (question.atRunCount !== undefined) {
      const probe = await t3.look(run).catch(() => undefined)
      if (!ready()) return
      if (!probe || probe.state === "unknown") {
        return deferOrRestart(probe?.why ?? `The server ${s.id} did not answer for three minutes.`)
      }
      if (probe.gone === "agent" || probe.gone === "server") {
        restartNow(false)
        return
      }
      if (probe.state === "busy" || (probe.state === "done" && !question.atTextHash) || (probe.runCount !== undefined && probe.runCount > question.atRunCount)) {
        answerLost.delete(question.id)
        answerRetryAt.delete(question.id)
        const curSlot = readSlot(target)
        if (curSlot && curSlot.run.thread === run.thread) {
          stampSlot(
            target,
            run.thread,
            {
              started: Date.now(),
              ended: undefined,
              seen: question.atTextHash,
              seenCount: question.atRunCount,
              ...(question.sentHeard !== undefined && { heard: question.sentHeard }),
              toolAsking: undefined,
            },
            {
              clearRetry: !!curSlot.task?.retryRun,
              clearShorter: target.who === "leader" && !!curSlot.q.retryShorter,
            },
          )
        }
        // The thread moved, but it may have received the automatic answer while
        // the owner replaced it. Recover the same follow-up as a live receipt.
        if (question.repeat && question.by === "owner" && question.repeatDispatchRevision === sentRevision - 1) {
          const outcome = finishOrQueueCorrectionAfterSend(q.id, question.id, question.repeatDispatchRevision, true)
          if (outcome === "queued-correction") wakeForQuestion(q.id, question.id)
        } else markQuestionSent(q.id, question.id)
        d.clearLook(run.thread)
        return
      }
    }

    let heardTo: number | undefined
    let clearRetry = false
    let clearShorter = false
    let dispatchedRunCount: number | undefined
    const release = reserveAnswer(s, run.thread)
    if (!release) return
    try {
      await d.tellRun(
        run,
        async () => {
          const curSlot = readSlot(target)
          if (!curSlot || curSlot.run.thread !== run.thread || curSlot.run.started !== run.started || curSlot.run.model !== run.model) return ""
          const curQ = curSlot.q
          const curQuestion = (curQ.questions as EngineQuestion[] | undefined)?.find(x => x.id === question.id)
          if (!curQuestion || curQuestion.state !== "answered" || curQuestion.sent) return ""
          if ((curQuestion.answerRevision ?? 0) !== sentRevision) return ""
          if (isGodRepeat) {
            if (!revalidateUnsentRepeat(curQ.id, curQuestion.id)) return ""
          } else {
            const curChecked = allowedAnswer(curQuestion, curQuestion.answer ?? "")
            if (curQuestion.by !== "owner" || !curChecked.ok || !validOwnerAnswer(curQ.id, curQuestion.id)) return ""
          }
          const sendQuestion = isGodRepeat
            ? curQuestion
            : (() => {
              const c = allowedAnswer(curQuestion, curQuestion.answer ?? "")
              return c.ok && c.text !== curQuestion.answer ? { ...curQuestion, answer: c.text } : curQuestion
            })()
          if (!ready()) return ""
          const work = workContext(target, curSlot)
          const ids = [...new Set([...answerMedia(curQ, sendQuestion), ...(work.added ? addedMedia(curQ, work.previous) ?? [] : [])])]
          clearRetry = work.clearRetry
          clearShorter = work.clearShorter
          heardTo = work.heard
          if (heardTo !== undefined) setQuestionSentHeard(curQ.id, curQuestion.id, heardTo)
          return d.voiceTurn(curSlot.run, curQ.project, ids, media => formatDeliveryText(sendQuestion, work.extra(media)), voiceRoute(target, curSlot.task))
        },
        stamp => {
          answerLost.delete(question.id)
          answerRetryAt.delete(question.id)
          dispatchedRunCount = stamp.seenCount
          if (!sameSlot(target, q, question, run)) return
          const outcome = finishOrQueueCorrectionAfterSend(q.id, question.id, sentRevision, isGodRepeat, dispatchedRunCount)
          if (outcome === "sent" || outcome === "queued-correction") {
            stampSlot(
              target,
              run.thread,
              {
                started: stamp.started,
                ended: undefined,
                seen: stamp.seen,
                seenCount: stamp.seenCount,
                repairTurns: stamp.repairTurns,
                went: stamp.went,
                ...(heardTo !== undefined && { heard: heardTo }),
                toolAsking: undefined,
              },
              { clearRetry, clearShorter },
            )
          }
          if (outcome === "queued-correction") {
            if (target.who === "leader" || target.who === "judge") d.wakeQuest(q.id)
            else if (target.who === "task" || target.who === "check") d.wakeTask(q.id, target.taskId)
          }
        },
        {
          source: target.who === "task" ? { ...target, kind: "answer", question: question.id, revision: sentRevision } : undefined,
          answers: true,
          guard: () => {
            if (!ready()) return false
            if (!question.repeat) return true
            const cur = get("quest", q.id)!
            const item = uniqueQuestion(cur, question.id) as EngineQuestion
            if (item.repeatDispatchRevision === sentRevision) return true
            const questions = cur.questions!.map(x => x === item ? { ...x, repeatDispatchRevision: sentRevision } : x)
            save("quest", { ...cur, questions })
            return ready()
          },
        },
      )
    } catch (e) {
      if (e instanceof TranscriptUnavailable || e instanceof t3.SoundDeliveryUnknown) return d.deliveryFailed?.(q, e, heardTo)
      if (e instanceof t3.SendCancelled) {
        if (isGodRepeat) revalidateUnsentRepeat(q.id, question.id)
        return
      }
      if (get("project", q.project)?.archived) return
      const err = d.message(e)
      const gone = e instanceof t3.AgentFailure && e.gone === "agent"
      const serverRemoved = !d.serverOf(run) || (e instanceof t3.AgentFailure && e.gone === "server")
      const toolRefused = e instanceof t3.AgentFailure && (e.refusal === "approval" || e.refusal === "questions")
      if (!gone && !serverRemoved && !toolRefused) return deferOrRestart(err)
      console.warn(`Quest ${q.n}: answer could not reach agent, starting a new one:`, err)
      restartNow(!gone)
    } finally { release() }
  }

  /** Delivers a verified owner correction follow-up to the agent writer without answering an unrelated pending tool request. */
  async function deliverCorrection(questId: string, questionId: string, target: AttendTarget) {
    const slot = readSlot(target)
    if (!slot || slot.q.state === "paused" || slot.q.state === "delivered" || slot.q.state === "stopped") return
    const { q, run } = slot
    const question = (q.questions as EngineQuestion[] | undefined)?.find(x => x.id === questionId)
    if (!question?.repeat || !question.correction || question.correction.sent || question.thread !== run.thread) return
    if (question.by !== "owner" || !validCorrectionAuthority(q.id, question)) return

    const rev = question.correction.revision
    const ready = () => sameSlot(target, q, question, run) && readSlot(target)?.run.model === run.model && guardDelivery({
      questId, questionId, expectedProject: q.project, expectedRevision: rev,
      expectedThread: run.thread, expectedStarted: run.started, isLiveSlot: () => readSlot(target), isCorrection: true,
    })
    if (!ready()) return
    const s = d.serverOf(run)
    if (!s || s.rented?.state === "leaving") {
      markCorrectionSent(q.id, question.id, rev)
      const curQ = d.fresh(q)
      if (curQ) restartAgentForQuestion(curQ, question)
      void d.settle(run)
      return
    }
    if (!s.on || (s.load && !s.load.online) || (s.rented && s.rented.state !== "awake")) return

    // Crash recovery: if a correction was dispatched before a crash, never double-send.
    if (question.correction.atRunCount !== undefined) {
      const probe = await t3.look(run).catch(() => undefined)
      if (!ready() || !probe || probe.state === "unknown") return
      if (probe.gone) {
        markCorrectionSent(q.id, question.id, rev)
        const curQ = d.fresh(q)
        if (curQ) restartAgentForQuestion(curQ, question)
        return
      }
      if (probe.runCount !== undefined && probe.runCount > question.correction.atRunCount) {
        markCorrectionSent(q.id, question.id, rev)
        d.clearLook(run.thread)
        return
      }
    }

    let dispatchedRunCount: number | undefined
    const release = reserveAnswer(s, run.thread)
    if (!release) return
    try {
      await d.tellRun(
        run,
        () => {
          const curSlot = readSlot(target)
          if (!curSlot || curSlot.run.thread !== run.thread || curSlot.run.started !== run.started || curSlot.run.model !== run.model) return ""
          const curQ = curSlot.q
          const curQuestion = (curQ.questions as EngineQuestion[] | undefined)?.find(x => x.id === question.id)
          if (!curQuestion?.correction || curQuestion.correction.sent || curQuestion.correction.revision !== rev) return ""
          if (!validCorrectionAuthority(curQ.id, curQuestion)) return ""
          return d.voiceTurn(curSlot.run, curQ.project, answerMedia(curQ, curQuestion), files =>
            [formatCorrectionForAgent(curQuestion), files].filter(Boolean).join("\n\n"), voiceRoute(target, curSlot.task))
        },
        stamp => {
          if (!ready()) return
          if (dispatchedRunCount !== undefined) stampCorrectionRunCount(q.id, question.id, rev, dispatchedRunCount)
          markCorrectionSent(q.id, question.id, rev)
          stampSlot(target, run.thread, {
            went: stamp.went,
            started: stamp.started,
            ended: undefined,
            seen: stamp.seen,
            seenCount: stamp.seenCount,
            repairTurns: stamp.repairTurns,
          })
        },
        {
          source: target.who === "task" ? { ...target, kind: "correction", question: question.id, revision: rev } : undefined,
          guardAsk: target.who,
          guard: curCount => {
            const ok = ready()
            if (ok && curCount !== undefined) {
              dispatchedRunCount = curCount
              const cur = get("quest", q.id)?.questions?.find(x => x.id === question.id)
              if (cur?.correction?.atRunCount === undefined) {
                stampCorrectionRunCount(q.id, question.id, rev, curCount)
              }
            }
            return ok
          },
        },
      )
    } catch (e) {
      if (e instanceof t3.SendCancelled || !ready()) return
      if (e instanceof TranscriptUnavailable || e instanceof t3.SoundDeliveryUnknown) return d.deliveryFailed?.(q, e)
      if (e instanceof t3.Asking) { d.clearLook(run.thread); return }
      const err = d.message(e)
      if (/\bthread\b[^\r\n]*no longer available/i.test(err) || !d.serverOf(run)) {
        markCorrectionSent(q.id, question.id, rev)
        const curQ = d.fresh(q)
        if (curQ) restartAgentForQuestion(curQ, question)
      }
    } finally { release() }
  }

  /** Sends unheard quest words to Leader or builder from inside its step, checking the fresh pre-send look first. */
  async function sendUnheard(q: Q, target: AttendTarget, r: KeptRun) {
    const s = d.serverOf(r)
    if (!s || !s.on || !s.load?.online || (s.rented && s.rented.state !== "awake")) return
    let heardTo: number | undefined
    try {
      await d.tellRun(
        r,
        async () => {
          const curSlot = readSlot(target)
          if (!curSlot || curSlot.run.thread !== r.thread || curSlot.run.started !== r.started || curSlot.run.model !== r.model || curSlot.q.state === "paused" || curSlot.run.toolAsking) return ""
          if (openQuestionForThread(curSlot.q, r.thread) || unsentAnswerForThread(curSlot.q, r.thread)) return ""
          const eff = effectiveHeard(curSlot.task, curSlot.run)
          const words = unheard(curSlot.q, eff)
          if (!words.length) return ""
          heardTo = wordsTotal(curSlot.q)
          return d.voiceTurn(curSlot.run, curSlot.q.project, addedMedia(curSlot.q, eff), files => prompts.steer(words.join("\n"), files), voiceRoute(target, curSlot.task))
        },
        stamp => {
          if (heardTo === undefined) return
          stampSlot(target, r.thread, {
            started: stamp.started,
            ended: undefined,
            seen: stamp.seen,
            seenCount: stamp.seenCount,
            repairTurns: stamp.repairTurns,
            went: stamp.went,
            heard: heardTo,
          })
        },
        { source: target.who === "task" ? { ...target, kind: "words" } : undefined,
          guardAsk: target.who, guard: () => {
          const slot = readSlot(target)
          return !!slot && slot.run.thread === r.thread && slot.run.started === r.started && slot.run.model === r.model
            && slot.q.state !== "paused" && !slot.run.toolAsking
            && !openQuestionForThread(slot.q, r.thread) && !unsentAnswerForThread(slot.q, r.thread)
        } },
      )
    } catch (e) {
      if (e instanceof t3.SendCancelled) return
      if (e instanceof t3.Asking) { d.clearLook(r.thread); return }
      if (e instanceof TranscriptUnavailable || e instanceof t3.SoundDeliveryUnknown) return d.deliveryFailed?.(q, e, heardTo)
      console.error(`Quest ${q.n}: a thread did not get the message:`, d.message(e))
    }
  }

  /**
   * Single entry point called first by planning, taskStep (builder and helper), shortCheck and judging:
   * 1. Open question of this agent -> watch it, stop.
   * 2. Unsent answer -> deliver it with all unheard words behind it, stop.
   * 3. Agent waits on its tool -> handleToolAsk, stop.
   * 4. Finished turn holding a JSON ask and no finished answer -> record question, stop.
   * 5. Unheard words (Leader, builder and Angel) -> send them (checking fresh look before send), stop.
   * 6. Otherwise give the look back to the step.
   */
  async function attend(p: Project, target: AttendTarget): Promise<AttendResult<Q, T>> {
    const slot = readSlot(target)
    if (!slot || slot.q.project !== p.id) return { handled: true }
    const r = slot.run

    // 1. Open question of this agent.
    const openQ = openQuestionForThread(slot.q, r.thread) as EngineQuestion | undefined
    if (openQ) {
      if (slot.q.state !== "paused" && !sameSlot(target, slot.q, openQ, r)) return { handled: true }
      await watchOpenQuestion(p, slot.q, openQ, r)
      return { handled: true }
    }

    // 2. Answer not yet sent.
    const unsentQ = unsentAnswerForThread(slot.q, r.thread) as EngineQuestion | undefined
    if (unsentQ) {
      if (slot.q.state !== "paused") await deliverAnswer(slot.q.id, unsentQ.id, target)
      return { handled: true }
    }

    // 2b. Owner correction follow-up after a repeat was already sent.
    const unsentCorr = unsentCorrectionForThread(slot.q, r.thread)
    if (unsentCorr) {
      if (slot.q.state !== "paused") await deliverCorrection(slot.q.id, unsentCorr.id, target)
      return { handled: true }
    }

    const repair = slot.q.questions?.find(x => x.thread === r.thread && systemPending(x))
    if (repair) {
      await deliverRepair(d, target, slot, repair, () => readSlot(target),
        async cur => {
          const work = workContext(target, cur)
          // The repair policy requires all words to be heard. Check legacy task
          // stamps too, so an automated instruction never consumes owner media.
          if (work.added) throw new t3.SendCancelled()
          return { extra: work.extra(""), heard: work.heard, clearRetry: work.clearRetry, clearShorter: work.clearShorter }
        },
        (patch, work) => { stampSlot(target, r.thread, patch, work) })
      return { handled: true }
    }

    const l = await d.patient(r, target)
    const after = readSlot(target)
    if (!after || after.q.project !== p.id || after.run.server !== r.server || after.run.thread !== r.thread || after.run.started !== r.started) return { handled: true }
    if (after.q.questions?.some(x => x.thread === r.thread && systemPending(x))) return { handled: true }
    if (l.state === "busy" && l.link && l.link !== after.run.link) {
      stampSlot(target, r.thread, { link: l.link })
    }

    // 3. Agent waits on its tool.
    if (l.state === "asks") {
      await handleToolAsk(p, after.q, target, after.run, l)
      return { handled: true }
    }

    // 4. Finished turn holding a JSON ask and no finished answer.
    if (l.state === "done" && !limitHit(l)) {
      const parsed = t3.answer<Record<string, unknown>>(l.text)
      if (hasUnreadAsk(target.who, parsed)) {
        const asked = parseAsk(parsed)
        if (asked) {
          recordAskedQuestion(after.q, {
            target,
            who: target.who,
            task: after.task?.n,
            run: after.run,
            asked,
            raw: parsed,
            l,
          })
          return { handled: true }
        }
      }
      if (after.run.toolAsking) {
        stampSlot(target, r.thread, { toolAsking: undefined })
      }
    }

    // 5. Unheard words (including additions behind a pending question). Never take a finished answer while words are unheard.
    if ((target.who === "leader" || target.who === "task" || (target.who === "judge" && canResumeReview(r))) && !limitHit(l) && l.state !== "failed" && !l.lost) {
      const curSlot = readSlot(target)
      if (!curSlot || curSlot.run.thread !== r.thread || curSlot.run.started !== r.started) return { handled: true }
      const pendingWords = unheard(curSlot.q, effectiveHeard(curSlot.task, curSlot.run))
      if (pendingWords.length > 0) {
        const heldForOwner = curSlot.q.help?.pending?.do === "owner" && curSlot.q.help.case?.thread === r.thread
        if (curSlot.q.state === "paused" || curSlot.run.toolAsking || heldForOwner) return { handled: true }
        // A queued T3 turn can be stranded behind a provider failure. Let
        // the task process quota and progress evidence while the words wait.
        if (target.who === "task" && l.state === "busy" && t3.rentalTask(r))
          return { handled: false, q: curSlot.q, task: curSlot.task, run: curSlot.run, look: l }
        await sendUnheard(curSlot.q, target, curSlot.run)
        return { handled: true }
      }
    }

    // 6. Otherwise give the look back to the step (including busy so HOUR checks can run).
    const finalSlot = readSlot(target)
    if (!finalSlot || finalSlot.run.thread !== r.thread || finalSlot.run.started !== r.started) return { handled: true }
    return { handled: false, q: finalSlot.q, task: finalSlot.task, run: finalSlot.run, look: l }
  }

  /** Wakes the owning step immediately when an answer is stored so it is delivered by the single writer. */
  function wakeForQuestion(questId: string, questionId: string) {
    const q = get("quest", questId) as Q | undefined
    if (!q || q.state === "paused" || q.state === "delivered" || q.state === "stopped") return
    if (get("project", q.project)?.archived) return
    const question = (q.questions as EngineQuestion[] | undefined)?.find(x => x.id === questionId)
    const needsSend = !!question && question.state === "answered" && !question.sent
    const needsCorr = !!question && !!question.correction && !question.correction.sent && question.by === "owner"
    if (!question || (!needsSend && !needsCorr && !systemPending(question))) return
    if (question.who === "leader" || question.who === "judge") {
      d.wakeQuest(q.id)
      return
    }
    const t = d.tasksOf(q).find(x => x.n === question.task)
    if (t) d.wakeTask(q.id, t.id)
    else if (needsSend) markQuestionSent(q.id, question.id)
  }

  setAnswerHandler(wakeForQuestion)

  function hasLiveRunForQuestion(q: Q, question: EngineQuestion): boolean {
    if (question.who === "leader") return q.state === "planning" && !!q.leader && !q.leader.ended && q.leader.thread === question.thread
    if (question.who === "judge") return q.state === "judging" && !!q.judge && !q.judge.ended && q.judge.thread === question.thread
    if (q.state !== "working" && q.state !== "paused") return false
    const t = d.tasksOf(q).find(x => x.n === question.task)
    if (!t || t.state !== "running") return false
    if (question.who === "task") return !!t.run && !t.run.ended && t.run.thread === question.thread
    return !!t.check && !t.check.ended && t.check.thread === question.thread
  }

  /** Called on each engine tick for an active quest: ensures chat messages exist and clears orphaned unsent answers. */
  function tickQuest(q: Q) {
    const live = d.fresh(q)
    if (!live || live.project !== q.project) return
    q = live
    ensureOpenMessages(q)
    recoverRepeatMessages(q)
    if (q.state === "paused") return
    for (const x of q.questions ?? []) {
      if (!systemPending(x)) continue
      if (hasLiveRunForQuestion(q, x)) wakeForQuestion(q.id, x.id)
      else cancelRepair(q, x, true)
    }
    for (const uq of unsentAnswers(q) as EngineQuestion[]) {
      if (!hasLiveRunForQuestion(q, uq)) {
        answerLost.delete(uq.id)
        answerRetryAt.delete(uq.id)
        markQuestionSent(q.id, uq.id)
      }
    }
    for (const cq of unsentCorrections(q)) {
      if (!hasLiveRunForQuestion(q, cq as EngineQuestion) && cq.correction) {
        markCorrectionSent(q.id, cq.id, cq.correction.revision)
      }
    }
  }

  return {
    attend,
    keepSlot,
    keepSendBack,
    handleToolAsk,
    handleSendBackAsking,
    handleShorterAsking,
    tickQuest,
  }
}
