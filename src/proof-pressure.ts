import type { Load } from "./types.ts"

/** Linux PSI avg10 is the percentage of wall time stalled over ten seconds.
 * Memory "full" means all runnable work was held up at once. CPU "some"
 * can include a single runnable thread, so also require a busy worker. */
export type Stalls = { memoryFull?: number; cpuSome?: number }
export const PRESSURE_WAIT = "Waiting for worker CPU or memory pressure to drop."
export const pressured = (load?: Load) => !!load && load.at < (load.proofHoldUntil ?? 0)

const percent = (n?: number) => typeof n === "number" && n >= 0 && n <= 100 ? n : 0

/** A quiet report from the next two-second tick alone does not reopen the
 * worker. Require a fresh reading beyond a five-second cooldown. */
export function holdBuilds(load: Load, stalls: Stalls, previous?: Load) {
  const hot = percent(stalls.memoryFull) >= 5 ||
    (percent(stalls.cpuSome) >= 25 && load.load1 >= load.cores * 0.85)
  const until = hot ? load.at + 5_000 : previous?.proofHoldUntil
  if (until && until > load.at) load.proofHoldUntil = until
}
