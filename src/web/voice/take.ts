/**
 * Browser voice recording and transcription engine.
 * Manages one active recording at a time across the page, cuts speech at pauses,
 * sends 16 kHz mono WAV pieces to POST /voice (max 2 in flight, in-order display,
 * one early preview for the first words, retry with backoff), waits out a used-up quota and
 * joins the waiting pieces meanwhile, keeps raw sound in IndexedDB every second,
 * resumes unfinished takes after reload, and cleans up all browser resources on exit.
 */
import { useEffect, useSyncExternalStore } from "react"
import { holds } from "../live.ts"
import { makeId, type Target } from "../outbox.ts"
import { Cutter } from "./cut.ts"
import {
  appendMedia,
  appendPcm,
  isMemoryOnly,
  listTakes,
  MEMORY_ONLY_NOTE,
  readMedia,
  readPcm,
  removeTake,
  saveTake,
  type StoredPiece,
  type StoredTake,
} from "./keep.ts"
import { trimOverlap } from "./seam.ts"
import { chooseRecording, encodeWav, floatToInt16, SAMPLE_RATE } from "./wav.ts"

export type { Target }

export type VoicePart = {
  text: string
  lang?: string
  firm: boolean
}

export type Voice = {
  id: string
  field: string
  target: Target
  state: "asking" | "on" | "ending" | "waits" | "done" | "failed"
  since: number
  seconds: number
  parts: VoicePart[]
  recording?: Blob
  name?: string
  peaks?: number[]
  why?: string
  quiet?: boolean
  whole?: boolean
  resumed?: boolean
  /** The speech service is used up: the text comes by itself, not before this time. */
  later?: number
}

const MAX_IN_FLIGHT = 2
const EARLY_DELAY_MS = 3_200   // the one preview of a take, so that the first words show within ~4.5 s
const EARLY_PAUSE_MS = 200     // no preview once a pause began: the piece itself may be about to go
const QUOTA_KEY = "ichor.voice.usedUntil"
const QUOTA_MOST_MS = 3_600_000
const EARLY_COOLDOWN_429_MS = 30_000
const WORKLET_WATCHDOG_MS = 2_000
const QUIET_MS = 5_000
const FLUSH_INTERVAL_MS = 800
const TICK_INTERVAL_MS = 250
const INTERRUPT_GRACE_MS = 4_000
const UNDO_WINDOW_MS = 10_000
const FETCH_TIMEOUT_MS = 25_000
const DEFAULT_MAX_SECONDS = 600
const MIN_WAV_SAMPLES = Math.round(SAMPLE_RATE * 0.2) // 0.2 s
const MAX_WAV_SAMPLES = Math.round(SAMPLE_RATE * 20)  // 20 s (640 KB < 700 KB)

const WORKLET_URL = "/voice-worklet.js"
const WORKLET_NAME = "ichor-voice"

const WHY_HTTPS = "Open Ichor over HTTPS so the browser can use the microphone."
const WHY_UNSUPPORTED = "This browser cannot record sound; try Chrome or Safari."
const WHY_DENIED = "Microphone access is blocked; allow it in the browser's site settings and try again."
const WHY_NO_MIC = "No microphone was found; plug one in or pick an input device in your system settings."
const WHY_IN_USE = "The microphone is busy in another app; close that app and try again."
const WHY_START_FAIL = "The microphone could not start; check your audio device and try again."
const WHY_ALL_ZERO = "The microphone is sending only silence; check if it is muted or pick another microphone."
const WHY_QUIET = "Nothing heard yet; speak closer to the microphone or check that the right one is chosen."
const WHY_OFFLINE = "No connection. Your recording is safe and the text will come when you are back online."
const WHY_BUSY = "The speech service is busy right now. Trying again by itself."
const WHY_AWAY = "The speech service is away right now. Trying again by itself."
const WHY_NETWORK = "Could not reach Ichor right now. Trying again by itself."
const WHY_LIMIT = "Reached the time limit, so the recording stopped and kept what you said."
const WHY_TRACK_ENDED = "The microphone disconnected, so the recording stopped and kept what you said."
const WHY_INTERRUPTED = "Sound was interrupted, so the recording stopped and kept what you said."

type WakeLockHandle = {
  release(): Promise<void>
  addEventListener?(type: string, fn: () => void): void
}

type PieceRecord = {
  n: number
  startSample: number
  endSample: number
  overlapped: boolean
  samples?: Float32Array
  rawText?: string
  lang?: string
  done: boolean
  failed?: string
  inFlight: boolean
  tries: number
  nextTryAt: number
  abort?: AbortController
}

type EarlyPreview = {
  n: number
  text: string
  lang?: string
  overlapped: boolean
}

type TakeRecord = {
  id: string
  person: string
  field: string
  target: Target
  state: Voice["state"]
  since: number
  seconds: number
  whole: boolean
  resumed: boolean
  quiet: boolean
  why?: string
  finalWhy?: string
  storageNote?: string
  name?: string
  recording?: Blob
  peaks?: number[]
  mediaType?: string
  pieces: PieceRecord[]
  early?: EarlyPreview
  rawSamples: number
  pcmSeq: number
  mediaSeq: number
  finished: boolean
  textHandled?: boolean
  recordingReady: boolean
  snapshot: Voice
}

type ActiveSession = {
  gen: number
  rec: TakeRecord
  mostSec: number
  cutter: Cutter
  stream?: MediaStream
  ctx?: AudioContext
  source?: MediaStreamAudioSourceNode
  worklet?: AudioWorkletNode
  muteGain?: GainNode
  recorder?: MediaRecorder
  wakeLock?: WakeLockHandle
  pcmAll: Float32Array[]
  pcmPending: Float32Array[]
  mediaBlobs: Blob[]
  mediaBuffers: { data: ArrayBuffer; type: string }[]
  mediaWritePromises: Promise<void>[]
  recorderStopped: boolean
  recorderFailed: boolean
  gotWorkletFrame: boolean
  allSamplesZero: boolean
  lastHeardAt: number
  previewed: boolean
  earlyInFlight: boolean
  earlyAbort?: AbortController
  tickTimer?: ReturnType<typeof setInterval>
  flushTimer?: ReturnType<typeof setInterval>
  workletWatchdog?: ReturnType<typeof setTimeout>
  interruptTimer?: ReturnType<typeof setTimeout>
  cleanupListeners: (() => void)[]
  stopping: boolean
}

type DroppedSnapshot = {
  rec: TakeRecord
  pcm: Float32Array
  media: { data: ArrayBuffer; type: string }[]
  at: number
}

// --- Module state ---

const takes = new Map<string, TakeRecord>()
const subscribers = new Set<() => void>()
const levelListeners = new Set<(loudness: number) => void>()
const loadedPersons = new Set<string>()
const loadingPersons = new Map<string, Promise<void>>()

let storeVersion = 0
const waitingCache = new Map<string, { ver: number; list: Voice[] }>()

let active: ActiveSession | null = null
let startGen = 0
let inFlightCount = 0
let last429At = 0
let recovering429 = false
let globalRetryUntil = 0
let retryTimer: ReturnType<typeof setTimeout> | undefined
/**
 * Set from an answer with used: true until a real piece succeeds again. Nothing is asked before
 * this time, whatever the network or the page do, and it is kept so that a reload knows it too.
 */
let usedUntil = readUsedUntil()
let usedSince = 0
let globalListenersAttached = false

const tabLocks = new Map<string, () => void>()

