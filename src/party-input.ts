/** Check the actual next turn, before an answer or addition becomes durable.
 * Dispatch still rechecks both sources and delivery settings before sending. */
import { effectiveHeard } from "./ask-run.ts"
import { secretQuestion } from "./ask-risk.ts"
import { unheard } from "./ask.ts"
import type { Kept, KeptTask } from "./engine/kept.ts"
import { isFlash } from "./model-list.ts"
import { touched } from "./near.ts"
import { ownerAnswerSourceId } from "./owner-action.ts"
import { addedMedia, addMedia } from "./quest-media.ts"
import { questionCard, uniqueQuestion } from "./question-target.ts"
import { all, get } from "./store.ts"
import { readyVoiceNotes } from "./task-routing-media.ts"
import type { Project, Quest, Question, Run } from "./types.ts"

export class PartyInputError extends Error {
  constructor() {
    super("This worker can only use text or complete voice transcripts. Remove the attachments and send the details as text.")
  }
}

function active(q: Kept) {
  return q.state === "working" || (q.state === "paused" && (q.before ?? "working") === "working")
    || (q.state === "stuck" && q.voiceHold?.state === "working")
}

function running(q: Quest) {
  return (all("task") as KeptTask[]).filter(t => t.quest === q.id && t.state === "running" && t.run && !t.run.ended)
}

function incompatible(p: Project, run: Run, ids: string[]) {
  return ids.length > 0 && !readyVoiceNotes(p, [...new Set(ids)], run.model)
}

export function answerMediaProblem(q: Quest, x: Question, ids: string[]) {
  if (x.who !== "task" || !active(q) || secretQuestion(x)) return
  const task = running(q).find(t => t.n === x.task && t.run!.server === x.server && t.run!.thread === x.thread)
  const run = task?.run
  if (!run || task?.merge || !isFlash(run.model)) return
  const p = get("project", q.project)
  const previous = effectiveHeard(task, run)
  // A correction after delivery travels alone. An initial answer carries queued instructions too.
  const queued = !x.sent && !x.correction && unheard(q, previous).length ? addedMedia(q, previous) : undefined
  if (p && incompatible(p, run, [...ids, ...(queued ?? [])])) return new PartyInputError()
}

/** A direct reply can be refused while the sender still has the editable draft. */
export function guardReply(project: string, reply: string, ids: string[]) {
  const card = get("message", reply)
  if (!card?.question || !card.quest || card.project !== project) return
  const q = get("quest", card.quest)
  const x = q && uniqueQuestion(q, card.question)
  if (!q || !x || !questionCard(card, q, x, !!x.repeat) || (x.state !== "open" && !x.repeat)) return
  const error = answerMediaProblem(q, x, ids)
  if (error) throw error
}

export function guardAddition(p: Project, q: Quest, ids: string[], about: string) {
  if (!active(q)) return
  const tasks = running(q)
  const next = { ...q, ...addMedia(q, ids) }
  // Paused work does not run onlyTouched until resumed. Every active task retains the addition.
  const reached = q.state === "working" ? touched(tasks, about) : tasks
  for (const t of tasks) {
    const run = t.run!
    if (t.merge || !isFlash(run.model)) continue
    const previous = effectiveHeard(t, run)
    if (!reached.includes(t) && !unheard(q, previous).length) continue
    const pending = q.questions?.find(x => x.who === "task" && x.task === t.n && x.server === run.server
      && x.thread === run.thread && x.state === "answered" && x.by === "owner" && !x.sent && !x.correction && !secretQuestion(x))
    const source = pending && ownerAnswerSourceId(q.id, pending.id)
    const answer = source ? get("message", source)?.media : undefined
    if (incompatible(p, run, [...(addedMedia(next, previous) ?? []), ...(answer ?? [])])) throw new PartyInputError()
  }
}
