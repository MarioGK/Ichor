import { canRun, modelList, optionFor } from "./catalog.ts"
import { atCapacity } from "./model-capacity.ts"
import { FLASH_ANGEL, isFlash, MODEL_SPEC_RE, modelRouteAllowed, splitModel } from "./model-list.ts"
import { allowedFor, atLimit, deepSeek, type Wait } from "./models.ts"
import { rentedName } from "./rent-models.ts"
import { forGods } from "./server-role.ts"
import { allowed, room } from "./servers.ts"
import { all } from "./store.ts"
import { positiveCatalogServers } from "./task-routing-match.ts"
import type { Project, Server } from "./types.ts"

export function supportedRoutineModel(value: unknown): value is string {
  return typeof value === "string" && MODEL_SPEC_RE.test(value) && modelRouteAllowed(value)
    && (!deepSeek(value) || isFlash(value))
}

/** Editing a time must also work while the saved provider is unavailable. */
export function scheduleModel(value: unknown, previous?: string): string | undefined {
  if (value === undefined) return previous
  if (value === null) return
  if (!supportedRoutineModel(value)) throw new Error("Choose a supported routine model with its provider and optional effort.")
  const { key, level } = splitModel(value)
  const entry = modelList().models.find(m => m.key === key)
  if (!entry?.servers.some(s => s.listed && s.can && (!level || s.levels?.includes(level))))
    throw new Error("The routine model or effort is unavailable. Check its provider or choose another model.")
  return value
}

const owner = (wait: string): Wait => ({ owner: true, cause: "owner", wait })

/** A schedule is an explicit owner choice, independent of the chat and fallback lists.
 * The caller supplies work-specific eligibility. Recheck the actual server at submission. */
export function pickScheduleModel(p: Project, tier: "god" | "helper", model: string, eligible: (model: string) => boolean,
  target?: Server): { model: string } | Wait {
  if (p.archived || !supportedRoutineModel(model)) return owner("Check the workspace and the selected routine model.")
  const now = Date.now()
  const list = modelList(now)
  const { key, level } = splitModel(model)
  const entry = list.models.find(m => m.key === key)
  const approved = (target ? [target] : all("server")).filter(s => {
    if (!s.on || s.rented || !(tier === "god" ? forGods(s) : allowed(p, s))) return false
    if (s.proxied && rentedName(model)?.model !== model) return false
    return !level || optionFor(s, model).levels?.includes(level)
  })
  const candidates = positiveCatalogServers(model, approved, { list, canRun }, now)
  const limited = approved.some(s => entry?.servers.some(r => r.id === s.id && r.listed && r.can && (r.until ?? 0) > now))
  if (!candidates.length && !limited) return owner("The selected routine model and effort need a current listing on an approved server.")
  if (atLimit(model) || !candidates.length)
    return { owner: false, cause: "limit", wait: "The selected routine model has reached its limit. Waiting for it to reset." }
  if (atCapacity(model) || candidates.every(s => s.load?.online === false))
    return { owner: false, cause: "room", wait: "Waiting for capacity on the selected routine model." }
  if (!eligible(model)) return owner("The selected model cannot perform this routine. Check the work and provider permissions.")
  return { model }
}

/** Only the exact allowed account, on a server that can take this work now. */
export function preferredRoutineFlash(p: Project, tier: "god" | "helper", eligible: (model: string) => boolean,
  target?: Server): string | undefined {
  if (!allowedFor(p, tier).includes(FLASH_ANGEL)) return
  for (const server of target ? [target] : all("server")) {
    if (server.load?.online && room(server) && "model" in pickScheduleModel(p, tier, FLASH_ANGEL, eligible, server))
      return FLASH_ANGEL
  }
}
