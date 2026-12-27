/**
 * In-memory store, cross-tab Web Locks, quota tracking, snapshot builder,
 * notification bus, and IndexedDB metadata persistence for voice takes.
 */
import { holds } from "../../live.ts"
import { isMemoryOnly, MEMORY_ONLY_NOTE, saveTake, type StoredPiece, type StoredTake } from "../keep.ts"
import { trimOverlap } from "../seam.ts"
import {
  type ActiveSession,
  type DroppedSnapshot,
  QUOTA_KEY,
  QUOTA_MOST_MS,
  type TakeRecord,
  type Voice,
  type VoicePart,
} from "./types.ts"

function readUsedUntil(): number {
  try {
    const at = Number(localStorage.getItem(QUOTA_KEY))
    if (Number.isFinite(at) && at > 0) return Math.min(at, Date.now() + QUOTA_MOST_MS)
  } catch {}
  return 0
}

export const state = {
  takes: new Map<string, TakeRecord>(),
  subscribers: new Set<() => void>(),
  levelListeners: new Set<(loudness: number) => void>(),
  loadedPersons: new Set<string>(),
  loadingPersons: new Map<string, Promise<void>>(),
  storeVersion: 0,
  waitingCache: new Map<string, { ver: number; list: Voice[] }>(),
  active: null as ActiveSession | null,
  startGen: 0,
  inFlightCount: 0,
  last429At: 0,
  recovering429: false,
  globalRetryUntil: 0,
  retryTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  /**
   * Set from an answer with used: true until a real piece succeeds again. Nothing is asked before
   * this time, whatever the network or the page do, and it is kept so that a reload knows it too.
   */
  usedUntil: readUsedUntil(),
  usedSince: 0,
  globalListenersAttached: false,
  tabLocks: new Map<string, () => void>(),
  dropped: null as DroppedSnapshot | null,
  undoTimer: undefined as ReturnType<typeof setTimeout> | undefined,
}

const notifyHooks = new Set<() => void>()

export function onNotify(fn: () => void): () => void {
  notifyHooks.add(fn)
  return () => { notifyHooks.delete(fn) }
}

// --- Cross-tab Web Locks ---

export function holdTabLock(takeId: string) {
  if (state.tabLocks.has(takeId)) return
  const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (!locks?.request) return
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  state.tabLocks.set(takeId, release)
  void locks.request(`ichor-voice:${takeId}`, { mode: "exclusive", ifAvailable: true }, lock => {
    if (!lock) {
      if (state.tabLocks.get(takeId) === release) state.tabLocks.delete(takeId)
      return
    }
    return held
  }).catch(() => {
    if (state.tabLocks.get(takeId) === release) state.tabLocks.delete(takeId)
  })
}

export function releaseTabLock(takeId: string) {
  const rel = state.tabLocks.get(takeId)
  if (!rel) return
  state.tabLocks.delete(takeId)
  rel()
}

export async function isLockedByOtherTab(takeId: string): Promise<boolean> {
  if (state.tabLocks.has(takeId)) return false
  const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (!locks?.request) return false
  try {
    return await locks.request(`ichor-voice:${takeId}`, { mode: "exclusive", ifAvailable: true }, lock => !lock)
  } catch {
    return false
  }
}

// --- Quota state ---

export function setUsedUntil(at: number) {
  state.usedUntil = at
  try {
    if (at) localStorage.setItem(QUOTA_KEY, String(at))
    else localStorage.removeItem(QUOTA_KEY)
  } catch {}
  for (const rec of state.takes.values()) rec.snapshot = buildSnapshot(rec)
  notify()
}

export function quotaUsed(retrySec: number) {
  state.usedSince = Date.now()
  setUsedUntil(Math.max(state.usedUntil, state.usedSince + Math.min(QUOTA_MOST_MS, (retrySec > 0 ? retrySec : 60) * 1000)))
}

/** A real piece succeeded. An answer to a request from before the refusal says nothing about now. */
export function quotaBack(sentAt: number) {
  if (!state.usedUntil || sentAt < state.usedSince) return
  for (const rec of state.takes.values()) {
    for (const p of rec.pieces) if (!p.done) p.nextTryAt = 0
  }
  setUsedUntil(0)
}

// Prevent live.ts from auto-reloading the page during a recording, upload, or memory-only take.
holds.add(() => {
  if (state.active) return true
  for (const t of state.takes.values()) {
    if (t.state === "asking" || t.state === "on" || t.state === "ending" || t.state === "waits") return true
    if (isMemoryOnly() && t.state !== "failed") return true
  }
  return false
})

// --- Level, snapshots, notify, persistence ---

export function emitLevel(loudness: number) {
  const v = loudness <= 0 ? 0 : loudness >= 1 ? 1 : loudness
  for (const fn of state.levelListeners) {
    try { fn(v) } catch {}
  }
}

