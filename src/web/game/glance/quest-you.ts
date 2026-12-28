// --- Quest owner actions (You), progress, and stats projections ---
import type { ModelNames } from "../../../model-words.ts"
import { noticeOf, releaseMove } from "../../../notice.ts"
import { isRecoveryReviewWait, recoveryTaskNumber } from "../../../recovery-hold.ts"
import { canRejectPlan } from "../../../reject-quest.ts"
import { can } from "../../../rights.ts"
import { inferStuckCause, modelChoiceName, needsYou, openWait, shownQuestions, whoLabel } from "../../../status.ts"
import type { ActionWhat } from "../../../status.ts"
import type { Project, Quest, QuestState, Task } from "../../../types.ts"
import { questHref } from "../../places.ts"
import type { Doing, Move, Stat } from "../types.ts"
import type { QuestAnalysis } from "./analyze-runs.ts"
import { CASE_STATES, STUCK_WHY } from "./quest-text.ts"
import { MAX_LINE, MAX_TIP, ROUNDS_MAX } from "./shared.ts"
import { fitCompleteSentence, fitLabel, fmtMin, plural, questionLine, shortModel } from "./text.ts"

export function modelFromMove(id: string): string | undefined {
  return id.startsWith("model:") ? id.slice("model:".length) : undefined
}

type YouOptions = { questByN?: Map<number, Quest>; tasks?: readonly Task[]; live?: boolean; archived?: boolean; guest?: boolean; modelNames?: ModelNames }

export function buildYou(q: Quest, opts: YouOptions): { text: string; moves: Move[] } | undefined {
  const you = allYou(q, opts)
  return you && { ...you, moves: you.moves.filter(m => m.target || can(q, (modelFromMove(m.id) !== undefined ? "model" : m.id) as ActionWhat)) }
}

