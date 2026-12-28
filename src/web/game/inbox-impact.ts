import { answerEligible, askingRun, type ImpactQuest } from "../../answer-blockers.ts"
import type { Need } from "../../needs.ts"
import type { Quest, Task } from "../../types.ts"
import type { inboxProjects } from "./inbox-projects.ts"

export function answerImpact(need: Need, queue: ReturnType<typeof inboxProjects>, tasks: readonly Task[]): Quest[] {
  const { project, quest, question } = need
  if (need.kind !== "question" || !project || !quest || !question || need.message ||
      !queue.eligible.some(n => n.kind === "question" && n.quest === quest && n.question === question &&
        n.project === project && queue.assignments.get(n) === project)) return []

  const visible = new Map<string, Quest>()
  const numbers = new Map<number, Quest | undefined>()
  for (const q of queue.accessibleQuests) {
    if (q.project !== project) continue
    const previous = visible.get(q.id)
    if (previous && previous !== q) return []
    if (previous) continue
    visible.set(q.id, q)
    numbers.set(q.n, numbers.has(q.n) ? undefined : q)
  }
  const source = visible.get(quest)
  if (!source || numbers.get(source.n) !== source) return []
  const request = source.questions?.find(x => x.id === question)
  if (!request || request.state !== "open" ||
      source.questions?.some(x => x !== request && (x.state === "open" || x.id === question))) return []

  const projected = !!queue.projects.get(project)?.projectOwner
  const eligible = (q: ImpactQuest) => {
    if (numbers.get(q.n) !== q || q.after?.some(n => numbers.get(n)?.state !== "delivered")) return false
    const own = tasks.filter(t => t.quest === q.id)
    if (!projected) return answerEligible(q, own)
    if (!q.answerEligible) return false
    return q === source ? askingRun(q, request, own, true) : !own.length
  }
  if (!eligible(source)) return []
  const result = [source]
  if (source.state !== "planning" || source.plan || source.small) return result
  for (const q of visible.values()) {
    if (q.state === "planning" && !q.leader && q.behind?.length === 1 && q.behind[0] === source.n && !q.anyway &&
        !q.questions?.some(x => x.state === "open") && eligible(q)) result.push(q)
  }
  return result
}
