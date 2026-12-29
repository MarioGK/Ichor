/** Cooldown for active remote build polls and pressure waits so quests do not thrash free workshops every two seconds. Pure, no store. */
import type { Quest } from "../types.ts"

/** Wait intervals before re-probing a worker that reported an active build or pressure hold. Adjustable in tests. */
export const candidateTiming = { pollMs: 25_000, pressureMs: 12_000 }

/** True while a quest is waiting on an active compilation on another worker and its cooldown has not elapsed. */
export function candidateCooling(q: Pick<Quest, "wait">, now = Date.now()): boolean {
  return q.wait?.key === "workshop:candidate" && !q.wait.owner && now >= q.wait.at && now - q.wait.at < candidateTiming.pollMs
}

/** True while a quest just hit a worker CPU/memory pressure hold and should let healthy peers take the next turn. */
export function pressureCooling(q: Pick<Quest, "wait">, now = Date.now()): boolean {
  return q.wait?.key === "workshop:pressure" && !q.wait.owner && now >= q.wait.at && now - q.wait.at < candidateTiming.pressureMs
}
