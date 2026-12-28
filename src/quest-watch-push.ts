/** Private references only. No event text, questions or quest titles enter the queue. */
import { sha, type Me } from "./auth.ts"
import { ETA_STEP_MS } from "./eta.ts"
import { privateTable } from "./private-store.ts"
import { deadlineForecast, deadlineStep } from "./quest-deadline-forecast.ts"
import { reconcileWatches, watchEntries, watchView } from "./quest-watch.ts"
import { view } from "./shared.ts"
import { all, get } from "./store.ts"
import type { Change, Happened, Quest } from "./types.ts"

const milestones = {
  planned: "The plan is ready.",
  go: "Work started.",
  judge: "The Angel started reviewing the work.",
  back: "Work went back for a fix.",
  passed: "The Angel passed the work.",
  pushing: "Delivery started.",
  delivered: "The work was delivered.",
  stuck: "Work is stuck.",
  paused: "Work paused.",
  resumed: "Work resumed.",
  stopped: "Work stopped.",
} satisfies Partial<Record<Happened["what"], string>>

type Entry = ReturnType<typeof watchEntries>[number]
type Scope = Pick<Entry, "user" | "project" | "quest" | "generation">
type EventRef = { what: keyof typeof milestones; at: number; occurrence: number }
export type WatchRef = Scope & (EventRef | { what: "deadline"; deadlineAt: number; episode: number })
type Queue = (ref: WatchRef, now: number) => void
export const watchTag = (ref: WatchRef) => "watch-" + sha(JSON.stringify(ref)).slice(0, 24)

function events(q: Quest, since: number) {
  const counts = new Map<string, number>()
  const result: EventRef[] = []
  for (const { what, at } of q.events ?? []) {
    if (at <= since || !Object.hasOwn(milestones, what)) continue
    const key = at + ":" + what
    const occurrence = (counts.get(key) ?? 0) + 1
    counts.set(key, occurrence)
    result.push({ what: what as EventRef["what"], at, occurrence })
  }
  return result
}

// A cursor also consumes events when a device is disabled or absent. Reconnecting
// must never turn yesterday's history into a new notification.
type Cursor = { at: number; counts: Partial<Record<EventRef["what"], number>> }
const cursors = privateTable<Cursor>("watch_cursor")
function observeEvents(scope: Scope, since: number, q: Quest, now: number, queue: Queue) {
  const previous = cursors.get(scope.generation)
  let at = previous?.at ?? since
  let counts = { ...previous?.counts }
  let changed = false
  for (const event of events(q, since)) {
    if (event.at < at || (event.at === at && event.occurrence <= (counts[event.what] ?? 0))) continue
    if (event.at > at) counts = {}
    at = event.at
    counts[event.what] = event.occurrence
    queue({ ...scope, ...event }, now)
    changed = true
  }
  if (changed) cursors.set(scope.generation, { at, counts })
}

// Enabling milestones can rotate the generation without changing an existing deadline.
const deadlineKey = ({ user, project, quest }: Scope) => JSON.stringify([user, project, quest])
const evaluated = new Map<string, { deadlineAt: number; tick: number }>()
export function observeWatches(now: number, queue: Queue, change: Change | "start" | "tick") {
  if (change === "start") {
    reconcileWatches()
    evaluated.clear()
  }
  const entries = watchEntries()
  const tick = Math.floor(now / ETA_STEP_MS)
  const changedProject = typeof change === "string" || "gone" in change ? undefined
    : change.kind === "quest" ? change.doc.project
    : change.kind === "task" ? get("quest", change.doc.quest)?.project
    : change.kind === "project" ? change.doc.id : undefined
  for (const { user, project, quest, generation, watching, deadlineAt, since } of entries) {
    const q = get("quest", quest)
    if (!q) continue
    const scope = { user, project, quest, generation }
    if (watching && (change === "start" || (typeof change !== "string" && change.kind === "quest" &&
        "doc" in change && change.doc.id === quest))) observeEvents(scope, since, q, now, queue)
    if (deadlineAt === null) continue
    const last = evaluated.get(deadlineKey(scope))
    if (last?.deadlineAt === deadlineAt && last.tick === tick && changedProject !== project &&
        !(typeof change !== "string" && "gone" in change)) continue
    observeDeadline(scope, deadlineAt, q, now, queue)
    evaluated.set(deadlineKey(scope), { deadlineAt, tick })
  }
  if (typeof change === "string") {
    const watches = new Set(entries.filter(e => e.watching).map(e => e.generation))
    const active = new Set(entries.filter(e => e.deadlineAt !== null).map(deadlineKey))
    cursors.delWhere((_, key) => !watches.has(key))
    slips.delWhere((_, key) => !active.has(key))
    for (const key of evaluated.keys()) if (!active.has(key)) evaluated.delete(key)
  }
}

