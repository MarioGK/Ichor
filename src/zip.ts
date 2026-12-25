/**
 * Safe central-directory ZIP reader using node:zlib with maxOutputLength.
 * Rejects traversal, absolute paths, backslash/drive tricks, control chars,
 * symlinks/special files, encrypted entries, duplicate paths (case-insensitive),
 * file/folder conflicts, lying headers, and size explosions using real unpacked bytes.
 */
import { inflateRawSync } from "node:zlib"

export type ZipEntry = {
  path: string
  size: number
  bad?: string
}

export type ZipLimits = {
  maxEntries?: number
  maxEntryBytes?: number
  maxTotalBytes?: number
}

export type UnpackedEntry = {
  path: string
  bytes: Uint8Array
  size: number
}

export type BadEntry = {
  path: string
  size: number
  reason: string
}

export type UnpackResult = {
  entries: UnpackedEntry[]
  bad: BadEntry[]
  total: number
  truncated?: string
}

export type InspectResult = {
  entries: ZipEntry[]
  total: number
  truncated: boolean
}

const SIG_LOCAL = 0x04034b50
const SIG_CD = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const SIG_ZIP64_EOCD = 0x06064b50

const DEFAULT_MAX_ENTRIES = 2_000
const DEFAULT_MAX_ENTRY_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024
const DEFAULT_MAX_DIR_BYTES = 32 * 1024 * 1024

// Standard IBM PC CP437 high-byte (0x80..0xFF) Unicode mapping.
const CP437_HIGH =
  "\u00C7\u00FC\u00E9\u00E2\u00E4\u00E0\u00E5\u00E7\u00EA\u00EB\u00E8\u00EF\u00EE\u00EC\u00C4\u00C5" +
  "\u00C9\u00E6\u00C6\u00F4\u00F6\u00F2\u00FB\u00F9\u00FF\u00D6\u00DC\u00A2\u00A3\u00A5\u20A7\u0192" +
  "\u00E1\u00ED\u00F3\u00FA\u00F1\u00D1\u00AA\u00BA\u00BF\u2310\u00AC\u00BD\u00BC\u00A1\u00AB\u00BB" +
  "\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255D\u255C\u255B\u2510" +
  "\u2514\u2534\u252C\u251C\u2500\u253C\u255E\u255F\u255A\u2554\u2569\u2566\u2560\u2550\u256C\u2567" +
  "\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256B\u256A\u2518\u250C\u2588\u2584\u258C\u2590\u2580" +
  "\u03B1\u00DF\u0393\u03C0\u03A3\u03C3\u00B5\u03C4\u03A6\u0398\u03A9\u03B4\u221E\u03C6\u03B5\u2229" +
  "\u2261\u00B1\u2265\u2264\u2320\u2321\u00F7\u2248\u00B0\u2219\u00B7\u221A\u207F\u00B2\u25A0\u00A0"

const utf8Fatal = new TextDecoder("utf-8", { fatal: true })
const utf8Loose = new TextDecoder("utf-8", { fatal: false })

function decodeCp437(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80]!
  }
  return out
}

function crc32(bytes: Uint8Array): number {
  return (Bun.hash.crc32(bytes) >>> 0)
}

function safeUint64(view: DataView, at: number): number {
  const n = view.getBigUint64(at, true)
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("ZIP64 offset or size is too large.")
  }
  return Number(n)
}

type EocdInfo = {
  eocdPos: number
  totalEntries: number
  cdSize: number
  cdOffset: number
  zip64: boolean
}

