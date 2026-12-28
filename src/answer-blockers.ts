import { buildsOnNumbers } from "./first.ts"
import { openWait } from "./status/shared.ts"
import type { Quest, Question, Run, Task } from "./types.ts"

/** The member view omits private holds, wait keys and question threads. Only the
 * result of checking those fields may cross that boundary. */
export type ImpactQuest = Quest & { answerEligible?: boolean }

function matches(run: Run | undefined, question: Question, projected: boolean) {
  return !!run?.thread && !run.ended && (projected || (run.thread === question.thread && run.server === question.server))
}

export function askingRun(q: Quest, question: Question, tasks: readonly Task[], projected = false): boolean {
  if (q.state === "planning") return !tasks.some(t => t.state === "running" || t.state === "stuck") && question.who === "leader" && matches(q.leader, question, projected)
  if (q.state === "judging") return tasks.every(t => t.state === "done") && question.who === "judge" && matches(q.judge, question, projected)
  if (q.state !== "working" || !question.task) return false
  const byNumber = new Map(tasks.map(t => [t.n, t]))
  const current = byNumber.get(question.task)
  if (!current || current.state !== "running" || current.commit && current.checked || byNumber.size !== tasks.length) return false
  const checking = current.check && !current.check.ended
  if (question.who !== (checking ? "check" : "task") || !matches(checking ? current.check : current.run, question, projected)) return false

  // Every unfinished sibling must be downstream of this task. A missing
  // prerequisite, cycle, independent ready task or second worker fails closed.
  const done = new Set(tasks.filter(t => t.state === "done").map(t => t.n))
  if (!current.after.every(n => done.has(n))) return false
  const dependent = new Set([current.n])
  for (let size = 0; size !== dependent.size;) {
    size = dependent.size
    for (const t of tasks) if (t.state === "waiting" && t.after.some(n => dependent.has(n))
      && t.after.every(n => done.has(n) || dependent.has(n))) dependent.add(t.n)
  }
  return dependent.size + done.size === tasks.length
}

export function answerEligible(q: Quest, tasks: readonly Task[]): boolean {
  const raw = q as Quest & { planHold?: string; voiceHold?: unknown; resuming?: boolean; workerStart?: unknown }
  if (raw.planHold || raw.voiceHold || raw.resuming || raw.workerStart || q.wants || q.ended || q.pushed ||
      q.help?.state === "asked" || q.behindStopped?.length || q.behindStuck?.length ||
      q.questions?.some(x => x.state === "answered" && !x.sent)) return false
  const open = q.questions?.filter(x => x.state === "open") ?? []
  const event = openWait(q)
  if (open.length) {
    return open.length === 1 && !event.open && !q.wait && !q.behind?.length && !q.behindOwner?.length &&
      askingRun(q, open[0]!, tasks)
  }

  // planBlockers releases a named planning hold once the earlier plan exists.
  // Explicit "after" and admission to build both require actual delivery.
  const n = q.behind?.[0]
  if (!n || q.behind?.length !== 1 || q.anyway || q.small || q.state !== "planning" ||
      q.leader || q.replanned || q.advice || tasks.length || q.after?.includes(n)) return false
  if (!event.open && q.events?.some(e => e.what === "on" || e.what === "waits")) return false
  const named = buildsOnNumbers(q)
  return named.length === 1 && named[0] === n && q.behindOwner?.length === 1 && q.behindOwner[0] === n &&
    q.wait?.cause === "quest" && q.wait.key === `behind:${n}:o${n}` && (!event.open || event.cause === "quest")
}
