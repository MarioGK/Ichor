/** Pure schedule parsing, formatting, validation, and DST-safe next-run calculation. Shared by server and page. */
import type { When } from "./types.ts"

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6] as const
export const WEEKDAYS = [1, 2, 3, 4, 5] as const
export const WEEKENDS = [0, 6] as const
export const MIN_EVERY = 15
export const MAX_EVERY = 1440

const HM = /^([01]\d|2[0-3]):([0-5]\d)$/
const IANA = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/

const zoneFormatters = new Map<string, Intl.DateTimeFormat>()
function formatterFor(tz: string) {
  let f = zoneFormatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
    zoneFormatters.set(tz, f)
  }
  return f
}

/** Checks that `tz` is a valid IANA time zone name supported by Intl. */
export function validZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 80 || !IANA.test(tz)) return false
  try {
    formatterFor(tz)
    return true
  } catch {
    return false
  }
}

export function hmToMin(hm: string): number {
  const m = HM.exec(hm)
  if (!m) return -1
  return Number(m[1]) * 60 + Number(m[2])
}

export function minToHm(min: number): string {
  const h = Math.floor(min / 60), m = min % 60
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
}

/** Returns a plain error message when `when` is invalid or too frequent, or undefined when valid. */
export function checkWhen(when: When): string | undefined {
  if (!when || typeof when !== "object") return "Schedule is missing."
  if (!Array.isArray(when.days) || !when.days.length) return "Pick at least one day."
  const seen = new Set<number>()
  for (const d of when.days) {
    if (!Number.isInteger(d) || d < 0 || d > 6) return "Days must be numbers from 0 (Sun) to 6 (Sat)."
    seen.add(d)
  }
  if ("at" in when && "every" in when && when.at !== undefined && when.every !== undefined) {
    return "Choose either a time of day or an interval, not both."
  }
  if ("at" in when && when.at !== undefined) {
    if (typeof when.at !== "string" || !HM.test(when.at)) return "Time must be written as HH:MM."
    return undefined
  }
  if ("every" in when && when.every !== undefined) {
    if (typeof when.every !== "number" || !Number.isFinite(when.every) || when.every < MIN_EVERY) {
      return `At least ${MIN_EVERY} minutes between runs.`
    }
    if (!Number.isInteger(when.every) || when.every > MAX_EVERY) {
      return `Interval must be a whole number of minutes between ${MIN_EVERY} and ${MAX_EVERY}.`
    }
    if (when.from !== undefined && (typeof when.from !== "string" || !HM.test(when.from))) return "Start time must be written as HH:MM."
    if (when.to !== undefined && (typeof when.to !== "string" || !HM.test(when.to))) return "End time must be written as HH:MM."
    if (when.from && when.to && hmToMin(when.from) > hmToMin(when.to)) return "Start time must be before end time."
    return undefined
  }
  return "Give a time of day or an interval."
}

/** Canonicalizes a valid `When` (sorted unique days, omits empty optional fields). */
export function normalizeWhen(when: When): When {
  const days = [...new Set(when.days)].sort((a, b) => a - b)
  if ("at" in when) return { days, at: when.at }
  return { days, every: when.every, ...(when.from ? { from: when.from } : {}), ...(when.to ? { to: when.to } : {}) }
}

// --- DST-safe wall-clock resolution and nextRun ---

type Parts = { y: number; mo: number; d: number; h: number; mi: number; s: number }

function partsOf(ms: number, tz: string): Parts {
  const out: Parts = { y: 0, mo: 0, d: 0, h: 0, mi: 0, s: 0 }
  for (const p of formatterFor(tz).formatToParts(new Date(ms))) {
    if (p.type === "year") out.y = Number(p.value)
    else if (p.type === "month") out.mo = Number(p.value)
    else if (p.type === "day") out.d = Number(p.value)
    else if (p.type === "hour") out.h = Number(p.value) === 24 ? 0 : Number(p.value)
    else if (p.type === "minute") out.mi = Number(p.value)
    else if (p.type === "second") out.s = Number(p.value)
  }
  return out
}

function offsetMs(ms: number, tz: string): number {
  const sec = Math.floor(ms / 1000) * 1000
  const p = partsOf(sec, tz)
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - sec
}

function sameMinute(p: Parts, y: number, mo: number, d: number, h: number, mi: number) {
  return p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi
}