function findEocd(buf: Uint8Array, totalSize?: number): EocdInfo {
  if (buf.length < 22) throw new Error("Zip file is too small or truncated.")
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const minPos = Math.max(0, buf.length - 22 - 65535)
  let eocdPos = -1
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true)
      if (i + 22 + commentLen === buf.length) {
        eocdPos = i
        break
      }
    }
  }
  if (eocdPos < 0) throw new Error("Invalid zip file: missing end-of-central-directory record.")

  const diskNum = view.getUint16(eocdPos + 4, true)
  const cdDisk = view.getUint16(eocdPos + 6, true)
  const totalEntries16 = view.getUint16(eocdPos + 10, true)
  const cdSize32 = view.getUint32(eocdPos + 12, true)
  const cdOffset32 = view.getUint32(eocdPos + 16, true)

  const needsZip64 =
    diskNum === 0xffff || cdDisk === 0xffff || totalEntries16 === 0xffff ||
    cdSize32 === 0xffffffff || cdOffset32 === 0xffffffff

  if (eocdPos >= 20 && view.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR) {
    const loc = eocdPos - 20
    const z64Disk = view.getUint32(loc + 4, true)
    const z64Offset = safeUint64(view, loc + 8)
    const totalDisks = view.getUint32(loc + 16, true)
    if (z64Disk !== 0 || totalDisks > 1) {
      throw new Error("Multi-disk zip archives are not supported.")
    }
    const baseOffset = totalSize !== undefined ? totalSize - buf.length : 0
    const rel = z64Offset - baseOffset
    if (rel >= 0 && rel + 56 <= buf.length && view.getUint32(rel, true) === SIG_ZIP64_EOCD) {
      const totalEntries = safeUint64(view, rel + 32)
      const cdSize = safeUint64(view, rel + 40)
      const cdOffset = safeUint64(view, rel + 48)
      return { eocdPos, totalEntries, cdSize, cdOffset, zip64: true }
    }
    if (needsZip64) {
      throw new Error("Invalid ZIP64 end-of-central-directory record.")
    }
  }

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new Error("Multi-disk zip archives are not supported.")
  }

  return {
    eocdPos,
    totalEntries: totalEntries16,
    cdSize: cdSize32,
    cdOffset: cdOffset32,
    zip64: false,
  }
}

type CdEntry = {
  path: string
  versionMadeBy: number
  flags: number
  method: number
  crc32: number
  compSize: number
  uncompSize: number
  extAttr: number
  localOffset: number
  isDir: boolean
  encrypted: boolean
  bad?: string
}

