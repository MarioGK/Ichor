/**
 * Browser-side video preparation: picks upright JPEG stills shortly after visual changes (including
 * localized changes like a small dialog), fills long quiet stretches, handles Infinity-duration WebM
 * recordings, detects audio tracks from the file container itself, and extracts 16 kHz mono WAV parts
 * only when needed (>25 MB or non-MP4/WebM formats like .mov).
 */
import { probeVideo, type SliceReader } from "../film-probe.ts"
import { MOST } from "../limits.ts"
import type { Media } from "../types.ts"
import { DIRECT_AUDIO_LIMIT, type FilmStep, type FilmStill, type PreparedFilm, type PrepareFilmOpts } from "./film-limits.ts"
import { fetchTimeoutMs } from "./rtt.ts"
export { DIRECT_AUDIO_LIMIT, type FilmStep, type FilmStill, type PreparedFilm, type PrepareFilmOpts } from "./film-limits.ts"

const DEFAULT_MAX_STILLS = 8
const DEFAULT_MAX_SIDE = 1024
const DEFAULT_MAX_STEPS = 96
const DEFAULT_MAX_MS = 25_000
const DEFAULT_WAV_PART_SECONDS = 240 // 4 min @ 16 kHz mono 16-bit = ~7.68 MB, well under 25 MB
const SAMPLE_RATE = 16_000

const SCAN_LONG_SIDE = 96
const GRID_COLS = 6
const GRID_ROWS = 6
const CHANGE_THRESH = 0.08
const STEADY_THRESH = 0.04

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException("Aborted", "AbortError")
}

function checkAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal)
}

function fileReader(file: File): SliceReader {
  return {
    size: file.size,
    async slice(start: number, end: number) {
      return new Uint8Array(await file.slice(start, end).arrayBuffer())
    },
  }
}

function waitVideo(video: HTMLVideoElement, events: string[], signal?: AbortSignal, timeoutMs = 12_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal))
    const ac = new AbortController()
    const opts = { once: true, signal: ac.signal }
    const finish = (fn: () => void) => {
      clearTimeout(timer)
      ac.abort()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new Error("Timed out reading video."))), timeoutMs)
    const onError = () => finish(() => reject(new Error("Video error.")))
    for (const ev of events) video.addEventListener(ev, () => finish(resolve), opts)
    video.addEventListener("error", onError, opts)
    signal?.addEventListener("abort", () => finish(() => reject(abortError(signal))), opts)
  })
}

async function seekTo(video: HTMLVideoElement, target: number, signal?: AbortSignal, timeoutMs = 8_000): Promise<void> {
  checkAborted(signal)
  const desired = Math.max(0, target)
  if (Math.abs(video.currentTime - desired) < 0.005 && video.readyState >= 2) return
  const pending = waitVideo(video, ["seeked"], signal, timeoutMs)
  video.currentTime = desired
  await pending
}

/** Compares two RGBA scan frames using a 6x6 block grid so localized changes (like a corner dialog) stand out. */
function frameDiff(a: Uint8ClampedArray, b: Uint8ClampedArray, w: number, h: number): number {
  const blocks = GRID_COLS * GRID_ROWS
  const blockSum = new Float64Array(blocks)
  const blockCnt = new Uint32Array(blocks)
  let totalSum = 0

  for (let y = 0; y < h; y++) {
    const by = Math.min(GRID_ROWS - 1, Math.floor((y * GRID_ROWS) / h))
    const rowOff = y * w * 4
    for (let x = 0; x < w; x++) {
      const bx = Math.min(GRID_COLS - 1, Math.floor((x * GRID_COLS) / w))
      const i = rowOff + x * 4
      const d = Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!)
      totalSum += d
      const idx = by * GRID_COLS + bx
      blockSum[idx]! += d
      blockCnt[idx]! += 1
    }
  }

  let top1 = 0
  let top2 = 0
  for (let i = 0; i < blocks; i++) {
    const cnt = blockCnt[i]!
    if (!cnt) continue
    const mad = blockSum[i]! / (cnt * 3 * 255)
    if (mad >= top1) { top2 = top1; top1 = mad }
    else if (mad > top2) top2 = mad
  }

  const wholeMad = totalSum / (Math.max(1, w * h) * 3 * 255)
  const top2Mean = (top1 + top2) / 2
  return Math.max(wholeMad * 1.5, top2Mean)
}

