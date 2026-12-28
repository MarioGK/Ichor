/** Pure local-time conversion, ETA revision formatting, deadline warning, and quest.watch reply parsing. */
import type { QuestEta } from "../status.ts"
import type { Answer } from "./live.ts"

export type EtaRevision = {
  fromAt: number
  toAt: number
  reason?: string
}

export type QuestEtaWithWatch = QuestEta & {
  blockerN?: number
  revision?: EtaRevision
}

export type WatchState = {
  watching: boolean
  deadlineAt: number | null
}

const pad2 = (n: number) => String(n).padStart(2, "0")
const normText = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

/** Epoch milliseconds to local "YYYY-MM-DDTHH:mm" for datetime-local without UTC date shifts. */
export function epochToLocalInput(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ""
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Local "YYYY-MM-DDTHH:mm" (optionally with :ss) to epoch ms, rejecting invalid calendar dates and DST gaps. */
export function localInputToEpoch(raw: string): number | null {
  const s = raw.trim()
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = m[6] !== undefined ? Number(m[6]) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const d = new Date(year, month - 1, day, hour, minute, second, 0)
  if (
    d.getFullYear() !== year
    || d.getMonth() !== month - 1
    || d.getDate() !== day
    || d.getHours() !== hour
    || d.getMinutes() !== minute
    || d.getSeconds() !== second
  ) return null
  const ms = d.getTime()
  return Number.isFinite(ms) ? ms : null
}

/** Human-readable date and time in the viewer's local timezone. */
export function formatLocalTime(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ""
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d)
}

/** Human-readable clock time in the viewer's local timezone. */
export function formatLocalClock(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ""
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(d)
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return da.getFullYear() === db.getFullYear()
    && da.getMonth() === db.getMonth()
    && da.getDate() === db.getDate()
}

/** Format QuestEta.revision as previous/revised local times plus signed minute change, with reason only when supplied and not duplicated by longer text. */
export function formatEtaRevision(
  rev: EtaRevision | undefined,
  longer?: string,
): { text: string; deltaMinutes: number; reasonShown: boolean } | null {
  if (!rev || !Number.isFinite(rev.fromAt) || !Number.isFinite(rev.toAt)) return null
  const sameDay = sameLocalDay(rev.fromAt, rev.toAt)
  const from = sameDay ? formatLocalClock(rev.fromAt) : formatLocalTime(rev.fromAt)
  const to = sameDay ? formatLocalClock(rev.toAt) : formatLocalTime(rev.toAt)
  if (!from || !to) return null
  const deltaMinutes = Math.round((rev.toAt - rev.fromAt) / 60_000)
  const diff = deltaMinutes === 0
    ? "0 min"
    : `${deltaMinutes > 0 ? "+" : "−"}${Math.abs(deltaMinutes)} min`
  const rawReason = rev.reason?.trim() ?? ""
  const cleanReason = rawReason.replace(/[.!?]+$/, "")
  const normReason = normText(cleanReason)
  const normLonger = normText((longer ?? "").replace(/^takes longer:\s*/i, ""))
  const duplicated = !!normReason && !!normLonger && (normLonger.includes(normReason) || normReason.includes(normLonger))
  const reasonShown = !!cleanReason && !duplicated
  const base = `Was ${from}, now ${to} (${diff})`
  return {
    text: reasonShown ? `${base} because ${cleanReason}.` : `${base}.`,
    deltaMinutes,
    reasonShown,
  }
}

export type DeadlineWarning = {
  kind: "overdue" | "late" | "risk"
  minutes: number
  blockerN?: number
  lead: string
  tail: string
}

/** Compare a local deadline timestamp against the current forecast, naming blockerN when present. */
export function deadlineWarning(
  deadlineAt: number | null,
  est: QuestEtaWithWatch | undefined,
  now: number,
): DeadlineWarning | null {
  if (deadlineAt === null || !Number.isFinite(deadlineAt)) return null
  const blockerN = typeof est?.blockerN === "number" && Number.isFinite(est.blockerN) ? est.blockerN : undefined
  if (deadlineAt <= now) {
    const minutes = Math.max(1, Math.round((now - deadlineAt) / 60_000))
    return {
      kind: "overdue",
      minutes,
      blockerN,
      lead: blockerN !== undefined
        ? `Past deadline by ${minutes} min while waiting for `
        : `Past deadline by ${minutes} min.`,
      tail: blockerN !== undefined ? "." : "",
    }
  }
  if (!est?.known) return null
  const forecastMs = est.atMostOnly ? est.high : est.middle
  const forecastAt = now + forecastMs
  const highAt = now + est.high
  if (forecastAt > deadlineAt) {
    const minutes = Math.max(1, Math.round((forecastAt - deadlineAt) / 60_000))
    return {
      kind: "late",
      minutes,
      blockerN,
      lead: blockerN !== undefined
        ? `Forecast slips ${minutes} min past deadline, waiting for `
        : `Forecast slips ${minutes} min past deadline.`,
      tail: blockerN !== undefined ? "." : "",
    }
  }
  if (highAt > deadlineAt) {
    const minutes = Math.max(1, Math.round((highAt - deadlineAt) / 60_000))
    return {
      kind: "risk",
      minutes,
      blockerN,
      lead: blockerN !== undefined
        ? `Upper estimate runs ${minutes} min past deadline, waiting for `
        : `Upper estimate runs ${minutes} min past deadline.`,
      tail: blockerN !== undefined ? "." : "",
    }
  }
  return null
}

/** Validate the {watching, deadlineAt} JSON payload returned by change('quest.watch', ...). */
export function parseWatchReply(a: Answer): { ok: true; state: WatchState } | { ok: false; why: string } {
  if (!a.ok) return { ok: false, why: a.why || "Could not update watch status." }
  try {
    const raw: unknown = a.watch ?? (typeof a.output === "string" ? JSON.parse(a.output) : undefined)
    if (raw === undefined) return { ok: false, why: "Watch reply did not include saved state." }
    if (typeof raw !== "object" || raw === null || !("watching" in raw) || !("deadlineAt" in raw)) {
      return { ok: false, why: "Watch reply was missing saved fields." }
    }
    const rec = raw as { watching: unknown; deadlineAt: unknown }
    if (typeof rec.watching !== "boolean") return { ok: false, why: "Watch reply had an invalid watch flag." }
    if (rec.deadlineAt !== null && (typeof rec.deadlineAt !== "number" || !Number.isFinite(rec.deadlineAt))) {
      return { ok: false, why: "Watch reply had an invalid deadline." }
    }
    return { ok: true, state: { watching: rec.watching, deadlineAt: rec.deadlineAt } }
  } catch {
    return { ok: false, why: "Watch reply could not be read." }
  }
}
