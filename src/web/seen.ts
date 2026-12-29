import { lookKey } from "../reply.ts"
import type { Message, Quest, User } from "../types.ts"

export { lookKey }

export const VISIT_AWAY_MS = 5 * 60_000

export const LOOK_THROTTLE_MS = 2_000

export type Person = Pick<User, "id" | "role"> & { looked?: Record<string, number> }

export type SeenEntry = {
  key: string
  at: number
  message?: Pick<Message, "from" | "by" | "todos">
  quest?: Pick<Quest, "id">
}

export type NewEntries = {
  firstKey?: string
  first?: SeenEntry
  count: number
  entries: SeenEntry[]
}

export type Visit = {
  chatKey: string
  mark: number | undefined
  state: "open" | "quest" | "hidden"
  awayAt?: number
  cameWhileHidden?: boolean
}

export type VisitStep = {
  visit: Visit
  isNew: boolean
}

export type LookState = {
  known?: number
  sent?: number
  wanted?: number
  lastSentAt?: number
}

export type LookAction = {
  state: LookState
  send?: number
  waitMs?: number
}

const isMark = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isPositiveAt = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0
const maxOpt = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b)

export function chatMark(
  me: Person | undefined,
  users: readonly Person[],
  chatKey: string,
): number | undefined {
  if (!me || !chatKey) return undefined
  if (me.role !== "owner") {
    const doc = users.find(u => u.id === me.id)
    const v = doc ? doc.looked?.[chatKey] : me.looked?.[chatKey]
    return isMark(v) ? v : undefined
  }
  let best: number | undefined
  let sawMe = false
  for (const u of users) {
    if (u.id === me.id) sawMe = true
    if (u.role !== "owner" && u.id !== me.id) continue
    const v = u.looked?.[chatKey]
    if (isMark(v) && (best === undefined || v > best)) best = v
  }
  if (!sawMe) {
    const v = me.looked?.[chatKey]
    if (isMark(v) && (best === undefined || v > best)) best = v
  }
  return best
}

export function isOwnMessage(
  me: Pick<User, "id" | "role"> | undefined,
  message: Pick<Message, "from" | "by">,
  users: readonly Pick<User, "id" | "role">[] = [],
): boolean {
  if (!me || message.from !== "you") return false
  if (message.by === me.id) return true
  if (me.role !== "owner") return false
  if (!message.by || message.by === "owner") return true
  return users.some(u => u.id === message.by && u.role === "owner")
}

export function firstNew(
  entries: readonly SeenEntry[],
  mark: number | undefined,
  me: Pick<User, "id" | "role"> | undefined,
  users: readonly Pick<User, "id" | "role">[] = [],
): NewEntries {
  if (!isMark(mark)) return { firstKey: undefined, first: undefined, count: 0, entries: [] }
  const found: SeenEntry[] = []
  for (const entry of entries) {
    if (entry.message === undefined && entry.quest === undefined) continue
    if (!Number.isFinite(entry.at) || !(entry.at > mark)) continue
    if (entry.message && (entry.message.todos?.length || isOwnMessage(me, entry.message, users))) continue
    found.push(entry)
  }
  const first = found[0]
  return { firstKey: first?.key, first, count: found.length, entries: found }
}

export function openVisit(
  prev: Visit | undefined,
  chatKey: string,
  mark: number | undefined,
  now: number,
): VisitStep {
  if (prev && prev.chatKey === chatKey) {
    if (prev.state === "open") return { visit: prev, isNew: false }
    if (prev.state === "quest" && prev.awayAt !== undefined && now - prev.awayAt < VISIT_AWAY_MS) {
      return { visit: { chatKey, mark: prev.mark, state: "open" }, isNew: false }
    }
    if (prev.state === "hidden" && prev.awayAt !== undefined && now - prev.awayAt < VISIT_AWAY_MS && !prev.cameWhileHidden) {
      return { visit: { chatKey, mark: prev.mark, state: "open" }, isNew: false }
    }
  }
  return { visit: { chatKey, mark, state: "open" }, isNew: true }
}

export function leaveVisit(
  visit: Visit | undefined,
  reason: "quest" | "other",
  now: number,
): Visit | undefined {
  if (!visit || reason !== "quest") return undefined
  return { chatKey: visit.chatKey, mark: visit.mark, state: "quest", awayAt: now }
}

export function hideVisit(visit: Visit | undefined, now: number): Visit | undefined {
  if (!visit) return undefined
  if (visit.state === "hidden") return visit
  const awayAt = visit.state === "quest" && visit.awayAt !== undefined ? visit.awayAt : now
  return { chatKey: visit.chatKey, mark: visit.mark, state: "hidden", awayAt, cameWhileHidden: false }
}

