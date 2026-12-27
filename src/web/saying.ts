/** What the Gods are saying right now. Apart from the documents, so that a new piece draws only its own line again. */
import { useSyncExternalStore } from "react"

export type Piece = { key: string; end?: true; project?: string; questChat?: string; at?: number; from?: number; text?: string }
export type Said = { key: string; project: string; questChat?: string; at: number; text: string }

const NONE: Said[] = []
let now = NONE
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const change = (next: Said[]) => { now = next.length ? next : NONE; for (const f of listeners) f() }

// Keep only manual choices for the lifetime of the page, including row remounts and socket reconnects.
const identity = (project: string, id: string) => JSON.stringify([project, id])
const choices = new Map<string, Map<string | undefined, boolean>>()
function choiceKey(project: string, id: string) {
  const key = identity(project, id)
  const saved = finished.get(key)
  return saved ? identity(project, saved) : key
}
export function messageExpanded(reader: string | undefined, project: string, id: string): boolean | undefined {
  return choices.get(choiceKey(project, id))?.get(reader)
}
export function setMessageExpanded(reader: string | undefined, project: string, id: string, expanded: boolean): void {
  const key = choiceKey(project, id)
  const readers = choices.get(key) ?? new Map<string | undefined, boolean>()
  readers.set(reader, expanded)
  choices.set(key, readers)
}

// End and save can arrive in either order. Keep recent identities without retaining private text.
type Stream = Pick<Said, "project" | "questChat" | "key" | "at">
const ended = new Map<string, Stream>()
const watched = new Map<string, string>()
const finished = new Map<string, string>()
const turnKey = (project: string, questChat: string | undefined, turn: number) => JSON.stringify([project, questChat, turn])
const savedTurns = new Map<string, string>()
function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.set(key, value)
  if (map.size > 200) map.delete(map.keys().next().value!)
}
export const wasSaid = (id: string) => watched.has(id)

function handoff(s: Stream, id: string) {
  const temp = identity(s.project, s.key), saved = identity(s.project, id)
  remember(watched, id, s.key)
  remember(finished, temp, id)
  ended.delete(temp)
  const readers = choices.get(temp)
  if (readers) {
    // A click on the saved row wins over a replay of the stream.
    for (const [reader, value] of choices.get(saved) ?? []) readers.set(reader, value)
    choices.delete(temp)
    choices.set(saved, readers)
  }
  return s.key
}

/** Adds a piece. False when it is an end, which waits for `endSaying` so that the real message comes in the same moment. */
export function takePiece(p: Piece): boolean {
  if (p.end) return false
  const old = now.find(s => s.key === p.key), from = p.from ?? 0
  // Something was missed. The next hello brings all of it.
  if (from > (old?.text.length ?? 0)) return true
  const questChat = p.questChat ?? old?.questChat
  const next: Said = {
    key: p.key,
    project: p.project ?? old?.project ?? "",
    ...(questChat ? { questChat } : {}),
    at: p.at ?? old?.at ?? 0,
    text: (old?.text ?? "").slice(0, from) + (p.text ?? ""),
  }
  const temp = identity(next.project, next.key)
  if (finished.has(temp)) return true
  const turn = turnKey(next.project, next.questChat, next.at)
  const saved = next.at && savedTurns.get(turn)
  if (saved) {
    savedTurns.delete(turn)
    handoff(next, saved)
    return true
  }
  ended.delete(temp)
  change(old ? now.map(s => s === old ? next : s) : [...now, next])
  return true
}
/** Match the run that wrote the reply. Member projections can omit turn. */
export function replaces(m: { id: string; project: string; questChat?: string; text: string; turn?: number; at?: number }): string | undefined {
  const previous = watched.get(m.id)
  if (previous && finished.get(identity(m.project, previous)) === m.id) return previous
  const scopeMatch = (s: { project: string; questChat?: string }) => s.project === m.project && (s.questChat ?? undefined) === (m.questChat ?? undefined)
  const active = now.filter(s => scopeMatch(s) && !finished.has(identity(s.project, s.key)))
  const turn = m.turn ?? Number(/^reply-.*-(\d+)$/.exec(m.id)?.[1])
  if (turn) {
    const matches = [...active, ...ended.values()].filter(s => scopeMatch(s) && s.at === turn)
    if (matches.length === 1) return handoff(matches[0]!, m.id)
    if (!matches.length) {
      remember(savedTurns, turnKey(m.project, m.questChat, turn), m.id)
      return
    }
  }
  const matches = active.filter(s => (!turn || s.at === turn) && (m.at === undefined || s.at <= m.at)
    && s.text && m.text.startsWith(s.text))
  const longest = Math.max(...matches.map(s => s.text.length))
  const candidates = matches.filter(s => s.text.length === longest)
  return candidates.length === 1 ? handoff(candidates[0]!, m.id) : undefined
}

export function endSaying(keys: readonly string[]) {
  const remaining = now.filter(({ key, project, questChat, at }) => {
    if (!keys.includes(key)) return true
    const temp = identity(project, key)
    if (!finished.has(temp)) remember(ended, temp, { key, project, ...(questChat ? { questChat } : {}), at })
    return false
  })
  if (remaining.length !== now.length) change(remaining)
}
export const sayingKeys = () => now.map(s => s.key)
export const stillSaying = (p: Piece) => !finished.has(identity(p.project ?? "", p.key))
export function forgetSaying() { endSaying(sayingKeys()) }
export const useSaying = () => useSyncExternalStore(subscribe, () => now, () => now)

// Chat placement needs the start of a reply, without redrawing the log for every token.
export const streamForMessage = (id: string) => watched.get(id)
export function useStreamKeys(project: string) {
  const snapshot = () => JSON.stringify(now.filter(s => s.project === project).map(s => s.key))
  return useSyncExternalStore(subscribe, snapshot, () => "[]")
}