export function buildSnapshot(rec: TakeRecord): Voice {
  const parts: VoicePart[] = []
  let prevRaw = ""
  const sorted = [...rec.pieces].sort((a, b) => a.n - b.n)

  for (const p of sorted) {
    if (!p.done) {
      if (rec.early && rec.early.n === p.n && rec.early.text.trim()) {
        const trimmed = trimOverlap(prevRaw, rec.early.text, rec.early.overlapped)
        if (trimmed) {
          parts.push({
            text: trimmed,
            ...(rec.early.lang ? { lang: rec.early.lang } : {}),
            firm: false,
          })
        }
      }
      // Hold subsequent pieces until this earlier piece settles so texts stay strictly in speaking order.
      return finalizeSnapshot(rec, parts)
    }
    if (p.rawText?.trim()) {
      const trimmed = trimOverlap(prevRaw, p.rawText, p.overlapped)
      prevRaw = p.rawText
      if (trimmed) {
        parts.push({
          text: trimmed,
          ...(p.lang ? { lang: p.lang } : {}),
          firm: true,
        })
      }
    }
  }

  // All cut pieces so far are done: append live early preview of the currently active utterance if any.
  if (rec.early && rec.early.n >= sorted.length && rec.early.text.trim()) {
    const trimmed = trimOverlap(prevRaw, rec.early.text, rec.early.overlapped)
    if (trimmed) {
      parts.push({
        text: trimmed,
        ...(rec.early.lang ? { lang: rec.early.lang } : {}),
        firm: false,
      })
    }
  }

  return finalizeSnapshot(rec, parts)
}

export function finalizeSnapshot(rec: TakeRecord, parts: VoicePart[]): Voice {
  const why = rec.why || rec.finalWhy || rec.storageNote
  return {
    id: rec.id,
    field: rec.field,
    target: rec.target,
    state: rec.state,
    since: rec.since,
    seconds: rec.seconds,
    parts,
    ...(rec.recording ? { recording: rec.recording } : {}),
    ...(rec.name ? { name: rec.name } : {}),
    ...(rec.peaks?.length ? { peaks: rec.peaks } : {}),
    ...(why ? { why } : {}),
    ...(rec.quiet ? { quiet: true } : {}),
    ...(rec.recordingOnly ? { recordingOnly: true } : {}),
    ...(rec.whole ? { whole: true } : {}),
    ...(rec.resumed ? { resumed: true } : {}),
    ...(state.usedUntil && !rec.recordingOnly && !rec.whole && (rec.state === "on" ? state.usedUntil > Date.now() : rec.state === "ending" || rec.state === "waits")
      ? { later: state.usedUntil }
      : {}),
  }
}

export function notify() {
  state.storeVersion++
  for (const fn of state.subscribers) fn()
  for (const fn of notifyHooks) fn()
}

export function touch(rec: TakeRecord) {
  rec.snapshot = buildSnapshot(rec)
  notify()
}

export function toStoredTake(rec: TakeRecord): StoredTake {
  const pieces: StoredPiece[] = rec.pieces.map(p => ({
    n: p.n,
    startSample: p.startSample,
    endSample: p.endSample,
    overlapped: p.overlapped,
    ...(p.rawText !== undefined ? { text: p.rawText } : {}),
    ...(p.lang !== undefined ? { lang: p.lang } : {}),
    done: p.done,
    ...(p.failed !== undefined ? { failed: p.failed } : {}),
  }))
  return {
    id: rec.id,
    person: rec.person,
    field: rec.field,
    target: rec.target,
    since: rec.since,
    updated: Date.now(),
    seconds: rec.seconds,
    finished: rec.finished,
    textHandled: rec.textHandled,
    recordingOnly: rec.recordingOnly,
    whole: rec.whole,
    ...(rec.mediaType ? { mediaType: rec.mediaType } : {}),
    ...(rec.name ? { mediaName: rec.name } : {}),
    pieces,
    rawSamples: rec.rawSamples,
    mediaCount: rec.mediaSeq,
    ...(rec.finalWhy ? { why: rec.finalWhy } : {}),
    ...(rec.state === "failed" ? { failed: true } : {}),
  }
}

export async function persistTakeMeta(rec: TakeRecord): Promise<void> {
  if (!state.takes.has(rec.id)) return
  const ok = await saveTake(toStoredTake(rec))
  if (!ok && !rec.storageNote && state.takes.has(rec.id)) {
    rec.storageNote = MEMORY_ONLY_NOTE
    touch(rec)
  }
}

// --- Selectors & subscription ---

export function getVoiceForField(field: string, person?: string): Voice | undefined {
  if (state.active && state.active.rec.field === field && (!person || state.active.rec.person === person)) return state.active.rec.snapshot
  let latest: TakeRecord | undefined
  for (const t of state.takes.values()) {
    if (t.field !== field) continue
    if (person && t.person !== person) continue
    if (!latest || t.since >= latest.since) latest = t
  }
  return latest?.snapshot
}

export const subscribe = (fn: () => void) => {
  state.subscribers.add(fn)
  return () => { state.subscribers.delete(fn) }
}

export function getWaitingSnapshot(person: string): Voice[] {
  const cached = state.waitingCache.get(person)
  if (cached && cached.ver === state.storeVersion) return cached.list
  const list = [...state.takes.values()]
    .filter(t => t.person === person)
    .sort((a, b) => a.since - b.since || a.id.localeCompare(b.id))
    .map(t => t.snapshot)
  state.waitingCache.set(person, { ver: state.storeVersion, list })
  return list
}
