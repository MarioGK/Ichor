/**
 * Pure container inspection for video files (shared between browser and server, zero runtime imports).
 * Detects container kind (mp4, webm, quicktime, ogg) and whether an audio track exists from container metadata,
 * without guessing from decode errors.
 */

export type SliceReader = {
  size: number
  slice(start: number, end: number): Promise<Uint8Array>
}

export type AudioTrackState = "audio" | "none" | "corrupt" | "unknown"
export type VideoContainer = "video/mp4" | "video/webm" | "video/quicktime" | "video/ogg" | "unknown"
export type VideoProbe = { container: VideoContainer; audio: AudioTrackState }

const MAX_META_READ = 8 * 1024 * 1024

function ascii(b: Uint8Array, off: number, len: number): string {
  if (off < 0 || off + len > b.byteLength) return ""
  let s = ""
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[off + i]!)
  return s
}

function u32be(b: Uint8Array, off: number): number {
  return ((b[off]! << 24) | (b[off + 1]! << 16) | (b[off + 2]! << 8) | b[off + 3]!) >>> 0
}

function u64be(b: Uint8Array, off: number): number {
  return u32be(b, off) * 4294967296 + u32be(b, off + 4)
}

/** Creates a SliceReader over an in-memory Uint8Array. */
export function bytesReader(bytes: Uint8Array): SliceReader {
  return {
    size: bytes.byteLength,
    async slice(start: number, end: number) {
      return bytes.subarray(Math.max(0, start), Math.min(bytes.byteLength, end))
    },
  }
}

/** Inspects a video's container type and audio track presence directly from container boxes/tracks. */
export async function probeVideo(reader: SliceReader): Promise<VideoProbe> {
  if (reader.size < 12) return { container: "unknown", audio: "corrupt" }
  const head = await reader.slice(0, Math.min(32, reader.size))
  if (head.byteLength < 12) return { container: "unknown", audio: "corrupt" }

  if (ascii(head, 4, 4) === "ftyp") {
    const brand = ascii(head, 8, 4)
    const container: VideoContainer = brand === "qt  " ? "video/quicktime" : "video/mp4"
    return { container, audio: await probeIsoBmff(reader) }
  }
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return { container: "video/webm", audio: await probeEbml(reader) }
  }
  if (ascii(head, 0, 4) === "OggS") {
    return { container: "video/ogg", audio: await probeOgg(reader) }
  }
  return { container: "unknown", audio: "unknown" }
}

/** Walks top-level ISO BMFF boxes (skipping mdat) to inspect moov -> trak -> mdia -> hdlr. */
async function probeIsoBmff(reader: SliceReader): Promise<AudioTrackState> {
  let off = 0
  let boxes = 0
  let foundMoov = false
  let tracks = 0
  let hasAudio = false

  while (off + 8 <= reader.size && boxes++ < 256) {
    const hdr = await reader.slice(off, Math.min(reader.size, off + 16))
    if (hdr.byteLength < 8) return "corrupt"
    let size = u32be(hdr, 0)
    const type = ascii(hdr, 4, 4)
    let hdrLen = 8
    if (size === 1) {
      if (hdr.byteLength < 16) return "corrupt"
      size = u64be(hdr, 8)
      hdrLen = 16
    } else if (size === 0) {
      size = reader.size - off
    }
    if (!Number.isFinite(size) || size < hdrLen || off + size > reader.size) {
      // Truncated/corrupt box after ftyp (such as broken.mp4).
      return foundMoov && tracks > 0 ? (hasAudio ? "audio" : "none") : "corrupt"
    }
    if (type === "moov") {
      foundMoov = true
      const bodyLen = size - hdrLen
      if (bodyLen > MAX_META_READ) return "unknown"
      const moov = await reader.slice(off + hdrLen, off + size)
      const res = inspectMoov(moov)
      tracks += res.tracks
      if (res.hasAudio) hasAudio = true
      if (res.corrupt && tracks === 0) return "corrupt"
      if (hasAudio) return "audio"
    }
    off += size
  }

  if (!foundMoov || tracks === 0) return "corrupt"
  return hasAudio ? "audio" : "none"
}

