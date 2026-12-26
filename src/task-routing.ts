import { modelList } from "./catalog.ts"
import { label } from "./model-words.ts"
import { allow, deepSeek, pick, type Wait } from "./models.ts"
import { takes } from "./servers.ts"
import { forbiddenPathReason } from "./small.ts"
import { all } from "./store.ts"
import { supportsTask, type Preference } from "./task-dispatch.ts"
import { rulesOf } from "./taught.ts"
import type { Project, Quest, Task } from "./types.ts"

type TaskRoute = Pick<Task, "rule" | "stands" | "modelSource" | "modelWhy"> & { model: string }

// Only a saved model on the everyday card counts. The starter card has a
// family suggestion, and allowing a model merely permits its use.
export function routeTask(p: Project, t: Partial<Task> & Preference, q: Partial<Quest> = {}): TaskRoute | Wait {
  const own = q.own?.party
  // Known paths can rule out the fast lane before launch. The full diff is checked again before review.
  const small = q.small === true && ![...(q.files ?? []), ...(t.files ?? [])].some(forbiddenPathReason)
  const card = !own && small ? rulesOf(p).find(r => r.id === "everyday") : undefined
  const everyday = card?.model && deepSeek(card.model) ? card.model : undefined
  const wanted = own || everyday || p.models.party
  if (everyday && !allow(p, "party", everyday))
    return { wait: "Allow the selected everyday model in this workspace before using it.", owner: true, cause: "owner" }
  const instead = q.instead?.party ?? t.limitAlternative
  const result = pick(p, "party", { own: { party: wanted }, instead: { party: instead }, small })
  if ("wait" in result) return result
  const { model } = result
  if (deepSeek(model) && !all("server").some(s => s.on && s.load?.online !== false && takes(p, s)
    && (!s.rented || (s.rented.state === "awake" && !s.rented.drain)) && supportsTask(s, model)))
    return { wait: "The selected DeepSeek model needs a current listing on an approved server.", owner: true, cause: "owner" }
  const rule = everyday && card ? { id: card.id, name: card.name, for: card.for } : undefined
  const stands = model !== wanted ? { for: label(wanted, modelList().models), why: "limit" as const } : undefined
  const modelWhy = stands ? `${wanted} reached its limit. Using ${model}.`
    : rule ? "The owner selected DeepSeek for small everyday work." : "Using the chosen builder."
  return { model, modelWhy, rule, stands, modelSource: own ? "owner" : rule ? "rule" : "automatic" }
}

export function routeAngel(p: Project, q: Partial<Quest>, built: string[], skip?: ReadonlySet<string>, eligible?: (model: string) => boolean) {
  return pick(p, "judge", { own: q.own, instead: q.instead, avoid: built, skip, eligible })
}
