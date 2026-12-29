/** Resolve activity only within the authorized workspace. Never join on a displayed quest number. */
import { levelWords, modelName, splitModel } from "../../model-words.ts"
import { needsYou } from "../../needs.ts"
import type { Leader, Project, Quest, Task } from "../../types.ts"
import { capacityDelayed } from "./board/capacity.ts"
import { isActiveState, stateLabel, UNKNOWN_KEY, type OverviewRowView } from "./agents-overview-model.ts"

export type WorkIndex = {
  projects: ReadonlyMap<string, Project>
  quests: ReadonlyMap<string, Quest>
  tasks: ReadonlyMap<string, Task>
  leaders: ReadonlyMap<string, Leader>
}

export function modelLabel(id: string, withLevel = true) {
  if (id === UNKNOWN_KEY) return "Unknown"
  const level = withLevel && splitModel(id).level
  const name = modelName(id)
  return level ? `${name}, ${levelWords(level).toLowerCase()}` : name
}

/** Include the labels used by narrow status totals and model disclosures in activity search. */
export function totalLabel(state: OverviewRowView["state"]) {
  return state === "completed" ? "Done" : stateLabel(state)
}

export function activityModel(row: OverviewRowView) {
  return row.model ? modelLabel(row.model, false) : row.state === "waiting" ? "Not assigned" : "Model unavailable"
}

function waitReason(quest: Quest, task: Task | undefined, index: WorkIndex) {
  if (quest.state === "delivered" || quest.state === "stopped") return
  if (quest.state === "paused") return "Quest paused"
  if (quest.state === "stuck") return "Quest stuck"
  if (task?.state === "waiting") {
    const pending = [...new Set([...(task.after ?? []), ...(task.held ?? []).map(h => h.n)])]
      .filter(n => {
        const dependency = index.tasks.get(`${quest.id}:${n}`)
        return dependency && dependency.state !== "done"
      })
    if (pending.length) return `Blocked by task${pending.length === 1 ? "" : "s"} ${pending.join(", ")}`
  }
  if (!quest.anyway && quest.behind?.length) return `Waiting for ${quest.behind.map(n => "#" + n).join(", ")}`
  if (capacityDelayed(quest)) return "Waiting for a free server"
  if (quest.wait?.cause === "limit") return "Waiting for a model limit to reset"
  if (quest.wait?.cause === "git") return "Waiting for project storage"
  if (quest.wait?.cause === "quest") return "Waiting for another quest"
}

export function activityOf(row: OverviewRowView, index: WorkIndex) {
  const project = index.projects.get(row.project)
  const candidate = project && row.quest ? index.quests.get(row.quest) : undefined
  const quest = candidate?.project === row.project ? candidate : undefined
  const task = quest && row.task !== null ? index.tasks.get(`${quest.id}:${row.task}`) : undefined
  const hero = quest?.hero && row.role === "leader" ? index.leaders.get(quest.hero) : undefined
  const leader = hero?.project === row.project ? hero : undefined
  const workspace = project?.name || row.project
  const reference = quest ? `${workspace} #${quest.n}` : workspace
  const fallback = row.quest ? `Quest ${row.quest}` : row.role === "god" ? "God chat" : "No quest"
  const title = task?.title || quest?.title || fallback
  const subtitle = task?.title && quest ? `${reference} · ${quest.title}` : reference
  const attention = !!(quest && isActiveState(row.state) && needsYou(quest) && !project?.archived)
  const reason = row.reason || (row.state === "waiting" && quest ? waitReason(quest, task, index) : undefined)
  return { quest, task, leader, title, subtitle, reference, reason, attention }
}

/** Like status, text narrows Activity alone. A blank query avoids indexing thousands of titles. */
export function searchActivity(rows: OverviewRowView[], query: string, index: WorkIndex) {
  if (!query.trim()) return rows
  const terms = query.toLowerCase().trim().split(/\s+/)
  const names = new Map<string, string>()
  return rows.filter(row => {
    const work = activityOf(row, index)
    if (!names.has(row.modelKey)) names.set(row.modelKey, modelLabel(row.modelKey))
    const text = [
      work.title, work.subtitle, work.leader?.name, work.reason, work.attention && "Needs you",
      row.task !== null ? `Task ${row.task}` : "", row.roleLabel, stateLabel(row.state), row.project,
      row.state === "completed" && totalLabel(row.state), !row.model && activityModel(row),
      row.model, names.get(row.modelKey), row.provider, row.server,
    ].filter(Boolean).join(" ").toLowerCase()
    return terms.every(term => text.includes(term))
  })
}
