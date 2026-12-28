/**
 * Audio player for voice messages and attached sound files (composer tray, chat, and quest page),
 * delivery lines from Message.went / Run.went, words below attached sound files,
 * and browser-side 16 kHz mono WAV splitting for non-WAV sound files over 25 MB.
 */
import { Button } from "./game/kit.tsx"
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react"
import { MOST } from "../limits.ts"
import { label as modelLabel, splitModel, type Pickable } from "../model-words.ts"
import { containsWords } from "../transcript.ts"
import type { Media, Run, Went } from "../types.ts"
import type { VoiceMedia } from "../voice-intent.ts"
import { FileName } from "./filename.tsx"
import { useModels } from "./models-store.ts"
import { fetchTimeoutMs } from "./rtt.ts"
import { Icon, size } from "./ui.tsx"
import {
  chooseRecording,
  computePeaks,
  encodeWav,
  MEDIA_PIECE_MAX_COUNT,
  MEDIA_PIECE_MAX_SAMPLES,
  MEDIA_PIECE_MIN_SAMPLES,
  MEDIA_PIECE_OVERLAP_SAMPLES,
  PEAKS_COUNT,
  planWavPieces,
  recordingFileName,
  SAMPLE_RATE,
  type ChosenRecording,
  type WavPieceRange,
} from "./voice/wav.ts"
import "./voice-message.css"

export {
  chooseRecording,
  computePeaks,
  MEDIA_PIECE_MAX_COUNT,
  MEDIA_PIECE_MAX_SAMPLES,
  MEDIA_PIECE_MIN_SAMPLES,
  MEDIA_PIECE_OVERLAP_SAMPLES,
  PEAKS_COUNT,
  planWavPieces,
  recordingFileName,
  type ChosenRecording,
  type WavPieceRange,
}

// --- Shared playback speed (1x, 1.5x, 2x), remembered per device ---

import { SPEEDS, parseSpeed, type PlaybackSpeed } from "../device-preferences.ts"
export { SPEEDS, parseSpeed, type PlaybackSpeed } from "../device-preferences.ts"
export const SPEED_STORAGE_KEY = "ichor.voice.speed"

export function nextSpeed(cur: PlaybackSpeed): PlaybackSpeed {
  const idx = SPEEDS.indexOf(cur)
  return SPEEDS[(idx + 1) % SPEEDS.length]!
}

export function formatSpeed(speed: PlaybackSpeed): string {
  return speed === 1.5 ? "1.5x" : `${speed}x`
}

let speedValue: PlaybackSpeed = 1
try {
  if (typeof localStorage !== "undefined") {
    speedValue = parseSpeed(localStorage.getItem(SPEED_STORAGE_KEY))
  }
} catch {}

const speedListeners = new Set<() => void>()

export function setPlaybackSpeed(next: PlaybackSpeed, persist = false): void {
  const clean = parseSpeed(next)
  if (!persist && speedValue === clean) return
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(SPEED_STORAGE_KEY, String(clean))
    if (persist && localStorage.getItem(SPEED_STORAGE_KEY) !== String(clean)) throw Error()
  } catch (error) {
    if (persist) throw error
  }
  speedValue = clean
  for (const fn of speedListeners) fn()
}

export function cyclePlaybackSpeed(): PlaybackSpeed {
  const next = nextSpeed(speedValue)
  setPlaybackSpeed(next)
  return next
}

export function usePlaybackSpeed(): [PlaybackSpeed, () => PlaybackSpeed] {
  const cur = useSyncExternalStore(
    fn => { speedListeners.add(fn); return () => { speedListeners.delete(fn) } },
    () => speedValue,
    () => 1 as PlaybackSpeed,
  )
  return [cur, cyclePlaybackSpeed]
}

// --- Single active player coordination (playing one stops any other) ---

type ActivePlayer = { id: string; pause: () => void }
let activePlayer: ActivePlayer | null = null

export function stopAllPlayers(exceptId?: string): void {
  if (activePlayer && activePlayer.id !== exceptId) {
    const prev = activePlayer
    activePlayer = null
    try { prev.pause() } catch {}
  }
}

// --- Pure time, peaks, words, and delivery-line helpers ---

