import { canRun, modelList } from "./catalog.ts"
import { flashMediaCompatible } from "./flash-work.ts"
import { atCapacity } from "./model-capacity.ts"
import { isFlash, MODEL_SPEC_RE, splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { limitUntil, selectModel, type Wait } from "./models.ts"
import { rentedName } from "./rent-models.ts"
import { takes } from "./servers.ts"
import { all } from "./store.ts"
import type { Preference } from "./task-dispatch.ts"
import { freshServerCatalog } from "./task-routing-match.ts"
import type { Project, Quest, Server, Task } from "./types.ts"

// Recheck on the actual host too. T3 would otherwise approximate an unsupported
// effort or translate an account to a rental proxy.
function listing(s: Server, model: string, list: ReturnType<typeof modelList>, now: number) {
  if (!MODEL_SPEC_RE.test(model) || !s.on || s.load?.online === false) return
  if (s.rented && (s.rented.state !== "awake" || s.rented.drain)) return
  if ((s.proxied || s.rented) && rentedName(model)?.model !== model) return
  if (!canRun(s, model) || !freshServerCatalog(list.servers.find(sc => sc.id === s.id), now)) return
  const { key, level } = splitModel(model)
  const row = list.models.find(m => m.key === key)?.servers.find(r => r.id === s.id)
  if (row?.listed && row.can && (!level || row.levels?.includes(level))) return row
}

export function exactPartyServer(s: Server, model: string) {
  const now = Date.now()
  const row = listing(s, model, modelList(now), now)
  return !!row && (row.until ?? 0) <= now
}

const wait = (wait: string): Wait => ({ wait, owner: true, cause: "owner" })

export function configuredPartyRoute(p: Project, t: Partial<Task> & Preference, q: Partial<Quest>) {
  const wanted = q.own?.party?.trim() || p.models.party
  const now = Date.now(), list = modelList(now)
  const workers = all("server").filter(s => takes(p, s))
  // One account may still have usable quota on another approved host.
  function limit(model: string) {
    const recorded = limitUntil(model, now)
    if (recorded) return recorded
    let reset: number | undefined
    for (const s of workers) {
      const row = listing(s, model, list, now)
      if (!row) continue
      if (!row.until || row.until <= now) return
      reset = Math.min(reset ?? row.until, row.until)
    }
    return reset
  }
  // Select in saved order before checking compatibility. A missing listing or
  // an unsupported payload must never grant permission to move down the list.
  const result = selectModel(p, "party", {
    own: q.own,
    instead: { party: q.instead?.party ?? t.limitAlternative },
  }, limit, m => atCapacity(m, now))
  if ("wait" in result) return result
  const { model } = result
  if (isFlash(model) && !flashMediaCompatible(t, q))
    return wait("Flash needs text-only work. Choose a Party model that supports this media or remove the media.")
  if (!workers.some(s => listing(s, model, list, now)))
    return wait(`No approved worker currently lists ${model} with this effort. Check server access or choose another Party model and effort.`)
  const stands = model !== wanted ? { for: label(wanted, list.models), why: "limit" as const } : undefined
  const source = q.own?.party ? "the quest choice" : "Configured order"
  const modelWhy = stands
    ? `${wanted} from ${source} ${atCapacity(wanted, now) ? "is at capacity" : "reached its limit"}. Using ${model}.`
    : `Using ${model} from ${source}.`
  return { model, modelWhy, modelSource: "owner" as const, rule: undefined, stands }
}
