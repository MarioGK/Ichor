import { modelList } from "./catalog.ts"
import { atCapacity } from "./model-capacity.ts"
import { flashWork, safeFlashPath, textWork } from "./flash-work.ts"
import { FLASH_ANGEL, isFlash } from "./model-sets.ts"
import { markOf } from "./teach.ts"
import { label } from "./model-words.ts"
import { allow, allowedFor, deepSeek, pick, type Wait } from "./models.ts"
import { takes } from "./servers.ts"
import { SMALL_MAX_FILES } from "./small.ts"
import { all } from "./store.ts"
import { supportsTask, type Preference } from "./task-dispatch.ts"
import { rulesOf } from "./taught.ts"
import type { Project, Quest, Task } from "./types.ts"

type TaskRoute = Pick<Task, "rule" | "stands" | "modelSource" | "modelWhy"> & { model: string }

// Resolve the saved ID again at dispatch. Reordering cards cannot redirect pending work.
export function routeTask(p: Project, t: Partial<Task> & Preference, q: Partial<Quest> = {}): TaskRoute | Wait {
  const own = q.own?.party
  // Known paths can rule out the fast lane before launch. The full diff is checked again before review.
  const paths = [...new Set([...(q.files ?? []), ...(t.files ?? [])])]
  const small = q.small === true && paths.length <= SMALL_MAX_FILES && paths.every(safeFlashPath) && textWork(t, q)
  const rules = !own && (small || t.rule) ? rulesOf(p) : []
  const card = small ? rules.find(r => r.id === "everyday") : undefined
  const everyday = card?.model && deepSeek(card.model) ? card.model : undefined
  if (everyday && !allow(p, "party", everyday))
    return { wait: "Allow the selected everyday model in this workspace before using it.", owner: true, cause: "owner" }

  const eligible = (model: string) => all("server").some(s => s.on && s.load?.online !== false && takes(p, s)
    && (!s.rented || (s.rented.state === "awake" && !s.rented.drain)) && supportsTask(s, model))
  const prefer = /^(ichor|bryta)$/i.test(p.name.trim()) || /^(ichor|bryta)$/i.test(p.id)
  const routine = !q.small && (prefer || !!t.rule) && flashWork(t, q)
  const id = t.rule?.id
  const named = !q.small && t.role !== "repair" && id && id !== "everyday" ? rules.find(r => r.id === id) : undefined
  const allowed = allow(p, "party", named?.model)
  const planned = allowed && (!deepSeek(allowed) || (isFlash(allowed) && routine)) ? allowed : undefined
  // Never reinterpret a missing or revoked named card as a request for cheap work.
  const proxy = prefer && routine && !own && !id ? allow(p, "party", FLASH_ANGEL) : undefined
  const automatic = proxy && eligible(proxy) ? proxy : undefined
  let wanted = own || everyday || planned || automatic || p.models.party
  if (prefer && !own && !everyday && !planned && !automatic && !small && isFlash(wanted))
    wanted = allowedFor(p, "party").find(m => !deepSeek(m) && eligible(m)) ?? wanted
  const routineFlash = routine && !!(planned || automatic || (prefer && own))
  const instead = q.instead?.party ?? t.limitAlternative
  const result = pick(p, "party", { own: { party: wanted }, instead: { party: instead }, small, routineFlash, eligible })
  if ("wait" in result) return result
  const { model } = result
  const rule = everyday && card ? markOf(card) : planned && named ? markOf(named) : undefined
  const stands = model !== wanted ? { for: label(wanted, modelList().models), why: "limit" as const } : undefined
  const modelWhy = stands ? `${wanted} ${atCapacity(wanted) ? "is at capacity" : "reached its limit"}. Using ${model}.`
    : planned && rule ? `The Leader chose the owner’s rule “${rule.name}”.`
    : rule ? "The owner selected DeepSeek for small everyday work."
    : automatic ? "Flash is available for this routine task." : "Using the chosen builder."
  return { model, modelWhy, rule, stands, modelSource: own ? "owner" : rule ? "rule" : "automatic" }
}

export function routeAngel(p: Project, q: Partial<Quest>, built: string[], skip?: ReadonlySet<string>, eligible?: (model: string) => boolean) {
  return pick(p, "judge", { own: q.own, instead: q.instead, avoid: built, skip, eligible })
}
