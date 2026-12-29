import { adaptiveModel, outOfQuota } from "./adaptive.ts"
import { isStrong } from "./adaptive-route.ts"
import { AGENT_GB, memoryHeadroom } from "./agent-memory.ts"
import { modelList } from "./catalog.ts"
import { plannedRoutineShape } from "./flash-work.ts"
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
import type { Project, Quest, Server, Task } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

export function isLightModel(model: string): boolean {
  const family = familyOf(model)
  return family === "deepseek-flash" || family === "gemini-helium"
}

export function partyPool(p: Project, tasks?: readonly Partial<Task>[]) {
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
  return { workers, available, exact, candidates, catalog, tasks }
}

export type PartyPool = ReturnType<typeof partyPool>

function waveRoutineSlot(
  t: Partial<Task>,
  q: Partial<Quest>,
  siblings: readonly Partial<Task>[] | undefined,
): number {
  const n = Math.max(1, t.n ?? 1)
  const join = t.role === "scout" && !t.files?.length && (t.after?.length ?? 0) >= 2
  if (join) return 0
  if (!siblings?.length || t.n === undefined) return n - 1
  const byN = new Map<number, Partial<Task>>()
  for (const s of siblings) if (s.n !== undefined) byN.set(s.n, s)
  if (!byN.has(t.n)) return n - 1
  const depths = new Map<number, number>()
  const depth = (id: number): number => {
    const seen = depths.get(id)
    if (seen !== undefined) return seen
    depths.set(id, 0)
    const item = byN.get(id)
    let best = 0
    for (const dep of item?.after ?? []) {
      if (byN.has(dep)) best = Math.max(best, 1 + depth(dep))
    }
    depths.set(id, best)
    return best
  }
  const isRepair = t.role === "repair"
  const myDepth = depth(t.n)
  const peers = [...byN.values()]
    .filter(s =>
      (s.role === "repair") === isRepair
      && !s.rule
      && depth(s.n!) === myDepth
      && (s.n === t.n || (!q.small && plannedRoutineShape(s, q))),
    )
    .sort((a, b) => a.n! - b.n!)
  const idx = peers.findIndex(s => s.n === t.n)
  return idx >= 0 ? idx : n - 1
}

export function automaticParty(
  p: Project,
  t: Partial<Task>,
  q: Partial<Quest>,
  routine: (model: string) => boolean,
  pool?: PartyPool,
  skip?: ReadonlySet<string>,
) {
  const primary = p.models.party
  if (!p.allowed?.party?.some(m => m !== primary)) return
  const now = Date.now(), blocked = !!limitUntil(primary, now) || !!atCapacity(primary, now)
  const held = isFlash(primary) && routine(primary)
  if (voiceDeliveryFor(p, primary) === "audio") return
  const resolved = pool ?? partyPool(p)
  const { available, exact, catalog } = resolved
  const candidates = skip?.size ? resolved.candidates.filter(c => !skip.has(c.model)) : resolved.candidates
  const strong = candidates.filter(c => isStrong(c.model)).map(c => c.model)
  const flash = held ? undefined : candidates.find(c => splitModel(c.model).key === FLASH_ANGEL && routine(c.model))
  const helium = candidates.find(c => familyOf(c.model) === "gemini-helium" && routine(c.model))
  const siblings = resolved.tasks ?? (q.id ? all("task").filter(x => x.quest === q.id) : undefined)
  const slot = waveRoutineSlot(t, q, siblings)
  const extraHeliumSlots = (baseModel: string) =>
    helium ? available.reduce((n, w) => n + (exact(w.s, helium.model) && !exact(w.s, baseModel) ? w.slots : 0), 0) : 0

  if (held && !blocked) {
    if (skip?.has(primary)) {
      if (!helium) return
      return {
        model: helium.model,
        why: `Using ${label(helium.model, catalog().models)} because Flash workers are busy and it has room for this focused task.`,
      }
    }
    const extraHelium = extraHeliumSlots(primary)
    if (!helium || extraHelium === 0) return
    const primarySlots = available.reduce((n, w) => n + (exact(w.s, primary) ? w.slots : 0), 0)
    if (primarySlots > 0 && slot % (primarySlots + extraHelium) < primarySlots) return
    const { model, why } = adaptiveModel(p, "routine", { saved: helium.model, models: [primary] })
    if (model === primary) return
    const reason = why ?? "it has room for this focused task"
    return { model, why: `Using ${label(model, catalog().models)} because ${reason}.` }
  }

  if (skip?.size) {
    const alt = flash ?? helium
    if (!alt) return
    return {
      model: alt.model,
      why: `Using ${label(alt.model, catalog().models)} because the preferred worker pool is busy and it has room for this focused task.`,
    }
  }

  const light = !!flash || !!helium, small = light || routine(primary)
  let saved: string | undefined
  if (light) {
    const extraHelium = flash ? extraHeliumSlots(flash.model) : (helium?.slots ?? 0)
    const preferFlash = !!flash && (!helium || extraHelium === 0 || slot % (flash.slots + extraHelium) < flash.slots)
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
