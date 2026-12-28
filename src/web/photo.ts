/**
 * Prepares photos in the browser before upload:
 * - Sniffs image format strictly from magic bytes (never name or MIME); ignores SVG, HTML and all non-photos.
 * - Keeps screenshots sharp (PNG stays PNG unless clearly a photo; JPEG/WebP screenshots are not shrunk).
 * - Keeps transparency (transparent images never become JPEG) and animated GIF/WebP/PNG/AVIF intact.
 * - Strips GPS/location metadata on the byte level for small files (JPEG, PNG, WebP) while preserving pixels and orientation.
 * - Shrinks large photos (> 2048 px long side) upright to <= 2048 px JPEG in high quality without jagged edges.
 * - Converts HEIC/HEIF in 3 steps: (1) phone already gave JPEG, (2) native browser decode, (3) on-demand module worker.
 * - Serializes work one photo at a time and releases bitmaps, object URLs, canvases, and workers promptly.
 */

import { MOST } from "../limits.ts"
import { sniffPhoto, type PhotoMime } from "./photo-sniff.ts"
export { sniffPhoto, type PhotoMime } from "./photo-sniff.ts"

export type PreparedPhoto = {
  file: File
  changed: boolean
  was: number
  note?: string
}

const MAX_LONG_SIDE = 2048
const JPEG_QUALITY = 0.88
const JPEG_FALLBACK_QUALITY = 0.85
const SMALL_PHOTO_BYTES = 4 * 1024 * 1024
const SMALL_PNG_BYTES = 1_500_000
const MAX_HEIC_FILE_BYTES = 128 * 1024 * 1024
const HEIF_WORKER_URL = "/heif-1.23.7/worker.js"
const HEIF_TIMEOUT_MS = 45_000

const NOTE_UNREADABLE = "This photo could not be opened here. Send it as JPEG."
const NOTE_TIMEOUT = "This photo took too long to open here. Send it as JPEG."

// --- Abort and serialization helpers ---

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException("The operation was aborted.", "AbortError")
}

function checkAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal)
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      v => { signal.removeEventListener("abort", onAbort); resolve(v) },
      e => { signal.removeEventListener("abort", onAbort); reject(e) },
    )
  })
}

let queue: Promise<void> = Promise.resolve()

async function serialized<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  checkAborted(signal)
  let release!: () => void
  const next = new Promise<void>(r => { release = r })
  const prev = queue
  queue = queue.then(() => next, () => next)
  try {
    await raceAbort(prev, signal)
    checkAborted(signal)
    return await fn()
  } finally {
    release()
  }
}

// --- Byte reading and magic-byte sniffing ---

function ascii(b: Uint8Array, at: number, len: number): string {
  if (at < 0 || at + len > b.length) return ""
  let s = ""
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[at + i]!)
  return s
}

function u16be(b: Uint8Array, at: number): number {
  return (b[at]! << 8) | b[at + 1]!
}

function u32be(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0
}

function u32le(b: Uint8Array, at: number): number {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0
}

function writeU32be(b: Uint8Array, at: number, v: number) {
  b[at] = (v >>> 24) & 0xff
  b[at + 1] = (v >>> 16) & 0xff
  b[at + 2] = (v >>> 8) & 0xff
  b[at + 3] = v & 0xff
}

function writeU32le(b: Uint8Array, at: number, v: number) {
  b[at] = v & 0xff
  b[at + 1] = (v >>> 8) & 0xff
  b[at + 2] = (v >>> 16) & 0xff
  b[at + 3] = (v >>> 24) & 0xff
}

function readFtypBrands(b: Uint8Array): { major: string; compat: string[] } | undefined {
  if (b.length < 16 || ascii(b, 4, 4) !== "ftyp") return undefined
  const size = u32be(b, 0)
  const end = size === 0 ? b.length : size >= 16 ? Math.min(size, b.length) : 0
  if (end < 16) return undefined
  const major = ascii(b, 8, 4)
  const compat: string[] = []
  for (let p = 16; p + 4 <= end; p += 4) compat.push(ascii(b, p, 4))
  return { major, compat }
}

// --- Animation and header inspection ---

function isAnimatedGif(b: Uint8Array): boolean {
  if (b.length < 13) return false
  let p = 10
  const packed = b[p]!
  p += 3 // packed, bgColor, pixelAspect
  if (packed & 0x80) p += 3 * (1 << ((packed & 0x07) + 1))
  let frames = 0
  const skipSubBlocks = () => {
    while (p < b.length) {
      const sz = b[p++]!
      if (sz === 0) return true
      p += sz
      if (p > b.length) return false
    }
    return false
  }
  while (p < b.length) {
    const tag = b[p++]!
    if (tag === 0x3b) break // Trailer
    if (tag === 0x2c) {
      if (++frames >= 2) return true
      if (p + 9 > b.length) break
      const lp = b[p + 8]!
      p += 9
      if (lp & 0x80) p += 3 * (1 << ((lp & 0x07) + 1))
      if (p >= b.length) break
      p++ // LZW minimum code size
      if (!skipSubBlocks()) break
    } else if (tag === 0x21) {
      if (p >= b.length) break
      p++ // extension label
      if (!skipSubBlocks()) break
    } else {
      break
    }
  }
  return false
}

function isAnimatedPng(b: Uint8Array): boolean {
  let p = 8
  while (p + 12 <= b.length) {
    const len = u32be(b, p)
    const type = ascii(b, p + 4, 4)
    if (p + 12 + len > b.length) break
    if (type === "acTL") return len >= 4 && u32be(b, p + 8) > 1
    if (type === "IDAT" || type === "IEND") break
    p += 12 + len
  }
  return false
}

function isAnimatedWebp(b: Uint8Array): boolean {
  let p = 12
  while (p + 8 <= b.length) {
    const fourcc = ascii(b, p, 4)
    const sz = u32le(b, p + 4)
    if (p + 8 + sz > b.length) break
    if (fourcc === "VP8X" && sz >= 1 && (b[p + 8]! & 0x02) !== 0) return true
    if (fourcc === "ANIM") return true
    p += 8 + sz + (sz & 1)
  }
  return false
}

