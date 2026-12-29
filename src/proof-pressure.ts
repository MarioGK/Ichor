import type { Load } from "./types.ts"

export type Stalls = { memoryFull?: number; cpuSome?: number }
export const PRESSURE_WAIT = "Waiting for worker CPU or memory pressure to drop."
export const pressured = (load?: Load) => !!load && load.at < (load.proofHoldUntil ?? 0)

const percent = (n?: number) => typeof n === "number" && n >= 0 && n <= 100 ? n : 0

export function holdBuilds(load: Load, stalls: Stalls, previous?: Load) {
  const hot = percent(stalls.memoryFull) >= 5 ||
    (percent(stalls.cpuSome) >= 25 && load.load1 >= load.cores * 0.85)
  const until = hot ? load.at + 5_000 : previous?.proofHoldUntil
  if (until && until > load.at) load.proofHoldUntil = until
}
