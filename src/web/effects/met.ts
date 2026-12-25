/**
 * What one really met today on this device: every effect that played, and why one did not.
 * Kept under "effects-met" for one day. Nothing is sent anywhere.
 */
import type { MomentName, MoveFeel } from "./types.ts"

/** Why a moment was not seen: page in the back, its card not on the page, replaced by a newer one, page changed, or effects off. */
export type Missed = "hidden" | "away" | "newer" | "left" | "off"
type Row = { seen: number } & Partial<Record<Missed, number>>
export type Met = { day: string; moments: Partial<Record<MomentName, Row>>; moves: Partial<Record<MoveFeel, number>> }

const KEY = "effects-met"
export const dayOf = (at = Date.now()) => { const d = new Date(at); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` }
const empty = (): Met => ({ day: dayOf(), moments: {}, moves: {} })

function kept(): Met {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "") as Met
    if (o?.day === dayOf() && o.moments && o.moves) return o
  } catch {}
  return empty()
}

// Only what is new since the last write, so that two open pages do not take each other's numbers away.
let fresh = empty(), timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()
let shown: Met | undefined

function together(): Met {
  const all = kept()
  if (fresh.day !== all.day) return all
  for (const [name, row] of Object.entries(fresh.moments) as [MomentName, Row][]) {
    const to = (all.moments[name] ??= { seen: 0 })
    for (const [k, n] of Object.entries(row) as [keyof Row, number][]) to[k] = (to[k] ?? 0) + n
  }
  for (const [k, n] of Object.entries(fresh.moves) as [MoveFeel, number][]) all.moves[k] = (all.moves[k] ?? 0) + n
  return all
}

function write() {
  clearTimeout(timer)
  timer = undefined
  const all = together()
  fresh = empty()
  try { localStorage.setItem(KEY, JSON.stringify(all)) } catch {}
}

function changed() {
  if (fresh.day !== dayOf()) fresh = empty()
  shown = undefined
  timer ??= setTimeout(write, 1500)
  for (const f of listeners) f()
}

export function metMoment(name: MomentName, how: "seen" | Missed) {
  if (fresh.day !== dayOf()) fresh = empty()
  const row = (fresh.moments[name] ??= { seen: 0 })
  row[how] = (row[how] ?? 0) + 1
  changed()
}

export function metMove(kind: MoveFeel) {
  if (fresh.day !== dayOf()) fresh = empty()
  fresh.moves[kind] = (fresh.moves[kind] ?? 0) + 1
  changed()
}

/** Whether this device counts for the first time today, so that it cannot know what was met before. */
export const firstDay = (() => {
  try {
    const since = localStorage.getItem("effects-met-since") ?? dayOf()
    localStorage.setItem("effects-met-since", since)
    return since === dayOf()
  } catch { return true }
})()

export const met = (): Met => (shown?.day === dayOf() ? shown : (shown = together()))
export const subscribeMet = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f) } }

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { if (timer !== undefined) write() })
  window.addEventListener("storage", e => { if (e.key === KEY) { shown = undefined; for (const f of listeners) f() } })
}