/** Validates and clamps waveform peaks to 0..100 integers (at most 64 bars). */
export function normalizePeaks(peaks: readonly number[] | undefined): number[] | undefined {
  if (!Array.isArray(peaks) || peaks.length === 0) return undefined
  const out: number[] = []
  for (let i = 0; i < peaks.length && out.length < PEAKS_COUNT; i++) {
    const n = peaks[i]
    if (typeof n !== "number" || !Number.isFinite(n)) continue
    out.push(Math.max(0, Math.min(100, Math.round(n))))
  }
  return out.length ? out : undefined
}

/** Formats elapsed seconds as M:SS (or H:MM:SS for >= 1 hour). */
export function formatClock(sec: number | undefined): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "0:00"
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
  return `${m}:${String(s).padStart(2, "0")}`
}

/** Formats total recording length as M:SS (or H:MM:SS); sub-second non-zero audio reads 0:01. */
export function formatDurationClock(sec: number | undefined): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "0:00"
  const rounded = Math.max(1, Math.round(sec))
  return formatClock(rounded)
}

/** Spoken duration for screen readers (e.g. "1 minute 5 seconds"). */
export function spokenSeconds(sec: number | undefined): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "0 seconds"
  const total = Math.round(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const parts: string[] = []
  if (h > 0) parts.push(h === 1 ? "1 hour" : `${h} hours`)
  if (m > 0) parts.push(m === 1 ? "1 minute" : `${m} minutes`)
  if (s > 0 || parts.length === 0) parts.push(s === 1 ? "1 second" : `${s} seconds`)
  return parts.join(" ")
}

/** Spoken slider position for aria-valuetext (e.g. "15 seconds of 1 minute 20 seconds"). */
export function spokenTime(cur: number, total?: number): string {
  const nowText = spokenSeconds(cur)
  if (typeof total === "number" && Number.isFinite(total) && total > 0) {
    return `${nowText} of ${spokenSeconds(total)}`
  }
  return nowText
}

const isLateVoiceDoc = (v: Media["voice"]): v is Exclude<Media["voice"], boolean | undefined> =>
  typeof v === "object" && v !== null

export type WordsViewState =
  | { kind: "none" }
  | { kind: "hearing"; text: string }
  | { kind: "words"; text: string; fold: boolean }
  | { kind: "empty"; text: string }

export function wordsState(
  media: Pick<VoiceMedia, "voice" | "words" | "hearing" | "skipVoiceSTT"> | undefined,
  messageText?: string,
): WordsViewState {
  if (!media) return { kind: "none" }

  const late = isLateVoiceDoc(media.voice) ? media.voice : undefined
  const words = media.words?.trim() || late?.text?.trim()
  if (words) {
    if (messageText && containsWords(messageText, words)) return { kind: "none" }
    const fold = words.length > 260 || words.split("\n").length > 4
    return { kind: "words", text: words, fold }
  }

  if (media.skipVoiceSTT) {
    return { kind: "none" }
  }

  if (typeof media.hearing === "number" || late) {
    return { kind: "hearing", text: "Writing down the words…" }
  }
  return { kind: "empty", text: "No words are available for this recording." }
}

/** True when a delivery failure reason means the outcome is uncertain and must be checked before retrying. */
export function isUncertainDelivery(why?: string): boolean {
  const w = (why ?? "").trim().toLowerCase()
  return w.includes("uncertain") || w.includes("unconfirmed") || w.includes("ambiguous") || w.includes("may already have")
}