function allYou(
  q: Quest,
  opts: YouOptions,
): { text: string; moves: Move[] } | undefined {
  if (opts.guest || opts.archived || !needsYou(q)) return undefined

  if (q.wants && q.state !== "delivered" && q.state !== "stopped") {
    const free = q.wants.models.filter(m => m.until === undefined)
    const moves: Move[] = free.slice(0, 3).map((m, i) => {
      const label = modelChoiceName(m.model, opts.modelNames)
      return {
        id: `model:${m.model}`,
        say: label,
        tip: `Continue this quest with ${label}.`,
        ...(i === 0 && { main: true }),
      }
    })
    moves.push({ id: "pause", say: "Pause", tip: "Pause this quest until a model resets." })
    return {
      text: free.length
        ? "The current model hit its limit. Pick another to continue."
        : "Every allowed model hit its limit. Wait or pause.",
      moves,
    }
  }

  if (q.state === "asking") {
    const decline = canRejectPlan(q)
      ? { id: "stop", say: "Reject quest", tip: "Stop this quest and keep its history.", asksFirst: true }
      : { id: "stop", say: "Stop", tip: "Cancel this quest without building it.", asksFirst: true }
    if (q.small) {
      return {
        text: "This small change is ready. Start building.",
        moves: [
          { id: "go", say: "Start", tip: "Approve and begin building.", main: true },
          { id: "change", say: "Change", tip: "Ask to revise this change." },
          decline,
        ],
      }
    }
    return {
      text: "The plan is ready. Read it and start building.",
      moves: [
        { id: "go", say: "Start", tip: "Approve the plan and begin building.", main: true },
        { id: "change", say: "Change", tip: "Ask the Leader to revise the plan." },
        decline,
      ],
    }
  }

  if (q.state === "push?") {
    return {
      text: noticeOf(q).line,
      moves: [
        releaseMove(!!opts.live),
        { id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true },
      ],
    }
  }

  if (q.state === "stuck") {
    if (!q.may && q.help?.state === "asked" && q.help.question?.trim()) {
      return {
        text: questionLine(q.help.question) || "The God has a question for you.",
        moves: [{ id: "open", say: "Answer", tip: "Open the quest to answer this question.", main: true }],
      }
    }
    return {
      text: `${STUCK_WHY[inferStuckCause(q)]} Try again or stop.`,
      moves: [
        { id: "again", say: "Try again", tip: "Restart from where it stopped with fresh tries.", main: true },
        { id: "stop", say: "Stop", tip: "Close this quest without trying again.", asksFirst: true },
      ],
    }
  }

  const openQs = shownQuestions(q)
  if (openQs.length > 0) {
    const q0 = openQs[0]!
    if (q0.kind === "unread" || q0.kind === "approval") {
      const text = q0.kind === "approval"
        ? fitCompleteSentence(`${whoLabel(q0.who, q0.task)} waits for a permission. Try again.`, MAX_LINE, false)
        : fitCompleteSentence(`${whoLabel(q0.who, q0.task)} waits for an unread answer. Try again.`, MAX_LINE, false)
      return {
        text,
        moves: [{ id: "open", say: "Try again", tip: "Open the quest to try the agent again.", main: true }],
      }
    }
    const text = openQs.length > 1
      ? `${openQs.length} questions wait for your answer.`
      : fitCompleteSentence(q0.parts[0]?.text ?? "", MAX_LINE, true)
        || fitCompleteSentence(`${whoLabel(q0.who, q0.task)} asks you something.`, MAX_LINE, false)
    if (q0.secret) {
      const choices = q0.parts.flatMap(p => p.choices).filter(Boolean).slice(0, 2)
      return {
        text,
        moves: choices.length
          ? choices.map((c, i) => ({
              id: "open",
              say: fitLabel(c, 40) || "Answer",
              tip: "Open the quest to answer this question.",
              ...(i === 0 && { main: true }),
            }))
          : [{ id: "open", say: "Answer", tip: "Open the quest to answer this question.", main: true }],
      }
    }
    return {
      text,
      moves: [{ id: "open", say: "Answer", tip: "Open the quest to answer this question.", main: true }],
    }
  }

  if (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked") {
    const text = q.help.question ? questionLine(q.help.question) : "The God has a question for you."
    return {
      text,
      moves: [
        { id: "open", say: "Answer", tip: "Open the quest to answer this question.", main: true },
        { id: "stop", say: "Stop", tip: "Stop this quest.", asksFirst: true },
      ],
    }
  }
  if (q.state === "working" && !q.may) {
    const ow = openWait(q)
    const qTasks = opts.tasks ?? []
    const hasRecoveryHold = qTasks.length > 0 ? qTasks.some(t => !!t.recoveryHold) : isRecoveryReviewWait(q.why)
    if (ow.open && ow.cause === "owner" && hasRecoveryHold) {
      const held = qTasks.filter(t => !!t.recoveryHold)
      const taskN = recoveryTaskNumber(q.why) ?? (held.length === 1 ? held[0]!.n : undefined)
      const text = taskN
        ? `Task ${taskN} hit its automatic recovery limit. Review records before retrying.`
        : "Automatic recovery stopped. Review the recovery records before retrying."
      return {
        text,
        moves: [
          {
            id: "again",
            say: taskN ? `Review & retry task ${taskN}` : "Review & retry",
            tip: "Review the saved work and retry this held task.",
            main: true,
          },
          { id: "stop", say: "Stop", tip: "Stop this quest.", asksFirst: true },
        ],
      }
    }
  }
  if ((q.state === "planning" || q.state === "working") && !q.anyway && q.behind?.length) {
    const stopped = [...new Set(q.behindStopped)].filter(n => {
      const blocker = opts.questByN?.get(n)
      return q.behind!.includes(n) && (!blocker || blocker.state === "stopped")
    })
    if (!stopped.length) return undefined
    const open: Move[] = []
    for (const n of stopped) {
      const blocker = opts.questByN?.get(n)
      if (!blocker) continue
      open.push({
        id: `open:${blocker.id}`,
        say: `Open quest ${n}`,
        tip: `Open quest ${n} to restart it.`,
        main: true,
        target: { kind: "quest", href: questHref({ at: "w", id: q.project }, blocker.id) },
      })
    }
    const text = stopped.length === 1
      ? `Quest ${stopped[0]} was stopped. Restart it or open Details to skip the wait.`
      : `Quests ${stopped.join(", ")} were stopped. Restart them or open Details to skip the wait.`
    return {
      text,
      moves: [
        ...open,
        { id: "stop", say: "Stop", tip: "Close this quest without starting it.", asksFirst: true },
      ],
    }
  }

  return undefined
}

