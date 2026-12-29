import { effectiveRental } from "./fleet-change.ts"
import { defaults } from "./rent-sizes.ts"
import { get } from "./store.ts"
import { RENT_WAITS, type RentLimit } from "./rent-words.ts"
import type { Settings } from "./types.ts"

export { defaults }
export const settings = (): Settings => get("settings", "main") ?? { id: "main", rent: defaults }

export function rentOf(project?: string): Settings["rent"] {
  const all = { ...defaults, ...settings().rent }, own = project ? settings().rents?.[project]?.own : undefined
  return effectiveRental(all, own)
}
export const together = () => {
  const r = { ...defaults, ...settings().rent }
  return { day_usd: r.all_day_usd ?? r.day_usd, month_usd: r.all_month_usd ?? r.month_usd }
}

export type Spent = { why: string; owner: boolean; limit?: RentLimit;  shared?: boolean }
const usd = (n: number) => `${+n.toFixed(2)} USD`

export function limitOf(x: { day: number; month: number; more: number; day_usd: number; month_usd: number }, all = false): Spent | undefined {
  const who = all ? "All workspaces together have" : "This workspace has"
  if (x.month + x.more >= x.month_usd) return { why: `${who} used the limit for this month (${usd(x.month_usd)}) for rented machines.`, owner: true, limit: all ? "all" : "month", ...(all && { shared: true }) }
  if (x.day + x.more >= x.day_usd) return { why: `${who} used the limit for one day (${usd(x.day_usd)}) for rented machines. It goes on tomorrow.`, owner: false, limit: all ? "all" : "day", ...(all && { shared: true }) }
}

const EARLY = 0.3
export const paced = (limit: number, gone: number) => limit * (EARLY + (1 - EARLY) * Math.min(1, Math.max(0, gone)))
const DAY = 86_400_000
export function passed(now = Date.now()) {
  const d = new Date(now), first = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
  return { day: (now % DAY) / DAY, month: (now - first) / (next - first) }
}
export function tooEarly(x: { day: number; month: number; more: number; day_usd: number; month_usd: number }, now = Date.now()): Spent | undefined {
  const p = passed(now)
  if (x.day + x.more > paced(x.day_usd, p.day) || x.month + x.more > paced(x.month_usd, p.month))
    return { why: "One machine is awake. Another one would use up the money too early, so it comes later.", owner: false, limit: "pace" }
}

export function rentWait(project: string): string | undefined {
  const s = settings(), limit = s.rents?.[project]?.state?.limit
  return limit && rentOf(project).on && !s.rent_state?.halted ? RENT_WAITS[limit] : undefined
}
