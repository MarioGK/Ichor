/**
 * The hour of a quest: at most 60 minutes from posting to live. Only time that waits for the owner does not count. Pure, no store.
 * The hour is never a reason to put something live that is not proven.
 */
import type { Quest } from "./types.ts"

const MIN = 60_000
/** What each step may take before Ichor steps in, in milliseconds. Trials make them short. */
export const HOUR = {
  all: 60 * MIN,
  /** From here on nothing new is begun: what is finished goes to the test, and the rest becomes the next quest. */
  cut: 45 * MIN,
  /** An agent that is at work for longer than this is replaced, once, and the next one goes on with its work. */
  plan: 15 * MIN, write: 30 * MIN, angel: 20 * MIN,
  /** An addition later than this would not fit into the hour any more. */
  add: 20 * MIN,
}

export type Clock = {
  /** When the hour began: with the posting, or with the new hour after "not done in time". */
  from: number
  /** How often it began again. */
  again?: number
  /** It waits for the quest that it builds on, so nothing can be decided about it yet. */
  held?: boolean
}

type Timed = Pick<Quest, "at" | "state" | "events" | "ended"> & { clock?: Clock }

/** Milliseconds since `from` in which it waited for the owner. */
function owners(q: Timed, from: number, now: number): number {
  let sum = 0, since: number | undefined
  const open = (at: number) => { since ??= at }
  const close = (at: number) => { if (since !== undefined) { sum += Math.max(0, at - Math.max(since, from)); since = undefined } }
  const events = q.events ?? []
  events.forEach((e, i) => {
    if (e.what === "waits" && e.cause === "owner") open(e.at)
    else if (e.what === "paused") open(e.at)
    // A plan that needs a yes, and a finished quest that waits for "Go live".
    else if (e.what === "go" || e.what === "pushing" || e.what === "resumed" || e.what === "on" || e.what === "added" || e.what === "delivered" || e.what === "stopped") {
      const last = events[i - 1]
      if ((e.what === "go" && last?.what === "planned") || (e.what === "pushing" && last?.what === "passed")) open(last.at)
      close(e.at)
    }
  })
  if (since === undefined && (q.state === "asking" || q.state === "push?")) open(events.at(-1)?.at ?? now)
  close(now)
  return sum
}

/** How long the quest has taken of its hour. */
export function spent(q: Timed, now = Date.now()): number {
  const from = q.clock?.from ?? q.at, end = q.ended ?? now
  return Math.max(0, end - from - owners(q, from, end))
}

/** Whether something that is added now would still be live within the hour. */
export const wouldFit = (q: Timed, now = Date.now()) => (q.state === "posted" || q.state === "planning" || q.state === "asking" || q.state === "working") && spent(q, now) < HOUR.add

/** In simple words, for the page and the God. */
export function clockSay(q: Timed, now = Date.now()): string {
  const min = Math.round(spent(q, now) / MIN), all = Math.round(HOUR.all / MIN)
  if (q.state === "delivered") return `Live after ${min} ${min === 1 ? "minute" : "minutes"}`
  if (min > all) return `${min} minutes, over its hour`
  return `${min} of ${all} minutes`
}