function isAnimatedAvif(b: Uint8Array): boolean {
  const ftyp = readFtypBrands(b)
  if (!ftyp) return false
  return ftyp.major === "avis" || (ftyp.major !== "avif" && ftyp.compat.includes("avis"))
}

/** Fast check for whether a PNG can possibly have non-opaque pixels based on IHDR + tRNS. */
function pngMayHaveAlpha(b: Uint8Array): boolean {
  if (b.length < 26 || ascii(b, 12, 4) !== "IHDR") return true
  const colorType = b[25]!
  if (colorType === 4 || colorType === 6) return true
  let p = 8
  while (p + 12 <= b.length) {
    const len = u32be(b, p)
    const type = ascii(b, p + 4, 4)
    if (p + 12 + len > b.length) break
    if (type === "tRNS") return true
    if (type === "IDAT" || type === "IEND") return false
    p += 12 + len
  }
  return false
}

function webpMayHaveAlpha(b: Uint8Array): boolean {
  if (b.length < 21) return false
  const first = ascii(b, 12, 4)
  if (first === "VP8 ") return false
  if (first === "VP8L") return true
  if (first === "VP8X") return (b[20]! & 0x10) !== 0
  return true
}

// --- Byte-level GPS / location metadata stripping (EXIF TIFF + XMP across JPEG, PNG, WebP) ---

const TIFF_TYPE_SIZE: Record<number, number> = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4,
}

function readTiffOrientation(tiff: Uint8Array): number {
  if (tiff.length < 8) return 1
  const little = tiff[0] === 0x49 && tiff[1] === 0x49
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d
  if (!little && !big) return 1
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  if (view.getUint16(2, little) !== 42) return 1
  const ifd0 = view.getUint32(4, little)
  if (ifd0 < 8 || ifd0 + 2 > tiff.length) return 1
  const count = view.getUint16(ifd0, little)
  const maxEntries = Math.min(count, Math.floor((tiff.length - ifd0 - 2) / 12), 256)
  for (let i = 0; i < maxEntries; i++) {
    const e = ifd0 + 2 + i * 12
    if (view.getUint16(e, little) === 0x0112) {
      const val = view.getUint16(e + 8, little)
      return val >= 1 && val <= 8 ? val : 1
    }
  }
  return 1
}

function readJpegOrientation(b: Uint8Array): number {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1
  let p = 2
  while (p < b.length) {
    while (p < b.length && b[p] === 0xff) p++
    if (p >= b.length) break
    const marker = b[p++]!
    if (marker === 0xda || marker === 0xd9) break
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (p + 2 > b.length) break
    const segLen = u16be(b, p)
    if (segLen < 2 || p + segLen > b.length) break
    if (marker === 0xe1 && segLen >= 16 && ascii(b, p + 2, 6) === "Exif\0\0") {
      return readTiffOrientation(b.subarray(p + 8, p + segLen))
    }
    p += segLen
  }
  return 1
}

/**
 * Removes GPS IFD pointers (tag 0x8825) and zeroes GPS sub-IFD tables and values inside a TIFF block
 * while leaving Orientation and all other valid EXIF data intact. Never crashes on damaged EXIF.
 */
export function stripExifGps(tiff: Uint8Array): { bytes: Uint8Array; changed: boolean } {
  if (tiff.length < 8) return { bytes: tiff, changed: false }
  const little = tiff[0] === 0x49 && tiff[1] === 0x49
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d
  if (!little && !big) return { bytes: tiff, changed: false }
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  if (view.getUint16(2, little) !== 42) return { bytes: tiff, changed: false }
  const ifd0 = view.getUint32(4, little)
  if (ifd0 < 8 || ifd0 + 2 > tiff.length) return { bytes: tiff, changed: false }

  const protectedRanges: Array<[number, number]> = [[0, 8]]
  const gpsRemovals: Array<{ ifdOffset: number; entryIndex: number; count: number; hasNext: boolean; gpsOffset: number }> = []
  const visited = new Set<number>()
  const queueIfds: number[] = [ifd0]

  while (queueIfds.length > 0 && visited.size < 16) {
    const off = queueIfds.shift()!
    if (off < 8 || off + 2 > tiff.length || visited.has(off)) continue
    visited.add(off)
    const count = view.getUint16(off, little)
    const tableEnd = off + 2 + count * 12
    if (count > 512 || tableEnd > tiff.length) continue
    const hasNext = tableEnd + 4 <= tiff.length
    protectedRanges.push([off, hasNext ? tableEnd + 4 : tableEnd])

    let thumbOff = 0
    let thumbLen = 0
    for (let i = 0; i < count; i++) {
      const e = off + 2 + i * 12
      const tag = view.getUint16(e, little)
      const type = view.getUint16(e + 2, little)
      const num = view.getUint32(e + 4, little)
      if (tag === 0x8825) {
        const gpsOffset = view.getUint32(e + 8, little)
        gpsRemovals.push({ ifdOffset: off, entryIndex: i, count, hasNext, gpsOffset })
        continue
      }
      const unit = TIFF_TYPE_SIZE[type]
      if (unit && num > 0) {
        const byteLen = unit * num
        if (byteLen > 4 && byteLen < tiff.length) {
          const valOff = view.getUint32(e + 8, little)
          if (valOff >= 8 && valOff + byteLen <= tiff.length) {
            protectedRanges.push([valOff, valOff + byteLen])
          }
        }
      }
      if (tag === 0x8769 || tag === 0xa005) {
        const subOff = view.getUint32(e + 8, little)
        if (subOff >= 8 && subOff + 2 <= tiff.length && !visited.has(subOff)) queueIfds.push(subOff)
      } else if (tag === 0x0201) {
        thumbOff = view.getUint32(e + 8, little)
      } else if (tag === 0x0202) {
        thumbLen = view.getUint32(e + 8, little)
      }
    }
    if (thumbOff >= 8 && thumbLen > 0 && thumbOff + thumbLen <= tiff.length) {
      protectedRanges.push([thumbOff, thumbOff + thumbLen])
    }
    if (hasNext) {
      const nextIfd = view.getUint32(tableEnd, little)
      if (nextIfd >= 8 && nextIfd + 2 <= tiff.length && !visited.has(nextIfd)) queueIfds.push(nextIfd)
    }
  }

  if (!gpsRemovals.length) return { bytes: tiff, changed: false }

  const out = new Uint8Array(tiff)
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength)

  const isProtected = (idx: number) => {
    for (let r = 0; r < protectedRanges.length; r++) {
      const range = protectedRanges[r]!
      if (idx >= range[0] && idx < range[1]) return true
    }
    return false
  }
  const zeroRange = (start: number, end: number) => {
    const s = Math.max(8, start)
    const e = Math.min(out.length, end)
    for (let i = s; i < e; i++) {
      if (!isProtected(i)) out[i] = 0
    }
  }

  // 1. Wipe every referenced GPS sub-IFD table and its out-of-line values.
  const wipedGps = new Set<number>()
  for (const rem of gpsRemovals) {
    const gOff = rem.gpsOffset
    if (gOff < 8 || gOff + 2 > out.length || visited.has(gOff) || wipedGps.has(gOff)) continue
    wipedGps.add(gOff)
    const gCount = view.getUint16(gOff, little)
    const maxG = Math.min(gCount, Math.floor((out.length - gOff - 2) / 12), 128)
    for (let i = 0; i < maxG; i++) {
      const e = gOff + 2 + i * 12
      const type = view.getUint16(e + 2, little)
      const num = view.getUint32(e + 4, little)
      const unit = TIFF_TYPE_SIZE[type]
      if (unit && num > 0) {
        const byteLen = unit * num
        if (byteLen > 4 && byteLen < out.length) {
          const valOff = view.getUint32(e + 8, little)
          if (valOff >= 8 && valOff + byteLen <= out.length) zeroRange(valOff, valOff + byteLen)
        }
      }
    }
    const gEnd = gOff + 2 + maxG * 12 + (gOff + 2 + maxG * 12 + 4 <= out.length ? 4 : 0)
    zeroRange(gOff, gEnd)
  }

  // 2. Remove the 0x8825 entry from each parent IFD in descending index order so offsets stay valid.
  const byIfd = new Map<number, typeof gpsRemovals>()
  for (const rem of gpsRemovals) {
    const arr = byIfd.get(rem.ifdOffset) ?? []
    arr.push(rem)
    byIfd.set(rem.ifdOffset, arr)
  }
  for (const [ifdOffset, list] of byIfd) {
    list.sort((a, b) => b.entryIndex - a.entryIndex)
    let curCount = list[0]!.count
    const hasNext = list[0]!.hasNext
    for (const rem of list) {
      const entryStart = ifdOffset + 2 + rem.entryIndex * 12
      const entryEnd = entryStart + 12
      const tailEnd = ifdOffset + 2 + curCount * 12 + (hasNext ? 4 : 0)
      out.copyWithin(entryStart, entryEnd, tailEnd)
      out.fill(0, tailEnd - 12, tailEnd)
      curCount--
    }
    outView.setUint16(ifdOffset, curCount, little)
  }

  return { bytes: out, changed: true }
}