function holdTabLock(takeId: string) {
  if (tabLocks.has(takeId)) return
  const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (!locks?.request) return
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  tabLocks.set(takeId, release)
  void locks.request(`ichor-voice:${takeId}`, { mode: "exclusive", ifAvailable: true }, lock => {
    if (!lock) {
      if (tabLocks.get(takeId) === release) tabLocks.delete(takeId)
      return
    }
    return held
  }).catch(() => {
    if (tabLocks.get(takeId) === release) tabLocks.delete(takeId)
  })
}

function releaseTabLock(takeId: string) {
  const rel = tabLocks.get(takeId)
  if (!rel) return
  tabLocks.delete(takeId)
  rel()
}

async function isLockedByOtherTab(takeId: string): Promise<boolean> {
  if (tabLocks.has(takeId)) return false
  const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (!locks?.request) return false
  try {
    return await locks.request(`ichor-voice:${takeId}`, { mode: "exclusive", ifAvailable: true }, lock => !lock)
  } catch {
    return false
  }
}

let dropped: DroppedSnapshot | null = null
let undoTimer: ReturnType<typeof setTimeout> | undefined

function readUsedUntil(): number {
  try {
    const at = Number(localStorage.getItem(QUOTA_KEY))
    if (Number.isFinite(at) && at > 0) return Math.min(at, Date.now() + QUOTA_MOST_MS)
  } catch {}
  return 0
}

function setUsedUntil(at: number) {
  usedUntil = at
  try {
    if (at) localStorage.setItem(QUOTA_KEY, String(at))
    else localStorage.removeItem(QUOTA_KEY)
  } catch {}
  for (const rec of takes.values()) rec.snapshot = buildSnapshot(rec)
  notify()
}

function quotaUsed(retrySec: number) {
  usedSince = Date.now()
  setUsedUntil(Math.max(usedUntil, usedSince + Math.min(QUOTA_MOST_MS, (retrySec > 0 ? retrySec : 60) * 1000)))
}

/** A real piece succeeded. An answer to a request from before the refusal says nothing about now. */
function quotaBack(sentAt: number) {
  if (!usedUntil || sentAt < usedSince) return
  for (const rec of takes.values()) {
    for (const p of rec.pieces) if (!p.done) p.nextTryAt = 0
  }
  setUsedUntil(0)
}

/**
 * While the service is used up, neighbouring pieces that still wait become one of at most 20 s, so
 * that fewer requests are needed later. The new piece is the unbroken stretch of the kept sound
 * from the start of the first to the end of the last: every sample once, silence between included.
 */
function joinWaiting(rec: TakeRecord) {
  if (rec.whole || rec.state === "failed") return
  const waits = (p: PieceRecord) => !p.done && !p.inFlight
  let joined = false
  for (let i = 0; i + 1 < rec.pieces.length;) {
    const a = rec.pieces[i]!, b = rec.pieces[i + 1]!
    if (!waits(a) || !waits(b) || b.endSample - a.startSample > MAX_WAV_SAMPLES) { i++; continue }
    a.endSample = b.endSample
    a.samples = undefined
    a.tries = Math.max(a.tries, b.tries)
    a.nextTryAt = Math.max(a.nextTryAt, b.nextTryAt)
    rec.pieces.splice(i + 1, 1)
    joined = true
  }
  if (!joined) return
  rec.pieces.forEach((p, n) => { p.n = n })
  rec.early = undefined
  touch(rec)
  // One record, one write: a reload finds either the old cut or the new one.
  void persistTakeMeta(rec)
}

// Prevent live.ts from auto-reloading the page during a recording, upload, or memory-only take.
holds.add(() => {
  if (active) return true
  for (const t of takes.values()) {
    if (t.state === "asking" || t.state === "on" || t.state === "ending" || t.state === "waits") return true
    if (isMemoryOnly() && t.state !== "failed") return true
  }
  return false
})

// --- Helpers ---

function cleanTarget(target: Target): Target {
  return {
    ...(target.project ? { project: target.project } : {}),
  }
}

function voiceExt(mime?: string): string {
  const m = (mime || "").toLowerCase()
  if (m.includes("wav")) return "wav"
  if (m.includes("mp4") || m.includes("m4a")) return "m4a"
  if (m.includes("ogg")) return "ogg"
  return "webm"
}

function voiceFileName(since: number, mime?: string): string {
  const stamp = new Date(since).toISOString().slice(0, 19).replaceAll(":", "-")
  return `voice-${stamp}.${voiceExt(mime)}`
}

function pickMediaMime(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return ""
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"]) {
    try { if (MediaRecorder.isTypeSupported(mime)) return mime } catch {}
  }
  return ""
}

function concatFloat32(chunks: readonly Float32Array[]): Float32Array {
  let len = 0
  for (const c of chunks) len += c.length
  const out = new Float32Array(len)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.length }
  return out
}

function clampWavSamples(samples: Float32Array): Float32Array {
  if (samples.length < MIN_WAV_SAMPLES) {
    const padded = new Float32Array(MIN_WAV_SAMPLES)
    padded.set(samples, 0)
    return padded
  }
  if (samples.length > MAX_WAV_SAMPLES) {
    return samples.subarray(0, MAX_WAV_SAMPLES)
  }
  return samples
}

function mapMicError(err: unknown): string {
  const name = err instanceof Error ? err.name : ""
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return WHY_DENIED
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") return WHY_NO_MIC
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return WHY_IN_USE
  return WHY_START_FAIL
}

function emitLevel(loudness: number) {
  const v = loudness <= 0 ? 0 : loudness >= 1 ? 1 : loudness
  for (const fn of levelListeners) {
    try { fn(v) } catch {}
  }
}

function buildSnapshot(rec: TakeRecord): Voice {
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

function finalizeSnapshot(rec: TakeRecord, parts: VoicePart[]): Voice {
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
    ...(rec.whole ? { whole: true } : {}),
    ...(rec.resumed ? { resumed: true } : {}),
    ...(usedUntil && !rec.whole && (rec.state === "on" ? usedUntil > Date.now() : rec.state === "ending" || rec.state === "waits")
      ? { later: usedUntil }
      : {}),
  }
}

function notify() {
  storeVersion++
  for (const fn of subscribers) fn()
  syncGlobalListeners()
}

function touch(rec: TakeRecord) {
  rec.snapshot = buildSnapshot(rec)
  notify()
}

function toStoredTake(rec: TakeRecord): StoredTake {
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

async function persistTakeMeta(rec: TakeRecord): Promise<void> {
  if (!takes.has(rec.id)) return
  const ok = await saveTake(toStoredTake(rec))
  if (!ok && !rec.storageNote && takes.has(rec.id)) {
    rec.storageNote = MEMORY_ONLY_NOTE
    touch(rec)
  }
}

// --- Global online / visibility listeners (only kept alive while active or waiting) ---

function needsGlobalListeners(): boolean {
  if (active) return true
  for (const t of takes.values()) {
    if (t.state === "ending" || t.state === "waits") return true
  }
  return false
}

const onOnline = () => {
  const now = Date.now()
  globalRetryUntil = 0
  for (const t of takes.values()) {
    for (const p of t.pieces) {
      if (!p.done && !p.inFlight) p.nextTryAt = Math.min(p.nextTryAt, now)
    }
  }
  pump()
}

const onVisibilityChange = () => {
  if (typeof document === "undefined") return
  if (!document.hidden) {
    if (active && active.rec.state === "on") {
      void acquireWakeLock(active)
      if (active.ctx && active.ctx.state === "suspended") {
        void active.ctx.resume().catch(() => {})
      }
    }
    const now = Date.now()
    for (const t of takes.values()) {
      for (const p of t.pieces) {
        if (!p.done && !p.inFlight) p.nextTryAt = Math.min(p.nextTryAt, now)
      }
    }
    pump()
  } else if (active && active.rec.state === "on") {
    void flushSessionPcm(active)
  }
}

function syncGlobalListeners() {
  if (typeof window === "undefined" || typeof document === "undefined") return
  const need = needsGlobalListeners()
  if (need && !globalListenersAttached) {
    globalListenersAttached = true
    window.addEventListener("online", onOnline)
    document.addEventListener("visibilitychange", onVisibilityChange)
  } else if (!need && globalListenersAttached) {
    globalListenersAttached = false
    window.removeEventListener("online", onOnline)
    document.removeEventListener("visibilitychange", onVisibilityChange)
  }
}

// --- Wake Lock ---

async function acquireWakeLock(sess: ActiveSession) {
  if (active !== sess || sess.stopping || typeof navigator === "undefined") return
  if (sess.wakeLock) return
  const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockHandle> } }
  if (!nav.wakeLock?.request) return
  try {
    const sentinel = await nav.wakeLock.request("screen")
    if (active !== sess || sess.stopping) {
      void sentinel.release().catch(() => {})
      return
    }
    sess.wakeLock = sentinel
    sentinel.addEventListener?.("release", () => {
      if (sess.wakeLock === sentinel) sess.wakeLock = undefined
    })
  } catch {
    // Wake Lock can be denied in background tabs or battery saver; ignore quietly.
  }
}

