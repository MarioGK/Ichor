import { supportsTask } from "../task-dispatch.ts"
import type { Wait } from "../models.ts"
import { projectProvider } from "../project-providers.ts"
import { answers } from "../rent-models.ts"
import { place, reserve } from "../servers.ts"
import { shopFullest } from "../shop.ts"
import { get } from "../store.ts"
import { ready } from "../t3.ts"
import type { Project, Server } from "../types.ts"

type Seat = { server: Server; release: () => void }
type Flash = (accept: (s: Server) => boolean) => Server | Wait

/** Ask in placement order. Only prepare an unresolved project after checking the other
 * candidates. Repeat placement after each await so that a newly busy slot cannot be taken. */
export async function angelPlace(p: Project, quest: string | undefined, small: boolean, model: string,
  title: string, denied: Set<string>, flash?: Flash): Promise<Seat | Wait> {
  const unknown = new Set<string>(), refreshed = new Set<string>(), enabled = new Set<string>()
  const wait = (why: string): Wait => ({ cause: "room", wait: "The Angel is waiting. " + why })
  for (;;) {
    if (get("project", p.id)?.archived) return { wait: "This workspace is archived." }
    const fullest = !small && !flash ? shopFullest(p)?.id : undefined
    let pending = false
    const fits = (s: Server) => {
      if (denied.has(s.id)) return false
      if (!flash && !supportsTask(s, model)) {
        if (s.rented && answers(s, model) === undefined) pending = true
        return false
      }
      pending = true
      return true
    }
    const choose = (accept: (s: Server) => boolean, ask = true): Server | Wait => {
      const can = (s: Server) => fits(s) && accept(s)
      if (flash) return flash(can)
      const preferred = fullest && place(p, quest, model, s => s.id === fullest && can(s), true)
      if (preferred && !("full" in preferred)) return preferred
      const at = place(p, quest, model, can, ask)
      if (!("full" in at)) return at
      if (at.none) return wait("No allowed server currently offers the selected model. Check the provider settings in T3 Code.")
      if (at.cause === "owner") return { ...wait(at.full), cause: at.cause, owner: true }
      return wait(at.full)
    }
    if (enabled.size) {
      const at = choose(s => enabled.has(s.id), false)
      if (!("wait" in at)) return { server: at, release: reserve(at.id, title) }
    }
    let at = choose(s => !unknown.has(s.id))
    const retry = "wait" in at
    if (retry) at = choose(s => unknown.has(s.id) && !refreshed.has(s.id))
    if ("wait" in at) {
      if (unknown.size) return wait("I could not confirm project access for the selected provider. I will check again.")
      if (denied.size && !pending) return wait("The selected provider is disabled on every available project. Enable it in T3 Code for this workspace on an allowed server.")
      const capacity = choose(() => true, false)
      if ("wait" in capacity) return capacity
      continue
    }
    const s = at
    if (retry) {
      refreshed.add(s.id)
      const release = reserve(s.id, title)
      try { await ready(s, p, true) } catch { continue } finally { release() }
    }
    const state = await projectProvider(s, p, model)
    if (state === "enabled") { unknown.delete(s.id); enabled.add(s.id) }
    else if (state === "disabled") { unknown.delete(s.id); denied.add(s.id) }
    else unknown.add(s.id)
  }
}