function stripExifBlockWithOptionalHeader(payload: Uint8Array): { bytes: Uint8Array; changed: boolean } {
  if (payload.length >= 6 && ascii(payload, 0, 6) === "Exif\0\0") {
    const res = stripExifGps(payload.subarray(6))
    if (!res.changed) return { bytes: payload, changed: false }
    const merged = new Uint8Array(6 + res.bytes.length)
    merged.set(payload.subarray(0, 6), 0)
    merged.set(res.bytes, 6)
    return { bytes: merged, changed: true }
  }
  return stripExifGps(payload)
}

const XMP_LOCATION_PATTERNS: RegExp[] = [
  /<(?:[a-zA-Z0-9_-]+:)?GPS[A-Za-z0-9_]*\b[^>]*>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?GPS[A-Za-z0-9_]*>/g,
  /<(?:[a-zA-Z0-9_-]+:)?GPS[A-Za-z0-9_]*\b[^>]*\/>/g,
  /<Iptc4xmpExt:Location(?:Shown|Created)\b[^>]*>[\s\S]*?<\/Iptc4xmpExt:Location(?:Shown|Created)>/g,
  /<Iptc4xmpExt:Location(?:Shown|Created)\b[^>]*\/>/g,
  /<Iptc4xmpCore:Location\b[^>]*>[\s\S]*?<\/Iptc4xmpCore:Location>/g,
  /<Iptc4xmpCore:Location\b[^>]*\/>/g,
  /\s+(?:[a-zA-Z0-9_-]+:)?GPS[A-Za-z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*')/g,
  /\s+Iptc4xmpCore:Location\s*=\s*(?:"[^"]*"|'[^']*')/g,
]

/** Strips GPS and IPTC location fields from an XMP XML string. */
export function stripXmpLocation(xml: string): { text: string; changed: boolean } {
  let next = xml
  for (const re of XMP_LOCATION_PATTERNS) next = next.replace(re, "")
  return { text: next, changed: next !== xml }
}

const textDec = new TextDecoder("utf-8", { fatal: false })
const textEnc = new TextEncoder()

function concatChunks(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

function stripJpegPlace(b: Uint8Array): { bytes: Uint8Array; changed: boolean } {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return { bytes: b, changed: false }
  const parts: Uint8Array[] = [b.subarray(0, 2)]
  let changed = false
  let p = 2

  while (p < b.length) {
    const segStart = p
    while (p < b.length && b[p] === 0xff) p++
    if (p >= b.length) {
      parts.push(b.subarray(segStart))
      break
    }
    const marker = b[p++]!
    if (marker === 0xda || marker === 0xd9) {
      // SOS or EOI: copy the entire image scan data verbatim.
      parts.push(b.subarray(segStart))
      break
    }
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      parts.push(b.subarray(segStart, p))
      continue
    }
    if (p + 2 > b.length) {
      parts.push(b.subarray(segStart))
      break
    }
    const segLen = u16be(b, p)
    if (segLen < 2 || p + segLen > b.length) {
      parts.push(b.subarray(segStart))
      break
    }
    const segEnd = p + segLen
    const payload = b.subarray(p + 2, segEnd)

    if (marker === 0xe1 && payload.length >= 6 && ascii(payload, 0, 6) === "Exif\0\0") {
      const stripped = stripExifGps(payload.subarray(6))
      if (stripped.changed) {
        changed = true
        const seg = new Uint8Array(4 + 6 + stripped.bytes.length)
        seg[0] = 0xff; seg[1] = 0xe1
        const newLen = 2 + 6 + stripped.bytes.length
        seg[2] = (newLen >> 8) & 0xff; seg[3] = newLen & 0xff
        seg.set(payload.subarray(0, 6), 4)
        seg.set(stripped.bytes, 10)
        parts.push(seg)
      } else {
        parts.push(b.subarray(segStart, segEnd))
      }
    } else if (marker === 0xe1 && payload.length > 29 && ascii(payload, 0, 29) === "http://ns.adobe.com/xap/1.0/\0") {
      const xmp = stripXmpLocation(textDec.decode(payload.subarray(29)))
      if (xmp.changed) {
        const xmlBytes = textEnc.encode(xmp.text)
        const newLen = 2 + 29 + xmlBytes.length
        if (newLen <= 0xffff) {
          changed = true
          const seg = new Uint8Array(2 + newLen)
          seg[0] = 0xff; seg[1] = 0xe1
          seg[2] = (newLen >> 8) & 0xff; seg[3] = newLen & 0xff
          seg.set(payload.subarray(0, 29), 4)
          seg.set(xmlBytes, 4 + 29)
          parts.push(seg)
        } else {
          parts.push(b.subarray(segStart, segEnd))
        }
      } else {
        parts.push(b.subarray(segStart, segEnd))
      }
    } else if (marker === 0xe1 && payload.length > 75 && ascii(payload, 0, 35) === "http://ns.adobe.com/xmp/extension/\0") {
      const xmp = stripXmpLocation(textDec.decode(payload.subarray(75)))
      if (xmp.changed) {
        const origBodyLen = payload.length - 75
        const xmlBytes = textEnc.encode(xmp.text)
        if (xmlBytes.length <= origBodyLen) {
          changed = true
          const seg = new Uint8Array(b.subarray(segStart, segEnd))
          const bodyStart = seg.length - origBodyLen
          seg.set(xmlBytes, bodyStart)
          seg.fill(0x20, bodyStart + xmlBytes.length) // pad with spaces to keep extended XMP offsets intact
          parts.push(seg)
        } else {
          parts.push(b.subarray(segStart, segEnd))
        }
      } else {
        parts.push(b.subarray(segStart, segEnd))
      }
    } else {
      parts.push(b.subarray(segStart, segEnd))
    }
    p = segEnd
  }

  return changed ? { bytes: concatChunks(parts), changed: true } : { bytes: b, changed: false }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < typeBytes.length; i++) c = CRC_TABLE[(c ^ typeBytes[i]!) & 0xff]! ^ (c >>> 8)
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  writeU32be(chunk, 0, data.length)
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i)
  chunk.set(data, 8)
  writeU32be(chunk, 8 + data.length, crc32(chunk.subarray(4, 8), data))
  return chunk
}