function releaseWakeLock(sess: ActiveSession) {
  const lock = sess.wakeLock
  sess.wakeLock = undefined
  if (lock) void lock.release().catch(() => {})
}

// --- Upload Queue, Early Preview, Ordering & Backoff ---

function previousLang(rec: TakeRecord, beforeN: number): string | undefined {
  for (let i = beforeN - 1; i >= 0; i--) {
    const p = rec.pieces[i]
    if (p?.lang) return p.lang
  }
  return undefined
}

function voiceUrl(rec: TakeRecord, n: number, early: boolean, lang?: string): string {
  const params = new URLSearchParams()
  params.set("take", rec.id)
  params.set("n", String(n))
  params.set("early", early ? "1" : "0")
  if (lang) params.set("lang", lang)
  if (rec.target.project) params.set("project", rec.target.project)
  return `/voice?${params.toString()}`
}

function hasQueuedRealPieces(): boolean {
  for (const t of takes.values()) {
    if (t.whole) continue
    for (const p of t.pieces) {
      if (!p.done && !p.inFlight) return true
    }
  }
  return false
}

function parseRetrySeconds(res: Response, body: Record<string, unknown> | undefined): number {
  if (typeof body?.retry === "number" && Number.isFinite(body.retry) && body.retry > 0) {
    return body.retry
  }
  const hdr = res.headers.get("retry-after")
  if (hdr) {
    const secs = Number(hdr)
    if (Number.isFinite(secs) && secs > 0) return secs
    const at = Date.parse(hdr)
    if (Number.isFinite(at)) {
      const diff = (at - Date.now()) / 1000
      if (diff > 0) return diff
    }
  }
  return 0
}

function backoffMs(tries: number): number {
  const base = Math.min(30_000, 1_500 * 2 ** Math.max(0, tries - 1))
  return Math.round(base * (0.85 + Math.random() * 0.3))
}

function scheduleRetry(at: number) {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = undefined
  }
  const delay = Math.max(50, at - Date.now())
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    pump()
  }, delay)
}

function clearRetryTimerIfIdle() {
  if (!retryTimer) return
  for (const t of takes.values()) {
    if (!t.whole && t.pieces.some(p => !p.done)) return
  }
  clearTimeout(retryTimer)
  retryTimer = undefined
}

function reconcileState(rec: TakeRecord) {
  if (!takes.has(rec.id)) return
  if (rec.state === "asking" || rec.state === "on") return
  if (!rec.finished || !rec.recordingReady) return

  if (rec.whole) {
    rec.state = "done"
    rec.why = rec.finalWhy
    touch(rec)
    void persistTakeMeta(rec)
    return
  }

  const allDone = rec.pieces.every(p => p.done)
  if (allDone) {
    rec.early = undefined
    const failures = rec.pieces.filter(p => p.failed)
    const successes = rec.pieces.filter(p => p.rawText?.trim())
    if (failures.length > 0 && successes.length === 0) {
      rec.state = "failed"
      rec.why = failures[0]!.failed
    } else if (failures.length > 0) {
      // Partial permanent failure: keep delivered words and surface the error.
      rec.state = "failed"
      rec.why = failures[0]!.failed
    } else {
      rec.state = "done"
      rec.why = rec.finalWhy
    }
    touch(rec)
    void persistTakeMeta(rec)
    clearRetryTimerIfIdle()
    return
  }

  const now = Date.now()
  const anyWaiting = rec.pieces.some(p => !p.done && !p.inFlight && (p.nextTryAt > now || p.tries > 0))
  const offline = typeof navigator !== "undefined" && navigator.onLine === false
  if (anyWaiting || offline || (usedUntil && rec.pieces.some(p => !p.done && !p.inFlight))) {
    rec.state = "waits"
    if (offline && !rec.why) rec.why = WHY_OFFLINE
  } else {
    rec.state = "ending"
  }
  touch(rec)
}

function pump() {
  if (!takes.size) {
    clearRetryTimerIfIdle()
    return
  }

  const now = Date.now()
  if (usedUntil > now) for (const t of takes.values()) joinWaiting(t)
  const offline = typeof navigator !== "undefined" && navigator.onLine === false
  if (offline) {
    for (const t of takes.values()) {
      if (!t.whole && t.finished && t.pieces.some(p => !p.done)) {
        t.why = WHY_OFFLINE
        reconcileState(t)
      }
    }
    return
  }

  const ordered = [...takes.values()].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id))
  let earliestWait = Infinity
  if (usedUntil > now) {
    const pending = ordered.filter(t => !t.whole && t.state !== "failed" && t.pieces.some(p => !p.done))
    for (const t of pending) if (t.finished) reconcileState(t)
    if (pending.length) scheduleRetry(usedUntil)
    else clearRetryTimerIfIdle()
    return
  }
  // After a 429, probe with 1 in-flight piece until a 200 succeeds so we don't re-trigger rate limits.
  const limit = recovering429 || usedUntil ? 1 : MAX_IN_FLIGHT

  while (inFlightCount < limit) {
    let picked: { rec: TakeRecord; piece: PieceRecord } | undefined

    search: for (const rec of ordered) {
      if (rec.whole || rec.state === "failed") continue
      for (const piece of rec.pieces) {
        if (piece.done || piece.inFlight) continue
        const readyAt = Math.max(piece.nextTryAt, globalRetryUntil)
        if (readyAt <= now) {
          picked = { rec, piece }
          break
        }
        if (readyAt < earliestWait) earliestWait = readyAt
        // After a used-up quota the oldest piece tries first, and no other overtakes it.
        if (usedUntil) break search
      }
      if (picked) break
    }

    if (!picked) break
    void sendPiece(picked.rec, picked.piece)
  }

  if (earliestWait < Infinity) {
    scheduleRetry(earliestWait)
  } else {
    clearRetryTimerIfIdle()
  }
}