type ScanSample = { t: number; diff: number }

/** Picks up to `maxStills` timestamps: first frame, shortly after each strong steady change, and quiet-stretch fills. */
function pickTimestamps(samples: ScanSample[], duration: number, maxStills: number): number[] {
  if (!samples.length) return []
  const candidates: { t: number; strength: number }[] = []

  for (let i = 1; i < samples.length; i++) {
    if (samples[i]!.diff < CHANGE_THRESH) continue
    let peak = samples[i]!.diff
    let endIdx = i
    // Walk through multi-step transitions (fades/slides) until the scene settles, capped to 1.5 s / 5 steps.
    while (
      endIdx + 1 < samples.length &&
      samples[endIdx + 1]!.diff >= STEADY_THRESH &&
      samples[endIdx + 1]!.t - samples[i]!.t <= 1.5 &&
      endIdx - i < 5
    ) {
      endIdx++
      if (samples[endIdx]!.diff > peak) peak = samples[endIdx]!.diff
    }
    // Prefer the first verified steady frame shortly AFTER the change.
    const pickIdx = endIdx + 1 < samples.length && samples[endIdx + 1]!.diff < STEADY_THRESH ? endIdx + 1 : endIdx
    candidates.push({ t: samples[pickIdx]!.t, strength: peak })
    i = endIdx
  }

  const minGap = Math.max(0.3, Math.min(2.0, duration * 0.025))
  const selected: number[] = [samples[0]!.t]

  candidates.sort((a, b) => b.strength - a.strength || a.t - b.t)
  for (const c of candidates) {
    if (selected.length >= maxStills) break
    if (selected.every(t => Math.abs(t - c.t) >= minGap)) selected.push(c.t)
  }
  selected.sort((a, b) => a - b)

  // Fill long quiet stretches evenly by splitting the longest gap while it exceeds the quiet threshold.
  const quietThreshold = Math.max(4, duration / 4)
  const endCap = Math.max(0, duration - 0.15)
  while (selected.length < maxStills) {
    let bestA = 0
    let bestB = 0
    let bestGap = 0
    for (let i = 0; i < selected.length - 1; i++) {
      const gap = selected[i + 1]! - selected[i]!
      if (gap > bestGap) { bestGap = gap; bestA = selected[i]!; bestB = selected[i + 1]! }
    }
    const tailGap = duration - selected.at(-1)!
    if (tailGap > bestGap) { bestGap = tailGap; bestA = selected.at(-1)!; bestB = duration }
    if (bestGap <= quietThreshold) break
    const mid = Math.min(bestA + (bestB - bestA) / 2, endCap)
    if (selected.some(t => Math.abs(t - mid) < minGap)) break
    selected.push(mid)
    selected.sort((a, b) => a - b)
  }

  return selected
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality = 0.85): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error("Could not encode picture."))), "image/jpeg", quality)
  })
}