/** Plain, user-safe reason phrase for a `Went` entry (never exposes raw errors). */
export function plainWentWhy(way: Went["way"], why?: string): string {
  const w = (why ?? "").trim().toLowerCase()
  if (way === "sound") return ""
  if (isUncertainDelivery(w)) {
    return "delivery outcome is uncertain; check before retrying"
  }
  if (way === "none") {
    if (w.includes("does not hear") || w.includes("does not take") || w.includes("not support") || w.includes("unsupported")) {
      return "this model does not take direct sound"
    }
    if (w.includes("stale") || w.includes("not been tested") || w.includes("not tested") || w.includes("unverified") || w.includes("evidence")) {
      return "hearing support is unverified or stale for this model and server"
    }
    if (w.includes("format") || w.includes("only wav and m4a")) {
      return "this model does not take this sound format"
    }
    if (w.includes("too many sound") || w.includes("count")) {
      return "too many sound files in one message"
    }
    if (w.includes("aggregate") || w.includes("total size")) {
      return "the total sound size exceeds the transport limit"
    }
    if (w.includes("over ") || w.includes("too large") || w.includes("limit") || w.includes("mb") || w.includes("byte")) {
      return "the recording exceeds the transport limit for direct sound"
    }
    if (w.includes("empty")) return "the recording was empty"
    if (w.includes("rejected") || w.includes("refused") || w.includes("transfer") || w.includes("could not send") || w.includes("failed")) {
      return "sending the sound failed or was rejected by the transport"
    }
    if (w.includes("missing") || w.includes("word")) return "words are missing"
    return "neither sound nor words were ready"
  }
  if (!w) return ""
  if (w.includes("previous sound attempt failed") || w.includes("could not send sound") || w.includes("sending the sound failed") || w.includes("failed")) {
    return "sending the sound failed"
  }
  if (w.includes("does not hear") || w.includes("does not take") || w.includes("not support")) {
    return "it does not take sound"
  }
  if (w.includes("not been tested") || w.includes("not tested")) {
    return "it has not been tested for sound yet"
  }
  if (w.includes("format") || w.includes("only wav and m4a")) {
    return "it does not take this sound format"
  }
  if (w.includes("over ") || w.includes("too large") || w.includes("mb")) {
    return "the recording is too large for direct sound"
  }
  if (w.includes("too many sound")) {
    return "too many sound files in one message"
  }
  if (w.includes("empty")) {
    return "the recording was empty"
  }
  return ""
}

function plainModelName(model: string | undefined, models: readonly Pickable[] = []): string {
  if (!model || !model.trim()) return ""
  const { key } = splitModel(model.trim())
  if (!key) return ""
  const raw = modelLabel(key, models).trim()
  // Clean up e.g. "Gemini 4 Neon" -> "Gemini Neon" if catalog isn't loaded yet.
  return raw.replace(/\bGemini \d+(?:\.\d+)? (Neon|Hydrogen|Helium|Carbon|Argon)\b/i, "Gemini $1")
}

function formatOneWent(w: Went, models: readonly Pickable[] = []): string {
  const name = plainModelName(w.model, models)
  const reason = plainWentWhy(w.way, w.why)
  if (w.way === "sound") {
    return name ? `${name} got the sound` : "Got the sound"
  }
  if (w.way === "words") {
    const base = name ? `${name} got the words` : "Got the words"
    if (w.why === "Transcribed by the speech proxy") return `${base} via the speech proxy`
    return reason ? `${base}: ${reason}` : base
  }
  if (w.way === "none" && isUncertainDelivery(w.why)) {
    return name
      ? `Delivery to ${name} is uncertain: ${reason}. Recording kept for playback.`
      : `Delivery is uncertain: ${reason}. Recording kept for playback.`
  }
  const base = name ? `${name} got no sound or words` : "Got no sound or words"
  return reason ? `${base}: ${reason}` : base
}