function cmpCivil(p: Parts, y: number, mo: number, d: number, h: number, mi: number) {
  return (p.y - y) || (p.mo - mo) || (p.d - d) || (p.h - h) || (p.mi - mi)
}

/**
 * Resolves a local wall-clock time (Y-M-D h:mi:00) in `tz` to one canonical UTC timestamp:
 * - Normal time: its exact UTC instant.
 * - Ambiguous time (clocks fall back, comes twice): the FIRST occurrence.
 * - Non-existent time (clocks spring forward, skipped): the next existing local time (the transition instant).
 */
export function resolveLocal(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  return resolveMinute(y, mo, d, h, mi, tz).at
}

type Resolution = { at: number; kind: "exact" | "repeated" | "gap" | "missing-date" }

function resolveMinute(y: number, mo: number, d: number, h: number, mi: number, tz: string): Resolution {
  const targetUtc = Date.UTC(y, mo - 1, d, h, mi, 0)
  const guess = targetUtc - offsetMs(targetUtc, tz)
  const probes = [-12, -3, 0, 3, 12]
  const cands = new Set<number>()
  for (const dh of probes) {
    cands.add(targetUtc - offsetMs(guess + dh * 3_600_000, tz))
  }
  const exact: number[] = []
  for (const c of cands) {
    if (sameMinute(partsOf(c, tz), y, mo, d, h, mi)) exact.push(c)
  }
  if (exact.length) return { at: Math.min(...exact), kind: exact.length > 1 ? "repeated" : "exact" }

  // Non-existent wall time (spring forward gap): binary search for the first minute whose local time >= target.
  const sorted = [...cands].sort((a, b) => a - b)
  let lo = sorted[0]!, hi = sorted[sorted.length - 1]!
  // Ensure bracket covers the transition even for unusual offset shifts.
  while (cmpCivil(partsOf(lo, tz), y, mo, d, h, mi) >= 0) lo -= 3_600_000
  while (cmpCivil(partsOf(hi, tz), y, mo, d, h, mi) < 0) hi += 3_600_000
  // Align to whole minutes.
  lo = Math.floor(lo / 60_000) * 60_000
  hi = Math.ceil(hi / 60_000) * 60_000
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 120_000) * 60_000
    if (cmpCivil(partsOf(mid, tz), y, mo, d, h, mi) >= 0) hi = mid
    else lo = mid + 60_000
  }
  // A gap can cross midnight without skipping the entire requested date.
  const missing = cmpCivil(partsOf(lo, tz), y, mo, d, 23, 59) > 0
    && cmpCivil(partsOf(lo - 60_000, tz), y, mo, d, 0, 0) < 0
  return { at: lo, kind: missing ? "missing-date" : "gap" }
}

/** Computes the next due UTC timestamp strictly after `after` (ms) for `when` in IANA time zone `tz`. */
export function nextRun(when: When, tz: string, after: number): number {
  return nextRunDetails(when, tz, after).at
}

/** UTC midnights encode civil dates for calendar arithmetic only. Only at is a run instant. */
export function nextRunDetails(when: When, tz: string, after: number) {
  if (!validZone(tz)) throw new Error(`Unknown time zone: ${tz}`)
  const err = checkWhen(when)
  if (err) throw new Error(err)
  const days = new Set(when.days)
  const start = partsOf(after, tz)
  // Start 1 calendar day before `after`'s local date so timezone boundaries never miss a match.
  const baseDateUtc = Date.UTC(start.y, start.mo - 1, start.d) - 86_400_000

  let best: (Resolution & { day: number; minute: number }) | undefined
  for (let i = 0; i <= 9; i++) {
    const dt = new Date(baseDateUtc + i * 86_400_000)
    const y = dt.getUTCFullYear(), mo = dt.getUTCMonth() + 1, d = dt.getUTCDate()
    if (!days.has(dt.getUTCDay())) continue

    if ("at" in when) {
      const m = hmToMin(when.at)
      const run = resolveMinute(y, mo, d, Math.floor(m / 60), m % 60, tz)
      if (run.at > after && (!best || run.at < best.at)) best = { ...run, day: dt.getTime(), minute: m }
    } else {
      const startMin = when.from ? hmToMin(when.from) : 0
      const endMin = when.to ? hmToMin(when.to) : 1439
      const nextDt = new Date(baseDateUtc + (i + 1) * 86_400_000)
      const nextFirst = days.has(nextDt.getUTCDay())
        ? resolveLocal(nextDt.getUTCFullYear(), nextDt.getUTCMonth() + 1, nextDt.getUTCDate(), Math.floor(startMin / 60), startMin % 60, tz)
        : Number.POSITIVE_INFINITY
      const maxAllowed = nextFirst - MIN_EVERY * 60_000
      let prev = Number.NEGATIVE_INFINITY
      for (let m = startMin; m <= endMin; m += when.every) {
        const run = resolveMinute(y, mo, d, Math.floor(m / 60), m % 60, tz)
        const t = run.at
        if (t > maxAllowed) break
        if (t - prev < MIN_EVERY * 60_000) continue
        prev = t
        if (t > after && (!best || t < best.at)) {
          best = { ...run, day: dt.getTime(), minute: m }
          break
        }
      }
    }
    if (best && i >= 2) break
  }
  if (!best || !Number.isFinite(best.at)) throw new Error("Could not compute next run.")
  return { ...best, startDay: baseDateUtc + 86_400_000 }
}

