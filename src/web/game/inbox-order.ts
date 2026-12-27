import type { Need } from "../../needs.ts"

export const entry = (n: Need) => n.question ?? n.message ?? n.key

export function inboxOrder(
  needs: readonly Need[],
  priorities: Record<string, 1 | 2>,
  projects: ReadonlyMap<string, unknown>,
  quests: ReadonlyMap<string, { project: string }>,
  messages: ReadonlyMap<string, { project?: string }>,
  isQuestion: (n: Need) => boolean,
) {
  function rank(n: Need) {
    const id = n.project ?? (n.quest ? quests.get(n.quest)?.project : undefined)
      ?? (n.message ? messages.get(n.message)?.project : undefined)
    return id && projects.has(id) && Object.hasOwn(priorities, id) ? priorities[id]! : 0
  }
  return [...needs].sort((a, b) => rank(b) - rank(a)
    || Number(isQuestion(b)) - Number(isQuestion(a))
    || a.at - b.at || entry(a).localeCompare(entry(b)))
}