export function buildProgress(q: Quest, qTasks: readonly Task[]): number {
  const scoreTasks = () => {
    if (!qTasks.length) return 0
    let s = 0
    for (let i = 0; i < qTasks.length; i++) {
      const t = qTasks[i]!
      if (t.state === "done") s += 1
      else if (t.state === "running") s += t.check && t.check.ended == null ? 0.75 : 0.35
    }
    return s / qTasks.length
  }

  const eff: QuestState = q.state === "paused" ? (q.before ?? "working") : q.state
  let p: number
  switch (eff) {
    case "posted": p = 0.02; break
    case "planning": p = 0.06; break
    case "asking": p = 0.12; break
    case "working": p = 0.12 + 0.66 * scoreTasks(); break
    case "judging": p = q.short ? 0.86 : 0.80; break
    case "push?": p = 0.88; break
    case "pushing": p = 0.92; break
    case "going": p = 0.96; break
    case "delivered": p = 1; break
    case "stopped":
    case "stuck": {
      if (q.pushed !== undefined) p = 0.90
      else if (q.judge || q.evidence?.length || q.found?.length) p = 0.78
      else if (qTasks.length) p = 0.12 + 0.66 * scoreTasks()
      else if (q.plan) p = 0.12
      else p = 0.02
      break
    }
    default: p = 0
  }
  return Math.round(Math.max(0, Math.min(1, p)) * 1000) / 1000
}