function parseCentralDirectory(
  cdBuf: Uint8Array,
  expectedEntries: number,
  maxEntries: number,
): { entries: CdEntry[]; total: number; truncated: boolean } {
  const view = new DataView(cdBuf.buffer, cdBuf.byteOffset, cdBuf.byteLength)
  const parsed: CdEntry[] = []
  let pos = 0
  let seen = 0

  const MAX_SCAN_ENTRIES = 200_000
  while (pos < cdBuf.length && seen < MAX_SCAN_ENTRIES) {
    if (pos + 46 > cdBuf.length) {
      throw new Error("Invalid zip file: central directory header is truncated.")
    }
    if (view.getUint32(pos, true) !== SIG_CD) {
      throw new Error("Invalid zip file: bad central directory signature.")
    }

    const versionMadeBy = view.getUint16(pos + 4, true)
    const flags = view.getUint16(pos + 8, true)
    const method = view.getUint16(pos + 10, true)
    const entryCrc = view.getUint32(pos + 16, true)
    let compSize = view.getUint32(pos + 20, true)
    let uncompSize = view.getUint32(pos + 24, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const extAttr = view.getUint32(pos + 38, true)
    let localOffset = view.getUint32(pos + 42, true)

    const next = pos + 46 + nameLen + extraLen + commentLen
    if (next > cdBuf.length) {
      throw new Error("Invalid zip file: central directory entry extends past directory end.")
    }

    seen++
    if (parsed.length >= maxEntries) {
      pos = next
      continue
    }

    const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen)
    const extraStart = pos + 46 + nameLen
    const extraEnd = extraStart + extraLen

    let unicodePath: string | undefined
    let hasAesExtra = false
    let ep = extraStart
    while (ep + 4 <= extraEnd) {
      const headerId = view.getUint16(ep, true)
      const dataSize = view.getUint16(ep + 2, true)
      const dataStart = ep + 4
      const dataEnd = dataStart + dataSize
      if (dataEnd > extraEnd) break

      if (headerId === 0x0001) {
        let off = dataStart
        if (uncompSize === 0xffffffff && off + 8 <= dataEnd) {
          uncompSize = safeUint64(view, off)
          off += 8
        }
        if (compSize === 0xffffffff && off + 8 <= dataEnd) {
          compSize = safeUint64(view, off)
          off += 8
        }
        if (localOffset === 0xffffffff && off + 8 <= dataEnd) {
          localOffset = safeUint64(view, off)
        }
      } else if (headerId === 0x7075 && dataSize >= 5) {
        const ver = cdBuf[dataStart]!
        if (ver === 1) {
          const nameCrc = view.getUint32(dataStart + 1, true)
          if (nameCrc === crc32(rawName)) {
            try {
              unicodePath = utf8Fatal.decode(cdBuf.subarray(dataStart + 5, dataEnd))
            } catch {
              // ignore malformed unicode extra field and fall back
            }
          }
        }
      } else if (headerId === 0x9901) {
        hasAesExtra = true
      }
      ep = dataEnd
    }

    let path: string
    let bad: string | undefined
    if (unicodePath !== undefined) {
      path = unicodePath
    } else if ((flags & 0x0800) !== 0) {
      try {
        path = utf8Fatal.decode(rawName)
      } catch {
        path = utf8Loose.decode(rawName)
        bad = "Entry name is not valid UTF-8."
      }
    } else {
      path = decodeCp437(rawName)
    }

    const hostOs = versionMadeBy >> 8
    const unixMode = extAttr >>> 16
    const unixType = unixMode & 0o170000
    const isDir =
      path.endsWith("/") ||
      ((hostOs === 3 || hostOs === 19) && unixType === 0o040000) ||
      (hostOs === 0 && (extAttr & 0x10) !== 0)

    const encrypted = (flags & 0x0001) !== 0 || (flags & 0x0040) !== 0 || method === 99 || hasAesExtra

    parsed.push({
      path,
      versionMadeBy,
      flags,
      method,
      crc32: entryCrc,
      compSize,
      uncompSize,
      extAttr,
      localOffset,
      isDir,
      encrypted,
      bad,
    })

    pos = next
  }

  validateEntries(parsed)

  const total = seen
  const truncated = total > maxEntries || (pos < cdBuf.length)
  return { entries: parsed, total, truncated }
}

function checkEntrySyntaxAndMode(e: CdEntry): { bad?: string; norm?: string } {
  if (e.bad) return { bad: e.bad }

  // Control characters (ASCII C0, DEL, C1)
  for (let i = 0; i < e.path.length; i++) {
    const c = e.path.charCodeAt(i)
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) {
      return { bad: "Path contains control characters." }
    }
  }

  // Backslashes and Windows drive tricks
  if (e.path.includes("\\")) {
    return { bad: "Path contains a backslash." }
  }
  if (/^[a-zA-Z]:/.test(e.path)) {
    return { bad: "Path contains a Windows drive letter." }
  }

  // Absolute path
  if (e.path.startsWith("/")) {
    return { bad: "Absolute path is not allowed." }
  }

  // Segment checks
  const stripped = e.isDir && e.path.endsWith("/") ? e.path.slice(0, -1) : e.path
  if (!stripped) {
    return { bad: "Entry path is empty." }
  }
  const segs = stripped.split("/")
  const cleanSegs: string[] = []
  for (const seg of segs) {
    if (seg === "..") {
      return { bad: "Path escapes the archive using '..'." }
    }
    if (seg === "") {
      return { bad: "Path contains an empty segment." }
    }
    if (seg === ".") {
      continue
    }
    cleanSegs.push(seg)
  }
  if (cleanSegs.length === 0) {
    return { bad: "Entry path is empty." }
  }

  // Symbolic links and special files
  const hostOs = e.versionMadeBy >> 8
  const unixMode = e.extAttr >>> 16
  const unixType = unixMode & 0o170000
  if (unixType === 0o120000) {
    return { bad: "Symbolic links are not allowed." }
  }
  if (
    unixType === 0o010000 ||
    unixType === 0o020000 ||
    unixType === 0o060000 ||
    unixType === 0o140000
  ) {
    return { bad: "Special files are not allowed." }
  }
  if ((hostOs === 3 || hostOs === 19) && unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
    return { bad: "Special files are not allowed." }
  }
  if (hostOs === 0 && (e.extAttr & 0x08) !== 0) {
    return { bad: "Volume label entries are not allowed." }
  }

  // Encrypted entries
  if (e.encrypted) {
    return { bad: "Entry is encrypted and cannot be read." }
  }

  return { norm: cleanSegs.join("/").toLowerCase() }
}