async function inflateZlib(data: Uint8Array): Promise<Uint8Array | undefined> {
  if (typeof DecompressionStream === "undefined") return undefined
  try {
    const ds = new DecompressionStream("deflate")
    const writer = ds.writable.getWriter()
    const writeDone = writer.write(data as unknown as BufferSource).then(() => writer.close())
    const out = new Uint8Array(await new Response(ds.readable).arrayBuffer())
    await writeDone
    return out
  } catch {
    return undefined
  }
}

async function stripPngPlace(b: Uint8Array): Promise<{ bytes: Uint8Array; changed: boolean }> {
  if (b.length < 8) return { bytes: b, changed: false }
  const parts: Uint8Array[] = [b.subarray(0, 8)]
  let changed = false
  let p = 8

  while (p + 12 <= b.length) {
    const len = u32be(b, p)
    const type = ascii(b, p + 4, 4)
    const chunkEnd = p + 12 + len
    if (chunkEnd > b.length) {
      parts.push(b.subarray(p))
      break
    }
    const data = b.subarray(p + 8, p + 8 + len)
    let replaced: Uint8Array | undefined

    if (type === "eXIf") {
      const stripped = stripExifBlockWithOptionalHeader(data)
      if (stripped.changed) replaced = makePngChunk("eXIf", stripped.bytes)
    } else if (type === "iTXt") {
      const nul1 = data.indexOf(0)
      if (nul1 > 0 && nul1 + 3 <= data.length && ascii(data, 0, nul1) === "XML:com.adobe.xmp") {
        const compFlag = data[nul1 + 1]!
        const nul2 = data.indexOf(0, nul1 + 3)
        const nul3 = nul2 >= 0 ? data.indexOf(0, nul2 + 1) : -1
        if (nul3 >= 0) {
          const textBytes = data.subarray(nul3 + 1)
          const rawXml = compFlag === 1 ? await inflateZlib(textBytes) : textBytes
          if (rawXml) {
            const xmp = stripXmpLocation(textDec.decode(rawXml))
            if (xmp.changed) {
              const header = new Uint8Array(data.subarray(0, nul3 + 1))
              header[nul1 + 1] = 0 // store uncompressed valid iTXt
              header[nul1 + 2] = 0
              const nextData = concatChunks([header, textEnc.encode(xmp.text)])
              replaced = makePngChunk("iTXt", nextData)
            }
          }
        }
      }
    } else if (type === "tEXt") {
      const nul = data.indexOf(0)
      if (nul > 0 && ascii(data, 0, nul) === "XML:com.adobe.xmp") {
        const xmp = stripXmpLocation(textDec.decode(data.subarray(nul + 1)))
        if (xmp.changed) {
          replaced = makePngChunk("tEXt", concatChunks([data.subarray(0, nul + 1), textEnc.encode(xmp.text)]))
        }
      }
    } else if (type === "zTXt") {
      const nul = data.indexOf(0)
      if (nul > 0 && nul + 2 <= data.length && ascii(data, 0, nul) === "XML:com.adobe.xmp") {
        const rawXml = await inflateZlib(data.subarray(nul + 2))
        if (rawXml) {
          const xmp = stripXmpLocation(textDec.decode(rawXml))
          if (xmp.changed) {
            const prefix = textEnc.encode("XML:com.adobe.xmp\0\0\0\0\0")
            replaced = makePngChunk("iTXt", concatChunks([prefix, textEnc.encode(xmp.text)]))
          }
        }
      }
    }

    if (replaced) {
      changed = true
      parts.push(replaced)
    } else {
      parts.push(b.subarray(p, chunkEnd))
    }
    p = chunkEnd
    if (type === "IEND") {
      if (p < b.length) parts.push(b.subarray(p))
      break
    }
  }

  return changed ? { bytes: concatChunks(parts), changed: true } : { bytes: b, changed: false }
}

function makeWebpChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.length & 1
  const out = new Uint8Array(8 + data.length + pad)
  for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i)
  writeU32le(out, 4, data.length)
  out.set(data, 8)
  return out
}

function stripWebpPlace(b: Uint8Array): { bytes: Uint8Array; changed: boolean } {
  if (b.length < 12 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return { bytes: b, changed: false }
  const parts: Uint8Array[] = [b.subarray(0, 12)]
  let changed = false
  let p = 12

  while (p + 8 <= b.length) {
    const fourcc = ascii(b, p, 4)
    const sz = u32le(b, p + 4)
    const padded = sz + (sz & 1)
    if (p + 8 + sz > b.length) {
      parts.push(b.subarray(p))
      break
    }
    const chunkEnd = Math.min(b.length, p + 8 + padded)
    const data = b.subarray(p + 8, p + 8 + sz)
    let replaced: Uint8Array | undefined

    if (fourcc === "EXIF") {
      const stripped = stripExifBlockWithOptionalHeader(data)
      if (stripped.changed) replaced = makeWebpChunk("EXIF", stripped.bytes)
    } else if (fourcc === "XMP ") {
      const xmp = stripXmpLocation(textDec.decode(data))
      if (xmp.changed) replaced = makeWebpChunk("XMP ", textEnc.encode(xmp.text))
    }

    if (replaced) {
      changed = true
      parts.push(replaced)
    } else {
      parts.push(b.subarray(p, chunkEnd))
    }
    p = chunkEnd
  }

  if (!changed) return { bytes: b, changed: false }
  const out = concatChunks(parts)
  writeU32le(out, 4, out.length - 8)
  return { bytes: out, changed: true }
}

/** Strips GPS / location metadata on the byte level for JPEG, PNG, and WebP without touching image pixels. */
export async function stripPlace(bytes: Uint8Array, mime: PhotoMime): Promise<{ bytes: Uint8Array; changed: boolean }> {
  if (mime === "image/jpeg") return stripJpegPlace(bytes)
  if (mime === "image/png") return stripPngPlace(bytes)
  if (mime === "image/webp") return stripWebpPlace(bytes)
  return { bytes, changed: false }
}

// --- Decoding, classification, scaling, and encoding ---

type DecodedImage = {
  source: ImageBitmap | HTMLImageElement
  width: number
  height: number
  close(): void
}

async function decodeWithImg(blob: Blob, signal?: AbortSignal): Promise<DecodedImage> {
  checkAborted(signal)
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.decoding = "async"
    img.src = url
    await raceAbort(img.decode(), signal)
    const width = img.naturalWidth
    const height = img.naturalHeight
    if (!(width > 0 && height > 0)) throw new Error("Empty image.")
    return {
      source: img,
      width,
      height,
      close() {
        img.src = ""
        URL.revokeObjectURL(url)
      },
    }
  } catch (e) {
    URL.revokeObjectURL(url)
    throw e
  }
}

async function decodeNatively(blob: Blob, signal?: AbortSignal): Promise<DecodedImage> {
  checkAborted(signal)
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await raceAbort(createImageBitmap(blob), signal)
      if (bmp.width > 0 && bmp.height > 0) {
        return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() }
      }
      bmp.close()
    } catch (e) {
      if (signal?.aborted) throw e
      // Fall back to HTMLImageElement (e.g. Safari HEIC support via <img>).
    }
  }
  return decodeWithImg(blob, signal)
}

type HeifWorkerResult = { width: number; height: number; rgba: Uint8ClampedArray }

async function decodeHeicInWorker(file: File, signal?: AbortSignal): Promise<HeifWorkerResult> {
  checkAborted(signal)
  if (file.size > MAX_HEIC_FILE_BYTES) throw new Error(NOTE_UNREADABLE)
  const buf = await raceAbort(file.arrayBuffer(), signal)
  checkAborted(signal)

  const worker = new Worker(HEIF_WORKER_URL, { type: "module" })
  try {
    return await new Promise<HeifWorkerResult>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        fn()
      }
      const onAbort = () => finish(() => { worker.terminate(); reject(abortError(signal)) })
      const timer = setTimeout(() => finish(() => { worker.terminate(); reject(new Error(NOTE_TIMEOUT)) }), HEIF_TIMEOUT_MS)
      signal?.addEventListener("abort", onAbort, { once: true })

      worker.onmessage = ev => {
        const msg = ev.data as { width?: number; height?: number; data?: ArrayBuffer; error?: string } | null
        if (!msg || msg.error || !msg.data || !(msg.width && msg.height)) {
          finish(() => reject(new Error(msg?.error || NOTE_UNREADABLE)))
          return
        }
        finish(() => resolve({ width: msg.width!, height: msg.height!, rgba: new Uint8ClampedArray(msg.data!) }))
      }
      worker.onerror = () => finish(() => reject(new Error(NOTE_UNREADABLE)))
      worker.postMessage(buf, [buf])
    })
  } finally {
    worker.terminate()
  }
}

function releaseCanvas(c: HTMLCanvasElement) {
  c.width = 0
  c.height = 0
}

function hasAnyAlpha(source: CanvasImageSource, width: number, height: number): boolean {
  const tile = 512
  const c = document.createElement("canvas")
  const ctx = c.getContext("2d", { willReadFrequently: true })
  if (!ctx) return true
  try {
    for (let y = 0; y < height; y += tile) {
      const th = Math.min(tile, height - y)
      for (let x = 0; x < width; x += tile) {
        const tw = Math.min(tile, width - x)
        if (c.width !== tw || c.height !== th) { c.width = tw; c.height = th }
        ctx.clearRect(0, 0, tw, th)
        ctx.drawImage(source, x, y, tw, th, 0, 0, tw, th)
        const d = ctx.getImageData(0, 0, tw, th).data
        for (let i = 3; i < d.length; i += 4) {
          if (d[i]! < 255) return true
        }
      }
    }
    return false
  } finally {
    releaseCanvas(c)
  }
}

