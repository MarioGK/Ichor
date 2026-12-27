import { agentsFitOn, takes } from "../servers.ts"
import { all } from "../store.ts"
import { supportsTask } from "../task-dispatch.ts"
import type { Project, Task } from "../types.ts"

// Rank equal-length chains inside one quest only. Dispatch still checks
// current eligibility and reserves the actual worker.
export function scarcity(p: Project | undefined, attempts: (undefined | { task: Pick<Task, "id">; model?: string })[]) {
  if (!p) return
  const models = new Map<string, string>()
  for (const a of attempts) if (a?.model) models.set(a.task.id, a.model)
  const distinct = new Set(models.values())
  if (distinct.size < 2) return
  const workers = all("server").filter(s => !s.rented && takes(p, s))
  const slots = new Map<string, number>()
  for (const model of distinct) {
    const count = workers.reduce((n, s) => n + (supportsTask(s, model) ? agentsFitOn(s) : 0), 0)
    slots.set(model, count || Infinity)
  }
  return (task: Pick<Task, "id">) => slots.get(models.get(task.id) ?? "") ?? Infinity
}
