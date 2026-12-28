/** Compact preview of the next three proposed runs for a valid schedule draft. */
import { useEffect, useMemo, useState } from "react"
import { previewRuns } from "../../run-preview.ts"
import type { When } from "../../types.ts"
import { injectStyleOnce } from "../style-once.ts"
import css from "./run-preview.css" with { type: "text" }

injectStyleOnce("run-preview", css)

const numericParts = new Map<string, Intl.DateTimeFormat>()
const displayParts = new Map<string, Intl.DateTimeFormat>()

function getNumericFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = numericParts.get(tz)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
    numericParts.set(tz, fmt)
  }
  return fmt
}

function getDisplayFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = displayParts.get(tz)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
    })
    displayParts.set(tz, fmt)
  }
  return fmt
}

/** Formats an instant in `tz` with weekday, date, year, 24-hour time, and numeric UTC offset. */
function formatPreviewTime(at: number, tz: string): string {
  const sec = Math.floor(at / 1000) * 1000
  const date = new Date(sec)
  let y = 0
  let mo = 0
  let d = 0
  let h = 0
  let mi = 0
  let s = 0
  for (const part of getNumericFormatter(tz).formatToParts(date)) {
    if (part.type === "year") y = Number(part.value)
    else if (part.type === "month") mo = Number(part.value)
    else if (part.type === "day") d = Number(part.value)
    else if (part.type === "hour") h = Number(part.value) === 24 ? 0 : Number(part.value)
    else if (part.type === "minute") mi = Number(part.value)
    else if (part.type === "second") s = Number(part.value)
  }
  const diffMin = Math.round((Date.UTC(y, mo - 1, d, h, mi, s) - sec) / 60_000)
  const sign = diffMin < 0 ? "-" : "+"
  const absMin = Math.abs(diffMin)
  const offH = String(Math.floor(absMin / 60)).padStart(2, "0")
  const offM = String(absMin % 60).padStart(2, "0")
  const hh = String(h).padStart(2, "0")
  const mm = String(mi).padStart(2, "0")

  let weekday = ""
  let day = String(d)
  let month = String(mo)
  let year = String(y)
  for (const part of getDisplayFormatter(tz).formatToParts(date)) {
    if (part.type === "weekday") weekday = part.value
    else if (part.type === "day") day = part.value
    else if (part.type === "month") month = part.value
    else if (part.type === "year") year = part.value
  }
  return `${weekday}, ${day} ${month} ${year}, ${hh}:${mm} UTC${sign}${offH}:${offM}`
}

function scheduleKey(when: When): string {
  if (!when || typeof when !== "object") return "invalid"
  const days = Array.isArray(when.days) ? [...when.days].sort((a, b) => a - b).join(",") : ""
  const raw = when as { at?: unknown; every?: unknown; from?: unknown; to?: unknown }
  if (raw.at !== undefined && raw.every !== undefined) {
    return `both:${days}:${String(raw.at)}:${String(raw.every)}`
  }
  if (raw.at !== undefined) return `at:${days}:${String(raw.at)}`
  if (raw.every !== undefined) {
    return `every:${days}:${String(raw.every)}:${String(raw.from ?? "")}:${String(raw.to ?? "")}`
  }
  return `bad:${days}`
}

type PreviewRow = {
  at: number
  iso: string
  label: string
  note?: string
}

type PreviewResult =
  | { ok: true; runs: PreviewRow[] }
  | { ok: false }

/** Displays the next three proposed runs for `when` in `tz`, refreshing at minute boundaries when `now` is omitted. */
export function RunPreview({
  when,
  tz,
  now,
}: {
  when: When
  tz: string
  now?: number
}) {
  const isLive = now === undefined
  const [liveNow, setLiveNow] = useState<number>(() => now ?? Date.now())

  useEffect(() => {
    if (!isLive) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let active = true
    const scheduleNext = () => {
      const current = Date.now()
      const delay = 60_000 - (current % 60_000) + 50
      timer = setTimeout(() => {
        if (!active) return
        setLiveNow(Date.now())
        scheduleNext()
      }, delay)
    }
    scheduleNext()
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [isLive])

  const trimmedTz = tz.trim()
  const after = now ?? liveNow
  const key = scheduleKey(when)

  const result = useMemo<PreviewResult>(() => {
    if (!trimmedTz || !Number.isFinite(after)) return { ok: false }
    try {
      const rows = previewRuns(when, trimmedTz, after)
      if (!Array.isArray(rows) || rows.length === 0) return { ok: false }
      const validated: PreviewRow[] = rows.slice(0, 3).map(row => {
        if (!row || !Number.isFinite(row.at)) throw new Error("Invalid preview timestamp")
        const note = row.note?.trim() || undefined
        return {
          at: row.at,
          iso: new Date(row.at).toISOString(),
          label: formatPreviewTime(row.at, trimmedTz),
          note,
        }
      })
      return { ok: true, runs: validated }
    } catch {
      return { ok: false }
    }
    // `key` captures every schedule field so unrelated draft edits do not recompute previews.
  }, [key, trimmedTz, after])

  return (
    <section className="run-preview" data-run-preview="" aria-label="Next three runs">
      <div className="run-preview-head">
        <span className="run-preview-title">Next three runs</span>
        {trimmedTz && <span className="run-preview-tz">{trimmedTz}</span>}
      </div>
      <p className="run-preview-sub">Proposed schedule times (also shown when paused).</p>
      {result.ok ? (
        <ol className="run-preview-list">
          {result.runs.map((run, i) => (
            <li
              key={`${i}-${run.at}`}
              className="run-preview-item"
              data-has-note={run.note ? "" : undefined}
            >
              <time className="run-preview-time" dateTime={run.iso}>{run.label}</time>
              {run.note && <p className="run-preview-note">{run.note}</p>}
            </li>
          ))}
        </ol>
      ) : (
        <p className="run-preview-empty" role="status">
          Could not calculate proposed runs for this schedule. Check the time and time zone.
        </p>
      )}
    </section>
  )
}
