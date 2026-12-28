import type { QuestDecision } from "../quest-decision.ts"
import { finishOrQueueCorrectionAfterSend, markCorrectionSent } from "../answer-delivery.ts"
import { get, save } from "../store.ts"
import { arrived, uncertainTurns } from "../voice-receipt.ts"
import { SoundDeliveryUnknown } from "../t3.ts"
import type { Quest } from "../types.ts"
import { fresh, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { writeQuest } from "./record.ts"
import { stuck } from "./say.ts"

/** Preserve the active step and its answer. A normal quest restart closes questions. */
export function holdVoice(q: Quest, error: Error, heard?: number, task?: string) {
  const now = fresh(q)
  if (!now || now.state !== q.state || !["planning", "working", "judging"].includes(now.state)) return
  const unknown = error instanceof SoundDeliveryUnknown ? error.clientRequestId : undefined
  const check = error instanceof SoundDeliveryUnknown ? uncertainTurns.get(error) : undefined
  const question = check && q.questions?.find(item => item.thread === check.run.thread && item.state === "answered"
    && (!item.sent || (item.correction && !item.correction.sent)))
  const answer = question && {
    id: question.id, revision: question.correction?.revision ?? question.answerRevision ?? 0,
    repeat: question.by === "god", correction: !!question.correction,
  }
  stuck(now, error.message, "error", { voiceHold: { state: now.state, unknown, check, heard, task, answer } })
}

/** Called only by an explicit retry. Never infer rejection from an unreachable thread. */
export async function retryVoice(q: Kept, decision?: QuestDecision, guard?: () => void) {
  const hold = q.voiceHold
  const p = get("project", q.project)
  if (!hold || !p || p.archived) return
  const found = hold.check && await arrived(p, hold.check).catch(() => undefined)
  guard?.()
  const now = fresh(q)
  const project = get("project", q.project)
  if (!now || now.project !== q.project || now.state !== "stuck" || now.voiceHold !== hold || !project || project.archived) return
  if (decision && (now.outcomeId !== q.outcomeId || project.peopleRev !== p.peopleRev)) return
  if ((hold.unknown || (decision && hold.check)) && !found) {
    writeQuest(now, { why: "Delivery is still unconfirmed. Check the original thread and retry when it is available. Your recording is saved." })
    return
  }
  const patch: Partial<Kept> = { state: hold.state, voiceHold: undefined, why: undefined, help: undefined, wait: undefined }
  if (found) {
    const run = { ...found, ended: undefined, asked: undefined, toolAsking: undefined, ...(hold.heard !== undefined && { heard: hold.heard }) }
    if (hold.check?.title) {
      // Let the normal start keeper record the branch, task choice and stamps.
      patch.voiceLaunch = { run, task: hold.task }
    } else if (now.leader?.thread === run.thread) patch.leader = { ...now.leader, ...run }
    else if (now.judge?.thread === run.thread) patch.judge = { ...now.judge, ...run }
    else {
      const t = tasksOf(now).find(t => t.run?.thread === run.thread || t.check?.thread === run.thread) as KeptTask | undefined
      if (!t) return
      if (t.check?.thread === run.thread) save("task", { ...t, check: { ...t.check, ...run } })
      else save("task", { ...t, run: { ...t.run, ...run }, ...(t.retryRun && {
        state: "running", tries: t.retryMerge ? t.tries : t.tries + 1, retryRun: undefined, retryMerge: undefined, retryProof: undefined,
      }) } as KeptTask)
    }
  }
  if (found && hold.answer) {
    const { id, revision, repeat, correction } = hold.answer
    if (correction) markCorrectionSent(now.id, id, revision)
    else finishOrQueueCorrectionAfterSend(now.id, id, revision, repeat, found.seenCount)
    if (patch.leader) patch.retryShorter = undefined
  }
  const current = fresh(now)
  if (current?.state === "stuck" && current.voiceHold === hold) writeQuest(current, patch, { what: "resumed", decision })
}
