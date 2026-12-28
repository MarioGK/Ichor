/** A full check of b11890178 already used 2 GB partway through. That is a
 * lower bound. Keep another 256 MiB for later growth and helper processes. */
const OBSERVED_GB = 2
export const COMPILER_GB = OBSERVED_GB + 0.25

/** Charge every live check, including starts on the same report. Settled
 * reports can already include compiler memory. Credit only the aggregate
 * drop in free memory once, never the growth margin or pending agent charges.
 * A host reading cannot attribute that drop to individual processes. */
export function compilerFits(headroom: number, freeGb: number, active: number, measuredStarts: readonly number[]) {
  const drop = Math.max(freeGb, ...measuredStarts) - freeGb
  const included = Math.min(drop, measuredStarts.length * OBSERVED_GB)
  return headroom + included + 1e-9 >= (active + 1) * COMPILER_GB
}
