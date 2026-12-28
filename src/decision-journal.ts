import { asksForSecret, secretQuestion } from "./ask-risk.ts"
import { historicalReply } from "./conversation-answer.ts"
import { localOutcomes, localReference } from "./conversation-target.ts"
import type { Seen } from "./member.ts"
import { verifiedAnswerAttribution } from "./owner-action.ts"
import { forOwner } from "./owner-view.ts"
import { decisionActionLabel } from "./quest-timeline.ts"
import { uniqueQuestion } from "./question-target.ts"
import { looksSecret } from "./secret.ts"
import { partOf } from "./shared.ts"
import { get } from "./store.ts"
import type { Message, Quest, Task } from "./types.ts"

export type Decision = {
  action: string
  actor?: { name: string; role: "global" | "project" | "member" }
  reason?: string
  message?: string
  task?: string
  automatic?: boolean
  timeKnown: boolean
}

type Entry = {
  kind: "decision"
  id: string
  project: string
  quest?: string
  n?: number
  title: string
  raw: string
  at: number
  decision: Decision
}

function safe(text: string) {
  return !/\(hidden\)|\[redacted\]|•{3,}/i.test(text) && !looksSecret(text)
}

// Also protect the ordinary message hit for a reply to a credential request.
export function restrictedReply(reply: Message, ask: Message) {
  if (!safe(reply.text) || !safe(ask.text) || asksForSecret(ask.text)) return true
  if (!ask.question) return false
  const q = ask.quest && get("quest", ask.quest)
  const x = q && q.project === ask.project && uniqueQuestion(q, ask.question)
  return !x || secretQuestion(x)
}

/** Inputs are scoped by search and already projected for members. Only project
 * owner documents that could actually contain an accepted decision. */
export function journal(s: Seen | undefined, quests: Map<string, Quest>, tasks: Task[], replies: Message[], emit: (e: Entry) => void) {
  const ids = new Set<string>()
  function add(id: string, project: string, q: Quest | undefined, title: string, body: string,
    time: number | undefined, info: Omit<Decision, "timeKnown">) {
    if (ids.has(id) || !get("project", project) || !safe(title) || !safe(body) || (info.actor && !safe(info.actor.name))) return
    ids.add(id)
    const at = time && Number.isSafeInteger(time) && time > 0 ? time : 0
    const decision = { ...info, timeKnown: at !== 0 }
    const raw = [body, info.action, info.actor?.name, info.reason].filter(Boolean).join(" · ")
    emit({ kind: "decision", id, project, ...(q && { quest: q.id, n: q.n }), title, raw, at, decision })
  }

  const parts = new Map<string, Task | null>()
  for (const t of tasks) {
    const key = t.quest + ":" + t.n
    parts.set(key, parts.has(key) ? null : t)
  }
  for (const source of quests.values()) {
    if (!source.questions?.some(x => x.state === "answered") && !source.events?.some(e => e.decision)) continue
    const q = s ? source : forOwner("quest", source)
    for (const x of q.questions ?? []) {
      if (x.state !== "answered" || !x.answer || secretQuestion(x) || !safe(x.answer)) continue
      const original = uniqueQuestion(source, x.id)
      if (!original) continue
      const task = x.task === undefined ? undefined : parts.get(q.id + ":" + x.task)
      if (x.task !== undefined && !task) continue
      const prompt = x.parts.map(p => p.text).join(" / ")
      const automatic = x.by === "god"
      const reason = automatic && x.why && safe(x.why) ? x.why : undefined
      const history = x.answerAttribution ?? []
      // Verification can skip a damaged last receipt while retaining earlier
      // snapshots. Never attach the replacement text to the last survivor.
      const last = (original.answerActions?.length || 1) - 1
      const indices: number[] = []
      if (history.length && history.length !== last + 1) verifiedAnswerAttribution(source, original, indices)
      const key = (automatic ? "automatic:" : "answer:") + JSON.stringify([q.id, x.id])
      let current
      for (const [i, row] of history.entries()) {
        const index = indices[i] ?? i
        if (index === last) {
          current = row
          break
        }
        add(key + ":" + index, q.project, q, q.title, prompt, row.at, {
          action: row.action === "corrected" ? "Corrected" : "Answered",
          actor: { name: row.name, role: row.role }, ...(task && { task: task.id }),
        })
      }
      add(key + ":" + last,
        q.project, q, q.title, prompt + " · " + x.answer, current?.at ?? x.ended, {
          action: automatic ? "Answered automatically" : current?.action === "corrected" ? "Corrected" : "Answered",
          ...(current && { actor: { name: current.name, role: current.role } }),
          ...(automatic && { automatic: true }), ...(reason && { reason }), ...(task && { task: task.id }),
        })
    }
    for (const e of q.events ?? []) {
      if (!e.decision) continue
      const { actor, action } = e.decision
      const label = decisionActionLabel(action)
      if (!label) continue
      const note = e.what === "added" && (action === "change" || action === "say") ? e.why : undefined
      add("event:" + JSON.stringify([q.id, e.at, action]), q.project, q, q.title, note ?? "", e.at,
        { action: label.label, actor: { name: actor.name, role: actor.role } })
    }
  }

  function visible(id: string, project: string) {
    const m = get("message", id)
    if (!m || m.project !== project || m.wake || m.todos || m.todoOnly || m.todo) return
    return s ? partOf(s, "message", m) as Message | undefined : forOwner("message", m)
  }
  for (const source of replies) {
    const m = s ? source : forOwner("message", source)
    const { project, conversationAnswer: actor } = m
    const ask = m.re?.message && visible(m.re.message, project)
    if (!ask || !ask.asks || restrictedReply(m, ask)) continue
    if (!actor) {
      // A member projection deliberately omits the shared settlement pointer.
      // Consult it only for verification, after both messages pass visibility.
      const stored = get("message", m.id)
      if (!stored || !historicalReply(stored)) continue
    }
    const valid = (doc: Message) => {
      if (!localOutcomes(doc)) return false
      if (doc.became?.replyId && !visible(doc.became.replyId, project)) return false
      for (const ref of [...(doc.cites ?? []), ...(doc.re ? [doc.re] : [])]) {
        if (!localReference(project, ref) || (ref.message && !visible(ref.message, project))) return false
        if ("task" in ref && typeof ref.task === "string") {
          const task = get("task", ref.task)
          if (!task || !quests.has(task.quest) || (s && !partOf(s, "task", task))) return false
        }
      }
      return true
    }
    if (!valid(m) || !valid(ask)) continue
    const target = m.became?.quest ?? m.quest ?? ask.quest ?? ask.re?.quest
    const q = target ? quests.get(target) : undefined
    if (target && !q) continue
    add("reply:" + m.id, project, q, q?.title ?? ask.text.slice(0, 100), ask.text + " · " + m.text, m.at, {
      action: "Answered", message: m.id,
      ...(actor && { actor: { name: actor.name, role: actor.role === "global-owner" ? "global" : actor.role === "project-owner" ? "project" : "member" } }),
    })
  }
}
