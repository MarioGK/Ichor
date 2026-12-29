import { FILES_MOST, PARTS_MOST } from "../campaign.ts"
import { cleanPath, touches } from "../leaders.ts"
import { isLightModel, partyPool } from "../party-schedule.ts"
import { agentsFitOn } from "../servers.ts"
import { get } from "../store.ts"
import { supportsTask } from "../task-dispatch.ts"
import { routeTask } from "../task-routing.ts"
import type { Project, Quest, Task } from "../types.ts"
import { uncoveredWorkers } from "../worker-demand.ts"
import { readyTasks } from "./ready-tasks.ts"

type Part = Pick<Task, "n" | "role" | "files" | "after">

export function fitsParallelPlan(parts: readonly Part[], slots: number): boolean {
  if (parts.length <= PARTS_MOST || parts.length > FILES_MOST || slots < 1) return false
  if (!parts.some(part => part.role === "builder")) return false
  const owned: string[] = []
  for (const part of parts) {
    if (part.role === "scout") {
      if (part.files?.length) return false
      continue
    }
    if ((part.role !== "builder" && part.role !== "tester") || !part.files?.length) return false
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

  const parents = new Set(parts.flatMap(part => part.after))
  const pool = partyPool(p, parts)
  const { workers } = pool
  const slots = new Map<string, number>()
  for (const worker of workers) {
    const capacity = agentsFitOn(worker)
    slots.set("1:" + worker.id, capacity)
    slots.set("2:" + worker.id, capacity)
  }
  const options: string[][] = []
  const compatible = new Map<string, string[]>()
  const autoLight = !q.small && !q.own?.party && !q.instead?.party && p.fallback === "auto" && p.partyOrder !== "configured"
  const workerIdsFor = (model: string, exact: boolean) => {
    const key = exact ? "exact:" + model : model
    let ids = compatible.get(key)
    if (!ids) {
      const supports = exact ? pool.exact : supportsTask
      ids = workers.filter(s => supports(s, model)).map(s => s.id)
      compatible.set(key, ids)
    }
    return ids
  }
  for (const part of parts) {
    const route = routeTask(p, part, q, pool)
    if ("wait" in route) return false
    const exact = p.partyOrder === "configured" || !!route.exactParty
    let ids = workerIdsFor(route.model, exact)
    if (autoLight && !part.rule && route.modelSource === "automatic" && isLightModel(route.model)) {
      const alt = routeTask(p, part, q, pool, new Set([route.model]))
      if (!("wait" in alt) && alt.model !== route.model && isLightModel(alt.model)) {
        ids = [...new Set([...ids, ...workerIdsFor(alt.model, !!alt.exactParty)])]
      }
    }
    const waves = part.after.length ? ["2:"] : parents.has(part.n) ? ["1:"] : ["1:", "2:"]
    options.push(waves.flatMap(wave => ids.map(id => wave + id)))
  }
  return uncoveredWorkers(options, slots) === 0
}

export function intactPlan(raw: unknown, parts: readonly Part[]) {
  if (!Array.isArray(raw) || raw.length !== parts.length) return false
  const numbers = new Map(raw.map((item, i) => [Number(item?.n), parts[i]!.n]))
  if (numbers.size !== parts.length || [...numbers.keys()].some(n => !Number.isSafeInteger(n) || n < 1)) return false
  return raw.every((item, i) => {
    const after = item?.after ?? []
    return Array.isArray(after) && after.every(n => {
      const id = numbers.get(Number(n))
      return id !== undefined && parts[i]!.after.includes(id)
    })
  })
}