function validateEntries(entries: CdEntry[]): void {
  const norms: (string | undefined)[] = new Array(entries.length)
  const fileNorms = new Set<string>()
  const dirNorms = new Set<string>()
  const impliedDirs = new Set<string>()

  // Pass 1: syntax, mode, encryption, and collect all normalized file/folder paths
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    const res = checkEntrySyntaxAndMode(e)
    if (res.bad) {
      e.bad = res.bad
      continue
    }
    const norm = res.norm!
    norms[i] = norm
    if (e.isDir) {
      dirNorms.add(norm)
    } else {
      fileNorms.add(norm)
    }
    let slash = norm.indexOf("/")
    while (slash !== -1) {
      impliedDirs.add(norm.slice(0, slash))
      slash = norm.indexOf("/", slash + 1)
    }
  }

  // Pass 2: duplicate paths (case-insensitive) and file/folder conflicts
  const seenFiles = new Set<string>()
  const seenDirs = new Set<string>()

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    const norm = norms[i]
    if (!norm || e.bad) continue

    if (e.isDir) {
      if (fileNorms.has(norm)) {
        e.bad = "Path is both a file and a folder."
        continue
      }
      if (seenDirs.has(norm)) {
        e.bad = "Duplicate folder path in archive."
        continue
      }
      seenDirs.add(norm)
    } else {
      if (dirNorms.has(norm) || impliedDirs.has(norm)) {
        e.bad = "Path is both a file and a folder."
        continue
      }
      if (seenFiles.has(norm)) {
        e.bad = "Duplicate path in archive."
        continue
      }
      seenFiles.add(norm)
    }

    // Check if any ancestor directory of this entry is also a file
    let slash = norm.indexOf("/")
    while (slash !== -1) {
      const parent = norm.slice(0, slash)
      if (fileNorms.has(parent)) {
        e.bad = "Path conflicts with a file of the same name."
        break
      }
      slash = norm.indexOf("/", slash + 1)
    }
  }
}

function readCdFromBytes(
  bytes: Uint8Array,
  maxEntries: number,
): { entries: CdEntry[]; total: number; truncated: boolean } {
  const eocd = findEocd(bytes, bytes.length)
  if (eocd.cdSize === 0 && eocd.totalEntries === 0) {
    return { entries: [], total: 0, truncated: false }
  }
  if (eocd.cdOffset > bytes.length || eocd.cdOffset + eocd.cdSize > bytes.length) {
    throw new Error("Invalid zip file: central directory is out of bounds.")
  }
  if (eocd.cdSize > DEFAULT_MAX_DIR_BYTES) {
    throw new Error("Zip central directory is too large to read safely.")
  }
  const cdBuf = bytes.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize)
  return parseCentralDirectory(cdBuf, eocd.totalEntries, maxEntries)
}

/**
 * Inspects a zip's central directory and returns entries (up to maxEntries) plus total count.
 */
export function inspect(bytes: Uint8Array, maxEntries = DEFAULT_MAX_ENTRIES): InspectResult {
  const { entries, total, truncated } = readCdFromBytes(bytes, maxEntries)
  return {
    entries: entries.map(e => ({
      path: e.path,
      size: e.uncompSize,
      ...(e.bad ? { bad: e.bad } : {}),
    })),
    total,
    truncated,
  }
}

