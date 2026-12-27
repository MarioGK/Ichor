import type { Need } from "../../needs.ts"
import { isOwner } from "../../rights.ts"
import { canAnswerQuest, hasInbox, inboxNeeds } from "../decisions.ts"
import type { State } from "../live.ts"

import { entry, inboxOrder } from "./inbox-order.ts"
export { entry }

export function inboxProjects(live: Pick<State, "me" | "project" | "quest" | "message">, needs: readonly Need[]) {
  const owner = isOwner(live.me)
  const accessible = live.project.filter(p => !p.archived && hasInbox(live.me, [p]))
  const projects = new Map(accessible.map(p => [p.id, p]))
  const accessibleQuests = live.quest.filter(q => projects.has(q.project) && (owner || q.may))
  const quests = new Map(accessibleQuests.map(q => [q.id, q]))
  const messages = new Map(live.message
    .filter(m => projects.has(m.project) && (owner || !m.ownerOnly))
    .map(m => [m.id, m]))
  const counts = new Map<string, number>()
  const assignments = new Map<Need, string>()
  const eligible = inboxNeeds(live.me, accessible, needs).filter(n => {
    const quest = n.quest ? quests.get(n.quest) : undefined
    const message = n.message ? messages.get(n.message) : undefined
    // Stale references must not turn a revoked card into an unassigned one.
    if ((n.quest && !quest) || (n.message && !message)) return false
    const id = n.project || quest?.project || message?.project || ""
    if (id && !projects.has(id)) return false
    if ((quest && quest.project !== id) || (message && message.project !== id)) return false
    if (n.question) {
      const open = owner ? quest?.questions?.some(q => q.id === n.question && q.state === "open")
        : canAnswerQuest(live.me, projects.get(id), quest, n.question)
      if (!open) return false
    }
    if (!owner && n.kind === "ready" && (quest?.state !== "push?" || !quest.may?.includes("push"))) return false
    assignments.set(n, id)
    counts.set(id, (counts.get(id) ?? 0) + 1)
    return true
  })
  const options = [
    { id: "", name: "All projects", count: eligible.length },
    ...accessible.map(({ id, name }) => ({ id, name, count: counts.get(id) ?? 0 })),
  ]
  return { accessible, accessibleQuests, projects, quests, messages, eligible, assignments, options }
}

export function selectInbox(queue: ReturnType<typeof inboxProjects>, preference: string, kind: string,
  isQuestion: (n: Need) => boolean, focus?: string, reveal = false, priorities: Record<string, 1 | 2> = {}) {
  const target = focus ? queue.eligible.find(n => entry(n) === focus || n.key === focus) : undefined
  const preferred = queue.projects.has(preference) ? preference : ""
  const project = reveal && target && queue.assignments.get(target) !== preferred ? "" : preferred
  const needs = queue.eligible.filter(n => !project || queue.assignments.get(n) === project)
  const questions = needs.filter(isQuestion).length
  const decisions = needs.length - questions
  const mixed = questions > 0 && decisions > 0
  const selected = mixed && !(reveal && target) ? kind : "all"
  const filtered = needs.filter(n => selected === "all" || isQuestion(n) === (selected === "questions"))
  const visible = inboxOrder(filtered, priorities, queue.projects, queue.quests, queue.messages, isQuestion)
  const index = target ? visible.indexOf(target) : -1
  if (index > 0) visible.unshift(...visible.splice(index, 1))
  return { preferred, project, needs, questions, decisions, mixed, selected, visible, target }
}
