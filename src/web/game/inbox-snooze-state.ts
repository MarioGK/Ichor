/** Filtered Inbox snoozes: pure grouping, local choices, and a deadline-aware clock. */
import { useEffect, useState } from "react"
import type { Need } from "../../needs.ts"
import { snoozeFor, type InboxSnooze } from "../../inbox-snooze.ts"
import { onHello } from "../live.ts"

const HOUR = 60 * 60_000
const MAX_TIMER = 2_147_483_647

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
    const snooze = need.kind === "question" && snoozeFor(need, records, now)
    if (!snooze) {
      active.push(need)
      continue
    }
    snoozed.push(need)
    if (snooze.trigger.kind !== "time") continue
    const deadline = snooze.trigger.until
    if (next === undefined || deadline < next) next = deadline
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

type Clock = {
  page: EventTarget
  tab: EventTarget
  hello: (wake: () => void) => () => void
  now: () => number
  later: (wake: () => void, delay: number) => () => void
}

/** One effect lifetime per snapshot. Re-read wall time even when a timer fires early or after suspension. */
export function watchSnoozes(records: readonly InboxSnooze[], now: number, update: (at: number) => void, clock: Clock) {
  let cancel: (() => void) | undefined
  let disposed = false
  function wake() {
    if (disposed) return
    cancel?.()
    cancel = undefined
    const at = Math.max(now, clock.now())
    if (at > now) {
      now = at
      update(at)
    }
    let next = Infinity
    for (const { trigger } of records) {
      if (trigger.kind === "time" && trigger.until > now) next = Math.min(next, trigger.until)
    }
    if (next < Infinity) cancel = clock.later(wake, Math.min(MAX_TIMER, next - now))
  }

  const off = clock.hello(wake)
  const events: [EventTarget, string][] = [
    [clock.page, "pageshow"], [clock.page, "online"], [clock.page, "focus"],
    [clock.tab, "visibilitychange"], [clock.tab, "resume"],
  ]
  for (const [target, event] of events) target.addEventListener(event, wake)
  wake()
  return () => {
    disposed = true
    cancel?.()
    off()
    for (const [target, event] of events) target.removeEventListener(event, wake)
  }
}

export function useSnoozeNow(records: readonly InboxSnooze[] | undefined, now: number): number {
  const [fresh, setFresh] = useState(now)
  useEffect(() => {
    if (!records?.length) return
    return watchSnoozes(records, now, at => setFresh(previous => Math.max(previous, at)), {
      page: window,
      tab: document,
      hello: onHello,
      now: Date.now,
      later(wake, delay) {
        const timer = setTimeout(wake, delay)
        return () => clearTimeout(timer)
      },
    })
  }, [records, now])
  return Math.max(now, fresh)
}