async function sendPiece(rec: TakeRecord, piece: PieceRecord) {
  if (!takes.has(rec.id) || piece.done || piece.inFlight) return

  piece.inFlight = true
  inFlightCount++
  const controller = new AbortController()
  piece.abort = controller
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  const sentAt = Date.now()
  try {
    let samples = piece.samples
    if (!samples) {
      // The sound of a joined piece is read from what is kept, which must hold all that was heard.
      if (active?.rec === rec) void flushSessionPcm(active)
      const full = await readPcm(rec.id)
      const start = Math.max(0, Math.min(piece.startSample, full.length))
      const end = Math.max(start, Math.min(piece.endSample, full.length))
      samples = full.subarray(start, end)
      piece.samples = samples
    }

    if (!takes.has(rec.id)) return

    const wav = encodeWav(clampWavSamples(samples), SAMPLE_RATE)
    const lang = previousLang(rec, piece.n)
    const url = voiceUrl(rec, piece.n, false, lang) + "&start=" + piece.startSample

    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: wav,
      signal: controller.signal,
    })

    if (!takes.has(rec.id)) return

    let body: Record<string, unknown> | undefined
    try { body = await res.json() as Record<string, unknown> } catch {}

    if (res.ok) {
      recovering429 = false
      quotaBack(sentAt)
      piece.rawText = typeof body?.text === "string" ? body.text.trim() : ""
      piece.lang = typeof body?.lang === "string" && body.lang.trim() ? body.lang.trim() : undefined
      piece.done = true
      piece.samples = undefined
      if (rec.early && rec.early.n === piece.n) rec.early = undefined
      // Clear transient retry notice once pieces succeed again.
      if (rec.why === WHY_OFFLINE || rec.why === WHY_BUSY || rec.why === WHY_AWAY || rec.why === WHY_NETWORK) {
        rec.why = undefined
      }
      touch(rec)
      void persistTakeMeta(rec)
      reconcileState(rec)
      return
    }

    const wrong = typeof body?.wrong === "string" && body.wrong.trim() ? body.wrong.trim() : ""

    // Permanent client / auth / size refusals: do not retry this way.
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 413) {
      const msg = wrong || (
        res.status === 401 ? "Sign in again to turn speech into text." :
        res.status === 403 ? "You are not allowed to use speech to text here." :
        res.status === 413 ? "That speech piece was too large." :
        "Ichor could not read that speech piece."
      )
      piece.done = true
      piece.failed = msg
      piece.samples = undefined
      if (res.status === 401 || res.status === 403) {
        for (const other of rec.pieces) {
          if (!other.done) {
            other.done = true
            other.failed = msg
            other.samples = undefined
            other.abort?.abort()
          }
        }
      }
      rec.why = msg
      touch(rec)
      void persistTakeMeta(rec)
      reconcileState(rec)
      return
    }

    // Retryable status (429, 503, 500, 502, 504, etc.)
    piece.tries++
    const retrySec = parseRetrySeconds(res, body)
    if (res.status === 429 && body?.used === true) {
      quotaUsed(retrySec)
      piece.nextTryAt = usedUntil
      rec.why = undefined
      return
    }
    const delay = retrySec > 0 ? Math.max(500, retrySec * 1000) : backoffMs(piece.tries)
    const retryAt = Date.now() + delay
    piece.nextTryAt = retryAt
    if (res.status === 429) {
      last429At = Date.now()
      recovering429 = true
      globalRetryUntil = Math.max(globalRetryUntil, retryAt)
      rec.why = wrong || WHY_BUSY
    } else if (res.status === 503) {
      rec.why = wrong || WHY_AWAY
    } else {
      rec.why = wrong || WHY_NETWORK
    }
  } catch {
    if (!takes.has(rec.id)) return
    piece.tries++
    const offline = typeof navigator !== "undefined" && navigator.onLine === false
    piece.nextTryAt = Date.now() + backoffMs(piece.tries)
    rec.why = offline ? WHY_OFFLINE : WHY_NETWORK
  } finally {
    clearTimeout(timer)
    piece.abort = undefined
    piece.inFlight = false
    inFlightCount = Math.max(0, inFlightCount - 1)
    // A retry only counts as waiting once its request is no longer in flight.
    if (!piece.done) reconcileState(rec)
    pump()
  }
}

async function sendEarlyPreview(sess: ActiveSession) {
  if (active !== sess || sess.stopping || sess.rec.whole || sess.earlyInFlight) return
  if (usedUntil || inFlightCount > 0 || hasQueuedRealPieces()) return
  const now = Date.now()
  if (now - last429At < EARLY_COOLDOWN_429_MS || now < globalRetryUntil) return
  if (typeof navigator !== "undefined" && navigator.onLine === false) return

  const prev = sess.cutter.preview()
  if (!prev || prev.durationMs < EARLY_DELAY_MS) return

  const pieceIndex = sess.rec.pieces.length
  sess.earlyInFlight = true
  sess.previewed = true
  sess.cutter.wait()
  const controller = new AbortController()
  sess.earlyAbort = controller
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const wav = encodeWav(clampWavSamples(prev.samples), SAMPLE_RATE)
    const lang = previousLang(sess.rec, pieceIndex)
    const url = voiceUrl(sess.rec, pieceIndex, true, lang)

    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: wav,
      signal: controller.signal,
    })

    let body: Record<string, unknown> | undefined
    try { body = await res.json() as Record<string, unknown> } catch {}

    // A used-up quota counts even when the recording has already stopped.
    if (res.status === 429 && body?.used === true) {
      quotaUsed(parseRetrySeconds(res, body))
      pump()
      return
    }
    if (active !== sess || sess.stopping || !takes.has(sess.rec.id)) return

    if (res.status === 429) {
      last429At = Date.now()
      const retrySec = parseRetrySeconds(res, body)
      if (retrySec > 0) globalRetryUntil = Math.max(globalRetryUntil, Date.now() + retrySec * 1000)
      return
    }
    if (!res.ok) return

    // Only apply if the real piece at `pieceIndex` has not already finished.
    const existing = sess.rec.pieces[pieceIndex]
    if (existing?.done) return

    const text = typeof body?.text === "string" ? body.text.trim() : ""
    const outLang = typeof body?.lang === "string" && body.lang.trim() ? body.lang.trim() : undefined
    if (!text) return

    sess.rec.early = { n: pieceIndex, text, lang: outLang, overlapped: prev.overlapped }
    touch(sess.rec)
  } catch {
    // Early previews are best-effort; never fail or retry a take on early preview error.
  } finally {
    clearTimeout(timer)
    if (sess.earlyAbort === controller) sess.earlyAbort = undefined
    sess.earlyInFlight = false
  }
}

// --- Recording Session Helpers ---

async function flushSessionPcm(sess: ActiveSession): Promise<void> {
  if (!sess.pcmPending.length) return
  const batch = sess.pcmPending
  sess.pcmPending = []
  const joined = concatFloat32(batch)
  if (!joined.length) return
  const seq = sess.rec.pcmSeq++
  const ok = await appendPcm(sess.rec.id, seq, floatToInt16(joined))
  if (!ok && !sess.rec.storageNote && takes.has(sess.rec.id)) {
    sess.rec.storageNote = MEMORY_ONLY_NOTE
    touch(sess.rec)
  }
  await persistTakeMeta(sess.rec)
}

function teardownAudioGraph(sess: ActiveSession) {
  if (sess.workletWatchdog) {
    clearTimeout(sess.workletWatchdog)
    sess.workletWatchdog = undefined
  }
  if (sess.worklet) {
    sess.worklet.port.onmessage = null
    try { sess.worklet.port.postMessage({ stop: true }) } catch {}
    try { sess.worklet.disconnect() } catch {}
    sess.worklet = undefined
  }
  if (sess.source) {
    try { sess.source.disconnect() } catch {}
    sess.source = undefined
  }
  if (sess.muteGain) {
    try { sess.muteGain.disconnect() } catch {}
    sess.muteGain = undefined
  }
  if (sess.ctx) {
    const ctx = sess.ctx
    sess.ctx = undefined
    if (ctx.state !== "closed") {
      void ctx.close().catch(() => {})
    }
  }
}

