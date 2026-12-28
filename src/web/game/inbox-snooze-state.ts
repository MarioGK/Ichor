/** Filtered Inbox snoozes: pure grouping, local choices, and a deadline-aware clock. */
import { useEffect, useState } from "react"
import type { Need } from "../../needs.ts"
import type { InboxSnooze } from "../../inbox-snooze.ts"
import { snoozeFor } from "../../inbox-snooze.ts"

const HOUR = 60 * 60_000
const MAX_TIMER = 2_147_483_647

const DEADLINE_KEYS = [
  "until", "untilAt", "untilMs", "returnAt", "returnAtMs", "resumeAt", "resumeAtMs",
  "snoozedUntil", "snoozeUntil", "deadline", "wakeAt", "remindAt", "expiresAt",
] as const
const NESTED_KEYS = ["trigger", "schedule", "snooze", "return", "resume", "when", "after"] as const
const FALLBACK_TIME_KEYS = ["at", "time", "when", "value", "date", "timestamp", "due"] as const

function kindOf(value: Record<string, unknown>): string | undefined {
  for (const key of ["kind", "type", "what", "mode", "on"]) {
    const k = value[key]
    if (typeof k === "string" && k.trim()) return k
  }
  return undefined
}

function isTimeKind(kind: string): boolean {
  return /time|until|when|date|snooze|timer|^\s*at\s*$/i.test(kind)
    && !/quest|link|finish|complete|work|answer|event/i.test(kind)
}

function firstNumber(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

function deadlineOf(value: unknown, depth = 0): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (!value || typeof value !== "object" || depth > 4) return undefined
  const obj = value as Record<string, unknown>

  const direct = firstNumber(obj, DEADLINE_KEYS)
  if (direct !== undefined) return direct

  let nestedTrigger = false
  for (const key of NESTED_KEYS) {
    if (!Object.hasOwn(obj, key)) continue
    const nested = obj[key]
    if (typeof nested === "number" && Number.isFinite(nested)) {
      if (key === "when") return nested
      continue
    }
    if (!nested || typeof nested !== "object") continue
    nestedTrigger = true
    const nestedObj = nested as Record<string, unknown>
    const kind = kindOf(nestedObj)
    if (kind && !isTimeKind(kind)) continue
    const deadline = deadlineOf(nestedObj, depth + 1)
    if (deadline !== undefined) return deadline
  }
  if (nestedTrigger) return undefined

  const kind = kindOf(obj)
  if (kind && !isTimeKind(kind)) return undefined
  if (typeof obj.quest === "string" && obj.quest) return undefined
  return firstNumber(obj, FALLBACK_TIME_KEYS)
}

function sameNeed(record: unknown, need: Need): boolean {
  if (!record || typeof record !== "object") return false
  const obj = record as Record<string, unknown>
  for (const key of ["key", "need", "needKey", "target", "entry", "id", "ref", "for"]) {
    const value = obj[key]
    if (typeof value === "string" && value === need.key) return true
  }
  if (need.question && obj.question === need.question
    && (!obj.quest || obj.quest === need.quest) && (!obj.project || obj.project === need.project)) return true
  if (need.message && obj.message === need.message) return true
  return false
}

function deadlineFor(need: Need, snooze: unknown, records: readonly InboxSnooze[] | undefined, now: number): number | undefined {
  const direct = deadlineOf(snooze)
  if (direct !== undefined && direct > now) return direct
  for (const record of records ?? []) {
    if (!sameNeed(record, need)) continue
    const deadline = deadlineOf(record)
    if (deadline !== undefined && deadline > now) return deadline
  }
  return undefined
}

/** Split only currently visible eligible needs; expired, settled, hidden or stale records never add a question. */
export function splitSnoozes(
  visible: readonly Need[],
  records: readonly InboxSnooze[] | undefined,
  now: number,
): { active: Need[]; snoozed: Need[]; next: number | undefined } {
  const active: Need[] = []
  const snoozed: Need[] = []
  let next: number | undefined
  for (const need of visible) {
    const snooze = snoozeFor(need, records, now)
    if (!snooze) {
      active.push(need)
      continue
    }
    snoozed.push(need)
    const deadline = deadlineFor(need, snooze, records, now)
    if (deadline !== undefined && deadline > now && (next === undefined || deadline < next)) next = deadline
  }
  return { active, snoozed, next }
}

/** Local future choices: this afternoon at 15:00 when still ahead, in an hour, and tomorrow at 09:00. */
export function localSnoozeChoices(now: number): { label: string; until: number }[] {
  if (!Number.isFinite(now)) return []
  const today = new Date(now)
  const afternoon = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 15, 0, 0, 0).getTime()
  const tomorrowMorning = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 9, 0, 0, 0).getTime()
  const candidates = [
    { label: "This afternoon at 15:00", until: afternoon },
    { label: "In an hour", until: now + HOUR },
    { label: "Tomorrow morning at 09:00", until: tomorrowMorning },
  ]
  const seen = new Set<number>()
  const choices: { label: string; until: number }[] = []
  for (const choice of candidates) {
    if (!Number.isFinite(choice.until) || choice.until <= now || seen.has(choice.until)) continue
    seen.add(choice.until)
    choices.push(choice)
  }
  return choices
}

function recordDeadlines(records: readonly InboxSnooze[] | undefined): number[] {
  const out: number[] = []
  for (const record of records ?? []) {
    const deadline = deadlineOf(record)
    if (deadline !== undefined) out.push(deadline)
  }
  return out
}

/** Re-render at the nearest saved deadline, foreground return, resume, reconnect or record change. */
export function useSnoozeNow(records: readonly InboxSnooze[] | undefined, now: number): number {
  const [fresh, setFresh] = useState(now)
  const shown = Math.max(fresh, now)

  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let ceiling = Math.max(now, Date.now())
    const deadlines = recordDeadlines(records)

    function bump(at: number) {
      if (disposed || !Number.isFinite(at)) return
      setFresh(previous => at > previous ? at : previous)
    }

    function schedule() {
      if (disposed) return
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      const base = Math.max(ceiling, Date.now())
      let next: number | undefined
      for (const deadline of deadlines) {
        if (deadline > base && (next === undefined || deadline < next)) next = deadline
      }
      if (next === undefined) return
      const remaining = next - base
      const bounded = remaining > MAX_TIMER
      timer = setTimeout(() => {
        timer = undefined
        if (disposed) return
        if (bounded) {
          ceiling = Math.max(ceiling, Date.now())
          bump(ceiling)
          schedule()
          return
        }
        ceiling = Math.max(ceiling, Date.now(), next)
        bump(ceiling)
        schedule()
      }, Math.max(0, Math.min(remaining, MAX_TIMER)))
    }

    function wake() {
      if (disposed) return
      if (typeof document !== "undefined" && document.hidden) return
      ceiling = Math.max(ceiling, Date.now())
      bump(ceiling)
      schedule()
    }

    bump(ceiling)
    schedule()

    if (typeof document !== "undefined") document.addEventListener("visibilitychange", wake)
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", wake)
      window.addEventListener("online", wake)
    }
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", wake)
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", wake)
        window.removeEventListener("online", wake)
      }
    }
  }, [records, now])

  return shown
}
