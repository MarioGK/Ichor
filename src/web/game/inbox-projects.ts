import type { Need } from "../../needs.ts"
import type { Message, Project, Quest } from "../../types.ts"

export const entry = (n: Need) => n.question ?? n.message ?? n.key

export function inboxProjects(live: { project: Project[]; quest: Quest[]; message: Message[] }, needs: readonly Need[]) {
  const accessible = live.project.filter(p => !p.archived)
  const projects = new Map(accessible.map(p => [p.id, p]))
  const accessibleQuests = live.quest.filter(q => projects.has(q.project))
  const quests = new Map(accessibleQuests.map(q => [q.id, q]))
  const messages = new Map(live.message.map(m => [m.id, m]))
  const counts = new Map<string, number>()
  const assignments = new Map<Need, string>()
  const eligible = needs.filter(n => {
    const quest = n.quest ? quests.get(n.quest) : undefined
    const message = n.message ? messages.get(n.message) : undefined
    // Stale references must not turn a revoked card into an unassigned one.
    if ((n.quest && !quest) || (n.message && !message)) return false
    if (message && !projects.has(message.project)) return false
    const id = n.project || quest?.project || message?.project || ""
    if (id && !projects.has(id)) return false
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
  isQuestion: (n: Need) => boolean, focus?: string, reveal = false) {
  const target = focus ? queue.eligible.find(n => entry(n) === focus || n.key === focus) : undefined
  const preferred = queue.projects.has(preference) ? preference : ""
  const project = reveal && target && queue.assignments.get(target) !== preferred ? "" : preferred
  const needs = queue.eligible.filter(n => !project || queue.assignments.get(n) === project)
  const questions = needs.filter(isQuestion).length
  const decisions = needs.length - questions
  const mixed = questions > 0 && decisions > 0
  const selected = mixed && !(reveal && target) ? kind : "all"
  const visible = needs.filter(n => selected === "all" || isQuestion(n) === (selected === "questions"))
  visible.sort((a, b) => Number(isQuestion(b)) - Number(isQuestion(a)) || a.at - b.at || entry(a).localeCompare(entry(b)))
  const index = target ? visible.indexOf(target) : -1
  if (index > 0) visible.unshift(...visible.splice(index, 1))
  return { preferred, project, needs, questions, decisions, mixed, selected, visible, target }
}