function clearSessionTimersAndListeners(sess: ActiveSession) {
  if (sess.tickTimer) { clearInterval(sess.tickTimer); sess.tickTimer = undefined }
  if (sess.flushTimer) { clearInterval(sess.flushTimer); sess.flushTimer = undefined }
  if (sess.workletWatchdog) { clearTimeout(sess.workletWatchdog); sess.workletWatchdog = undefined }
  if (sess.interruptTimer) { clearTimeout(sess.interruptTimer); sess.interruptTimer = undefined }
  if (sess.earlyAbort) { sess.earlyAbort.abort(); sess.earlyAbort = undefined }
  for (const off of sess.cleanupListeners) {
    try { off() } catch {}
  }
  sess.cleanupListeners = []
}

function stopStreamTracks(stream?: MediaStream) {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try { track.stop() } catch {}
  }
}

function switchToWholeFallback(sess: ActiveSession) {
  if (active !== sess || sess.stopping || sess.rec.whole) return
  teardownAudioGraph(sess)
  if (!sess.recorder || sess.recorder.state === "inactive") {
    // Neither AudioWorklet nor MediaRecorder could record.
    abortActiveWithFailure(sess, WHY_UNSUPPORTED)
    return
  }
  sess.rec.whole = true
  sess.rec.quiet = false
  if (sess.rec.why === WHY_QUIET || sess.rec.why === WHY_ALL_ZERO) sess.rec.why = undefined
  sess.rec.pieces = []
  sess.rec.early = undefined
  touch(sess.rec)
  void persistTakeMeta(sess.rec)
}

function abortActiveWithFailure(sess: ActiveSession, why: string) {
  sess.stopping = true
  if (active === sess) active = null
  clearSessionTimersAndListeners(sess)
  releaseWakeLock(sess)
  teardownAudioGraph(sess)
  if (sess.recorder && sess.recorder.state !== "inactive") {
    try { sess.recorder.stop() } catch {}
  }
  stopStreamTracks(sess.stream)
  emitLevel(0)
  sess.rec.state = "failed"
  sess.rec.why = why
  sess.rec.finished = true
  sess.rec.recordingReady = true
  touch(sess.rec)
  void removeTake(sess.rec.id)
}

function stopRecorderGracefully(sess: ActiveSession): Promise<void> {
  const rec = sess.recorder
  if (!rec || rec.state === "inactive") {
    sess.recorderStopped = true
    return Promise.resolve()
  }
  return new Promise<void>(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(guard)
      sess.recorderStopped = true
      resolve()
    }
    const guard = setTimeout(finish, 1_500)
    const prevStop = rec.onstop
    rec.onstop = ev => {
      try { prevStop?.call(rec, ev) } catch {}
      finish()
    }
    try { rec.stop() } catch { finish() }
  })
}

async function finishSession(sess: ActiveSession, reasonWhy?: string) {
  if (sess.stopping) return
  sess.stopping = true
  if (active === sess) active = null

  const rec = sess.rec
  rec.seconds = Math.max(rec.seconds, Math.floor((Date.now() - rec.since) / 1000))
  if (reasonWhy) rec.finalWhy = reasonWhy
  if (rec.quiet) {
    rec.quiet = false
    if (rec.why === WHY_QUIET || rec.why === WHY_ALL_ZERO) rec.why = undefined
  }
  rec.state = "ending"

  clearSessionTimersAndListeners(sess)
  releaseWakeLock(sess)
  teardownAudioGraph(sess)
  emitLevel(0)

  // Keep the last moment of sound now: a joined piece may be read from it at once.
  void flushSessionPcm(sess)

  // Flush final speech piece immediately so Stop finishes quickly.
  if (!rec.whole) {
    const tailPieces = sess.cutter.flush()
    for (const cut of tailPieces) {
      rec.pieces.push({
        n: rec.pieces.length,
        startSample: cut.startSample,
        endSample: cut.endSample,
        overlapped: cut.overlapped,
        samples: cut.samples,
        done: false,
        inFlight: false,
        tries: 0,
        nextTryAt: 0,
      })
    }
  }
  touch(rec)
  pump()

  // Stop MediaRecorder cleanly, wait for its final chunk, then stop mic tracks.
  await stopRecorderGracefully(sess)
  stopStreamTracks(sess.stream)
  if (sess.recorder) {
    sess.recorder.ondataavailable = null
    sess.recorder.onstop = null
    sess.recorder.onerror = null
    sess.recorder = undefined
  }
  await Promise.allSettled(sess.mediaWritePromises)
  await flushSessionPcm(sess)

  if (!takes.has(rec.id)) return

  // Build final recording Blob: 16 kHz mono WAV from kept PCM whenever worklet ran; original blob only when whole.
  const allPcm = sess.pcmAll.length > 0 ? concatFloat32(sess.pcmAll) : undefined
  const validMedia = !sess.recorderFailed && sess.mediaBlobs.length > 0 && sess.mediaBlobs.some(b => b.size > 0)
  const mediaBlob = validMedia ? new Blob(sess.mediaBlobs, { type: (rec.mediaType || sess.mediaBlobs[0]!.type || "audio/webm").split(";")[0]! }) : undefined
  const chosen = chooseRecording({
    whole: rec.whole,
    pcm: allPcm,
    media: mediaBlob,
    mediaType: rec.mediaType || sess.mediaBlobs[0]?.type,
    since: rec.since,
    seconds: rec.seconds,
  })
  if (chosen.blob) {
    rec.recording = chosen.blob
    rec.name = chosen.name
    rec.mediaType = chosen.type
    if (chosen.seconds !== undefined && chosen.seconds > 0) rec.seconds = chosen.seconds
    rec.peaks = chosen.peaks
  }

  rec.finished = true
  rec.recordingReady = true
  await persistTakeMeta(rec)
  reconcileState(rec)
  pump()
}

function handleInterruption(sess: ActiveSession, reason: string) {
  if (active !== sess || sess.stopping || sess.interruptTimer) return
  void flushSessionPcm(sess)
  sess.interruptTimer = setTimeout(() => {
    sess.interruptTimer = undefined
    if (active === sess && !sess.stopping) {
      void finishSession(sess, reason)
    }
  }, INTERRUPT_GRACE_MS)
}

function cancelInterruption(sess: ActiveSession) {
  if (sess.interruptTimer) {
    clearTimeout(sess.interruptTimer)
    sess.interruptTimer = undefined
  }
}

// --- Resume from IndexedDB on next page load ---

function ensureLoaded(person: string) {
  if (!person || loadedPersons.has(person) || loadingPersons.has(person)) return
  const task = loadPersonTakes(person).finally(() => {
    loadingPersons.delete(person)
  })
  loadingPersons.set(person, task)
}

