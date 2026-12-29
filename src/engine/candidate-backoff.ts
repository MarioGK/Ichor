import type { Quest } from "../types.ts"

export const candidateTiming = { pollMs: 25_000, pressureMs: 12_000 }

export function candidateCooling(q: Pick<Quest, "wait">, now = Date.now()): boolean {
  return q.wait?.key === "workshop:candidate" && !q.wait.owner && now >= q.wait.at && now - q.wait.at < candidateTiming.pollMs
}

export function pressureCooling(q: Pick<Quest, "wait">, now = Date.now()): boolean {
  return q.wait?.key === "workshop:pressure" && !q.wait.owner && now >= q.wait.at && now - q.wait.at < candidateTiming.pressureMs
}
