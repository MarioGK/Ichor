/** 16-bit mono PCM WAV encoding and decoding for 16 kHz voice audio. Pure, no browser globals. */

export const SAMPLE_RATE = 16_000
export const FRAME_SAMPLES = 320 // 20 ms at 16 kHz

/** Converts normalized [-1, 1] Float32 samples into signed 16-bit PCM samples. */
export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!
    const clamped = s <= -1 ? -1 : s >= 1 ? 1 : s
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
  }
  return out
}

/** Converts signed 16-bit PCM samples into normalized [-1, 1] Float32 samples. */
export function int16ToFloat(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i]! / 32768
  }
  return out
}

/** Encodes mono 16-bit PCM WAV bytes from Float32Array or Int16Array samples. */
export function encodeWav(samples: Float32Array | Int16Array, sampleRate = SAMPLE_RATE): Uint8Array<ArrayBuffer> {
  const pcm = samples instanceof Int16Array ? samples : floatToInt16(samples)
  const dataBytes = pcm.length * 2
  const buf = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buf)

  // RIFF chunk descriptor
  writeAscii(view, 0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(view, 8, "WAVE")

  // fmt sub-chunk (PCM = 1, mono = 1, 16-bit)
  writeAscii(view, 12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)

  // data sub-chunk
  writeAscii(view, 36, "data")
  view.setUint32(40, dataBytes, true)

  let off = 44
  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(off, pcm[i]!, true)
    off += 2
  }
  return new Uint8Array(buf)
}

export type DecodedWav = {
  samples: Float32Array
  sampleRate: number
  channels: number
}

/** Decodes a 16-bit PCM (or 32-bit float) WAV buffer into mono Float32 samples. */
export function decodeWav(input: Uint8Array | ArrayBuffer): DecodedWav {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < 44) throw new Error("WAV file is too short.")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (readAscii(view, 0, 4) !== "RIFF" || readAscii(view, 8, 4) !== "WAVE") {
    throw new Error("Not a valid RIFF/WAVE file.")
  }

  let audioFormat = 0
  let channels = 0
  let sampleRate = 0
  let bitsPerSample = 0
  let dataOffset = -1
  let dataSize = 0

  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const id = readAscii(view, offset, 4)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (body + size > bytes.byteLength && id !== "data") {
      throw new Error(`WAV chunk "${id}" exceeds file length.`)
    }
    if (id === "fmt ") {
      if (size < 16) throw new Error("WAV fmt chunk is too short.")
      audioFormat = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bitsPerSample = view.getUint16(body + 14, true)
    } else if (id === "data") {
      dataOffset = body
      dataSize = Math.min(size, bytes.byteLength - body)
      break
    }
    offset = body + size + (size & 1)
  }

  if (channels < 1 || sampleRate < 1) throw new Error("WAV is missing a valid fmt chunk.")
  if (dataOffset < 0) throw new Error("WAV is missing a data chunk.")
  if (audioFormat !== 1 && audioFormat !== 3) throw new Error(`Unsupported WAV format ${audioFormat}.`)
  if (audioFormat === 1 && bitsPerSample !== 16) throw new Error(`Unsupported PCM bit depth ${bitsPerSample}.`)
  if (audioFormat === 3 && bitsPerSample !== 32) throw new Error(`Unsupported float bit depth ${bitsPerSample}.`)

  const bytesPerSample = bitsPerSample / 8
  const frameBytes = bytesPerSample * channels
  const frameCount = Math.floor(dataSize / frameBytes)
  const samples = new Float32Array(frameCount)

  for (let i = 0; i < frameCount; i++) {
    let sum = 0
    for (let ch = 0; ch < channels; ch++) {
      const pos = dataOffset + i * frameBytes + ch * bytesPerSample
      sum += audioFormat === 1 ? view.getInt16(pos, true) / 32768 : view.getFloat32(pos, true)
    }
    samples[i] = sum / channels
  }

  return { samples, sampleRate, channels }
}

function writeAscii(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
}

function readAscii(view: DataView, offset: number, len: number): string {
  let out = ""
  for (let i = 0; i < len; i++) out += String.fromCharCode(view.getUint8(offset + i))
  return out
}

export const PEAKS_COUNT = 64

/** Computes up to `count` (default 64) integer waveform peaks from 0 to 100 matching server wavMetrics. */
export function computePeaks(samples: Float32Array, count = PEAKS_COUNT): number[] {
  if (!samples.length || count <= 0) return []
  const bars = Math.min(count, samples.length)
  const peaks: number[] = []
  for (let b = 0; b < bars; b++) {
    const from = Math.floor((b * samples.length) / bars)
    const to = Math.max(from + 1, Math.floor(((b + 1) * samples.length) / bars))
    let peak = 0
    for (let i = from; i < to; i++) {
      const v = Math.abs(samples[i]!)
      if (v > peak) peak = v
    }
    peaks.push(Math.max(0, Math.min(100, Math.round(peak * 100))))
  }
  return peaks
}

function recordingExt(mime?: string): string {
  const m = (mime || "").toLowerCase()
  if (m.includes("wav")) return "wav"
  if (m.includes("mp4") || m.includes("m4a")) return "m4a"
  if (m.includes("ogg")) return "ogg"
  return "webm"
}

