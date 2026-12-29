import type { Quest, Task } from "./types.ts"

const MIN = 60_000
export const HOUR = {
  all: 60 * MIN,
  cut: 45 * MIN,
  plan: 15 * MIN, write: 30 * MIN, angel: 20 * MIN,
  look: 3 * MIN,
  add: 20 * MIN,
}

export type Clock = {
  from: number
  again?: number
  held?: boolean
  prerequisites?: { from: number; to?: number }[]
  last?: boolean
  owner?: { from: number; to?: number }[]
}

export const nextHour = (c: Clock | undefined, now = Date.now()): Clock => ({ from: now, ...(c?.again && { again: c.again }), last: true })

export function stillWriting(q: Timed, tasks: Pick<Task, "state" | "run">[], now = Date.now()): boolean {
  if (!q.clock?.last || spent(q, now) >= HOUR.all * 2) return false
  return tasks.some(t => t.state === "running" && !!t.run && !t.run.ended && now - (t.run.asked?.since ?? t.run.started) < HOUR.write)
}

export function asksOwner(q: Pick<Quest, "state" | "help" | "questions">): boolean {
  return ((q.help?.state === "asked" && !!q.help.case) || !!q.questions?.some(x => x.state === "open"))
    && q.state !== "stuck" && q.state !== "paused" && q.state !== "delivered" && q.state !== "stopped"
}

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

export const writeTime = (joins = 0) => HOUR.write + Math.min(joins, 4) * HOUR.write / 3

export function replacedWhy(who: "leader" | "task" | "judge", angel = HOUR.angel): string {
  if (who === "leader") return `The Leader took longer than ${Math.round(HOUR.plan / MIN)} minutes, so another one plans.`
  if (who === "task") return `It took longer than ${Math.round(HOUR.write / MIN)} minutes, so another one goes on with it.`
  return `The Angel took longer than ${Math.round(angel / MIN)} minutes, so another one looks.`
}

const REPLACED_BY_CLOCK = /^(?:The Leader took longer than \d+ minutes, so another one plans\.|It took longer than \d+ minutes, so another one goes on with it\.|The Angel took longer than \d+ minutes, so another one looks\.)$/

export function replacedByClock(why: string | undefined): boolean {
  return !!why && REPLACED_BY_CLOCK.test(why.trim())
}

type Timed = Pick<Quest, "at" | "state" | "events" | "ended"> & { clock?: Clock }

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
    if (paused && e.what !== "resumed" && e.what !== "stopped" && e.what !== "delivered") return
    paused = e.what === "paused"
    if (e.what === "waits" && e.cause === "owner") open(e.at)
    else if (e.what === "paused") open(e.at)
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

export function spent(q: Timed, now = Date.now()): number {
  const from = q.clock?.from ?? q.at, end = q.ended ?? now
  return Math.max(0, end - from - excluded(q, from, end))
}

export const wouldFit = (q: Timed, now = Date.now()) => (q.state === "posted" || q.state === "planning" || q.state === "asking" || q.state === "working") && spent(q, now) < HOUR.add

export function clockSay(q: Timed, now = Date.now()): string {
  const min = Math.round(spent(q, now) / MIN), all = Math.round(HOUR.all / MIN)
  if (q.state === "delivered") return `Live after ${min} ${min === 1 ? "minute" : "minutes"}`
  if (min > all) return `${min} minutes, over its hour`
  return `${min} of ${all} minutes`
}

export function overAt(q: Pick<Quest, "state" | "ended" | "events" | "undo">): number | undefined {
  if (q.state !== "stopped" || !q.undo) return q.ended
  return q.events?.findLast(e => e.what === "stopped")?.at ?? q.undo.at
}
