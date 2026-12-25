/** What Agent 37 offers and what it costs. Pure, for the loop, the orders and the page. Rates: agent37.com/docs/agents-api/billing.md */

export type RentType = "default" | "vm" | "performance"
export type Size = { type?: RentType; cpu: number; memory_gb: number; disk_gb: number }

const MONTH_HOURS = 730
/** Compute costs more on a machine that does not share its cores. Disk costs the same everywhere. */
const TIMES: Record<RentType, number> = { default: 1, vm: 2.5, performance: 4 }
export const TYPES = Object.keys(TIMES) as RentType[]

/** USD for one hour. Asleep only the disk costs. A type that is not known counts as the dearest one, so that a limit is never passed. */
export function hourly(s: Size, asleep = false): number {
  const compute = asleep ? 0 : (s.cpu * 0.8 + s.memory_gb * 0.7) * (TIMES[s.type ?? "default"] ?? TIMES.performance)
  return (compute + s.disk_gb * 0.08) / MONTH_HOURS
}