export function recordingFileName(since: number, mime?: string): string {
  const stamp = new Date(since).toISOString().slice(0, 19).replaceAll(":", "-")
  return `voice-${stamp}.${recordingExt(mime)}`
}

export type ChosenRecording = {
  blob?: Blob
  name?: string
  type?: string
  seconds?: number
  peaks?: number[]
}

/**
 * Chooses 16 kHz mono WAV from kept PCM whenever the AudioWorklet ran (`!whole`);
 * falls back to the browser's original MediaRecorder blob only when `whole` is true (or PCM is empty).
 */
export function chooseRecording(opts: {
  whole: boolean
  pcm?: Float32Array
  media?: Blob
  mediaType?: string
  since: number
  seconds?: number
}): ChosenRecording {
  const hasPcm = !!opts.pcm && opts.pcm.length > 0
  const hasMedia = !!opts.media && opts.media.size > 0

  if (!opts.whole && hasPcm) {
    const wav = encodeWav(opts.pcm!, SAMPLE_RATE)
    const seconds = Math.round((opts.pcm!.length / SAMPLE_RATE) * 100) / 100
    return {
      blob: new Blob([wav], { type: "audio/wav" }),
      name: recordingFileName(opts.since, "audio/wav"),
      type: "audio/wav",
      seconds: seconds > 0 ? seconds : opts.seconds,
      peaks: computePeaks(opts.pcm!, PEAKS_COUNT),
    }
  }

  if (hasMedia) {
    const cleanMime = (opts.mediaType || opts.media!.type || "audio/webm").split(";")[0]!.trim() || "audio/webm"
    const blob = opts.media!.type === cleanMime ? opts.media! : new Blob([opts.media!], { type: cleanMime })
    return {
      blob,
      name: recordingFileName(opts.since, cleanMime),
      type: cleanMime,
      ...(opts.seconds !== undefined && opts.seconds > 0 ? { seconds: opts.seconds } : {}),
    }
  }

  if (hasPcm) {
    const wav = encodeWav(opts.pcm!, SAMPLE_RATE)
    const seconds = Math.round((opts.pcm!.length / SAMPLE_RATE) * 100) / 100
    return {
      blob: new Blob([wav], { type: "audio/wav" }),
      name: recordingFileName(opts.since, "audio/wav"),
      type: "audio/wav",
      seconds: seconds > 0 ? seconds : opts.seconds,
      peaks: computePeaks(opts.pcm!, PEAKS_COUNT),
    }
  }

  return {}
}

export type WavPieceRange = {
  n: number
  start: number
  end: number
  overlapped: boolean
}

export const MEDIA_PIECE_MAX_SAMPLES = 120 * SAMPLE_RATE // 120 s = ~3.66 MiB (< 4 MiB server limit & < 24 MB)
export const MEDIA_PIECE_OVERLAP_SAMPLES = Math.round(0.6 * SAMPLE_RATE) // 0.6 s overlap for clean seam joining
export const MEDIA_PIECE_MIN_SAMPLES = Math.round(0.15 * SAMPLE_RATE) // >= 0.1 s server minimum
export const MEDIA_PIECE_MAX_COUNT = 200

/**
 * Plans ordered 16 kHz mono WAV pieces for POST /media/<id>/words, each safely under the
 * server's 4 MiB / 130 s piece limit and <= 200 pieces total.
 */
export function planWavPieces(
  totalSamples: number,
  opts?: { maxSamples?: number; overlapSamples?: number; minSamples?: number; maxPieces?: number },
): WavPieceRange[] {
  if (!Number.isFinite(totalSamples) || totalSamples <= 0) return []
  const total = Math.floor(totalSamples)
  const maxSamples = Math.max(SAMPLE_RATE, opts?.maxSamples ?? MEDIA_PIECE_MAX_SAMPLES)
  const overlap = Math.max(0, Math.min(Math.floor(maxSamples / 4), opts?.overlapSamples ?? MEDIA_PIECE_OVERLAP_SAMPLES))
  const minSamples = Math.max(1, opts?.minSamples ?? MEDIA_PIECE_MIN_SAMPLES)
  const maxPieces = Math.max(1, opts?.maxPieces ?? MEDIA_PIECE_MAX_COUNT)

  if (total <= maxSamples) {
    return [{ n: 0, start: 0, end: total, overlapped: false }]
  }

  const pieces: WavPieceRange[] = []
  let pos = 0
  while (pos < total && pieces.length < maxPieces) {
    const n = pieces.length
    const start = n === 0 ? 0 : Math.max(0, pos - overlap)
    const end = Math.min(total, pos + maxSamples)
    pieces.push({ n, start, end, overlapped: n > 0 && start < pos })
    pos = end
  }

  // Merge a tiny trailing tail (< minSamples) into the previous piece when it fits under 128 s.
  if (pieces.length >= 2) {
    const last = pieces[pieces.length - 1]!
    const prev = pieces[pieces.length - 2]!
    const tailLen = last.end - (prev.end)
    if (tailLen < minSamples && last.end - prev.start <= maxSamples + overlap + minSamples) {
      prev.end = last.end
      pieces.pop()
    }
  }

  return pieces
}
