const OBSERVED_GB = 2_853_988 / 1024 ** 2
export const COMPILER_GB = 3

export function compilerFits(headroom: number, freeGb: number, active: number, measuredStarts: readonly number[]) {
  const drop = Math.max(freeGb, ...measuredStarts) - freeGb
  const included = Math.min(drop, measuredStarts.length * OBSERVED_GB)
  return headroom + included + 1e-9 >= (active + 1) * COMPILER_GB
}