// --- Plain-word formatting ---

const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
const DAY_PLURAL = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"] as const

function sameDays(a: readonly number[], b: readonly number[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function sayDays(days: number[], sentenceStart: boolean): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  if (sameDays(sorted, ALL_DAYS)) return sentenceStart ? "Every day" : "every day"
  if (sameDays(sorted, WEEKDAYS)) return sentenceStart ? "Every weekday" : "weekdays"
  if (sameDays(sorted, WEEKENDS)) return sentenceStart ? "Every weekend" : "weekends"
  if (sorted.length === 1) return DAY_PLURAL[sorted[0]!]!
  if (sorted.length === 2) return `${DAY_PLURAL[sorted[0]!]!} and ${DAY_PLURAL[sorted[1]!]!}`
  return sorted.map(d => DAY_SHORT[d]!).join(", ")
}

/** Turns a schedule into short, plain English. */
export function sayWhen(when: When): string {
  const sorted = [...new Set(when.days)].sort((a, b) => a - b)
  if ("at" in when) {
    return `${sayDays(sorted, true)} at ${when.at}`
  }
  const every = when.every === 60 ? "Every hour"
    : when.every % 60 === 0 ? `Every ${when.every / 60} hours`
    : `Every ${when.every} minutes`
  const win = when.from || when.to ? ` between ${when.from ?? "00:00"} and ${when.to ?? "23:59"}` : ""
  const dayPart = sameDays(sorted, ALL_DAYS) ? "" : `, ${sayDays(sorted, false)}`
  return `${every}${win}${dayPart}`
}

// --- Plain-word parsing (English and Portuguese) ---

/** Strips combining marks while tracking each normalized char's start index in the original string. */
function normalizeWithMap(raw: string): { text: string; map: number[] } {
  let text = ""
  const map: number[] = []
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    for (let j = 0; j < base.length; j++) {
      text += base[j]
      map.push(i)
    }
  }
  map.push(raw.length)
  return { text, map }
}

const DAY_NAMES: Record<string, number> = {
  sun: 0, sunday: 0, sundays: 0, dom: 0, domingo: 0, domingos: 0,
  mon: 1, monday: 1, mondays: 1, seg: 1, segunda: 1, segundas: 1, "segunda-feira": 1, "segundas-feiras": 1,
  tue: 2, tues: 2, tuesday: 2, tuesdays: 2, ter: 2, terca: 2, tercas: 2, "terca-feira": 2, "tercas-feiras": 2,
  wed: 3, wednesday: 3, wednesdays: 3, qua: 3, quarta: 3, quartas: 3, "quarta-feira": 3, "quartas-feiras": 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, thursdays: 4, qui: 4, quinta: 4, quintas: 4, "quinta-feira": 4, "quintas-feiras": 4,
  fri: 5, friday: 5, fridays: 5, sex: 5, sexta: 5, sextas: 5, "sexta-feira": 5, "sextas-feiras": 5,
  sat: 6, saturday: 6, saturdays: 6, sab: 6, sabado: 6, sabados: 6,
}

const DAY_WORD = "(?:sundays?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|segundas?(?:-feiras?)?|tercas?(?:-feiras?)?|quartas?(?:-feiras?)?|quintas?(?:-feiras?)?|sextas?(?:-feiras?)?|sabados?|domingos?|sun|mon|tues?|wed|thurs?|fri|sat|dom|seg|ter|qua|qui|sex|sab)"