type Alert = { title: string; body: string; url: string }
export function watchAlert(me: Me, ref: WatchRef, now: number, pending: boolean): Alert | "pending" | undefined {
  if (me.trying || me.id !== ref.user || (get("user", me.id)?.role === "owner") !== me.owner) return
  const entry = watchEntries(ref.quest).find(e => e.user === me.id && e.project === ref.project && e.generation === ref.generation)
  if (!entry) return
  const prefs = watchView(me.id, ref.quest)
  if (ref.what === "deadline") {
    const slip = slips.get(deadlineKey(ref))
    if (!me.owner || prefs.deadlineAt !== ref.deadlineAt || !slip || slip.deadlineAt !== ref.deadlineAt ||
        slip.episode !== ref.episode || !slip.late) return
  } else if (!prefs.watching) return
  if (pending) return "pending"

  const raw = get("quest", ref.quest)
  const q = raw && view(me, "quest", raw)
  if (!q || q.project !== ref.project) return
  let body: string
  if (ref.what === "deadline") {
    const warning = deadlineWarning(me, q, ref.deadlineAt, now)
    if (!warning) return
    body = warning
  } else {
    if (!events(q, entry.since).some(e =>
      e.at === ref.at && e.what === ref.what && e.occurrence === ref.occurrence)) return
    body = milestones[ref.what]
  }
  return { title: `Q${q.n} · ${q.title}`.replace(/\s+/g, " ").slice(0, 90), body, url: `/#w/${q.project}/quest/${q.id}` }
}

type Slip = { deadlineAt: number; episode: number; late: boolean }
const slips = privateTable<Slip>("watch_slips")
function observeDeadline(scope: Scope, deadlineAt: number, q: Quest, now: number, queue: Queue) {
  const key = deadlineKey(scope)
  const old = slips.get(key)
  const previous = old && old.deadlineAt !== deadlineAt ? { episode: old.episode, late: false } : old
  if (q.state === "delivered" || q.state === "stopped" || q.small) {
    slips.del(key)
    return
  }
  const { episode, late, notify } = deadlineStep(previous, deadlineAt, deadlineForecast(q, now)?.finishAt)
  if (notify) queue({ ...scope, what: "deadline", deadlineAt, episode }, now)
  if (old?.deadlineAt !== deadlineAt || old.late !== late || old.episode !== episode) {
    slips.set(key, { deadlineAt, episode, late })
  }
}

function deadlineWarning(me: Me, q: Quest, deadlineAt: number, now: number) {
  const forecast = deadlineForecast(q, now)
  if (!forecast || forecast.finishAt <= deadlineAt) return
  const minutes = Math.ceil((forecast.finishAt - deadlineAt) / 60_000)
  const blocker = forecast.blockerN
  const waits = blocker !== undefined && all("quest").some(peer => peer.project === q.project && peer.n === blocker && view(me, "quest", peer))
  return `Forecast is ${minutes} min past your deadline.${waits ? ` Waiting for Q${blocker}.` : ""}`
}
