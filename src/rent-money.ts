/** What a workspace may rent, and why it may not at this moment. No calls and no steps, those are in elastic.ts. */
import { get } from "./store.ts"
import { RENT_WAITS, type RentLimit } from "./rent-words.ts"
import type { Settings } from "./types.ts"

export const defaults: Settings["rent"] = { on: false, most: 2, day_usd: 1, month_usd: 10, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 }
export const settings = (): Settings => get("settings", "main") ?? { id: "main", rent: defaults }

/** The rules of a workspace: its own where it has them, else those for all. The switch for all is above its own one. */
export function rentOf(project?: string): Settings["rent"] {
  const all = { ...defaults, ...settings().rent }, own = project ? settings().rents?.[project]?.own : undefined
  return own ? { ...all, ...own, on: all.on && own.on !== false } : all
}
/**
 * What all workspaces together may spend. Until the owner says something else it is what one may, so that taking over
 * the limits for each workspace does not make everything dearer by itself.
 */
export const together = () => {
  const r = { ...defaults, ...settings().rent }
  return { day_usd: r.all_day_usd ?? r.day_usd, month_usd: r.all_month_usd ?? r.month_usd }
}

export type Spent = { why: string; owner: boolean; limit?: RentLimit; /** It concerns every workspace with the shared key, or all. */ shared?: boolean }
const usd = (n: number) => `${+n.toFixed(2)} USD`

/** Whether `more` USD would cross the limit of a month (needs the owner) or of a day (ends by itself tomorrow). */
export function limitOf(x: { day: number; month: number; more: number; day_usd: number; month_usd: number }, all = false): Spent | undefined {
  const who = all ? "All workspaces together have" : "This workspace has"
  if (x.month + x.more >= x.month_usd) return { why: `${who} used the limit for this month (${usd(x.month_usd)}) for rented machines.`, owner: true, limit: all ? "all" : "month", ...(all && { shared: true }) }
  if (x.day + x.more >= x.day_usd) return { why: `${who} used the limit for one day (${usd(x.day_usd)}) for rented machines. It goes on tomorrow.`, owner: false, limit: all ? "all" : "day", ...(all && { shared: true }) }
}

/** The sentence for a quest that waits because this workspace may rent nothing more now. It names no money, because members read it. */
export function rentWait(project: string): string | undefined {
  const s = settings(), limit = s.rents?.[project]?.state?.limit
  return limit && rentOf(project).on && !s.rent_state?.halted ? RENT_WAITS[limit] : undefined
}
