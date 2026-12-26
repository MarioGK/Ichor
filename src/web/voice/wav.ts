/** 16-bit mono PCM WAV encoding and decoding for 16 kHz voice audio. Pure, no browser globals. */

export const SAMPLE_RATE = 16_000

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
