/** What Agent 37 offers and what it costs. Pure, for the loop, the orders and the page. Rates: agent37.com/docs/agents-api/billing.md */

export type RentType = "default" | "vm" | "performance"
/** What counts until somebody chooses something else: the biggest machine that an account may have at the beginning. */
export const defaults = { on: false, day_usd: 4, month_usd: 30, type: "performance" as RentType, cpu: 8, memory_gb: 32, disk_gb: 40, idle_min: 2, delete_days: 3, use: "both" as "both" | "tests" | "write", always: false, adaptive: false, wait_s: 60 }
/**
 * What a machine beside another one has. Measured on 25 December 2026 with 36 of our own test runs: the biggest took 43 s for
 * $0.0019, this one 82 s for $0.0007. So two of these do the same work for less than half the money, and it fits beside the
 * biggest into the 40 GB that an account may have awake.
 */
export const MORE = { type: "vm" as RentType, cpu: 4, memory_gb: 8, disk_gb: 20 }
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

type Shape = { cpu: number; memory_gb: number; types: RentType[]; /** GB of disk, at least and at most, for each kind. */ disk: Record<RentType, number> }
const DISK_LEAST = 2
/** Everything Agent 37 offers: agent37.com/docs/agents-api/instance-sizing.md */
export const SHAPES: Shape[] = [
  { cpu: 2, memory_gb: 4, types: ["default", "vm", "performance"], disk: { default: 12, vm: 60, performance: 60 } },
  { cpu: 2, memory_gb: 8, types: ["vm"], disk: { default: 0, vm: 100, performance: 0 } },
  { cpu: 4, memory_gb: 8, types: ["default", "vm", "performance"], disk: { default: 20, vm: 100, performance: 100 } },
  { cpu: 4, memory_gb: 16, types: ["default", "vm", "performance"], disk: { default: 40, vm: 100, performance: 100 } },
  { cpu: 4, memory_gb: 32, types: ["default", "vm", "performance"], disk: { default: 80, vm: 100, performance: 100 } },
  { cpu: 8, memory_gb: 32, types: ["vm", "performance"], disk: { default: 0, vm: 100, performance: 100 } },
  { cpu: 8, memory_gb: 64, types: ["vm", "performance"], disk: { default: 0, vm: 100, performance: 100 } },
]
/** Why Agent 37 does not offer this size, or nothing when it does. */
export function notOffered(s: Size): string | undefined {
  const type = s.type ?? "default", shape = SHAPES.find(x => x.cpu === s.cpu && x.memory_gb === s.memory_gb && x.types.includes(type))
  if (!shape) return `Agent 37 has no such machine: ${s.cpu} cores with ${s.memory_gb} GB of memory (${type}).`
  if (s.disk_gb < DISK_LEAST || s.disk_gb > shape.disk[type]) return `This machine can have ${DISK_LEAST} to ${shape.disk[type]} GB of disk.`
}

/** How many hours a day one machine of this size may be awake, by the limit of a day and by that of a month. */
export function fits(r: Size & { day_usd: number; month_usd: number }): { day: number; month: number } {
  const hour = hourly(r)
  return { day: Math.min(24, r.day_usd / hour), month: Math.min(24, r.month_usd / hour / 30) }
}