export function buildQuestStats(
  q: Quest,
  qTasks: readonly Task[],
  an: QuestAnalysis,
  doing: readonly Doing[],
  opts: { project?: Project; guest?: boolean },
): Stat[] {
  const stats: Stat[] = []
  const round = Math.max(1, q.round || 1)
  stats.push({
    key: "round",
    name: "Round",
    value: `${Math.min(ROUNDS_MAX, round)}/${ROUNDS_MAX}`,
    tip: `Angel round ${round} of ${ROUNDS_MAX} allowed.`,
    ...(round >= 4 && { tone: round >= ROUNDS_MAX ? "bad" : "wait" }),
  })

  let doneCount = 0
  let checksPassed = 0
  let checksTotal = 0
  let firstTaskModel: string | undefined
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.state === "done") {
      doneCount++
      if (t.checked || t.check?.ended) { checksPassed++; checksTotal++ }
    } else if (t.check && !t.check.ended) {
      checksTotal++
    }
    if (!firstTaskModel && t.run?.model) firstTaskModel = t.run.model
  }
  stats.push({
    key: "parts",
    name: "Parts",
    value: `${doneCount}/${qTasks.length}`,
    tip: qTasks.length
      ? `${doneCount} of ${qTasks.length} ${q.small ? "parts" : "planned parts"} are finished.`
      : q.small ? "No builder work yet." : "No parts planned yet.",
    ...(qTasks.length > 0 && doneCount === qTasks.length && { tone: "done" }),
  })

  let agentCount = 0
  const activeModels: string[] = []
  const activeServers: string[] = []
  for (let i = 0; i < doing.length; i++) {
    const d = doing[i]!
    if (d.kind !== "ichor") agentCount++
    if (!opts.guest) {
      if (d.model && !activeModels.includes(d.model)) activeModels.push(d.model)
      if (d.server && !activeServers.includes(d.server)) activeServers.push(d.server)
    }
  }
  stats.push({
    key: "agents",
    name: "Agents",
    value: String(agentCount),
    tip: agentCount === 1
      ? "1 agent is working on this quest right now."
      : `${agentCount} agents are working on this quest right now.`,
    ...(agentCount > 0 && { tone: "run" }),
  })

  if (!opts.guest) {
    const runModel = activeModels[0]
      ?? shortModel(q.judge?.model)
      ?? shortModel(firstTaskModel)
      ?? shortModel(q.leader?.model)
      ?? shortModel(opts.project?.models.party)
    if (runModel) {
      const value = activeModels.length > 1 ? `${runModel} +${activeModels.length - 1}` : runModel
      stats.push({
        key: "model",
        name: "Model",
        value,
        tip: activeModels.length > 1
          ? `Active models on this quest: ${activeModels.join(", ")}.`
          : `Model running on this quest: ${runModel}.`,
      })
    }

    let allServers = activeServers
    if (!allServers.length && an.runs.length) {
      allServers = []
      for (let i = 0; i < an.runs.length; i++) {
        const sv = an.runs[i]!.server
        if (sv && !allServers.includes(sv)) allServers.push(sv)
      }
    }
    if (allServers.length) {
      const label = allServers.length <= 2 ? allServers.join(", ") : `${allServers[0]} +${allServers.length - 1}`
      stats.push({
        key: "servers",
        name: "Servers",
        value: label,
        tip: activeServers.length
          ? `Servers running this quest now: ${allServers.join(", ")}.`
          : `Servers used on this quest: ${allServers.join(", ")}.`,
      })
    }
  }

  let judgePassed = q.state === "delivered" || q.state === "push?" || q.state === "pushing" || q.state === "going"
  if (!judgePassed && q.events?.length) {
    for (let i = 0; i < q.events.length; i++) {
      if (q.events[i]!.what === "passed") { judgePassed = true; break }
    }
  }
  if (judgePassed) { checksPassed++; checksTotal++ }
  else if (q.state === "judging") checksTotal++
  stats.push({
    key: "checks",
    name: "Checks",
    value: `${checksPassed}/${checksTotal}`,
    tip: checksTotal
      ? `${checksPassed} of ${checksTotal} verification checks passed.`
      : "No verification checks completed yet.",
    ...(checksTotal > 0 && checksPassed === checksTotal && { tone: "done" }),
  })

  stats.push({
    key: "lost",
    name: "Retries",
    value: String(an.againTotal),
    tip: an.againTotal === 0
      ? "No retries or lost runs on this quest."
      : `${plural(an.againTotal, "retry or lost run")} across this quest.`,
    ...(an.againTotal > 0 && { tone: an.againTotal >= 5 ? "bad" : "wait" }),
  })

  if (!opts.guest && q.commit) {
    const rev = q.commit.slice(0, 7)
    stats.push({
      key: "commit",
      name: "Commit",
      value: rev,
      tip: `Latest verified revision ${q.commit.slice(0, 12)}.`,
    })
  }

  let shortVal = ""
  let tipParts = ""
  if (an.stepMs.plan !== undefined) { const v = fmtMin(an.stepMs.plan); shortVal += `P${v}`; tipParts += `Plan ${v}` }
  if (an.stepMs.build !== undefined) { const v = fmtMin(an.stepMs.build); shortVal += (shortVal ? " " : "") + `B${v}`; tipParts += (tipParts ? ", " : "") + `Build ${v}` }
  if (an.stepMs.check !== undefined) { const v = fmtMin(an.stepMs.check); shortVal += (shortVal ? " " : "") + `C${v}`; tipParts += (tipParts ? ", " : "") + `Check ${v}` }
  if (an.stepMs.judge !== undefined) { const v = fmtMin(an.stepMs.judge); shortVal += (shortVal ? " " : "") + `A${v}`; tipParts += (tipParts ? ", " : "") + `Angel ${v}` }
  if (an.stepMs.live !== undefined) { const v = fmtMin(an.stepMs.live); shortVal += (shortVal ? " " : "") + `L${v}`; tipParts += (tipParts ? ", " : "") + `Live ${v}` }
  if (shortVal) {
    stats.push({
      key: "steps",
      name: "Steps",
      value: shortVal,
      tip: `Working time by step: ${tipParts}.`.slice(0, MAX_TIP),
    })
  }

  return stats
}