function rgbaHasAlpha(rgba: Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! < 255) return true
  }
  return false
}

type PixelStats = {
  colors24: number
  exactEq: number
  nearEq6: number
  midTex: number
  sharp: number
  sharpRatioOfNonFlat: number
  runEq: number
  tiles: number
  textTiles: number
}

type TileMetrics = {
  pairs: number
  hPairs: number
  vPairs: number
  exactEq: number
  nearEq6: number
  midTex: number
  sharp: number
  vSharp: number
  nearRun: number
  textRows: number
  height: number
}

/** Recognizes repeated sharp text strokes on a flat background inside one native 128x128 tile. */
function isTextTile(t: TileMetrics): boolean {
  if (t.pairs <= 0 || t.hPairs <= 0 || t.vPairs <= 0) return false
  const exactEq = t.exactEq / t.pairs
  const nearEq6 = t.nearEq6 / t.pairs
  const sharp = t.sharp / t.pairs
  const vSharp = t.vSharp / t.vPairs
  const nearRun = t.nearRun / t.hPairs
  const sharpRatio = t.sharp / Math.max(1, t.sharp + t.midTex)
  const minTextRows = Math.min(8, Math.max(2, Math.floor(t.height / 4)))
  return (
    exactEq >= 0.10 &&
    nearEq6 >= 0.65 &&
    nearRun >= 0.30 &&
    sharp >= 0.006 &&
    vSharp >= 0.002 &&
    sharpRatio >= 0.25 &&
    t.textRows >= minTextRows
  )
}

/** Measures native 1:1 tiles across an image to distinguish crisp screenshots from continuous-tone photos. */
function measurePixels(source: CanvasImageSource, width: number, height: number): PixelStats {
  const tile = 128
  const tw = Math.min(tile, width)
  const th = Math.min(tile, height)
  const cols = Math.min(5, Math.max(1, Math.floor(width / tile)))
  const rows = Math.min(5, Math.max(1, Math.floor(height / tile)))

  const c = document.createElement("canvas")
  c.width = tw
  c.height = th
  const ctx = c.getContext("2d", { willReadFrequently: true })
  if (!ctx) return { colors24: 0, exactEq: 1, nearEq6: 1, midTex: 0, sharp: 0, sharpRatioOfNonFlat: 0, runEq: 1, tiles: 0, textTiles: 0 }

  const colors = new Set<number>()
  let pairs = 0
  let exactEq = 0
  let nearEq6 = 0
  let midTex = 0
  let sharp = 0
  let runEq = 0
  let hPairs = 0
  let tiles = 0
  let textTiles = 0

  try {
    const minRowFlat = Math.ceil((tw - 1) * 0.40)
    for (let ry = 0; ry < rows; ry++) {
      for (let rx = 0; rx < cols; rx++) {
        const ox = Math.floor(((rx + 0.5) / cols) * Math.max(0, width - tw))
        const oy = Math.floor(((ry + 0.5) / rows) * Math.max(0, height - th))
        ctx.clearRect(0, 0, tw, th)
        ctx.drawImage(source, ox, oy, tw, th, 0, 0, tw, th)
        const d = ctx.getImageData(0, 0, tw, th).data
        let tPairs = 0
        let tHPairs = 0
        let tVPairs = 0
        let tExactEq = 0
        let tNearEq6 = 0
        let tMidTex = 0
        let tSharp = 0
        let tVSharp = 0
        let tNearRun = 0
        let tTextRows = 0
        for (let y = 0; y < th; y++) {
          let run = 0
          let nearRun = 0
          let rowNearEq6 = 0
          let rowSharpEdges = 0
          let prevEdgeSign = 0
          for (let x = 0; x < tw; x++) {
            const i = (y * tw + x) * 4
            const r = d[i]!, g = d[i + 1]!, b = d[i + 2]!
            colors.add((r << 16) | (g << 8) | b)
            if (x + 1 < tw) {
              const j = i + 4
              const nr = d[j]!, ng = d[j + 1]!, nb = d[j + 2]!
              const diff = Math.abs(r - nr) + Math.abs(g - ng) + Math.abs(b - nb)
              pairs++
              hPairs++
              tPairs++
              tHPairs++
              if (diff === 0) { exactEq++; tExactEq++; run++ } else { run = 0 }
              if (run >= 8) runEq++
              if (diff <= 6) {
                nearEq6++; tNearEq6++; rowNearEq6++; nearRun++; prevEdgeSign = 0
                if (nearRun >= 8) tNearRun++
              } else {
                nearRun = 0
                if (diff < 40) {
                  midTex++; tMidTex++; prevEdgeSign = 0
                } else {
                  sharp++; tSharp++
                  const lumDelta = (nr + ng + nb) - (r + g + b)
                  const sign = lumDelta > 0 ? 1 : lumDelta < 0 ? -1 : 2
                  if (sign !== prevEdgeSign) rowSharpEdges++
                  prevEdgeSign = sign
                }
              }
            }
            if (y + 1 < th) {
              const j = i + tw * 4
              const diff = Math.abs(r - d[j]!) + Math.abs(g - d[j + 1]!) + Math.abs(b - d[j + 2]!)
              pairs++
              tPairs++
              tVPairs++
              if (diff === 0) { exactEq++; tExactEq++ }
              if (diff <= 6) { nearEq6++; tNearEq6++ }
              else if (diff < 40) { midTex++; tMidTex++ }
              else { sharp++; tSharp++; tVSharp++ }
            }
          }
          if (rowSharpEdges >= 4 && rowNearEq6 >= minRowFlat) tTextRows++
        }
        tiles++
        if (isTextTile({
          pairs: tPairs,
          hPairs: tHPairs,
          vPairs: tVPairs,
          exactEq: tExactEq,
          nearEq6: tNearEq6,
          midTex: tMidTex,
          sharp: tSharp,
          vSharp: tVSharp,
          nearRun: tNearRun,
          textRows: tTextRows,
          height: th,
        })) textTiles++
      }
    }
  } finally {
    releaseCanvas(c)
  }

  const denom = Math.max(1, pairs)
  return {
    colors24: colors.size,
    exactEq: exactEq / denom,
    nearEq6: nearEq6 / denom,
    midTex: midTex / denom,
    sharp: sharp / denom,
    sharpRatioOfNonFlat: sharp / Math.max(1, sharp + midTex),
    runEq: runEq / Math.max(1, hPairs),
    tiles,
    textTiles,
  }
}