function inspectMoov(buf: Uint8Array): { tracks: number; hasAudio: boolean; corrupt: boolean } {
  let tracks = 0
  let hasAudio = false
  let corrupt = false

  const walk = (start: number, end: number, depth: number) => {
    let pos = start
    let guard = 0
    while (pos + 8 <= end && guard++ < 512) {
      let size = u32be(buf, pos)
      const type = ascii(buf, pos + 4, 4)
      let hdrLen = 8
      if (size === 1) {
        if (pos + 16 > end) { corrupt = true; return }
        size = u64be(buf, pos + 8)
        hdrLen = 16
      } else if (size === 0) {
        size = end - pos
      }
      if (!Number.isFinite(size) || size < hdrLen || pos + size > end) {
        corrupt = true
        return
      }
      const bodyStart = pos + hdrLen
      const boxEnd = pos + size
      if (type === "trak" && depth === 0) {
        tracks++
        walk(bodyStart, boxEnd, 1)
      } else if (type === "mdia" && depth === 1) {
        walk(bodyStart, boxEnd, 2)
      } else if (type === "hdlr" && depth === 2) {
        // FullBox: 4 bytes version+flags, 4 bytes pre_defined, 4 bytes handler_type.
        if (bodyStart + 12 <= boxEnd) {
          const handler = ascii(buf, bodyStart + 8, 4)
          if (handler === "soun") hasAudio = true
        }
      }
      pos = boxEnd
    }
  }

  walk(0, buf.byteLength, 0)
  return { tracks, hasAudio, corrupt }
}

// --- EBML / WebM / Matroska ---

function readVintId(buf: Uint8Array, pos: number, end: number): { id: number; len: number } | undefined {
  if (pos >= end) return
  const b0 = buf[pos]!
  if (b0 === 0) return
  let len = 1
  let mask = 0x80
  while (len <= 4 && (b0 & mask) === 0) { len++; mask >>= 1 }
  if (len > 4 || pos + len > end) return
  let val = 0
  for (let i = 0; i < len; i++) val = val * 256 + buf[pos + i]!
  return { id: val, len }
}

function readVintSize(buf: Uint8Array, pos: number, end: number): { size: number; len: number; unknown: boolean } | undefined {
  if (pos >= end) return
  const b0 = buf[pos]!
  if (b0 === 0) return
  let len = 1
  let mask = 0x80
  while (len <= 8 && (b0 & mask) === 0) { len++; mask >>= 1 }
  if (len > 8 || pos + len > end) return
  let val = b0 & (mask - 1)
  let allOnes = val === (mask - 1)
  for (let i = 1; i < len; i++) {
    const byte = buf[pos + i]!
    if (byte !== 0xff) allOnes = false
    val = val * 256 + byte
  }
  return { size: val, len, unknown: allOnes }
}

const EBML_HEADER = 0x1a45dfa3
const EBML_SEGMENT = 0x18538067
const EBML_TRACKS = 0x1654ae6b
const EBML_TRACK_ENTRY = 0xae
const EBML_TRACK_TYPE = 0x83
const EBML_CLUSTER = 0x1f43b675

/** Inspects EBML/WebM Tracks -> TrackEntry -> TrackType (1=video, 2=audio). */
async function probeEbml(reader: SliceReader): Promise<AudioTrackState> {
  // Read the first chunk (almost all WebM files place Tracks within the first few KB before Cluster).
  const initialLen = Math.min(reader.size, 256 * 1024)
  const buf = await reader.slice(0, initialLen)
  const res = scanEbmlBuffer(buf, buf.byteLength, reader.size)
  if (res !== "need-more") return res

  // Tracks wasn't in the first 256 KB; walk Segment children directly via slices (skipping Clusters).
  let pos = 0
  const hdr = await reader.slice(0, Math.min(reader.size, 64))
  const eId = readVintId(hdr, 0, hdr.byteLength)
  if (!eId || eId.id !== EBML_HEADER) return "corrupt"
  const eSz = readVintSize(hdr, eId.len, hdr.byteLength)
  if (!eSz || eSz.unknown) return "corrupt"
  pos = eId.len + eSz.len + eSz.size

  const segHdr = await reader.slice(pos, Math.min(reader.size, pos + 16))
  const sId = readVintId(segHdr, 0, segHdr.byteLength)
  if (!sId || sId.id !== EBML_SEGMENT) return "corrupt"
  const sSz = readVintSize(segHdr, sId.len, segHdr.byteLength)
  if (!sSz) return "corrupt"
  pos += sId.len + sSz.len
  const segEnd = sSz.unknown ? reader.size : Math.min(reader.size, pos + sSz.size)

  let steps = 0
  while (pos + 2 < segEnd && steps++ < 512) {
    const chunk = await reader.slice(pos, Math.min(segEnd, pos + 16))
    const id = readVintId(chunk, 0, chunk.byteLength)
    if (!id) return "unknown"
    const sz = readVintSize(chunk, id.len, chunk.byteLength)
    if (!sz) return "unknown"
    const bodyStart = pos + id.len + sz.len
    if (id.id === EBML_TRACKS) {
      if (sz.unknown || sz.size > MAX_META_READ || bodyStart + sz.size > reader.size) return "unknown"
      const tracksBuf = await reader.slice(bodyStart, bodyStart + sz.size)
      return inspectEbmlTracks(tracksBuf, 0, tracksBuf.byteLength)
    }
    if (sz.unknown) return "unknown"
    pos = bodyStart + sz.size
  }
  return "unknown"
}