function dayRange(a: number, b: number): number[] {
  const out: number[] = []
  for (let d = a; ; d = (d + 1) % 7) {
    out.push(d)
    if (d === b) break
  }
  return out.sort((x, y) => x - y)
}

/** Matches a day-of-week specifier at `pos` in normalized `s`. */
function matchDays(s: string, pos: number): { days: number[]; end: number } | undefined {
  const sub = s.slice(pos)
  const lead = sub.match(/^(?:(?:on|in|em|nos?|nas?|aos?|as|de|por)\s+)?/)!
  const off = lead[0].length
  const rest = sub.slice(off)

  // Whole-group keywords (weekdays, weekends, every day).
  const group: [RegExp, readonly number[]][] = [
    [/^(?:every\s+weekday|weekdays?|workdays?|business\s+days?|todos?\s+(?:os\s+)?dias?\s+uteis|todo\s+dia\s+util|dias?\s+uteis|dia\s+util)(?![a-z0-9-])/, WEEKDAYS],
    [/^(?:every\s+weekend|weekends?|todos?\s+(?:os\s+)?fi(?:ns|nais)\s+de\s+semana|todo\s+fi(?:m|nal)\s+de\s+semana|fi(?:m|ns|nal|nais)\s+de\s+semana)(?![a-z0-9-])/, WEEKENDS],
    [/^(?:every\s+day|everyday|each\s+day|daily|todos?\s+os\s+dias|todo\s+dia|cada\s+dia|diariamente|diario)(?![a-z0-9-])/, ALL_DAYS],
  ]
  for (const [re, days] of group) {
    const m = rest.match(re)
    if (m) return { days: [...days], end: pos + off + m[0].length }
  }

  // Range: "monday to friday", "mon-fri", "segunda a sexta".
  const rangeRe = new RegExp(`^(?:(?:every|each|todo|toda|todos\\s+os|todas\\s+as)\\s+)?(${DAY_WORD})\\s*(?:-|to|through|thru|a|ate)\\s*(${DAY_WORD})(?![a-z0-9-])`)
  const rm = rest.match(rangeRe)
  if (rm) {
    const a = DAY_NAMES[rm[1]!], b = DAY_NAMES[rm[2]!]
    if (a !== undefined && b !== undefined) return { days: dayRange(a, b), end: pos + off + rm[0].length }
  }

  // List of named days: "mondays and thursdays", "every mon, wed and fri", "toda segunda-feira".
  const listRe = new RegExp(`^(?:(?:every|each|todo|toda|todos\\s+os|todas\\s+as)\\s+)?(${DAY_WORD})(?:(?:\\s*,\\s*|\\s+(?:and|e)\\s+)(?:(?:every|each|todo|toda)\\s+)?${DAY_WORD})*(?![a-z0-9-])`)
  const lm = rest.match(listRe)
  if (lm) {
    const words = lm[0].match(new RegExp(`\\b${DAY_WORD}\\b`, "g")) ?? []
    const nums = [...new Set(words.map(w => DAY_NAMES[w]).filter((n): n is number => n !== undefined))].sort((a, b) => a - b)
    if (nums.length) return { days: nums, end: pos + off + lm[0].length }
  }
  return undefined
}

/** Parses one clock time starting at `pos`. When `bareAllowed` is false, a plain integer like "8" requires a marker (am/pm/h/:MM/at/às). */
function matchClock(s: string, pos: number, bareAllowed: boolean): { hm: string; end: number } | undefined {
  const sub = s.slice(pos)
  const wordTime = sub.match(/^(?:(?:at|as|a|ao)\s+)?(noon|midnight|meio[- ]dia|meia[- ]noite)(?![a-z0-9])/)
  if (wordTime) {
    const w = wordTime[1]!
    return { hm: w === "noon" || w.startsWith("meio") ? "12:00" : "00:00", end: pos + wordTime[0].length }
  }

  const m = sub.match(/^(\d{1,2})(?::(\d{2})|h(\d{2})?)?(?:\s*(am|pm|a\.m\.|p\.m\.|da\s+manha|da\s+tarde|da\s+noite|hrs?|horas?))?(?![a-z0-9:])/)
  if (!m) return undefined
  const rawH = Number(m[1]), rawM = m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? Number(m[3]) : 0
  const hasColon = m[2] !== undefined
  const hasH = m[0].includes("h") && !m[4]?.startsWith("da")
  const suffix = m[4]?.replace(/\s+/g, " ")
  if (!bareAllowed && !hasColon && !hasH && !suffix) return undefined
  if (rawM < 0 || rawM > 59) return undefined

  let h = rawH
  if (suffix === "am" || suffix === "a.m.") {
    if (h < 1 || h > 12) return undefined
    h = h === 12 ? 0 : h
  } else if (suffix === "pm" || suffix === "p.m.") {
    if (h < 1 || h > 12) return undefined
    h = h === 12 ? 12 : h + 12
  } else if (suffix === "da manha") {
    if (h < 1 || h > 12) return undefined
    h = h === 12 ? 0 : h
  } else if (suffix === "da tarde" || suffix === "da noite") {
    if (h < 1 || h > 12) return undefined
    h = h === 12 ? (suffix === "da noite" ? 0 : 12) : h + 12
  } else {
    if (h < 0 || h > 23) return undefined
  }
  return { hm: minToHm(h * 60 + rawM), end: pos + m[0].length }
}

