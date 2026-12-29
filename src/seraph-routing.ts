/** Role selection for Seraphim: use idle allowed DeepSeek Flash capacity in Auto without changing the lead Angel or permissions. */
import { outOfQuota } from "./adaptive.ts"
import { isIll } from "./ill.ts"
import { atCapacity } from "./model-capacity.ts"
import { isFlash, splitModel } from "./model-list.ts"
import { allowedFor, atLimit, type Wait } from "./models.ts"
import { angelHost } from "./server-role.ts"
import { crowd, room } from "./servers.ts"
import { usable } from "./startup-memory.ts"
import { all } from "./store.ts"
import { supportsTask } from "./task-dispatch.ts"
import { routeAngel } from "./task-routing.ts"
import type { Project, Quest, Server } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

function hostHasFlashRoom(p: Project, s: Server, quest: string | undefined, model: string, now: number, checkRoom: boolean): boolean {
  if (!s.on || !angelHost(p, s) || isIll(s, p.id)) return false
  if (!s.load?.online || !usable(s.load, now)) return false
  if (!supportsTask(s, model)) return false
  if (!checkRoom) return true
  const c = crowd(s.id, quest, s.load)
  // Leave the last place free for the lead Angel or other work, matching angelPlace(..., spare: true).
  return room(s, quest, c) > 0 && room(s, undefined, { ...c, agents: c.agents + 1, fresh: c.fresh + 1, memoryPending: c.memoryPending + 1 }) > 0
}

/**
 * In Auto, independent Seraph checks prefer an idle, permitted, non-author DeepSeek Flash route
 * from the workspace's Angel choices. Outside Auto, under overrides, or when no Flash route can
 * run safely, fall back to the ordinary Angel selection.
 */
export function routeSeraph(
  p: Project,
  q: Partial<Quest>,
  built: string[],
  skip?: ReadonlySet<string>,
  eligible?: (model: string) => boolean,
  checkRoom = true,
): { model: string } | Wait {
  const primary = p.models.judge?.trim()
  if (!primary || p.fallback !== "auto" || p.partyOrder === "configured") return routeAngel(p, q, built, skip, eligible)
  if (q.own?.judge?.trim() || q.instead?.judge?.trim()) return routeAngel(p, q, built, skip, eligible)
  if (voiceDeliveryFor(p, primary) === "audio") return routeAngel(p, q, built, skip, eligible)
  // Keep no author self-review intact across all Flash proxy routes.
  if (built.some(isFlash)) return routeAngel(p, q, built, skip, eligible)

  const avoided = new Set(built)
  const now = Date.now()
  const hostOk = eligible ?? ((m: string) => all("server").some(s => hostHasFlashRoom(p, s, q.id, m, now, checkRoom)))
  const flash = allowedFor(p, "judge").find(m =>
    isFlash(m)
    && !skip?.has(m)
    && !avoided.has(splitModel(m).key)
    && !atLimit(m)
    && !atCapacity(m)
    && !outOfQuota(m)
    && voiceDeliveryFor(p, m) !== "audio"
    && hostOk(m),
  )
  return flash ? { model: flash } : routeAngel(p, q, built, skip, eligible)
}
