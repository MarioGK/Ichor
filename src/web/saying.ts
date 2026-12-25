/** What the Gods are saying right now. Apart from the documents, so that a new piece draws only its own line again. */
import { useSyncExternalStore } from "react"

export type Piece = { key: string; end?: true; project?: string; room?: string; at?: number; from?: number; text?: string }
export type Said = { key: string; project: string; room?: string; at: number; text: string }

const NONE: Said[] = []
let now = NONE
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const change = (next: Said[]) => { now = next.length ? next : NONE; for (const f of listeners) f() }

/** Adds a piece. False when it is an end, which waits for `endSaying` so that the real message comes in the same moment. */
export function takePiece(p: Piece): boolean {
  if (p.end) return false
  const old = now.find(s => s.key === p.key), from = p.from ?? 0
  // Something was missed. The next hello brings all of it.
  if (from > (old?.text.length ?? 0)) return true
  const next: Said = { key: p.key, project: p.project ?? "", ...(p.room && { room: p.room }), at: p.at ?? 0, text: (old?.text ?? "").slice(0, from) + (p.text ?? "") }
  change(old ? now.map(s => s === old ? next : s) : [...now, next])
  return true
}
/** Answers that were watched here while they were written. They stay open, although a long one is folded otherwise. */
const watched = new Set<string>()
export const wasSaid = (id: string) => watched.has(id)
/** The real message is here: the words that it replaces, if any. */
export function replaces(m: { id: string; project: string; room?: string; text: string }): string | undefined {
  const s = now.find(s => s.project === m.project && s.room === m.room && (m.text.startsWith(s.text) || (s.text.length >= 40 && m.text.startsWith(s.text.slice(0, 40)))))
  if (s) { watched.add(m.id); if (watched.size > 200) watched.delete(watched.values().next().value!) }
  return s?.key
}
export function endSaying(keys: readonly string[]) { if (now.some(s => keys.includes(s.key))) change(now.filter(s => !keys.includes(s.key))) }
export function forgetSaying() { if (now.length) change(NONE) }
export const useSaying = () => useSyncExternalStore(subscribe, () => now, () => now)