/** One small line below a chat message from Message.went; empty string before anything went. */
export function formatWent(went: readonly Went[] | undefined, models: readonly Pickable[] = []): string {
  if (!went?.length) return ""
  const seen = new Set<string>()
  const parts: string[] = []
  for (const w of went) {
    const sentence = formatOneWent(w, models)
    if (sentence && !seen.has(sentence)) {
      seen.add(sentence)
      parts.push(sentence)
    }
  }
  return parts.join(" · ")
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? ""
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

/**
 * One small line below a sound file on the quest page from Run.went across quest agents.
 * Joins agents that received the file the same way; returns "" before anything went.
 */
export function formatQuestWent(
  mediaId: string,
  runs: readonly { who: string; run?: Run }[],
  models: readonly Pickable[] = [],
): string {
  const groups = new Map<string, { sentence: string; agents: string[] }>()
  for (const entry of runs) {
    const list = entry.run?.went
    if (!list?.length) continue
    for (const w of list) {
      if (w.media !== mediaId) continue
      const sentence = formatOneWent(w, models)
      if (!sentence) continue
      let g = groups.get(sentence)
      if (!g) groups.set(sentence, g = { sentence, agents: [] })
      const who = entry.who.replace(/\bJudge\b/g, "Angel")
      if (who && !g.agents.includes(who)) g.agents.push(who)
    }
  }
  if (!groups.size) return ""
  const parts: string[] = []
  for (const g of groups.values()) {
    parts.push(g.agents.length ? `${joinList(g.agents)}: ${g.sentence}` : g.sentence)
  }
  return parts.join(" · ")
}

// --- Browser-side 16 kHz mono WAV splitting for non-WAV sound files > 25 MB ---

export const PROXY_MAX_BYTES = 25 * 1024 * 1024

/** True when an uploaded sound file is > 25 MB and not WAV, so the browser must send WAV pieces to POST /media/<id>/words. */
export function needsBrowserWords(file: { skipVoiceSTT?: boolean; size: number; type?: string; kind?: string }, serverType?: string): boolean {
  if (file.skipVoiceSTT) return false
  const mime = (serverType || file.type || "").split(";")[0]!.trim().toLowerCase()
  const isSound = file.kind === "sound" || mime.startsWith("audio/")
  if (!isSound) return false
  if (file.size <= PROXY_MAX_BYTES || file.size > MOST) return false
  return mime !== "audio/wav" && mime !== "audio/wave" && mime !== "audio/x-wav"
}

export type LargeAudioProgress = {
  phase: "decoding" | "sending"
  done: number
  total: number
  text: string
}

function clampPieceSamples(samples: Float32Array): Float32Array {
  if (samples.length >= MEDIA_PIECE_MIN_SAMPLES) return samples
  const padded = new Float32Array(MEDIA_PIECE_MIN_SAMPLES)
  padded.set(samples, 0)
  return padded
}

/** Tells the server that browser-side decoding/piece upload could not finish so Media.hearing is cleared. */
export async function clearLargeAudioHearing(mediaId: string): Promise<void> {
  if (!mediaId || typeof fetch !== "function") return
  try {
    await fetch(`/media/${encodeURIComponent(mediaId)}/words?failed=1`, {
      method: "POST",
      keepalive: true,
    })
  } catch {}
}

/**
 * Decodes a large non-WAV sound file to 16 kHz mono in the browser via OfflineAudioContext,
 * then sends ordered WAV pieces (each under 4 MiB / 130 s, safely under 24 MB) sequentially to
 * POST /media/<id>/words, freeing each piece's buffer immediately after upload.
 */
export async function transcribeLargeAudio(
  mediaId: string,
  blob: Blob,
  opts: {
    signal?: AbortSignal
    onProgress?: (p: LargeAudioProgress) => void
  } = {},
): Promise<{ ok: boolean; words?: string; error?: string }> {
  if (blob.size > MOST) {
    return { ok: false, error: "This sound file is over 50 MB, so its words are missing." }
  }
  const OfflineCtx = typeof window !== "undefined"
    ? (window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext)
    : undefined
  if (!OfflineCtx) {
    return { ok: false, error: "This browser cannot read large sound files, so its words are missing." }
  }

  opts.onProgress?.({ phase: "decoding", done: 0, total: 0, text: "Reading the sound file…" })

  let mono: Float32Array | null = null
  try {
    let encoded: ArrayBuffer | null = await blob.arrayBuffer()
    if (opts.signal?.aborted) { encoded = null; return { ok: false, error: "Cancelled." } }

    const decodeCtx = new OfflineCtx(1, 1, SAMPLE_RATE)
    let decoded: AudioBuffer | null = await decodeCtx.decodeAudioData(encoded)
    encoded = null
    if (opts.signal?.aborted) { decoded = null; return { ok: false, error: "Cancelled." } }

    const targetFrames = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE))
    if (decoded.sampleRate === SAMPLE_RATE && decoded.numberOfChannels === 1) {
      mono = new Float32Array(decoded.getChannelData(0))
      decoded = null
    } else {
      const renderCtx = new OfflineCtx(1, targetFrames, SAMPLE_RATE)
      const src = renderCtx.createBufferSource()
      src.buffer = decoded
      src.connect(renderCtx.destination)
      src.start(0)
      let rendered: AudioBuffer | null = await renderCtx.startRendering()
      decoded = null
      if (opts.signal?.aborted) { rendered = null; return { ok: false, error: "Cancelled." } }
      mono = new Float32Array(rendered.getChannelData(0))
      rendered = null
    }
  } catch {
    mono = null
    return { ok: false, error: "This browser could not read the sound file, so its words are missing." }
  }

  const pieces = planWavPieces(mono.length)
  if (!pieces.length) {
    mono = null
    return { ok: false, error: "No sound was found in this file, so its words are missing." }
  }

  if (pieces.at(-1)!.end !== mono.length) {
    return { ok: false, error: "This recording is too long to write down in full. Split it into smaller files." }
  }

  let finalWords: string | undefined
  try {
    for (let i = 0; i < pieces.length; i++) {
      if (opts.signal?.aborted) return { ok: false, error: "Cancelled." }
      const piece = pieces[i]!
      opts.onProgress?.({
        phase: "sending",
        done: i,
        total: pieces.length,
        text: `Writing down the words (${i + 1} of ${pieces.length})…`,
      })

      let wav: Uint8Array<ArrayBuffer> | null = encodeWav(clampPieceSamples(mono.subarray(piece.start, piece.end)), SAMPLE_RATE)
      const url = `/media/${encodeURIComponent(mediaId)}/words?n=${piece.n}&of=${pieces.length}&overlap=${piece.overlapped ? 1 : 0}`

      let ok = false
      let body: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 3; attempt++) {
        if (opts.signal?.aborted) { wav = null; return { ok: false, error: "Cancelled." } }
        const reqAc = new AbortController()
        const onParentAbort = () => reqAc.abort(opts.signal?.reason)
        opts.signal?.addEventListener("abort", onParentAbort, { once: true })
        const reqTimer = setTimeout(() => reqAc.abort(new DOMException("Timed out", "TimeoutError")), fetchTimeoutMs(30_000))
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { "content-type": "audio/wav" },
            body: wav,
            signal: reqAc.signal,
          })
          body = await res.json().catch(() => undefined) as Record<string, unknown> | undefined
          if (res.ok) {
            ok = true
            break
          }
          if ((res.status === 429 || res.status === 503) && attempt < 2) {
            const retrySec = typeof body?.retry === "number" && Number.isFinite(body.retry)
              ? Math.min(30, Math.max(1, body.retry))
              : 2 * (attempt + 1)
            await new Promise<void>(resolve => {
              const t = setTimeout(resolve, retrySec * 1000)
              opts.signal?.addEventListener("abort", () => { clearTimeout(t); resolve() }, { once: true })
            })
            continue
          }
          break
        } catch {
          if (opts.signal?.aborted) { wav = null; return { ok: false, error: "Cancelled." } }
          if (attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 1_500 * (attempt + 1)))
            continue
          }
        } finally {
          clearTimeout(reqTimer)
          opts.signal?.removeEventListener("abort", onParentAbort)
        }
      }

      // Free the piece WAV buffer immediately after uploading.
      wav = null

      if (!ok) {
        return { ok: false, error: "The file is attached, but its words are missing." }
      }
      if (i === pieces.length - 1) {
        if (body?.done !== true || typeof body.words !== "string") {
          return { ok: false, error: "The recording is still missing some words. Try again." }
        }
        finalWords = body.words
      }
    }
    return { ok: true, words: finalWords }
  } finally {
    mono = null
  }
}