export function noteBackgroundArrival(visit: Visit | undefined): Visit | undefined {
  if (!visit || visit.state !== "hidden" || visit.cameWhileHidden) return visit
  return { ...visit, cameWhileHidden: true }
}

export function showVisit(
  visit: Visit | undefined,
  mark: number | undefined,
  now: number,
  somethingCame = false,
): { visit: Visit | undefined; isNew: boolean } {
  if (!visit) return { visit: undefined, isNew: false }
  if (visit.state !== "hidden") return { visit, isNew: false }
  const expired = visit.awayAt !== undefined && now - visit.awayAt >= VISIT_AWAY_MS
  const arrived = Boolean(somethingCame || visit.cameWhileHidden)
  if (expired || arrived) {
    return { visit: { chatKey: visit.chatKey, mark, state: "open" }, isNew: true }
  }
  return { visit: { chatKey: visit.chatKey, mark: visit.mark, state: "open" }, isNew: false }
}

export function syncVisitMark(
  visit: Visit | undefined,
  serverMark: number | undefined,
  localSent: number | undefined,
): Visit | undefined {
  if (!visit || !isMark(serverMark)) return visit
  if (isMark(localSent) && serverMark <= localSent) return visit
  if (isMark(visit.mark) && serverMark <= visit.mark) return visit
  return { ...visit, mark: serverMark }
}

export function seenInOrder(
  newEntries: readonly Pick<SeenEntry, "key" | "at">[],
  onScreen: ReadonlySet<string>,
  reachedEnd: boolean,
): number | undefined {
  if (!newEntries.length) return undefined
  if (reachedEnd) {
    let max = newEntries[0]!.at
    for (let i = 1; i < newEntries.length; i++) {
      if (newEntries[i]!.at > max) max = newEntries[i]!.at
    }
    return max
  }
  let firstUnseen = -1
  for (let i = 0; i < newEntries.length; i++) {
    if (!onScreen.has(newEntries[i]!.key)) {
      firstUnseen = i
      break
    }
  }
  if (firstUnseen === -1) {
    let max = newEntries[0]!.at
    for (let i = 1; i < newEntries.length; i++) {
      if (newEntries[i]!.at > max) max = newEntries[i]!.at
    }
    return max
  }
  if (firstUnseen === 0) return undefined
  let minUnseenAt = newEntries[firstUnseen]!.at
  for (let i = firstUnseen + 1; i < newEntries.length; i++) {
    if (!onScreen.has(newEntries[i]!.key) && newEntries[i]!.at < minUnseenAt) {
      minUnseenAt = newEntries[i]!.at
    }
  }
  let best: number | undefined
  for (let i = 0; i < firstUnseen; i++) {
    const at = newEntries[i]!.at
    if (at < minUnseenAt && (best === undefined || at > best)) best = at
  }
  return best
}

export function createLookState(known?: number): LookState {
  return { known: isPositiveAt(known) ? known : undefined }
}

function decideLook(state: LookState, now: number, immediate: boolean): LookAction {
  const floor = maxOpt(state.known, state.sent)
  if (!isPositiveAt(state.wanted)) return { state }
  if (floor !== undefined && state.wanted <= floor) return { state }
  if (immediate || state.lastSentAt === undefined || now - state.lastSentAt >= LOOK_THROTTLE_MS) {
    const target = state.wanted
    return { state: { ...state, sent: target, lastSentAt: now }, send: target }
  }
  return { state, waitMs: LOOK_THROTTLE_MS - (now - state.lastSentAt) }
}

export function noteLookKnown(state: LookState, serverMark: number | undefined): LookState {
  if (!isPositiveAt(serverMark)) return state
  const known = maxOpt(state.known, serverMark)
  return known === state.known ? state : { ...state, known }
}

export function wantLook(
  state: LookState,
  at: number | undefined,
  now: number,
  immediate = false,
): LookAction {
  const wanted = isPositiveAt(at) ? maxOpt(state.wanted, at) : state.wanted
  const next = wanted === state.wanted ? state : { ...state, wanted }
  return decideLook(next, now, immediate)
}

export function flushLook(state: LookState, now: number, immediate = false): LookAction {
  return decideLook(state, now, immediate)
}

export function lookFailed(state: LookState): LookState {
  return { known: state.known, wanted: state.wanted }
}

export function reconnectLook(
  state: LookState,
  serverMark: number | undefined,
  now: number,
): LookAction {
  const next: LookState = {
    known: isPositiveAt(serverMark) ? serverMark : undefined,
    wanted: state.wanted,
  }
  return decideLook(next, now, true)
}