async function extractStills(
  file: File,
  signal: AbortSignal | undefined,
  opts: Required<Pick<PrepareFilmOpts, "maxSteps" | "maxMs" | "maxStills" | "maxSide">>,
): Promise<{ stills: FilmStill[]; length?: number }> {
  checkAborted(signal)
  const started = Date.now()
  const url = URL.createObjectURL(file)
  const video = document.createElement("video")
  video.muted = true
  video.playsInline = true
  video.setAttribute("playsinline", "")
  video.preload = "auto"

  try {
    const loaded = waitVideo(video, ["loadeddata"], signal, 12_000)
    video.src = url
    video.load()
    await loaded

    let duration = video.duration
    if (!Number.isFinite(duration) || duration <= 0) {
      // Recordings in WebM often report duration === Infinity until we seek to the end.
      await seekTo(video, 1e7, signal, 8_000).catch(() => {})
      if (Number.isFinite(video.duration) && video.duration > 0) {
        duration = video.duration
      } else if (Number.isFinite(video.currentTime) && video.currentTime > 0 && video.currentTime < 1e6) {
        duration = video.currentTime
      }
      await seekTo(video, 0, signal, 5_000).catch(() => {})
    }

    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) throw new Error("The pictures could not be made, because this video has no picture.")

    const hasLength = Number.isFinite(duration) && duration > 0
    const length = hasLength ? Math.round(duration * 100) / 100 : undefined

    // Full-size output canvas (upright: browser applies video rotation metadata on drawImage).
    const outScale = Math.min(1, opts.maxSide / Math.max(vw, vh))
    const outW = Math.max(1, Math.round(vw * outScale))
    const outH = Math.max(1, Math.round(vh * outScale))
    const outCanvas = document.createElement("canvas")
    outCanvas.width = outW
    outCanvas.height = outH
    const outCtx = outCanvas.getContext("2d")
    if (!outCtx) throw new Error("The pictures could not be made in this browser.")

    if (!hasLength) {
      // Duration could not be resolved at all; still return the first frame.
      outCtx.drawImage(video, 0, 0, outW, outH)
      const blob = await canvasToJpeg(outCanvas)
      return { stills: [{ at: 0, blob }], length: undefined }
    }

    // Step through the video at a small size and compare neighbouring frames by blocks.
    const scanScale = Math.min(1, SCAN_LONG_SIDE / Math.max(vw, vh))
    const scanW = Math.max(16, Math.round(vw * scanScale))
    const scanH = Math.max(16, Math.round(vh * scanScale))
    const scanCanvas = document.createElement("canvas")
    scanCanvas.width = scanW
    scanCanvas.height = scanH
    const scanCtx = scanCanvas.getContext("2d", { willReadFrequently: true })
    if (!scanCtx) throw new Error("The pictures could not be made in this browser.")

    const maxSteps = Math.max(2, opts.maxSteps)
    const step = Math.max(duration < 2 ? 0.1 : 0.2, duration / maxSteps)
    const maxSeek = Math.max(0, duration - 0.05)
    const scanTimes: number[] = []
    for (let t = 0; t <= maxSeek && scanTimes.length < maxSteps; t += step) {
      scanTimes.push(Math.min(maxSeek, Math.round(t * 1000) / 1000))
    }
    if (scanTimes.length < maxSteps && maxSeek - (scanTimes.at(-1) ?? 0) > step * 0.4) {
      scanTimes.push(Math.round(maxSeek * 1000) / 1000)
    }

    const scanBudgetMs = Math.max(1_000, opts.maxMs * 0.65)
    const samples: ScanSample[] = []
    let prevPixels: Uint8ClampedArray | undefined

    for (const t of scanTimes) {
      checkAborted(signal)
      if (samples.length >= 2 && Date.now() - started > scanBudgetMs) break
      await seekTo(video, t, signal, 6_000)
      scanCtx.drawImage(video, 0, 0, scanW, scanH)
      const curr = scanCtx.getImageData(0, 0, scanW, scanH).data
      const actual = Number.isFinite(video.currentTime) ? video.currentTime : t
      const diff = prevPixels ? frameDiff(prevPixels, curr, scanW, scanH) : 0
      samples.push({ t: actual, diff })
      prevPixels = curr
    }

    const chosen = pickTimestamps(samples, duration, opts.maxStills)
    const stills: FilmStill[] = []

    for (const t of chosen) {
      checkAborted(signal)
      if (stills.length > 0 && Date.now() - started > opts.maxMs) break
      await seekTo(video, Math.min(maxSeek, t), signal, 6_000)
      outCtx.drawImage(video, 0, 0, outW, outH)
      let blob = await canvasToJpeg(outCanvas, 0.85)
      if (blob.size > 950_000) blob = await canvasToJpeg(outCanvas, 0.7)
      const at = Math.round((Number.isFinite(video.currentTime) ? video.currentTime : t) * 100) / 100
      if (stills.length > 0 && at <= stills.at(-1)!.at) continue
      stills.push({ at, blob })
    }

    if (!stills.length) throw new Error("The pictures could not be made, because this browser cannot open the video.")
    return { stills, length }
  } finally {
    video.pause()
    video.removeAttribute("src")
    video.load()
    URL.revokeObjectURL(url)
  }
}

/** Encodes a slice of decoded multi-channel AudioBuffer samples as a 16 kHz mono 16-bit PCM WAV Blob. */
function encodeMonoWav(channels: Float32Array[], start: number, count: number, sampleRate: number): Blob {
  const dataBytes = count * 2
  const buf = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buf)
  const ascii = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)) }

  ascii(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  ascii(8, "WAVE")
  ascii(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, "data")
  view.setUint32(40, dataBytes, true)

  const chCount = channels.length
  let off = 44
  for (let i = 0; i < count; i++) {
    let sum = 0
    for (let c = 0; c < chCount; c++) sum += channels[c]![start + i]!
    const s = sum / chCount
    const clamped = s <= -1 ? -1 : s >= 1 ? 1 : s
    view.setInt16(off, clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), true)
    off += 2
  }
  return new Blob([buf], { type: "audio/wav" })
}