// --- Error wording for <audio> playback failures ---

function audioErrorMessage(err: MediaError | null | undefined): string {
  if (!err) return "This recording could not be played."
  if (err.code === 4 || err.code === 2) return "This recording is gone or cannot be played."
  if (err.code === 3) return "This recording cannot be played."
  return "This recording could not be played."
}

// --- <VoicePlayer> component ---

export type VoicePlayerProps = {
  src?: string
  name?: string
  seconds?: number
  peaks?: readonly number[]
  compact?: boolean
  note?: string
  className?: string
}

export function VoicePlayer({
  src,
  name,
  seconds,
  peaks: rawPeaks,
  compact,
  note,
  className,
}: VoicePlayerProps) {
  const playerId = useId()
  const audioRef = useRef<HTMLAudioElement>(null)
  const sliderRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const pendingSeekRef = useRef<number | null>(null)
  const scrubbingRef = useRef(false)
  const failedOnceRef = useRef(false)

  const [speed, cycleSpeed] = usePlaybackSpeed()
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(() => (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 0))
  const [error, setError] = useState("")

  const peaks = useMemo(() => normalizePeaks(rawPeaks), [rawPeaks])
  const labelName = name?.trim() || "voice recording"

  // Keep known duration updated when server/recorder provides seconds before metadata loads.
  useEffect(() => {
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
      setDuration(prev => (prev > 0 ? prev : seconds))
    }
  }, [seconds])

  // Sync playbackRate whenever the device speed preference changes.
  useEffect(() => {
    const el = audioRef.current
    if (el) el.playbackRate = speed
  }, [speed])

  // Cleanup on unmount: stop playback and release activePlayer slot.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const el = audioRef.current
      if (el) {
        try { el.pause() } catch {}
      }
      if (activePlayer?.id === playerId) activePlayer = null
    }
  }, [playerId])

  const seekTo = useCallback((nextSec: number) => {
    const el = audioRef.current
    const dur = (el && Number.isFinite(el.duration) && el.duration > 0) ? el.duration : duration
    const clamped = dur > 0 ? Math.max(0, Math.min(dur, nextSec)) : Math.max(0, nextSec)
    setCurrentTime(clamped)
    if (el && el.readyState >= 1 && Number.isFinite(el.duration) && el.duration > 0) {
      pendingSeekRef.current = null
      try { el.currentTime = Math.min(el.duration, clamped) } catch {}
    } else {
      pendingSeekRef.current = clamped
    }
  }, [duration])

  const togglePlay = useCallback(() => {
    const el = audioRef.current
    if (!el || !src) {
      setError("This recording is gone or cannot be played.")
      return
    }
    if (playing) {
      el.pause()
      return
    }

    setError("")
    stopAllPlayers(playerId)
    activePlayer = {
      id: playerId,
      pause: () => {
        audioRef.current?.pause()
      },
    }

    if (failedOnceRef.current) {
      failedOnceRef.current = false
      try { el.load() } catch {}
    }
    el.playbackRate = speed
    if (el.ended || (duration > 0 && currentTime >= duration - 0.05 && pendingSeekRef.current === null)) {
      try { el.currentTime = 0 } catch {}
      setCurrentTime(0)
    }

    // Start play() synchronously inside the tap gesture (required by Safari on iPhone).
    try {
      const p = el.play()
      if (p && typeof p.then === "function") {
        p.then(() => {
          if (mountedRef.current) setPlaying(true)
        }).catch(err => {
          if (!mountedRef.current) return
          if (activePlayer?.id === playerId) activePlayer = null
          setPlaying(false)
          if (err && typeof err === "object" && (err as { name?: string }).name === "AbortError") return
          failedOnceRef.current = true
          setError(audioErrorMessage(el.error))
        })
      }
    } catch {
      if (activePlayer?.id === playerId) activePlayer = null
      setPlaying(false)
      failedOnceRef.current = true
      setError("This recording could not be played.")
    }
  }, [src, playing, playerId, speed, duration, currentTime])

  const seekFromClientX = useCallback((clientX: number) => {
    const el = sliderRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const dur = (audioRef.current && Number.isFinite(audioRef.current.duration) && audioRef.current.duration > 0)
      ? audioRef.current.duration
      : duration
    if (dur > 0) seekTo(frac * dur)
  }, [duration, seekTo])

  const onSliderPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return
    e.preventDefault()
    scrubbingRef.current = true
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
    seekFromClientX(e.clientX)
  }

  const onSliderPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return
    seekFromClientX(e.clientX)
  }

  const onSliderPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return
    scrubbingRef.current = false
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch {}
  }

  const onSliderKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const dur = (audioRef.current && Number.isFinite(audioRef.current.duration) && audioRef.current.duration > 0)
      ? audioRef.current.duration
      : duration
    const step = dur > 0 && dur < 20 ? Math.max(1, Math.round(dur * 0.1)) : 5
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault()
      seekTo(currentTime + step)
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault()
      seekTo(currentTime - step)
    } else if (e.key === "PageUp") {
      e.preventDefault()
      seekTo(currentTime + 15)
    } else if (e.key === "PageDown") {
      e.preventDefault()
      seekTo(currentTime - 15)
    } else if (e.key === "Home") {
      e.preventDefault()
      seekTo(0)
    } else if (e.key === "End" && dur > 0) {
      e.preventDefault()
      seekTo(dur)
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault()
      togglePlay()
    }
  }

  const progress = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0
  const pct = Math.round(progress * 1000) / 10
  const maxSlider = Math.max(1, Math.round(duration))
  const curSlider = Math.min(maxSlider, Math.round(currentTime))

  return (
    <div
      className={className ? `vm-player ${className}` : "vm-player"}
      data-playing={playing ? "true" : undefined}
      data-compact={compact ? "true" : undefined}
      data-has-peaks={peaks ? "true" : undefined}
    >
      <audio
        ref={audioRef}
        className="vm-audio"
        src={src || undefined}
        preload="none"
        playsInline
        aria-hidden="true"
        onLoadedMetadata={e => {
          const el = e.currentTarget
          el.playbackRate = speed
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration)
            if (pendingSeekRef.current !== null) {
              const target = Math.max(0, Math.min(el.duration, pendingSeekRef.current))
              pendingSeekRef.current = null
              try { el.currentTime = target } catch {}
              setCurrentTime(target)
            }
          }
        }}
        onDurationChange={e => {
          const d = e.currentTarget.duration
          if (Number.isFinite(d) && d > 0) setDuration(d)
        }}
        onTimeUpdate={e => {
          if (!scrubbingRef.current) setCurrentTime(e.currentTarget.currentTime)
        }}
        onPlay={e => {
          e.currentTarget.playbackRate = speed
          setPlaying(true)
          setError("")
        }}
        onPause={() => {
          setPlaying(false)
          if (activePlayer?.id === playerId) activePlayer = null
        }}
        onEnded={() => {
          setPlaying(false)
          if (activePlayer?.id === playerId) activePlayer = null
          setCurrentTime(duration)
        }}
        onError={e => {
          failedOnceRef.current = true
          setPlaying(false)
          if (activePlayer?.id === playerId) activePlayer = null
          setError(audioErrorMessage(e.currentTarget.error))
        }}
      />

      <div className="vm-controls">
        <button
          type="button"
          className="vm-play"
          data-playing={playing ? "true" : undefined}
          aria-label={playing ? `Pause ${labelName}` : `Play ${labelName}`}
          aria-pressed={playing}
          onClick={togglePlay}
        >
          <Icon name={playing ? "pause" : "play"} size={17} />
        </button>

        <div className="vm-center">
          <div
            ref={sliderRef}
            className="vm-slider"
            role="slider"
            tabIndex={0}
            aria-label={`Seek ${labelName}`}
            aria-valuemin={0}
            aria-valuemax={maxSlider}
            aria-valuenow={curSlider}
            aria-valuetext={spokenTime(currentTime, duration > 0 ? duration : undefined)}
            onPointerDown={onSliderPointerDown}
            onPointerMove={onSliderPointerMove}
            onPointerUp={onSliderPointerEnd}
            onPointerCancel={onSliderPointerEnd}
            onKeyDown={onSliderKeyDown}
          >
            {peaks ? (
              <span className="vm-peaks" aria-hidden="true">
                {peaks.map((p, idx) => {
                  const barPos = (idx + 0.5) / peaks.length
                  const past = progress > 0 && barPos <= progress
                  return (
                    <span
                      key={idx}
                      className="vm-bar"
                      data-past={past ? "true" : undefined}
                      style={{ height: `${Math.max(12, Math.min(100, p))}%` }}
                    />
                  )
                })}
              </span>
            ) : (
              <span className="vm-track" aria-hidden="true">
                <span className="vm-fill" style={{ width: `${pct}%` }} />
                <span className="vm-thumb" style={{ left: `${pct}%` }} />
              </span>
            )}
          </div>

          <div className="vm-sub">
            <span className="vm-time">
              {formatClock(currentTime)}{duration > 0 ? ` / ${formatDurationClock(duration)}` : ""}
            </span>
            {note ? <span className="vm-state-note">{note}</span> : null}
          </div>
        </div>

        <button
          type="button"
          className="vm-speed"
          data-fast={speed !== 1 ? "true" : undefined}
          aria-label={`Playback speed ${formatSpeed(speed)}`}
          title="Change playback speed"
          onClick={() => {
            const next = cycleSpeed()
            if (audioRef.current) audioRef.current.playbackRate = next
          }}
        >
          {formatSpeed(speed)}
        </button>
      </div>

      {error ? <p className="vm-error" role="alert">{error}</p> : null}
    </div>
  )
}

