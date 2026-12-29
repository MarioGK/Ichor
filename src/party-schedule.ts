import { adaptiveModel, outOfQuota } from "./adaptive.ts"
import { isStrong } from "./adaptive-route.ts"
import { AGENT_GB, memoryHeadroom } from "./agent-memory.ts"
import { modelList } from "./catalog.ts"
import { isIll } from "./ill.ts"
import { atCapacity } from "./model-capacity.ts"
import { FLASH_ANGEL, isFlash, splitModel } from "./model-list.ts"
import { familyOf, label } from "./model-words.ts"
import { allowedFor, deepSeek, limitUntil } from "./models.ts"
import { exactPartyServer } from "./party-order-route.ts"
import { LEAST_DISK_GB } from "./server-role.ts"
import { takes } from "./servers.ts"
import { usable } from "./startup-memory.ts"
import { all } from "./store.ts"
import type { Project, Server, Task } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

export function partyPool(p: Project) {
  const now = Date.now()
  let list: ReturnType<typeof modelList> | undefined
  const catalog = () => list ??= modelList(now)
  const exact = (s: Server, m: string) => exactPartyServer(s, m, now, catalog())
  const workers = all("server").filter(s => !s.rented && s.on && takes(p, s) && !isIll(s, p.id))
  const available = workers.flatMap(s => {
    const load = s.load
    if (!load || !usable(load, now) || (load.diskGb ?? Infinity) < LEAST_DISK_GB) return []
    const slots = Math.floor(memoryHeadroom(load) / AGENT_GB + 1e-9)
    return slots > 0 ? [{ s, slots }] : []
  })
  const models = p.fallback === "auto" && p.partyOrder !== "configured" ? allowedFor(p, "party") : []
  const candidates = models.flatMap(model => {
    if (limitUntil(model, now) || atCapacity(model, now) || outOfQuota(model) || voiceDeliveryFor(p, model) === "audio") return []
    const slots = available.reduce((n, w) => n + (exact(w.s, model) ? w.slots : 0), 0)
    return slots ? [{ model, slots }] : []
  })
  return { workers, exact, candidates, catalog }
}

export type PartyPool = ReturnType<typeof partyPool>

export function automaticParty(p: Project, t: Partial<Task>, routine: (model: string) => boolean, pool?: PartyPool) {
  const primary = p.models.party
  if (!p.allowed?.party?.some(m => m !== primary)) return
  const now = Date.now(), blocked = !!limitUntil(primary, now) || !!atCapacity(primary, now)
  const held = isFlash(primary) && routine(primary)
  if (voiceDeliveryFor(p, primary) === "audio" || (held && !blocked)) return
  const { candidates, catalog } = pool ?? partyPool(p)
  const strong = candidates.filter(c => isStrong(c.model)).map(c => c.model)
  const flash = held ? undefined : candidates.find(c => splitModel(c.model).key === FLASH_ANGEL && routine(c.model))
  const helium = candidates.find(c => familyOf(c.model) === "gemini-helium" && routine(c.model))
  const light = !!flash || !!helium, small = light || routine(primary)
  let saved: string | undefined
  if (light) {
    const n = Math.max(1, t.n ?? 1)
    const join = t.role === "scout" && !t.files?.length && (t.after?.length ?? 0) >= 2
    const slot = join ? 0 : n - 1
    const preferFlash = flash && (!helium || slot % (flash.slots + helium.slots) < flash.slots)
    saved = preferFlash ? flash.model : helium?.model
  } else if (small) saved = blocked
    ? candidates.find(c => !deepSeek(c.model))?.model
    : primary
  else saved = strong.includes(primary) ? primary : strong[0]
    ?? (outOfQuota(primary) ? candidates.find(c => !deepSeek(c.model))?.model : undefined)
  if (!saved) return
  const models = [flash?.model, helium?.model, ...strong].filter((m): m is string => !!m && m !== saved)
  const { model, why } = adaptiveModel(p, small ? "routine" : "complex", { saved, models })
  if (small && !light && model === primary) return
  const reason = why ?? (light ? "it has room for this focused task" : "it can handle this demanding task")
  return { model, why: `Using ${label(model, catalog().models)} because ${reason}.` }
}
