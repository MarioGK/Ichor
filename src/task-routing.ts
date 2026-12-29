import { configuredPartyRoute } from "./party-order-route.ts"
import { automaticParty, type PartyPool } from "./party-schedule.ts"
import { modelList } from "./catalog.ts"
import { atCapacity } from "./model-capacity.ts"
import { flashWork, safeFlashPath, textWork } from "./flash-work.ts"
import { FLASH_ANGEL, isFlash } from "./model-sets.ts"
import { markOf } from "./teach.ts"
import { label } from "./model-words.ts"
import { allow, allowedFor, atLimit, deepSeek, pick, type Wait } from "./models.ts"
import { takes } from "./servers.ts"
import { SMALL_MAX_FILES } from "./small.ts"
import { all } from "./store.ts"
import { supportsTask, type Preference } from "./task-dispatch.ts"
import { flashMediaWait, flashScope } from "./task-routing-media.ts"
import { rulesOf } from "./taught.ts"
import type { Project, Quest, Task } from "./types.ts"

type TaskRoute = Pick<Task, "rule" | "stands" | "modelSource" | "modelWhy"> & { model: string; exactParty?: true }

// Resolve the saved ID again at dispatch. Reordering cards cannot redirect pending work.
export function routeTask(p: Project, t: Partial<Task> & Preference, q: Partial<Quest> = {}, pool?: PartyPool): TaskRoute | Wait {
  if (p.partyOrder === "configured") return configuredPartyRoute(p, t, q)
  const own = q.own?.party
  // Known paths can rule out the fast lane before launch. The full diff is checked again before review.
  const paths = [...new Set([...(q.files ?? []), ...(t.files ?? [])])]
  const narrow = q.small === true && paths.length <= SMALL_MAX_FILES && paths.every(safeFlashPath)
  const rules = !own && (narrow || t.rule) ? rulesOf(p) : []
  const card = narrow ? rules.find(r => r.id === "everyday") : undefined
  const everydayModel = card?.model && deepSeek(card.model) ? card.model : undefined
  const small = narrow && textWork(t, flashScope(p, q, own || everydayModel || p.models.party))
  const everyday = small ? everydayModel : undefined
  if (everyday && !allow(p, "party", everyday))
    return { wait: "Allow the selected everyday model in this workspace before using it.", owner: true, cause: "owner" }

  const eligible = (model: string) => all("server").some(s => s.on && s.load?.online !== false && takes(p, s)
    && (!s.rented || (s.rented.state === "awake" && !s.rented.drain)) && supportsTask(s, model))
  const id = t.rule?.id
  const named = !q.small && t.role !== "repair" && id && id !== "everyday" ? rules.find(r => r.id === id) : undefined
  const allowed = allow(p, "party", named?.model)
  // A stale mark cannot supply the scope that a current, authorized card can.
  const task = t.rule && !allowed ? { ...t, rule: undefined } : t
  // Only voice delivery depends on the recipient. Classify plain text just once.
  let textRoutine: boolean | undefined
  const routine = (model: string) => !q.small && (q.media?.length
    ? flashWork(task, flashScope(p, q, model)) : (textRoutine ??= flashWork(task, q)))
  const planned = allowed && (!deepSeek(allowed) || (isFlash(allowed) && routine(allowed))) ? allowed : undefined
  // Keep the saved account (including effort) as pick's primary even during a limit.
  const savedFlash = isFlash(p.models.party)
  const instead = q.instead?.party ?? t.limitAlternative
  const adaptive = !q.small && !own && !id && !instead && p.fallback === "auto"
  const choice = adaptive ? automaticParty(p, task, routine, pool) : undefined
  const proxy = !adaptive && !own && !id && !savedFlash && routine(FLASH_ANGEL) ? allow(p, "party", FLASH_ANGEL) : undefined
  const selected = own || everyday || planned || choice?.model || (proxy && eligible(proxy) ? proxy : undefined)
  let wanted = selected || p.models.party
  const routineFlash = isFlash(wanted) && routine(wanted)
  const guardFlash = (p.teach?.length ?? 0) > 0 || allowedFor(p, "party").some(m => !deepSeek(m))
  if (guardFlash && !selected && savedFlash && !small && !routineFlash) {
    const suitable = allowedFor(p, "party").find(m => !deepSeek(m) && eligible(m))
    if (!suitable) return { wait: "Choose an available Party model that supports this task.", owner: true, cause: "owner" }
    wanted = suitable
  }
  const result = pick(p, "party", { own: { party: wanted }, instead: { party: instead }, small, routineFlash,
    eligible: m => m === choice?.model || eligible(m) })
  if ("wait" in result) return result
  const { model } = result
  const unsupported = flashMediaWait(p, t, q, model)
  if (unsupported) return unsupported
  const rule = everyday && card ? markOf(card) : planned && named ? markOf(named) : undefined
  const limited = choice && (atLimit(p.models.party) || atCapacity(p.models.party)) ? p.models.party : wanted
  const stands = model !== limited ? { for: label(limited, modelList().models), why: "limit" as const } : undefined
  const modelWhy = stands ? `${limited} ${atCapacity(limited) ? "is at capacity" : "reached its limit"}. Using ${model}.`
    : planned && rule ? `The Leader chose the owner’s rule “${rule.name}”.`
    : rule ? "The owner selected DeepSeek for small everyday work."
    : choice ? choice.why
    : proxy && selected ? "Flash is available for this routine task."
    : !selected && wanted !== p.models.party ? "This task needs a different authorized worker than Flash."
    : "Using the chosen builder."
  return { model, modelWhy, rule, stands, modelSource: own ? "owner" : rule ? "rule" : "automatic",
    ...(choice?.model === model && { exactParty: true as const }) }
}

export function routeAngel(p: Project, q: Partial<Quest>, built: string[], skip?: ReadonlySet<string>, eligible?: (model: string) => boolean) {
  return pick(p, "judge", { own: q.own, instead: q.instead, avoid: built, skip, eligible })
}
