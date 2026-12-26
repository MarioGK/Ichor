import { FILES_MOST, PARTS_MOST } from "../campaign.ts"
import { cleanPath, touches } from "../leaders.ts"
import { agentsFitOn, takes } from "../servers.ts"
import { all, get } from "../store.ts"
import { supportsTask } from "../task-dispatch.ts"
import { routeTask } from "../task-routing.ts"
import type { Project, Quest, Task } from "../types.ts"
import { readyTasks } from "./ready-tasks.ts"

type Part = Pick<Task, "n" | "role" | "files" | "after">

/** A modest plan with distinct ownership can go directly to builders when
 * their current slots cover the ready order in at most two waves. */
export function fitsParallelPlan(parts: readonly Part[], slots: number): boolean {
  if (parts.length <= PARTS_MOST || parts.length > 8 || slots < 1) return false
  const owned: string[] = []
  for (const part of parts) {
    if (part.role !== "builder" || !part.files?.length) return false
    if (part.files.some(raw => /[\*?\[\]\x00-\x1f]/.test(raw))) return false
    const paths = new Set(part.files.map(cleanPath))
    if ([...paths].some(path => !path || path.split("/").some(piece => piece === "." || piece === "..")
      || owned.some(prior => touches(prior, path)))) return false
    owned.push(...paths)
  }
  if (owned.length > FILES_MOST) return false

  const tasks = parts.map(part => ({ ...part, state: "waiting" as Task["state"] }))
  for (let wave = 0; wave < 2; wave++) {
    for (const task of readyTasks(tasks).slice(0, slots)) task.state = "done"
  }
  return tasks.every(task => task.state === "done")
}

export function ownerPlanFitsWorkers(p: Project, q: Quest, parts: readonly (Part & Partial<Task>)[]): boolean {
  if (q.campaign || !q.by || get("user", q.by)?.role !== "owner") return false
  if ([q.title, q.goal, ...(q.words ?? [])].some(text =>
    /\b(?:split|cut|break|divide)\b[^.!?\n]*\b(?:quests|campaign)\b/i.test(text))) return false
  if (!fitsParallelPlan(parts, parts.length)) return false

  const models = new Set<string>()
  for (const part of parts) {
    const route = routeTask(p, part, q)
    if ("wait" in route) return false
    models.add(route.model)
  }
  // Only currently eligible owned workers count. An available rental is a
  // bonus at dispatch, never a reason to expect this plan to run quickly.
  const slots = all("server").filter(s => !s.rented && takes(p, s) && [...models].every(model => supportsTask(s, model)))
    .reduce((sum, s) => sum + agentsFitOn(s), 0)
  return fitsParallelPlan(parts, slots)
}
