import { modelList } from "./catalog.ts"
import { atCapacity } from "./model-capacity.ts"
import { isFlash } from "./model-sets.ts"
import { markOf } from "./teach.ts"
import { label } from "./model-words.ts"
import { allow, deepSeek, pick, type Wait } from "./models.ts"
import { takes } from "./servers.ts"
import { forbiddenPathReason } from "./small.ts"
import { all } from "./store.ts"
import { supportsTask, type Preference } from "./task-dispatch.ts"
import { rulesOf } from "./taught.ts"
import type { Project, Quest, Task } from "./types.ts"

type TaskRoute = Pick<Task, "rule" | "stands" | "modelSource" | "modelWhy"> & { model: string }

// Resolve the saved ID again at dispatch. Reordering cards cannot redirect pending work.
export function routeTask(p: Project, t: Partial<Task> & Preference, q: Partial<Quest> = {}): TaskRoute | Wait {
  const own = q.own?.party
  // Known paths can rule out the fast lane before launch. The full diff is checked again before review.
  const small = q.small === true && ![...(q.files ?? []), ...(t.files ?? [])].some(forbiddenPathReason)
  const rules = !own && (small || t.rule) ? rulesOf(p) : []
  const card = small ? rules.find(r => r.id === "everyday") : undefined
  const everyday = card?.model && deepSeek(card.model) ? card.model : undefined
  const id = t.rule?.id
  const named = !q.small && t.role === "builder" && id && id !== "everyday"
    ? rules.find(r => r.id === id) : undefined
  const allowed = allow(p, "party", named?.model)
  const plannedFlash = !!allowed && isFlash(allowed) && !!t.files?.length && !t.files.some(forbiddenPathReason)
  const planned = allowed && (!deepSeek(allowed) || plannedFlash) ? allowed : undefined
  const wanted = own || everyday || planned || p.models.party
  if (everyday && !allow(p, "party", everyday))
    return { wait: "Allow the selected everyday model in this workspace before using it.", owner: true, cause: "owner" }
  const instead = q.instead?.party ?? t.limitAlternative
  const eligible = (model: string) => all("server").some(s => s.on && s.load?.online !== false && takes(p, s)
    && (!s.rented || (s.rented.state === "awake" && !s.rented.drain)) && supportsTask(s, model))
  const result = pick(p, "party", { own: { party: wanted }, instead: { party: instead }, small, plannedFlash, eligible })
  if ("wait" in result) return result
  const { model } = result
  if (deepSeek(model) && !eligible(model))
    return { wait: "The selected DeepSeek model needs a current listing on an approved server.", owner: true, cause: "owner" }
  const rule = everyday && card ? markOf(card) : planned && named ? markOf(named) : undefined
  const stands = model !== wanted ? { for: label(wanted, modelList().models), why: "limit" as const } : undefined
  const modelWhy = stands ? `${wanted} ${atCapacity(wanted) ? "is at capacity" : "reached its limit"}. Using ${model}.`
    : planned && rule ? `The Leader chose the owner’s rule “${rule.name}”.`
    : rule ? "The owner selected DeepSeek for small everyday work." : "Using the chosen builder."
  return { model, modelWhy, rule, stands, modelSource: own ? "owner" : rule ? "rule" : "automatic" }
}

export function routeAngel(p: Project, q: Partial<Quest>, built: string[], skip?: ReadonlySet<string>, eligible?: (model: string) => boolean) {
  return pick(p, "judge", { own: q.own, instead: q.instead, avoid: built, skip, eligible })
}
