import { plannedBuild } from "../proof-build.ts"
import { PRESSURE_WAIT } from "../proof-pressure.ts"
import { buildSlots } from "../proving.ts"
import { began, freeForTest, hot, shopOpen, shopServers, takeOwnShop } from "../shop.ts"
import { get } from "../store.ts"
import type { Project, Quest, Server } from "../types.ts"

const ready = (s: Server, build?: boolean) => !s.rented && !hot(s) && (s.load?.freeGb ?? 0) >= 4 && (!build || buildSlots(s) > 0)

/** Inspection never books or preempts the alternate worker. */
export function spareCompiler(p: Project) {
  const project = get("project", p.id)
  return !!project && !project.archived && freeForTest(project, s => ready(s, true))
}

export function spareWorkshop(p: Project, s: Server, label: string, build?: boolean) {
  if (!shopOpen(s) || !ready(s, build)) return
  return takeOwnShop(p, label, undefined, s.id)
}

/** A pressure refusal ends this attempt. Prefer a free owned compiler if
 * there is one. A lost reply or a controller restart can leave a live job. */
export function retryBuild(p: Project, q: Quest, previous: string, label: string) {
  if (q.wait?.key !== "workshop:pressure" || q.wait.owner || !get("server", previous)?.rented) return
  const wait = q.events?.at(-1), start = q.events?.at(-2)
  if (wait?.what !== "waits" || wait.why !== PRESSURE_WAIT || wait.cause !== "room" ||
      start?.what !== "step" || start.step !== "test" || start.server !== previous || start.at < began.from) return
  if (!q.proofs?.some(pr => {
    const build = pr.state === "runs" && pr.what.run && plannedBuild(pr.what.run)
    return build === "dotnet" || build === "bryta-startup"
  })) return
  for (const s of shopServers(p)) {
    const shop = spareWorkshop(p, s, label, true)
    if (shop) return shop
  }
}