function hasLocalTextEvidence(s: PixelStats): boolean {
  const needed = Math.min(2, s.tiles)
  return needed > 0 && s.textTiles >= needed
}

function isClearlyPhotoPng(s: PixelStats): boolean {
  if (hasLocalTextEvidence(s)) return false
  return s.colors24 >= 4000 && s.exactEq < 0.75 && s.runEq < 0.35 && s.sharp < 0.03
}

function isLikelyScreenshot(s: PixelStats): boolean {
  if (hasLocalTextEvidence(s)) return true
  return s.runEq >= 0.35 && s.nearEq6 >= 0.70 && s.sharp >= 0.01 && s.sharpRatioOfNonFlat >= 0.30
}

function targetSize(width: number, height: number): { width: number; height: number } {
  const longSide = Math.max(width, height)
  if (longSide <= MAX_LONG_SIDE) return { width, height }
  const scale = MAX_LONG_SIDE / longSide
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(b => resolve(b), mime, quality))
}

/**
 * Draws `source` into a `dstW x dstH` canvas with high-quality filtering without jagged edges
 * (uses native high-quality `createImageBitmap` resize when available, falling back to stepped halving).
 */
async function renderScaledCanvas(
  source: ImageBitmap | HTMLImageElement | ImageData,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  checkAborted(signal)

  // Fast, high-quality path via createImageBitmap resize (avoids large intermediate canvases on 48 MP photos).
  if ((srcW !== dstW || srcH !== dstH) && typeof createImageBitmap === "function") {
    try {
      const resized = await raceAbort(
        createImageBitmap(source, { resizeWidth: dstW, resizeHeight: dstH, resizeQuality: "high" }),
        signal,
      )
      try {
        if (resized.width === dstW && resized.height === dstH) {
          const out = document.createElement("canvas")
          out.width = dstW
          out.height = dstH
          const ctx = out.getContext("2d")
          if (!ctx) { releaseCanvas(out); throw new Error("Canvas unavailable.") }
          ctx.drawImage(resized, 0, 0)
          return out
        }
      } finally {
        resized.close()
      }
    } catch (e) {
      if (signal?.aborted) throw e
      // Fall back to stepped canvas downscaling.
    }
  }

  // Direct draw or stepped halving on canvas.
  let cur: CanvasImageSource
  let curW = srcW
  let curH = srcH
  let ownedCanvas: HTMLCanvasElement | undefined

  if (source instanceof ImageData) {
    const base = document.createElement("canvas")
    base.width = srcW
    base.height = srcH
    const bctx = base.getContext("2d")
    if (!bctx) { releaseCanvas(base); throw new Error("Canvas unavailable.") }
    bctx.putImageData(source, 0, 0)
    cur = base
    ownedCanvas = base
  } else {
    cur = source
  }

  try {
    while (curW > dstW * 2 || curH > dstH * 2) {
      checkAborted(signal)
      const nextW = Math.max(dstW, Math.round(curW / 2))
      const nextH = Math.max(dstH, Math.round(curH / 2))
      const step = document.createElement("canvas")
      step.width = nextW
      step.height = nextH
      const sctx = step.getContext("2d")
      if (!sctx) { releaseCanvas(step); throw new Error("Canvas unavailable.") }
      sctx.imageSmoothingEnabled = true
      sctx.imageSmoothingQuality = "high"
      sctx.drawImage(cur, 0, 0, curW, curH, 0, 0, nextW, nextH)
      if (ownedCanvas) releaseCanvas(ownedCanvas)
      cur = step
      ownedCanvas = step
      curW = nextW
      curH = nextH
    }

    const out = document.createElement("canvas")
    out.width = dstW
    out.height = dstH
    const ctx = out.getContext("2d")
    if (!ctx) { releaseCanvas(out); throw new Error("Canvas unavailable.") }
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = "high"
    ctx.drawImage(cur, 0, 0, curW, curH, 0, 0, dstW, dstH)
    return out
  } finally {
    if (ownedCanvas) releaseCanvas(ownedCanvas)
  }
}

export function renameForMime(name: string, mime: "image/jpeg" | "image/png"): string {
  const clean = name || "photo"
  const ext = mime === "image/jpeg" ? ".jpg" : ".png"
  if (mime === "image/jpeg" && /\.jpe?g$/i.test(clean)) return clean
  if (mime === "image/png" && /\.png$/i.test(clean)) return clean
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"))
  const dot = clean.lastIndexOf(".")
  if (dot > slash + 1) return clean.slice(0, dot) + ext
  return clean + ext
}

function makeFile(data: BlobPart, name: string, type: string, lastModified: number): File {
  return new File([data], name, { type, lastModified })
}

// --- Main entry point ---

