/**
 * The hour of a quest excludes owner holds and confirmed prerequisite holds. Pure, no store.
 * The hour is never a reason to put something live that is not proven.
 */
import type { Quest, Task } from "./types.ts"

const MIN = 60_000
/** What each step may take before Ichor steps in, in milliseconds. Trials make them short. */
export const HOUR = {
  all: 60 * MIN,
  /** From here on nothing new is begun: what is finished goes to the test, and the rest becomes the next quest. */
  cut: 45 * MIN,
  /** An agent that is at work for longer than this is replaced, once, and the next one goes on with its work. */
  plan: 15 * MIN, write: 30 * MIN, angel: 20 * MIN,
  /** The look at a small quest: then the Angel is asked for what it has seen, and gets as long again to say it. */
  look: 3 * MIN,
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
  /** Intervals during which a prerequisite prevented all work. Older clocks only had held. */
  prerequisites?: { from: number; to?: number }[]
  /** It was started again after it was stuck; when this hour is over too, it gets stuck and is not planned anew. */
  last?: boolean
  /** The times in which a question of the God to the owner was open. */
  owner?: { from: number; to?: number }[]
}

/** The hour of a quest that is started again. What was waited for before, or held it back, never counts in it. */
export const nextHour = (c: Clock | undefined, now = Date.now()): Clock => ({ from: now, ...(c?.again && { again: c.again }), last: true })

/** True while an agent of a quest that was started again still has its minutes to write, within two hours at most. */
export function stillWriting(q: Timed, tasks: Pick<Task, "state" | "run">[], now = Date.now()): boolean {
  if (!q.clock?.last || spent(q, now) >= HOUR.all * 2) return false
  return tasks.some(t => t.state === "running" && !!t.run && !t.run.ended && now - (t.run.asked?.since ?? t.run.started) < HOUR.write)
}

/** True while a question waits for the owner: of an agent, or of the God on a slow or twice-ended step. */
export function asksOwner(q: Pick<Quest, "state" | "help" | "questions">): boolean {
  return ((q.help?.state === "asked" && !!q.help.case) || !!q.questions?.some(x => x.state === "open"))
    && q.state !== "stuck" && q.state !== "paused" && q.state !== "delivered" && q.state !== "stopped"
}

/** Records opening/closing of a God-to-owner question on the clock; returns a new Clock only when something changes. */
export function ownerTime(c: Clock, open: boolean, now = Date.now()): Clock | undefined {
  const list = c.owner ?? []
  const last = list.at(-1)
  if (open) {
    if (!last || last.to !== undefined) return { ...c, owner: [...list, { from: now }] }
    return undefined
  }
  if (last && last.to === undefined) {
    return { ...c, owner: [...list.slice(0, -1), { ...last, to: now }] }
  }
  return undefined
}

/** How long an agent may write. Who joins several finished quests gets more for each: three took 29 minutes on 26 December 2026. */
export const writeTime = (joins = 0) => HOUR.write + Math.min(joins, 4) * HOUR.write / 3

/** Plain reason recorded when the hour clock replaces a slow Leader, builder or Angel. */
export function replacedWhy(who: "leader" | "task" | "judge", angel = HOUR.angel): string {
  if (who === "leader") return `The Leader took longer than ${Math.round(HOUR.plan / MIN)} minutes, so another one plans.`
  if (who === "task") return `It took longer than ${Math.round(HOUR.write / MIN)} minutes, so another one goes on with it.`
  return `The Angel took longer than ${Math.round(angel / MIN)} minutes, so another one looks.`
}

const REPLACED_BY_CLOCK = /^(?:The Leader took longer than \d+ minutes, so another one plans\.|It took longer than \d+ minutes, so another one goes on with it\.|The Angel took longer than \d+ minutes, so another one looks\.)$/

/** Recognises any of the three clock-replacement reasons, with any number of minutes. */
export function replacedByClock(why: string | undefined): boolean {
  return !!why && REPLACED_BY_CLOCK.test(why.trim())
}

type Timed = Pick<Quest, "at" | "state" | "events" | "ended"> & { clock?: Clock }

/** Count the union so a question or pause during a prerequisite hold is excluded only once. */
function excluded(q: Timed, from: number, now: number): number {
  const ranges: [number, number][] = []
  const add = (a: number, b: number) => {
    const start = Math.max(a, from)
    const end = Math.min(b, now)
    if (end > start) ranges.push([start, end])
  }
  let since: number | undefined
  const open = (at: number) => { since ??= at }
  const close = (at: number) => { if (since !== undefined) { add(since, at); since = undefined } }
  const events = q.events ?? []
  let paused = false
  events.forEach((e, i) => {
    // What is added or goes on during a pause does not end it: only going on again, or the end of the quest, does.
    if (paused && e.what !== "resumed" && e.what !== "stopped" && e.what !== "delivered") return
    paused = e.what === "paused"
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
  for (const r of q.clock?.owner ?? []) add(r.from, r.to ?? now)
  for (const r of q.clock?.prerequisites ?? []) add(r.from, r.to ?? now)
  if (!ranges.length) return 0
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let sum = 0
  let [curStart, curEnd] = ranges[0]!
  for (let i = 1; i < ranges.length; i++) {
    const [s, e] = ranges[i]!
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      sum += curEnd - curStart
      curStart = s
      curEnd = e
    }
  }
  sum += curEnd - curStart
  return sum
}

/** How long the quest has taken of its hour. */
export function spent(q: Timed, now = Date.now()): number {
  const from = q.clock?.from ?? q.at, end = q.ended ?? now
  return Math.max(0, end - from - excluded(q, from, end))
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

/** When a quest was over: for one that was taken back the moment it was taken back, for every other one `ended`. For a length use `ended`. */
export function overAt(q: Pick<Quest, "state" | "ended" | "events" | "undo">): number | undefined {
  if (q.state !== "stopped" || !q.undo) return q.ended
  return q.events?.findLast(e => e.what === "stopped")?.at ?? q.undo.at
}
