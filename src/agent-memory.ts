import type { Load } from "./types.ts"

/** What a writing agent takes, measured on gamma on 25 December 2026: 200 to 370 MB itself and about 220 MB for its small helpers. */
export const AGENT_GB = 0.6

/** Memory above the server reserve, before accounting for agents still starting. */
export function memoryHeadroom({ freeGb, totalGb }: Load) {
  return freeGb - Math.min(4, totalGb * 0.2)
}