async function prepareOne(file: File, signal?: AbortSignal): Promise<PreparedPhoto> {
  const was = file.size
  checkAborted(signal)
  if (!was) return { file, changed: false, was }
  if (was > MOST) return { file, changed: false, was, note: "This photo is over 50 MB and cannot be processed here. Send a smaller file." }

  const head = new Uint8Array(await raceAbort(file.slice(0, 512).arrayBuffer(), signal))
  const mime = sniffPhoto(head)
  // Anything other than PNG, JPEG, WebP, GIF, AVIF, HEIC/HEIF (including SVG & HTML) stays untouched.
  if (!mime) return { file, changed: false, was }

  // --- HEIC / HEIF (3-step pipeline: phone JPEG already handled above as image/jpeg -> native -> worker) ---
  if (mime === "image/heic") {
    let native: DecodedImage | undefined
    try {
      native = await decodeNatively(new Blob([file], { type: "image/heic" }), signal)
    } catch (e) {
      if (signal?.aborted) throw e
      native = undefined
    }

    if (native) {
      try {
        const alpha = hasAnyAlpha(native.source, native.width, native.height)
        const outMime = alpha ? "image/png" : "image/jpeg"
        const dst = targetSize(native.width, native.height)
        const canvas = await renderScaledCanvas(native.source, native.width, native.height, dst.width, dst.height, signal)
        try {
          const blob = await canvasToBlob(canvas, outMime, outMime === "image/jpeg" ? JPEG_QUALITY : undefined)
          if (!blob) return { file, changed: false, was, note: NOTE_UNREADABLE }
          const next = makeFile(blob, renameForMime(file.name, outMime), outMime, file.lastModified)
          return { file: next, changed: true, was }
        } finally {
          releaseCanvas(canvas)
        }
      } finally {
        native.close()
      }
    }

    // Step 3: On-demand HEIF module worker (fetched only here).
    let decoded: HeifWorkerResult
    try {
      decoded = await decodeHeicInWorker(file, signal)
    } catch (e) {
      if (signal?.aborted) throw e
      const msg = e instanceof Error && e.message === NOTE_TIMEOUT ? NOTE_TIMEOUT : NOTE_UNREADABLE
      return { file, changed: false, was, note: msg }
    }

    const alpha = rgbaHasAlpha(decoded.rgba)
    const outMime = alpha ? "image/png" : "image/jpeg"
    const dst = targetSize(decoded.width, decoded.height)
    const imgData = new ImageData(new Uint8ClampedArray(decoded.rgba.buffer as ArrayBuffer), decoded.width, decoded.height)
    const canvas = await renderScaledCanvas(imgData, decoded.width, decoded.height, dst.width, dst.height, signal)
    try {
      const blob = await canvasToBlob(canvas, outMime, outMime === "image/jpeg" ? JPEG_QUALITY : undefined)
      if (!blob) return { file, changed: false, was, note: NOTE_UNREADABLE }
      const next = makeFile(blob, renameForMime(file.name, outMime), outMime, file.lastModified)
      return { file: next, changed: true, was }
    } finally {
      releaseCanvas(canvas)
    }
  }

  // --- Non-HEIC pictures: read bytes once for animation, orientation, and byte-level GPS stripping ---
  const bytes = new Uint8Array(await raceAbort(file.arrayBuffer(), signal))
  checkAborted(signal)

  const animated =
    (mime === "image/gif" && isAnimatedGif(bytes)) ||
    (mime === "image/png" && isAnimatedPng(bytes)) ||
    (mime === "image/webp" && isAnimatedWebp(bytes)) ||
    (mime === "image/avif" && isAnimatedAvif(bytes))

  // Verify the photo actually decodes in the browser (catches broken.jpg etc.) and obtain upright size.
  let decoded: DecodedImage
  try {
    decoded = await decodeNatively(new Blob([file], { type: mime }), signal)
  } catch (e) {
    if (signal?.aborted) throw e
    return { file, changed: false, was, note: NOTE_UNREADABLE }
  }

  try {
    const longSide = Math.max(decoded.width, decoded.height)
    const exifTurn = mime === "image/jpeg" ? readJpegOrientation(bytes) : 1

    const keepOriginalOrStripPlace = async (): Promise<PreparedPhoto> => {
      const stripped = await stripPlace(bytes, mime)
      checkAborted(signal)
      const fixHeicExt = mime === "image/jpeg" && /\.hei[cf]$/i.test(file.name)
      if (!stripped.changed && !fixHeicExt) return { file, changed: false, was }
      const name = fixHeicExt ? renameForMime(file.name, "image/jpeg") : file.name
      const next = makeFile(stripped.bytes as unknown as BlobPart, name, mime, file.lastModified)
      return { file: next, changed: true, was }
    }

    // Animated GIF / WebP / PNG / AVIF and static GIF stay untouched (strip GPS bytes only if present).
    if (animated || mime === "image/gif") {
      return await keepOriginalOrStripPlace()
    }

    // Small files keep their pixels and turn; only GPS/location metadata is stripped on the byte level.
    const isSmall = mime === "image/png"
      ? longSide <= MAX_LONG_SIDE && was <= SMALL_PNG_BYTES
      : longSide <= MAX_LONG_SIDE && was <= SMALL_PHOTO_BYTES
    if (isSmall) {
      return await keepOriginalOrStripPlace()
    }

    // Transparency check: pictures with see-through parts never become JPEG.
    const mayAlpha =
      mime === "image/jpeg" ? false
        : mime === "image/png" ? pngMayHaveAlpha(bytes)
          : mime === "image/webp" ? webpMayHaveAlpha(bytes)
            : true
    if (mayAlpha && hasAnyAlpha(decoded.source, decoded.width, decoded.height)) {
      return await keepOriginalOrStripPlace()
    }

    // Screenshot vs photo check at native 1:1 resolution.
    const stats = measurePixels(decoded.source, decoded.width, decoded.height)
    if (mime === "image/png") {
      if (!isClearlyPhotoPng(stats)) return await keepOriginalOrStripPlace()
    } else if (mime === "image/jpeg" || mime === "image/webp") {
      if (isLikelyScreenshot(stats)) return await keepOriginalOrStripPlace()
    }

    // Large opaque photo: scale upright to <= 2048 px and encode as JPEG.
    const dst = targetSize(decoded.width, decoded.height)
    const canvas = await renderScaledCanvas(decoded.source, decoded.width, decoded.height, dst.width, dst.height, signal)
    let outBlob: Blob | null
    try {
      outBlob = await canvasToBlob(canvas, "image/jpeg", JPEG_QUALITY)
      if (outBlob && outBlob.size >= was) {
        const smaller = await canvasToBlob(canvas, "image/jpeg", JPEG_FALLBACK_QUALITY)
        if (smaller && smaller.size < outBlob.size) outBlob = smaller
      }
    } finally {
      releaseCanvas(canvas)
    }
    checkAborted(signal)
    if (!outBlob) return await keepOriginalOrStripPlace()

    const stripped = await stripPlace(bytes, mime)
    const mustChange = stripped.changed || exifTurn !== 1
    if (outBlob.size >= was && !mustChange) {
      return await keepOriginalOrStripPlace()
    }

    const next = makeFile(outBlob, renameForMime(file.name, "image/jpeg"), "image/jpeg", file.lastModified)
    return { file: next, changed: true, was }
  } finally {
    decoded.close()
  }
}

/** Prepares a photo in the browser before upload, serialized one photo at a time. */
export function preparePhoto(file: File, signal?: AbortSignal): Promise<PreparedPhoto> {
  return serialized(signal, () => prepareOne(file, signal))
}
