/**
 * Shared types, constants, and stateless audio/metadata helpers for the voice recording engine.
 */
import type { Target } from "../../outbox.ts"
import type { Cutter } from "../cut.ts"
import { SAMPLE_RATE } from "../wav.ts"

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
  recordingOnly?: boolean
  whole?: boolean
  resumed?: boolean
  /** The speech service is used up: the text comes by itself, not before this time. */
  later?: number
}

export const MAX_IN_FLIGHT = 2
export const EARLY_DELAY_MS = 3_200   // the one preview of a take, so that the first words show within ~4.5 s
export const EARLY_PAUSE_MS = 200     // no preview once a pause began: the piece itself may be about to go
export const QUOTA_KEY = "ichor.voice.usedUntil"
export const QUOTA_MOST_MS = 3_600_000
export const EARLY_COOLDOWN_429_MS = 30_000
export const WORKLET_WATCHDOG_MS = 2_000
export const QUIET_MS = 5_000
export const FLUSH_INTERVAL_MS = 800
export const TICK_INTERVAL_MS = 250
export const INTERRUPT_GRACE_MS = 4_000
export const UNDO_WINDOW_MS = 10_000
export const FETCH_TIMEOUT_MS = 25_000
export const DEFAULT_MAX_SECONDS = 600
export const MIN_WAV_SAMPLES = Math.round(SAMPLE_RATE * 0.2) // 0.2 s
export const MAX_WAV_SAMPLES = Math.round(SAMPLE_RATE * 20)  // 20 s (640 KB < 700 KB)

export const WORKLET_URL = "/voice-worklet.js"
export const WORKLET_NAME = "ichor-voice"

export const WHY_HTTPS = "Open Ichor over HTTPS so the browser can use the microphone."
export const WHY_UNSUPPORTED = "This browser cannot record sound; try Chrome or Safari."
export const WHY_DENIED = "Microphone access is blocked; allow it in the browser's site settings and try again."
export const WHY_NO_MIC = "No microphone was found; plug one in or pick an input device in your system settings."
export const WHY_IN_USE = "The microphone is busy in another app; close that app and try again."
export const WHY_START_FAIL = "The microphone could not start; check your audio device and try again."
export const WHY_ALL_ZERO = "The microphone is sending only silence; check if it is muted or pick another microphone."
export const WHY_QUIET = "Nothing heard yet; speak closer to the microphone or check that the right one is chosen."
export const WHY_OFFLINE = "No connection. Your recording is safe and the text will come when you are back online."
export const WHY_BUSY = "The speech service is busy right now. Trying again by itself."
export const WHY_AWAY = "The speech service is away right now. Trying again by itself."
export const WHY_NETWORK = "Could not reach Ichor right now. Trying again by itself."
export const WHY_LIMIT = "Reached the time limit, so the recording stopped and kept what you said."
export const WHY_TRACK_ENDED = "The microphone disconnected, so the recording stopped and kept what you said."
export const WHY_INTERRUPTED = "Sound was interrupted, so the recording stopped and kept what you said."

export type WakeLockHandle = {
  release(): Promise<void>
  addEventListener?(type: string, fn: () => void): void
}

export type PieceRecord = {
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

export type EarlyPreview = {
  n: number
  text: string
  lang?: string
  overlapped: boolean
}

export type TakeRecord = {
  id: string
  person: string
  field: string
  target: Target
  state: Voice["state"]
  since: number
  seconds: number
  recordingOnly?: boolean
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

export type ActiveSession = {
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

export type DroppedSnapshot = {
  rec: TakeRecord
  pcm: Float32Array
  media: { data: ArrayBuffer; type: string }[]
  at: number
}

// --- Pure helpers ---

export function cleanTarget(target: Target): Target {
  return {
    ...(target.project ? { project: target.project } : {}),
    ...(target.questChat ? { questChat: target.questChat } : {}),
  }
}

export function voiceExt(mime?: string): string {
  const m = (mime || "").toLowerCase()
  if (m.includes("wav")) return "wav"
  if (m.includes("mp4") || m.includes("m4a")) return "m4a"
  if (m.includes("ogg")) return "ogg"
  return "webm"
}

export function voiceFileName(since: number, mime?: string): string {
  const stamp = new Date(since).toISOString().slice(0, 19).replaceAll(":", "-")
  return `voice-${stamp}.${voiceExt(mime)}`
}

export function pickMediaMime(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return ""
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"]) {
    try { if (MediaRecorder.isTypeSupported(mime)) return mime } catch {}
  }
  return ""
}

export function concatFloat32(chunks: readonly Float32Array[]): Float32Array {
  let len = 0
  for (const c of chunks) len += c.length
  const out = new Float32Array(len)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.length }
  return out
}

export function clampWavSamples(samples: Float32Array): Float32Array {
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

export function mapMicError(err: unknown): string {
  const name = err instanceof Error ? err.name : ""
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return WHY_DENIED
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") return WHY_NO_MIC
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return WHY_IN_USE
  return WHY_START_FAIL
}
