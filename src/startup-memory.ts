import type { Load } from "./types.ts"

const STALE_MS = 60_000
const REPORT_MS = 2_000 // LOAD_EVERY in hear.py
const MAX_DELAY_MS = 5_000
const RECENT_MS = 12_000 // two polling intervals plus probe time
const SETTLE_MS = 10_000

export function usable(l: Load, now: number) {
  return l.online === true && Number.isSafeInteger(l.at) && l.at > 0 && l.at <= now && now - l.at < STALE_MS &&
    Number.isSafeInteger(l.cores) && l.cores > 0 && Number.isFinite(l.load1) && l.load1 >= 0 &&
    Number.isFinite(l.totalGb) && l.totalGb > 0 && Number.isFinite(l.freeGb) && l.freeGb >= 0 && l.freeGb <= l.totalGb &&
    (l.diskGb === undefined || (Number.isFinite(l.diskGb) && l.diskGb >= 0))
}

type Sample = { load: Load; received: number }
// Only live reports enter this history. Object identity ties the evidence to the
// exact measurement used for admission, even across cache restoration.
const recent = new Map<string, Sample[]>()

export function observe(id: string, previous: Load | undefined, load: Load, timed: boolean) {
  const received = Date.now()
  const history = recent.get(id) ?? []
  const last = history.at(-1)
  if (!usable(load, received) || (timed && (received - load.at > MAX_DELAY_MS ||
      (previous && load.at <= previous.at) || (last && received < last.received)))) {
    recent.delete(id)
    return false
  }
  if (!timed) {
    recent.delete(id)
    return true // legacy reporters still use the full warm-up reservation
  }
  const samples = last && last.load === previous && last.load.totalGb === load.totalGb
    ? history.filter(s => received - s.load.at <= RECENT_MS) : []
  samples.push({ load, received })
  recent.set(id, samples)
  return true
}

/** Both clocks must show a full reporting interval. Waiting without a new
 * measurement cannot satisfy the settling guard. */
export function measured(id: string, load: Load | undefined, started: number, now: number) {
  const samples = recent.get(id)
  const last = samples?.at(-1)
  if (!load || !samples || !last || last.load !== load || now < last.received ||
      now - load.at > RECENT_MS || load.at - started < SETTLE_MS) return false
  return samples.some(s => s.load.at > started && now - s.load.at <= RECENT_MS &&
    load.at - s.load.at >= REPORT_MS && last.received - s.received >= REPORT_MS)
}