async function loadPersonTakes(person: string): Promise<void> {
  const storedList = await listTakes(person)
  let changed = false

  for (const st of storedList) {
    if (takes.has(st.id) || st.textHandled) continue
    if (st.failed && st.pieces.every(p => p.done)) continue
    // If another live tab currently owns this take (recording or uploading), do not steal or delete it.
    if (await isLockedByOtherTab(st.id)) continue
    holdTabLock(st.id)

    const [pcm, media] = await Promise.all([readPcm(st.id), readMedia(st.id)])
    if (takes.has(st.id)) continue

    const pieces: PieceRecord[] = st.pieces
      .filter(p => p.done || pcm.length > p.startSample)
      .map(p => ({
        n: p.n,
        startSample: p.startSample,
        endSample: Math.min(pcm.length, p.endSample),
        overlapped: p.overlapped,
        rawText: p.text,
        lang: p.lang,
        done: p.done,
        failed: p.failed,
        inFlight: false,
        tries: 0,
        nextTryAt: 0,
        samples: !p.done && pcm.length > p.startSample
          ? pcm.subarray(p.startSample, Math.min(pcm.length, p.endSample))
          : undefined,
      }))

    // Cut any uncut audio saved before a reload/crash.
    if (!st.whole && !st.finished && pcm.length > 0) {
      const tailStart = pieces.length > 0 ? pieces[pieces.length - 1]!.endSample : 0
      if (pcm.length > tailStart) {
        const cutter = new Cutter()
        cutter.wait()
        const tail = pcm.subarray(tailStart)
        const { pieces: mid } = cutter.push(tail)
        const end = cutter.flush()
        for (const cut of [...mid, ...end]) {
          pieces.push({
            n: pieces.length,
            startSample: tailStart + cut.startSample,
            endSample: tailStart + cut.endSample,
            overlapped: cut.overlapped,
            samples: cut.samples,
            done: false,
            inFlight: false,
            tries: 0,
            nextTryAt: 0,
          })
        }
      }
    }

    const mediaBlob = media.length > 0
      ? new Blob(media.map(m => m.data), { type: (st.mediaType || media[0]!.type || "audio/webm").split(";")[0]! })
      : undefined
    const chosen = chooseRecording({
      whole: st.whole,
      pcm: pcm.length > 0 ? pcm : undefined,
      media: mediaBlob,
      mediaType: st.mediaType || media[0]?.type,
      since: st.since,
      seconds: st.seconds,
    })
    const recording = chosen.blob
    const name = chosen.name || st.mediaName
    const mediaType = chosen.type || st.mediaType
    const peaks = chosen.peaks

    // Nothing usable was saved before the crash: remove orphan record.
    if (!recording && pieces.length === 0) {
      releaseTabLock(st.id)
      void removeTake(st.id)
      continue
    }

    const seconds = chosen.seconds ?? Math.max(st.seconds, Math.floor(pcm.length / SAMPLE_RATE))
    const rec: TakeRecord = {
      id: st.id,
      person: st.person,
      field: st.field,
      target: cleanTarget(st.target),
      state: "ending",
      since: st.since,
      seconds,
      whole: st.whole,
      resumed: true,
      quiet: false,
      finalWhy: st.why,
      storageNote: isMemoryOnly() ? MEMORY_ONLY_NOTE : undefined,
      name,
      recording,
      peaks,
      mediaType,
      pieces,
      rawSamples: Math.max(st.rawSamples, pcm.length),
      pcmSeq: Math.ceil(pcm.length / SAMPLE_RATE),
      mediaSeq: media.length,
      finished: true,
      recordingReady: true,
      snapshot: null as unknown as Voice,
    }
    rec.snapshot = buildSnapshot(rec)
    takes.set(rec.id, rec)
    reconcileState(rec)
    void persistTakeMeta(rec)
    changed = true
  }

  loadedPersons.add(person)
  if (changed) {
    notify()
    pump()
  }
}

// --- Public API (exact required names) ---

