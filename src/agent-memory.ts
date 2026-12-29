import type { Load } from "./types.ts"

export const AGENT_GB = 0.6

export function memoryHeadroom({ freeGb, totalGb }: Load) {
  return freeGb - Math.min(4, totalGb * 0.2)
}