async function extractSoundParts(file: File, signal: AbortSignal | undefined, partSeconds: number): Promise<Blob[]> {
  checkAborted(signal)
  if (file.size > MOST) throw new Error("This video is over 50 MB.")
  const Ctx = globalThis.OfflineAudioContext ?? (globalThis as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext
  if (!Ctx) throw new Error("This browser cannot read the sound from this video.")
  const buf = await file.arrayBuffer()
  checkAborted(signal)
  const ctx = new Ctx(1, 1, SAMPLE_RATE)
  let decoded = await ctx.decodeAudioData(buf)
  checkAborted(signal)
  if (!decoded.length) return []

  // Resample explicitly if a browser's decodeAudioData returned the source rate instead of 16 kHz.
  if (decoded.sampleRate !== SAMPLE_RATE) {
    const targetLen = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE))
    const resample = new Ctx(1, targetLen, SAMPLE_RATE)
    const src = resample.createBufferSource()
    src.buffer = decoded
    src.connect(resample.destination)
    src.start(0)
    decoded = await resample.startRendering()
    checkAborted(signal)
  }

  const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i))
  const rate = decoded.sampleRate || SAMPLE_RATE
  const maxByBytes = Math.floor((12 * 1024 * 1024 - 44) / 2)
  const maxFrames = Math.max(rate, Math.min(Math.floor(partSeconds * rate), maxByBytes))
  const parts: Blob[] = []
  for (let start = 0; start < decoded.length; start += maxFrames) {
    checkAborted(signal)
    const count = Math.min(maxFrames, decoded.length - start)
    parts.push(encodeMonoWav(channels, start, count, rate))
  }
  return parts
}

function fallbackContainer(file: File): string {
  const mime = (file.type || "").split(";")[0]!.trim().toLowerCase()
  if (mime) return mime
  const ext = file.name.split(".").pop()?.toLowerCase()
  if (ext === "mp4" || ext === "m4v") return "video/mp4"
  if (ext === "webm") return "video/webm"
  if (ext === "mov") return "video/quicktime"
  if (ext === "ogv" || ext === "ogg") return "video/ogg"
  return ""
}

/**
 * Prepares a video in the browser: extracts upright JPEG stills at visual changes and,
 * when the server cannot transcribe the file directly (>25 MB or non-MP4/WebM), decodes
 * the audio to 16 kHz mono WAV parts. Each half runs independently and records plain `missing` notes.
 */
export async function prepareFilm(file: File, signal?: AbortSignal, opts: PrepareFilmOpts = {}): Promise<PreparedFilm> {
  checkAborted(signal)
  const directAudioLimit = opts.directAudioLimit ?? DIRECT_AUDIO_LIMIT
  const wavPartSeconds = opts.wavPartSeconds ?? DEFAULT_WAV_PART_SECONDS
  const stillOpts = {
    maxSteps: opts.maxSteps ?? DEFAULT_MAX_STEPS,
    maxMs: opts.maxMs ?? DEFAULT_MAX_MS,
    maxStills: opts.maxStills ?? DEFAULT_MAX_STILLS,
    maxSide: opts.maxSide ?? DEFAULT_MAX_SIDE,
  }

  const missing: string[] = []
  let stills: FilmStill[] = []
  let length: number | undefined

  // 1. Stills (independent from sound).
  try {
    const res = await extractStills(file, signal, stillOpts)
    stills = res.stills
    length = res.length
  } catch (e) {
    if (signal?.aborted) throw abortError(signal)
    const msg = e instanceof Error && e.message.startsWith("The pictures could not be made")
      ? e.message
      : "The pictures could not be made, because this browser cannot open the video."
    missing.push(msg)
  }

  // 2. Sound (independent from stills).
  let sound: Blob[] | undefined
  let silent: boolean | undefined
  try {
    checkAborted(signal)
    const probe = await probeVideo(fileReader(file))
    const kind = probe.container !== "unknown" ? probe.container : fallbackContainer(file)
    if (probe.audio === "none") {
      // Confirmed from container headers: no sound track is not an error.
      silent = true
    } else if (probe.audio === "corrupt") {
      if (!missing.length) missing.push("The sound could not be read from the video.")
    } else {
      const serverDirect = (kind === "video/mp4" || kind === "video/webm") && file.size <= directAudioLimit
      if (!serverDirect) {
        if (file.size > MOST) {
          missing.push("The sound could not be read from the video because it is over 50 MB.")
        } else {
          const parts = await extractSoundParts(file, signal, wavPartSeconds)
          if (parts.length) sound = parts
        }
      }
    }
  } catch (e) {
    if (signal?.aborted) throw abortError(signal)
    missing.push("The sound could not be read from the video.")
  }

  return {
    stills,
    ...(sound !== undefined && { sound }),
    missing,
    ...(length !== undefined && { length }),
    ...(silent && { silent }),
  }
}