export async function start(x: { field: string; person: string; target: Target; most?: number }): Promise<void> {
  if (active) {
    if (active.rec.field === x.field && (active.rec.state === "asking" || active.rec.state === "on")) return
    stop()
  }

  const now = Date.now()
  const mostSec = Math.max(1, x.most ?? DEFAULT_MAX_SECONDS)
  const target = cleanTarget(x.target)

  // Clear any stale failed take on the same field before starting fresh.
  for (const [id, t] of takes) {
    if (t.field === x.field && t.state === "failed") takes.delete(id)
  }

  const createFailed = (why: string) => {
    const rec: TakeRecord = {
      id: makeId(now),
      person: x.person,
      field: x.field,
      target,
      state: "failed",
      since: now,
      seconds: 0,
      whole: false,
      resumed: false,
      quiet: false,
      why,
      pieces: [],
      rawSamples: 0,
      pcmSeq: 0,
      mediaSeq: 0,
      finished: true,
      recordingReady: true,
      snapshot: null as unknown as Voice,
    }
    rec.snapshot = buildSnapshot(rec)
    takes.set(rec.id, rec)
    notify()
  }

  if (typeof window !== "undefined" && window.isSecureContext === false) {
    createFailed(WHY_HTTPS)
    return
  }
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    createFailed(WHY_UNSUPPORTED)
    return
  }

  // Safari on iPhone: create and resume AudioContext synchronously inside the tap gesture
  // BEFORE awaiting getUserMedia, and do NOT force 16000 Hz on the AudioContext.
  let ctx: AudioContext | undefined
  const AudioCtx = typeof window !== "undefined"
    ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
    : undefined
  if (AudioCtx) {
    try {
      ctx = new AudioCtx()
      void ctx.resume().catch(() => {})
    } catch {
      ctx = undefined
    }
  }

  const gen = ++startGen
  const rec: TakeRecord = {
    id: makeId(now),
    person: x.person,
    field: x.field,
    target,
    state: "asking",
    since: now,
    seconds: 0,
    whole: false,
    resumed: false,
    quiet: false,
    storageNote: isMemoryOnly() ? MEMORY_ONLY_NOTE : undefined,
    pieces: [],
    rawSamples: 0,
    pcmSeq: 0,
    mediaSeq: 0,
    finished: false,
    recordingReady: false,
    snapshot: null as unknown as Voice,
  }
  rec.snapshot = buildSnapshot(rec)

  const sess: ActiveSession = {
    gen,
    rec,
    mostSec,
    cutter: new Cutter(),
    ctx,
    pcmAll: [],
    pcmPending: [],
    mediaBlobs: [],
    mediaBuffers: [],
    mediaWritePromises: [],
    recorderStopped: false,
    recorderFailed: false,
    gotWorkletFrame: false,
    allSamplesZero: true,
    lastHeardAt: now,
    previewed: false,
    earlyInFlight: false,
    cleanupListeners: [],
    stopping: false,
  }

  active = sess
  takes.set(rec.id, rec)
  holdTabLock(rec.id)
  notify()

  // Request microphone with speech processing enabled.
  let stream: MediaStream
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
    } catch (err) {
      if (err instanceof Error && err.name === "OverconstrainedError") {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      } else {
        throw err
      }
    }
  } catch (err) {
    teardownAudioGraph(sess)
    if (active !== sess || gen !== startGen) return
    active = null
    rec.state = "failed"
    rec.why = mapMicError(err)
    rec.finished = true
    rec.recordingReady = true
    touch(rec)
    return
  }

  // If stop() or drop() ran while permission dialog was open, immediately release everything.
  if (active !== sess || gen !== startGen || sess.stopping) {
    stopStreamTracks(stream)
    teardownAudioGraph(sess)
    return
  }

  sess.stream = stream
  rec.since = Date.now()
  sess.lastHeardAt = rec.since
  rec.state = "on"

  // Start MediaRecorder alongside the worklet for the small message attachment.
  if (typeof MediaRecorder !== "undefined") {
    try {
      const mime = pickMediaMime()
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
      const cleanMime = (recorder.mimeType || mime || "audio/webm").split(";")[0]!
      rec.mediaType = cleanMime
      rec.name = voiceFileName(rec.since, cleanMime)
      sess.recorder = recorder

      recorder.ondataavailable = ev => {
        if (!ev.data || ev.data.size === 0) return
        sess.mediaBlobs.push(ev.data)
        const seq = rec.mediaSeq++
        const type = ev.data.type || cleanMime
        const writeP = ev.data.arrayBuffer().then(async buf => {
          sess.mediaBuffers.push({ data: buf, type })
          const ok = await appendMedia(rec.id, seq, buf, type)
          if (!ok && !rec.storageNote && takes.has(rec.id)) {
            rec.storageNote = MEMORY_ONLY_NOTE
            touch(rec)
          }
        }).catch(() => {})
        sess.mediaWritePromises.push(writeP)
      }
      recorder.onerror = () => {
        sess.recorderFailed = true
      }
      recorder.start(1000)
    } catch {
      sess.recorderFailed = true
      sess.recorder = undefined
    }
  } else {
    sess.recorderFailed = true
  }

  // Set up AudioWorklet at the AudioContext's native sample rate.
  let workletReady = false
  if (ctx && ctx.audioWorklet && typeof ctx.audioWorklet.addModule === "function") {
    try {
      if (ctx.state === "suspended") await ctx.resume().catch(() => {})
      await ctx.audioWorklet.addModule(WORKLET_URL)
      if (active !== sess || gen !== startGen || sess.stopping) {
        stopStreamTracks(stream)
        if (sess.recorder && sess.recorder.state !== "inactive") {
          try { sess.recorder.stop() } catch {}
        }
        teardownAudioGraph(sess)
        return
      }

      const source = ctx.createMediaStreamSource(stream)
      const worklet = new AudioWorkletNode(ctx, WORKLET_NAME)
      const muteGain = ctx.createGain()
      muteGain.gain.value = 0

      source.connect(worklet)
      worklet.connect(muteGain)
      muteGain.connect(ctx.destination)

      sess.source = source
      sess.worklet = worklet
      sess.muteGain = muteGain

      worklet.port.onmessage = ev => {
        if (active !== sess || sess.stopping) return
        const payload = ev.data as { samples?: Float32Array; zero?: boolean } | Float32Array
        const frame = payload instanceof Float32Array ? payload : payload?.samples
        if (!frame || !frame.length) return

        if (!sess.gotWorkletFrame) {
          sess.gotWorkletFrame = true
          if (sess.workletWatchdog) {
            clearTimeout(sess.workletWatchdog)
            sess.workletWatchdog = undefined
          }
        }

        const frameZero = payload instanceof Float32Array ? false : payload?.zero === true
        if (!frameZero) {
          for (let i = 0; i < frame.length; i++) {
            if (frame[i] !== 0) { sess.allSamplesZero = false; break }
          }
        }

        sess.pcmAll.push(frame)
        sess.pcmPending.push(frame)
        rec.rawSamples += frame.length

        const { pieces, info } = sess.cutter.push(frame)
        emitLevel(info.loudness)

        if (info.speech) {
          sess.lastHeardAt = Date.now()
          if (rec.quiet) {
            rec.quiet = false
            if (rec.why === WHY_QUIET || rec.why === WHY_ALL_ZERO) rec.why = undefined
            touch(rec)
          }
        }

        if (pieces.length > 0) {
          for (const cut of pieces) {
            rec.pieces.push({
              n: rec.pieces.length,
              startSample: cut.startSample,
              endSample: cut.endSample,
              overlapped: cut.overlapped,
              samples: cut.samples,
              done: false,
              inFlight: false,
              tries: 0,
              nextTryAt: 0,
            })
          }
          sess.cutter.wait()
          touch(rec)
          void flushSessionPcm(sess)
          pump()
        }

        if (rec.rawSamples / SAMPLE_RATE >= sess.mostSec) {
          void finishSession(sess, WHY_LIMIT)
        }
      }

      // If AudioWorklet delivers nothing within 2 s, fall back to MediaRecorder-only mode.
      sess.workletWatchdog = setTimeout(() => {
        sess.workletWatchdog = undefined
        if (active === sess && !sess.stopping && !sess.gotWorkletFrame) {
          switchToWholeFallback(sess)
        }
      }, WORKLET_WATCHDOG_MS)

      // Monitor AudioContext state changes (iOS phone call / lock screen 'interrupted' or 'suspended').
      const onCtxState = () => {
        if (active !== sess || sess.stopping || !sess.ctx) return
        const st = sess.ctx.state as string
        if (st === "interrupted" || st === "suspended") {
          void sess.ctx.resume().catch(() => {})
          handleInterruption(sess, WHY_INTERRUPTED)
        } else if (st === "running") {
          cancelInterruption(sess)
        }
      }
      ctx.addEventListener("statechange", onCtxState)
      sess.cleanupListeners.push(() => ctx.removeEventListener("statechange", onCtxState))

      workletReady = true
    } catch {
      teardownAudioGraph(sess)
    }
  } else {
    teardownAudioGraph(sess)
  }

  if (!workletReady) {
    if (sess.recorder) {
      rec.whole = true
    } else {
      abortActiveWithFailure(sess, WHY_UNSUPPORTED)
      return
    }
  }

  // Monitor audio track interruptions (headset unplugged, phone call mute, OS revoked).
  for (const track of stream.getAudioTracks()) {
    const onEnded = () => {
      if (active === sess && !sess.stopping) void finishSession(sess, WHY_TRACK_ENDED)
    }
    const onMute = () => handleInterruption(sess, WHY_INTERRUPTED)
    const onUnmute = () => cancelInterruption(sess)
    track.addEventListener("ended", onEnded)
    track.addEventListener("mute", onMute)
    track.addEventListener("unmute", onUnmute)
    sess.cleanupListeners.push(() => {
      track.removeEventListener("ended", onEnded)
      track.removeEventListener("mute", onMute)
      track.removeEventListener("unmute", onUnmute)
    })
  }

  // Persist immediately on pagehide (closing tab / locking screen) and guard bfcache.
  if (typeof window !== "undefined") {
    const onPageHide = () => {
      void flushSessionPcm(sess)
      handleInterruption(sess, WHY_INTERRUPTED)
    }
    const onPageShow = () => cancelInterruption(sess)
    window.addEventListener("pagehide", onPageHide)
    window.addEventListener("pageshow", onPageShow)
    sess.cleanupListeners.push(() => {
      window.removeEventListener("pagehide", onPageHide)
      window.removeEventListener("pageshow", onPageShow)
    })
  }

  // Periodic durability flush (< 1 s) and status tick (seconds, quiet check, early=1, max time).
  sess.flushTimer = setInterval(() => {
    void flushSessionPcm(sess)
  }, FLUSH_INTERVAL_MS)

  sess.tickTimer = setInterval(() => {
    if (active !== sess || sess.stopping) return
    const tNow = Date.now()
    const elapsedSec = Math.floor((tNow - rec.since) / 1000)

    if (elapsedSec >= sess.mostSec) {
      void finishSession(sess, WHY_LIMIT)
      return
    }

    let changed = false
    if (elapsedSec !== rec.seconds) {
      rec.seconds = elapsedSec
      changed = true
    }

    // Quiet / all-zero mic warning after 5 s with no speech.
    if (!rec.whole && sess.gotWorkletFrame && !rec.quiet && tNow - sess.lastHeardAt >= QUIET_MS) {
      rec.quiet = true
      rec.why = sess.allSamplesZero ? WHY_ALL_ZERO : WHY_QUIET
      changed = true
    }

    if (changed) touch(rec)

    // One early preview, only for the opening words: every later request is a real piece.
    if (
      !rec.whole &&
      !sess.previewed &&
      !usedUntil &&
      rec.pieces.length === 0 &&
      !sess.earlyInFlight &&
      inFlightCount === 0 &&
      !hasQueuedRealPieces() &&
      !recovering429 &&
      tNow - last429At >= EARLY_COOLDOWN_429_MS &&
      tNow >= globalRetryUntil &&
      sess.cutter.activeDurationMs() >= EARLY_DELAY_MS &&
      sess.cutter.pauseMs() < EARLY_PAUSE_MS
    ) {
      void sendEarlyPreview(sess)
    }
  }, TICK_INTERVAL_MS)

  touch(rec)
  void persistTakeMeta(rec)
  void acquireWakeLock(sess)
}