/**
 * Lists entries in a zip through its central directory, flagging unsafe entries with `bad`.
 */
export function list(bytes: Uint8Array, maxEntries = DEFAULT_MAX_ENTRIES): ZipEntry[] {
  return inspect(bytes, maxEntries).entries
}

/**
 * Unpacks safe entries from a zip archive while enforcing real-unpacked-byte limits.
 * Never trusts header sizes for memory or size limits; uses zlib maxOutputLength.
 */
export function unpack(bytes: Uint8Array, limits?: ZipLimits): UnpackResult {
  const maxEntries = limits?.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxEntryBytes = limits?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxTotalBytes = limits?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES

  const { entries: cdEntries, total, truncated: entriesTruncated } = readCdFromBytes(bytes, maxEntries)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const good: UnpackedEntry[] = []
  const bad: BadEntry[] = []
  let totalRealBytes = 0
  let truncated: string | undefined = entriesTruncated
    ? `Zip contains ${total} entries; only the first ${maxEntries} were checked.`
    : undefined

  for (const e of cdEntries) {
    if (e.bad) {
      bad.push({ path: e.path, size: e.uncompSize, reason: e.bad })
      continue
    }

    // Validate local file header
    if (e.localOffset + 30 > bytes.length) {
      bad.push({ path: e.path, size: e.uncompSize, reason: "Local file header is truncated or out of bounds." })
      continue
    }
    if (view.getUint32(e.localOffset, true) !== SIG_LOCAL) {
      bad.push({ path: e.path, size: e.uncompSize, reason: "Local file header signature is invalid." })
      continue
    }
    const localFlags = view.getUint16(e.localOffset + 6, true)
    if ((localFlags & 0x0001) !== 0 || (localFlags & 0x0040) !== 0) {
      bad.push({ path: e.path, size: e.uncompSize, reason: "Entry is encrypted and cannot be read." })
      continue
    }
    const localNameLen = view.getUint16(e.localOffset + 26, true)
    const localExtraLen = view.getUint16(e.localOffset + 28, true)
    const dataStart = e.localOffset + 30 + localNameLen + localExtraLen
    if (dataStart > bytes.length || dataStart + e.compSize > bytes.length) {
      bad.push({ path: e.path, size: e.uncompSize, reason: "Entry data is truncated or out of bounds." })
      continue
    }

    if (e.isDir) {
      if (e.compSize > 0 || e.uncompSize > 0) {
        bad.push({ path: e.path, size: e.uncompSize, reason: "Folder entry unexpectedly contains file data." })
      }
      continue
    }

    const remaining = maxTotalBytes - totalRealBytes
    if (remaining < 0) {
      bad.push({ path: e.path, size: e.uncompSize, reason: "Archive exceeded the total unpacked size limit." })
      truncated ??= `Archive exceeded the ${Math.round(maxTotalBytes / (1024 * 1024))} MB unpacked size limit.`
      continue
    }

    const allowed = Math.min(maxEntryBytes, remaining)
    const compSlice = bytes.subarray(dataStart, dataStart + e.compSize)

    let out: Uint8Array
    if (e.method === 0) {
      if (compSlice.length > allowed) {
        const hitTotal = remaining < maxEntryBytes
        bad.push({
          path: e.path,
          size: compSlice.length,
          reason: hitTotal
            ? "Archive exceeds the total unpacked size limit."
            : "Entry exceeds the unpacked size limit.",
        })
        if (hitTotal) truncated ??= "Archive exceeded the total unpacked size limit."
        continue
      }
      if (compSlice.length !== e.uncompSize) {
        bad.push({
          path: e.path,
          size: compSlice.length,
          reason: "Entry header size does not match its actual data.",
        })
        continue
      }
      out = new Uint8Array(compSlice)
      totalRealBytes += out.length
    } else if (e.method === 8) {
      const limitForZlib = Math.max(1, allowed)
      let raw: Buffer
      try {
        raw = inflateRawSync(compSlice, { maxOutputLength: limitForZlib })
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code
        const msg = err instanceof Error ? err.message : String(err)
        if (code === "ERR_BUFFER_TOO_LARGE" || /larger than|maxOutputLength|too large/i.test(msg)) {
          const hitTotal = remaining < maxEntryBytes
          bad.push({
            path: e.path,
            size: e.uncompSize,
            reason: hitTotal
              ? "Archive expands past the total unpacked size limit."
              : "Entry expands past the unpacked size limit.",
          })
          if (hitTotal) truncated ??= "Archive exceeded the total unpacked size limit."
        } else {
          bad.push({
            path: e.path,
            size: e.uncompSize,
            reason: "Entry data is damaged and could not be decompressed.",
          })
        }
        continue
      }

      if (raw.length > allowed) {
        const hitTotal = remaining < maxEntryBytes
        bad.push({
          path: e.path,
          size: raw.length,
          reason: hitTotal
            ? "Archive expands past the total unpacked size limit."
            : "Entry expands past the unpacked size limit.",
        })
        if (hitTotal) truncated ??= "Archive exceeded the total unpacked size limit."
        continue
      }

      totalRealBytes += raw.length

      if (raw.length !== e.uncompSize) {
        bad.push({
          path: e.path,
          size: raw.length,
          reason: "Entry header size does not match the actual unpacked bytes.",
        })
        continue
      }
      out = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    } else {
      bad.push({
        path: e.path,
        size: e.uncompSize,
        reason: `Unsupported zip compression method (${e.method}).`,
      })
      continue
    }

    if (crc32(out) !== e.crc32) {
      bad.push({
        path: e.path,
        size: out.length,
        reason: "Entry data is damaged (checksum mismatch).",
      })
      continue
    }

    good.push({ path: e.path, bytes: out, size: out.length })
  }

  return {
    entries: good,
    bad,
    total,
    ...(truncated ? { truncated } : {}),
  }
}