function randomBatch(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")
}

async function readError(r: Response): Promise<string> {
  const j = await r.json().catch(() => undefined) as { wrong?: unknown } | undefined
  if (typeof j?.wrong === "string" && j.wrong) return j.wrong
  return `The server answered with status ${r.status}.`
}

/** Uploads prepared stills and optional WAV sound parts to `POST /media/<id>/film`, reporting step progress. */
export async function sendFilm(
  id: string,
  film: PreparedFilm,
  signal?: AbortSignal,
  onStep?: (step: FilmStep) => void,
  opts: { baseUrl?: string } = {},
): Promise<Media> {
  checkAborted(signal)
  const base = (opts.baseUrl ?? "").replace(/\/+$/, "")
  const urlBase = `${base}/media/${encodeURIComponent(id)}/film`
  const parts = film.sound ?? []
  const total = parts.length + 1

  let batch: string | undefined
  let sentParts = 0
  if (parts.length > 0) {
    batch = randomBatch()
    for (let i = 0; i < parts.length; i++) {
      checkAborted(signal)
      onStep?.({
        phase: "sound",
        done: i,
        total,
        label: parts.length === 1 ? "Transcribing sound…" : `Transcribing sound ${i + 1} of ${parts.length}…`,
      })
      let r: Response | undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        checkAborted(signal)
        const ac = new AbortController()
        const onAbort = () => ac.abort(signal?.reason)
        signal?.addEventListener("abort", onAbort, { once: true })
        const timer = setTimeout(() => ac.abort(new DOMException("Timed out", "TimeoutError")), fetchTimeoutMs(30_000))
        try {
          r = await fetch(`${urlBase}?part=${i + 1}&of=${parts.length}&batch=${encodeURIComponent(batch)}`, {
            method: "POST",
            headers: { "content-type": "audio/wav" },
            body: parts[i]!,
            signal: ac.signal,
          })
          if (r.ok || (r.status < 500 && r.status !== 429) || attempt === 1) break
        } catch (err) {
          if (signal?.aborted) throw abortError(signal)
          if (attempt === 1) throw err
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
        }
        await new Promise(resolve => setTimeout(resolve, 1_000 + Math.round(Math.random() * 500)))
      }
      if (!r || !r.ok) throw new Error(r ? await readError(r) : "Could not upload video sound part.")
      sentParts = i + 1
      const info = await r.json().catch(() => ({})) as { speechReady?: boolean }
      if (info.speechReady === false) break
    }
  }

  checkAborted(signal)
  onStep?.({ phase: "stills", done: parts.length, total, label: "Saving video details…" })
  const form = new FormData()
  form.set("meta", JSON.stringify({
    times: film.stills.map(s => s.at),
    missing: film.missing,
    ...(film.length !== undefined && { length: film.length }),
    ...(film.silent && { silent: true }),
    ...(batch && sentParts > 0 && { batch, soundParts: sentParts }),
  }))
  for (let i = 0; i < film.stills.length; i++) {
    form.append("still", film.stills[i]!.blob, `still-${i + 1}.jpg`)
  }

  const r = await fetch(urlBase, { method: "POST", body: form, signal })
  if (!r.ok) throw new Error(await readError(r))
  const media = await r.json() as Media
  onStep?.({ phase: "done", done: total, total, label: "Video ready" })
  return media
}