function scanEbmlBuffer(buf: Uint8Array, len: number, fileSize: number): AudioTrackState | "need-more" {
  let pos = 0
  const eId = readVintId(buf, pos, len)
  if (!eId || eId.id !== EBML_HEADER) return "corrupt"
  const eSz = readVintSize(buf, pos + eId.len, len)
  if (!eSz || eSz.unknown) return "corrupt"
  pos += eId.len + eSz.len + eSz.size
  if (pos >= len) return len < fileSize ? "need-more" : "corrupt"

  const sId = readVintId(buf, pos, len)
  if (!sId || sId.id !== EBML_SEGMENT) return "corrupt"
  const sSz = readVintSize(buf, pos + sId.len, len)
  if (!sSz) return "corrupt"
  pos += sId.len + sSz.len
  const segEnd = sSz.unknown ? len : Math.min(len, pos + sSz.size)

  let steps = 0
  while (pos + 2 < segEnd && steps++ < 256) {
    const id = readVintId(buf, pos, segEnd)
    if (!id) return "unknown"
    const sz = readVintSize(buf, pos + id.len, segEnd)
    if (!sz) return "unknown"
    const bodyStart = pos + id.len + sz.len
    if (id.id === EBML_TRACKS) {
      if (sz.unknown) return "unknown"
      if (bodyStart + sz.size > len) return len < fileSize ? "need-more" : "corrupt"
      return inspectEbmlTracks(buf, bodyStart, bodyStart + sz.size)
    }
    if (id.id === EBML_CLUSTER) return len < fileSize ? "need-more" : "unknown"
    if (sz.unknown) return "unknown"
    pos = bodyStart + sz.size
  }
  return len < fileSize ? "need-more" : "unknown"
}

function inspectEbmlTracks(buf: Uint8Array, start: number, end: number): AudioTrackState {
  let pos = start
  let tracks = 0
  let hasAudio = false
  let guard = 0
  while (pos + 2 <= end && guard++ < 128) {
    const id = readVintId(buf, pos, end)
    if (!id) break
    const sz = readVintSize(buf, pos + id.len, end)
    if (!sz || sz.unknown) break
    const bodyStart = pos + id.len + sz.len
    const bodyEnd = Math.min(end, bodyStart + sz.size)
    if (id.id === EBML_TRACK_ENTRY) {
      tracks++
      let inner = bodyStart
      let innerGuard = 0
      while (inner + 2 <= bodyEnd && innerGuard++ < 128) {
        const cid = readVintId(buf, inner, bodyEnd)
        if (!cid) break
        const csz = readVintSize(buf, inner + cid.len, bodyEnd)
        if (!csz || csz.unknown) break
        const cBody = inner + cid.len + csz.len
        const cEnd = Math.min(bodyEnd, cBody + csz.size)
        if (cid.id === EBML_TRACK_TYPE && csz.size >= 1 && csz.size <= 4) {
          let val = 0
          for (let i = cBody; i < cEnd; i++) val = val * 256 + buf[i]!
          if (val === 2) hasAudio = true
        }
        inner = cEnd
      }
    }
    pos = bodyEnd
  }
  if (tracks === 0) return "corrupt"
  return hasAudio ? "audio" : "none"
}

// --- Ogg BOS stream inspection ---

async function probeOgg(reader: SliceReader): Promise<AudioTrackState> {
  const buf = await reader.slice(0, Math.min(reader.size, 65536))
  let pos = 0
  let streams = 0
  let hasAudio = false
  let pages = 0

  while (pos + 27 <= buf.byteLength && pages++ < 32) {
    if (ascii(buf, pos, 4) !== "OggS") break
    const headerType = buf[pos + 5]!
    const segCount = buf[pos + 26]!
    if (pos + 27 + segCount > buf.byteLength) break
    let bodyLen = 0
    for (let i = 0; i < segCount; i++) bodyLen += buf[pos + 27 + i]!
    const bodyStart = pos + 27 + segCount
    const bodyEnd = bodyStart + bodyLen
    if (bodyEnd > buf.byteLength) break
    // Beginning-Of-Stream (BOS) page declares a logical stream codec.
    if ((headerType & 0x02) !== 0 && bodyLen >= 8) {
      streams++
      const sig = ascii(buf, bodyStart, Math.min(8, bodyLen))
      if (sig.startsWith("OpusHead") || sig.startsWith("\x01vorbis") || sig.startsWith("\x7fFLAC") || sig.startsWith("Speex   ")) {
        hasAudio = true
      }
    }
    pos = bodyEnd
  }
  if (streams === 0) return "corrupt"
  return hasAudio ? "audio" : "none"
}