/** Matches an "at <time>" or explicit time expression at `pos`. */
function matchAtTime(s: string, pos: number, afterDays: boolean): { hm: string; end: number } | undefined {
  const sub = s.slice(pos)
  const prep = sub.match(/^(?:at|as|a|ao)\s+/)
  if (prep) {
    const t = matchClock(s, pos + prep[0].length, true)
    if (t) return t
  }
  // Without preposition: allow explicit times (8am, 18:30, 8h, 8h30, noon) or after days if explicit.
  const t = matchClock(s, pos, false)
  if (t) return t
  if (afterDays) {
    const wordTime = sub.match(/^(noon|midnight|meio[- ]dia|meia[- ]noite)(?![a-z0-9])/)
    if (wordTime) return { hm: wordTime[1]!.startsWith("meia") || wordTime[1] === "midnight" ? "00:00" : "12:00", end: pos + wordTime[0].length }
  }
  return undefined
}

/** Matches an interval: "every 2 hours", "every 15 minutes", "hourly", "a cada 2 horas", "de 15 em 15 minutos". */
function matchEvery(s: string, pos: number): { every: number; end: number } | undefined {
  const sub = s.slice(pos)
  const unitOnly = sub.match(/^(?:hourly|every\s+hour|each\s+hour|a\s+cada\s+hora|cada\s+hora|toda\s+hora|de\s+hora\s+em\s+hora)(?![a-z0-9])/)
  if (unitOnly) return { every: 60, end: pos + unitOnly[0].length }

  const minOnly = sub.match(/^(?:every\s+minute|each\s+minute|a\s+cada\s+minuto|cada\s+minuto|todo\s+minuto|de\s+minuto\s+em\s+minuto)(?![a-z0-9])/)
  if (minOnly) return { every: 1, end: pos + minOnly[0].length }

  const m = sub.match(/^(?:(?:every|each|a\s+cada|cada)\s+(\d+)|de\s+(\d+)\s+em\s+(\d+))\s*(hours?|hrs?|horas?|h|minutes?|mins?|minutos?|m|seconds?|secs?|segundos?|s)(?![a-z0-9])/)
  if (!m) return undefined
  const n = Number(m[1] ?? m[2])
  if (m[2] && m[3] && m[2] !== m[3]) return undefined
  if (!Number.isFinite(n) || n <= 0) return undefined
  const u = m[4]!
  const every = u.startsWith("h") ? n * 60
    : u.startsWith("m") ? n
    : n / 60 // seconds -> < 15 when < 900s, caught by checkWhen as too often
  return { every, end: pos + m[0].length }
}

/** Matches a time window: "between 9 and 17", "from 9am to 5pm", "entre 9 e 17", "das 9 às 17". */
function matchWindow(s: string, pos: number): { from: string; to: string; end: number } | undefined {
  const sub = s.slice(pos)
  const head = sub.match(/^(?:between|from|entre|das|de)\s+/)
  if (!head) return undefined
  const t1 = matchClock(s, pos + head[0].length, true)
  if (!t1) return undefined
  const mid = s.slice(t1.end).match(/^\s*(?:and|to|through|thru|until|e|a|as|ate|-)\s*/)
  if (!mid) return undefined
  const t2 = matchClock(s, t1.end + mid[0].length, true)
  if (!t2) return undefined
  return { from: t1.hm, to: t2.hm, end: t2.end }
}

