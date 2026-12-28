/** Full cold check of be485977d with a 4096 MiB heap, Linux peak RSS in KiB.
 * Round up to 3 GiB to keep at least 256 MiB for growth and helpers. */
const OBSERVED_GB = 2_853_988 / 1024 ** 2
export const COMPILER_GB = 3

/** Charge every live check, including starts on the same report. Settled
 * reports can already include compiler memory. Credit only the aggregate
 * drop in free memory once, never the growth margin or pending agent charges.
 * A host reading cannot attribute that drop to individual processes. */
export function compilerFits(headroom: number, freeGb: number, active: number, measuredStarts: readonly number[]) {
  const drop = Math.max(freeGb, ...measuredStarts) - freeGb
  const included = Math.min(drop, measuredStarts.length * OBSERVED_GB)
  return headroom + included + 1e-9 >= (active + 1) * COMPILER_GB
}