/**
 * Cheaply reads entry names from a large zip using only its tail bytes and an optional
 * range reader for the central directory, without loading or unpacking the whole archive.
 */
export async function names(
  tail: Uint8Array,
  readRange?: (start: number, length: number) => Promise<Uint8Array> | Uint8Array,
  opts?: { totalSize?: number; maxEntries?: number; maxDirBytes?: number },
): Promise<string[]> {
  const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxDirBytes = opts?.maxDirBytes ?? DEFAULT_MAX_DIR_BYTES
  const eocd = findEocd(tail, opts?.totalSize)

  if (eocd.cdSize === 0 && eocd.totalEntries === 0) return []
  if (eocd.cdSize > maxDirBytes) {
    throw new Error("Zip central directory is too large to read safely.")
  }

  let cdBuf: Uint8Array | undefined
  if (opts?.totalSize !== undefined) {
    const tailStart = opts.totalSize - tail.length
    if (eocd.cdOffset >= tailStart && eocd.cdOffset + eocd.cdSize <= opts.totalSize) {
      const rel = eocd.cdOffset - tailStart
      cdBuf = tail.subarray(rel, rel + eocd.cdSize)
    }
  } else if (eocd.cdOffset + eocd.cdSize <= tail.length) {
    const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
    if (eocd.cdSize >= 4 && view.getUint32(eocd.cdOffset, true) === SIG_CD) {
      cdBuf = tail.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize)
    }
  }

  if (!cdBuf) {
    if (!readRange) {
      throw new Error("Central directory is outside the tail buffer and no range reader was provided.")
    }
    const fetched = await readRange(eocd.cdOffset, eocd.cdSize)
    if (fetched.length < eocd.cdSize) {
      throw new Error("Range reader returned fewer bytes than the central directory size.")
    }
    cdBuf = fetched.subarray(0, eocd.cdSize)
  }

  const { entries } = parseCentralDirectory(cdBuf, eocd.totalEntries, maxEntries)
  return entries.map(e => e.path)
}