function skipWs(s: string, pos: number) {
  while (pos < s.length && /\s/.test(s[pos]!)) pos++
  return pos
}

/** Tries to parse a schedule starting at `start` in normalized string `s`. Returns the schedule and end index. */
function parseAt(s: string, start: number): { when: When; end: number } | undefined {
  let pos = skipWs(s, start)
  let days: number[] | undefined
  let every: number | undefined
  let at: string | undefined
  let from: string | undefined
  let to: string | undefined

  // Optional leading days ("every weekday ...", "mondays and thursdays ...", "todo dia util ...").
  const d0 = matchDays(s, pos)
  if (d0) {
    days = d0.days
    pos = skipWs(s, d0.end)
    // Skip an optional parenthetical day clarification such as "(Monday to Friday)" or "(Mon-Fri)".
    if (s[pos] === "(") {
      const close = s.indexOf(")", pos + 1)
      if (close > pos + 1) {
        const inner = s.slice(pos + 1, close).trim()
        const innerDays = matchDays(inner, 0)
        if (innerDays && innerDays.end === inner.length) pos = skipWs(s, close + 1)
      }
    }
  }

  // Try interval ("every 2 hours", "a cada 15 minutos").
  const ev = matchEvery(s, pos)
  if (ev) {
    every = ev.every
    pos = skipWs(s, ev.end)
    // Optional trailing window and/or days in either order.
    for (let k = 0; k < 2; k++) {
      if (!from) {
        const w = matchWindow(s, pos)
        if (w) { from = w.from; to = w.to; pos = skipWs(s, w.end); continue }
      }
      if (!days) {
        const d1 = matchDays(s, pos)
        if (d1) { days = d1.days; pos = skipWs(s, d1.end); continue }
      }
      break
    }
    return {
      when: normalizeWhen({ days: days ?? [...ALL_DAYS], every, ...(from ? { from, to } : {}) }),
      end: trimEndWs(s, pos),
    }
  }

  // Try clock time ("at 8", "às 8", "8am", "18:30").
  const t = matchAtTime(s, pos, !!days)
  if (t) {
    at = t.hm
    pos = skipWs(s, t.end)
    // Optional trailing days when none were given before the time ("8am on weekdays", "às 8 nos dias úteis").
    if (!days) {
      const d1 = matchDays(s, pos)
      if (d1) { days = d1.days; pos = skipWs(s, d1.end) }
    }
    return {
      when: normalizeWhen({ days: days ?? [...ALL_DAYS], at }),
      end: trimEndWs(s, pos),
    }
  }

  return undefined
}

function trimEndWs(s: string, end: number) {
  while (end > 0 && /\s/.test(s[end - 1]!)) end--
  return end
}

/**
 * Reads plain words in English or Portuguese and returns `{ when, rest }` or `undefined`.
 * Supports schedules at the start ("every weekday at 8, tell me what is open") or at the end
 * ("tell me what is open every weekday at 8"), or alone ("8am", "todo dia útil às 8").
 */
export function readWhen(input: string): { when: When; rest: string } | undefined {
  if (typeof input !== "string") return undefined
  const raw = input.trim()
  if (!raw) return undefined
  const { text, map } = normalizeWithMap(raw)

  // 1. Try schedule at the start of the sentence.
  const head = parseAt(text, 0)
  if (head) {
    const afterNorm = text.slice(head.end)
    // Must end at string end or a clean boundary (punctuation or whitespace).
    if (!afterNorm || /^[\s,;:\-–—.]/.test(afterNorm)) {
      const rawAfter = raw.slice(map[head.end]!)
      const rest = rawAfter.replace(/^[\s,;:\-–—]+/, "").trim()
      return { when: head.when, rest }
    }
  }

  // 2. Try schedule at the end of the sentence (after a delimiter or whitespace).
  const starts: number[] = []
  for (let i = 1; i < text.length; i++) {
    const prev = text[i - 1]!
    if (/[\s,;:\-–—]/.test(prev) && !/[\s,;:\-–—]/.test(text[i]!)) starts.push(i)
  }
  for (const idx of starts) {
    const tail = parseAt(text, idx)
    if (tail && /^[\s.!?]*$/.test(text.slice(tail.end))) {
      const rest = raw.slice(0, map[idx]!).replace(/[\s,;:\-–—]+$/, "").trim()
      return { when: tail.when, rest }
    }
  }

  return undefined
}