export function stop(): void {
  const sess = active
  if (!sess) return

  // Stopped while permission prompt was still open: cancel cleanly with no ghost take.
  if (sess.rec.state === "asking") {
    startGen++
    active = null
    clearSessionTimersAndListeners(sess)
    releaseWakeLock(sess)
    teardownAudioGraph(sess)
    stopStreamTracks(sess.stream)
    takes.delete(sess.rec.id)
    notify()
    return
  }

  void finishSession(sess)
}

export function drop(): void {
  const sess = active
  if (!sess) return

  const wasAsking = sess.rec.state === "asking"
  startGen++
  sess.stopping = true
  active = null

  clearSessionTimersAndListeners(sess)
  releaseWakeLock(sess)
  teardownAudioGraph(sess)
  if (sess.recorder) {
    sess.recorder.ondataavailable = null
    sess.recorder.onstop = null
    sess.recorder.onerror = null
    if (sess.recorder.state !== "inactive") {
      try { sess.recorder.stop() } catch {}
    }
    sess.recorder = undefined
  }
  stopStreamTracks(sess.stream)
  emitLevel(0)

  const rec = sess.rec
  for (const p of rec.pieces) p.abort?.abort()
  takes.delete(rec.id)
  releaseTabLock(rec.id)
  void removeTake(rec.id)

  // Save snapshot for 10 s undo() if recording actually captured audio.
  const pcm = concatFloat32(sess.pcmAll)
  if (!wasAsking && (pcm.length > 0 || sess.mediaBuffers.length > 0 || sess.mediaBlobs.length > 0 || rec.pieces.length > 0)) {
    const media = [...sess.mediaBuffers]
    if (undoTimer) clearTimeout(undoTimer)
    dropped = { rec, pcm, media, at: Date.now() }
    undoTimer = setTimeout(() => {
      undoTimer = undefined
      dropped = null
    }, UNDO_WINDOW_MS)
  }

  clearRetryTimerIfIdle()
  notify()
}

export function undo(): boolean {
  if (!dropped) return false
  const snap = dropped
  dropped = null
  if (undoTimer) {
    clearTimeout(undoTimer)
    undoTimer = undefined
  }
  if (Date.now() - snap.at >= UNDO_WINDOW_MS) return false

  const rec = snap.rec
  // Re-cut any uncut tail of PCM captured before drop().
  if (!rec.whole && snap.pcm.length > 0) {
    const tailStart = rec.pieces.length > 0 ? rec.pieces[rec.pieces.length - 1]!.endSample : 0
    if (snap.pcm.length > tailStart) {
      const cutter = new Cutter()
      cutter.wait()
      const tail = snap.pcm.subarray(tailStart)
      const { pieces: mid } = cutter.push(tail)
      const end = cutter.flush()
      for (const cut of [...mid, ...end]) {
        rec.pieces.push({
          n: rec.pieces.length,
          startSample: tailStart + cut.startSample,
          endSample: tailStart + cut.endSample,
          overlapped: cut.overlapped,
          samples: cut.samples,
          done: false,
          inFlight: false,
          tries: 0,
          nextTryAt: 0,
        })
      }
    }
  }

  for (const p of rec.pieces) {
    p.inFlight = false
    p.nextTryAt = 0
  }

  const snapMediaBlob = snap.media.length > 0
    ? new Blob(snap.media.map(m => m.data), { type: (rec.mediaType || snap.media[0]!.type || "audio/webm").split(";")[0]! })
    : undefined
  const chosenUndo = chooseRecording({
    whole: rec.whole,
    pcm: snap.pcm.length > 0 ? snap.pcm : undefined,
    media: snapMediaBlob,
    mediaType: rec.mediaType || snap.media[0]?.type,
    since: rec.since,
    seconds: rec.seconds,
  })
  if (chosenUndo.blob) {
    rec.recording = chosenUndo.blob
    rec.name = chosenUndo.name
    rec.mediaType = chosenUndo.type
    if (chosenUndo.seconds !== undefined && chosenUndo.seconds > 0) rec.seconds = chosenUndo.seconds
    rec.peaks = chosenUndo.peaks
  }

  rec.finished = true
  rec.recordingReady = true
  rec.state = "ending"
  rec.quiet = false
  rec.early = undefined
  rec.snapshot = buildSnapshot(rec)
  takes.set(rec.id, rec)
  holdTabLock(rec.id)

  // Re-persist to IndexedDB so a reload won't lose the restored take.
  if (snap.pcm.length > 0) {
    void appendPcm(rec.id, 0, floatToInt16(snap.pcm))
  }
  for (let i = 0; i < snap.media.length; i++) {
    const m = snap.media[i]!
    void appendMedia(rec.id, i, m.data, m.type)
  }
  void persistTakeMeta(rec)

  reconcileState(rec)
  pump()
  return true
}

/** Keep the audio, but don't insert this transcript again after reload. */
export function markTextHandled(id: string): void {
  const rec = takes.get(id)
  if (rec?.state !== "done") return
  rec.textHandled = true
  void persistTakeMeta(rec)
}

export function taken(id: string): void {
  if (active && active.rec.id === id) {
    const sess = active
    startGen++
    sess.stopping = true
    active = null
    clearSessionTimersAndListeners(sess)
    releaseWakeLock(sess)
    teardownAudioGraph(sess)
    if (sess.recorder && sess.recorder.state !== "inactive") {
      try { sess.recorder.stop() } catch {}
    }
    stopStreamTracks(sess.stream)
    emitLevel(0)
  }

  const rec = takes.get(id)
  if (rec) {
    for (const p of rec.pieces) p.abort?.abort()
    takes.delete(id)
  }
  releaseTabLock(id)
  if (dropped?.rec.id === id) {
    dropped = null
    if (undoTimer) { clearTimeout(undoTimer); undoTimer = undefined }
  }
  void removeTake(id)
  clearRetryTimerIfIdle()
  notify()
}

function getVoiceForField(field: string, person?: string): Voice | undefined {
  if (active && active.rec.field === field && (!person || active.rec.person === person)) return active.rec.snapshot
  let latest: TakeRecord | undefined
  for (const t of takes.values()) {
    if (t.field !== field) continue
    if (person && t.person !== person) continue
    if (!latest || t.since >= latest.since) latest = t
  }
  return latest?.snapshot
}

const subscribe = (fn: () => void) => {
  subscribers.add(fn)
  return () => { subscribers.delete(fn) }
}

export function useVoice(field: string, person?: string): Voice | undefined {
  useEffect(() => {
    if (person) ensureLoaded(person)
  }, [person])
  return useSyncExternalStore(
    subscribe,
    () => getVoiceForField(field, person),
    () => getVoiceForField(field, person),
  )
}

function getWaitingSnapshot(person: string): Voice[] {
  const cached = waitingCache.get(person)
  if (cached && cached.ver === storeVersion) return cached.list
  const list = [...takes.values()]
    .filter(t => t.person === person)
    .sort((a, b) => a.since - b.since || a.id.localeCompare(b.id))
    .map(t => t.snapshot)
  waitingCache.set(person, { ver: storeVersion, list })
  return list
}

export function waiting(person: string): Voice[] {
  ensureLoaded(person)
  return getWaitingSnapshot(person)
}

export function useWaiting(person: string): Voice[] {
  useEffect(() => {
    ensureLoaded(person)
  }, [person])
  return useSyncExternalStore(
    subscribe,
    () => getWaitingSnapshot(person),
    () => getWaitingSnapshot(person),
  )
}

export function level(listener: (loudness: number) => void): () => void {
  levelListeners.add(listener)
  return () => { levelListeners.delete(listener) }
}