// --- <SoundAttachment> for chat messages and quest pages ---

export type QuestRunEntry = { who: string; run?: Run }

function QuestWentLine({ mediaId, runs }: { mediaId: string; runs: readonly QuestRunEntry[] }) {
  const { models } = useModels()
  const text = useMemo(() => formatQuestWent(mediaId, runs, models), [mediaId, runs, models])
  if (!text) return null
  return <p className="vm-went" data-went="true">{text}</p>
}

export function SoundAttachment({
  id,
  media,
  messageText,
  wentLine,
  questRuns,
  failure,
  uncertain,
  onRetry,
  recoveryLabel,
  onRecover,
}: {
  id: string
  media: VoiceMedia
  messageText?: string
  wentLine?: string
  questRuns?: readonly QuestRunEntry[]
  /** Optional safe failure or uncertain-delivery reason shown alongside the retained recording. */
  failure?: string
  /** True when delivery outcome is uncertain and should be checked before retrying. */
  uncertain?: boolean
  /** Optional retry action for a retained failed recording. */
  onRetry?: () => void
  /** Optional label for a secondary recovery action (for example changing the model or preference). */
  recoveryLabel?: string
  /** Optional secondary recovery action callback. */
  onRecover?: () => void
}) {
  const url = `/media/${encodeURIComponent(id)}`
  const downloadUrl = `${url}?download=1`
  const [expanded, setExpanded] = useState(false)

  const words = useMemo(
    () => wordsState(media, messageText),
    [media.voice, media.words, media.hearing, media.skipVoiceSTT, messageText],
  )
  const isVoiceNote = media.voice === true || (typeof media.voice === "object" && media.voice !== null) || /^voice-\d{4}-\d{2}-\d{2}T/.test(media.name)
  const isUncertain = Boolean(uncertain || (failure && isUncertainDelivery(failure)))

  return (
    <div
      className="fc-media fc-media-sound"
      data-kind="sound"
      data-media-id={id}
      data-uncertain={isUncertain ? "true" : undefined}
      data-failed={failure && !isUncertain ? "true" : undefined}
    >
      <div className="vm-card">
        {!isVoiceNote ? (
          <div className="vm-file-head">
            <span className="vm-file-name">
              <FileName name={media.name} />
            </span>
            <span className="vm-file-size">{size(media.size)}</span>
          </div>
        ) : null}

        <VoicePlayer
          src={url}
          name={media.name}
          seconds={media.seconds}
          peaks={media.peaks}
        />

        {failure ? (
          <div
            className="vm-recovery"
            data-uncertain={isUncertain ? "true" : undefined}
            role={isUncertain ? "status" : "alert"}
          >
            <strong className="vm-recovery-head">
              {isUncertain ? "Delivery uncertain" : "Recording not sent"}
            </strong>
            <p className="vm-recovery-why">{failure}</p>
            <p className="vm-recovery-hint">
              {isUncertain
                ? "The recording is kept for playback. Check whether the message arrived before retrying."
                : "The recording is kept for playback. Try again, or change the model or voice delivery preference."}
            </p>
            {onRetry || (onRecover && recoveryLabel) ? (
              <div className="vm-recovery-actions">
                {onRetry ? (
                  <Button
                    size="sm"
                    icon={<Icon name="fresh" size={15} />}
                    type="button"
                    className="vm-recovery-btn"
                    onClick={onRetry}
                  >
                    Try again
                  </Button>
                ) : null}
                {onRecover && recoveryLabel ? (
                  <Button
                    size="sm"
                    kind="quiet"
                    feelKind={false}
                    type="button"
                    className="vm-recovery-btn"
                    onClick={onRecover}
                  >
                    {recoveryLabel}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {words.kind === "hearing" ? (
          <p className="vm-words-status" role="status">{words.text}</p>
        ) : words.kind === "empty" ? (
          <p className="vm-words-status">{words.text}</p>
        ) : words.kind === "words" ? (
          <div className="vm-words-box">
            <p className="vm-words" data-folded={words.fold && !expanded ? "true" : undefined}>
              {words.text}
            </p>
            {words.fold ? (
              <Button feelKind={false}
                type="button"
                className="quiet vm-words-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded(v => !v)}
              >
                {expanded ? "Show less" : "Show more"}
              </Button>
            ) : null}
          </div>
        ) : null}

        <div className="vm-foot">
          <a
            className="fc-media-dl"
            href={downloadUrl}
            download={media.name}
            aria-label={`Download ${media.name}`}
            data-download="true"
          >
            <Icon name="download" size={17} />
            <span>Download</span>
          </a>
        </div>
      </div>

      {media.odd ? <p className="fc-odd" role="note">{media.odd}</p> : null}
      {wentLine ? <p className="vm-went" data-went="true">{wentLine}</p> : questRuns?.length ? <QuestWentLine mediaId={id} runs={questRuns} /> : null}
    </div>
  )
}

// --- <WentLine> below chat messages ---

export function WentLine({ went }: { went?: readonly Went[] }) {
  const { models } = useModels()
  const text = useMemo(() => formatWent(went, models), [went, models])
  if (!text) return null
  return <p className="vm-went" data-went="true">{text}</p>
}
