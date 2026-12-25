/**
 * Turns dropped or picked folders into single uncompressed zip files in the browser.
 * Loose files pass through unchanged; each folder becomes one `<folder>.zip` built from
 * Blob parts, reading one file at a time after checking file count and total size.
 */

// Same 50 MB limit as MOST in src/media.ts (move to src/limits.ts when that file exists).
export const MOST = 50 * 1024 * 1024
export const MAX_FILES = 2_000

const WALK_CAP = 100_000
const MAX_DEPTH = 64
const STREAM_THRESHOLD = 4 * 1024 * 1024
const UTF8_FLAG = 0x0800
const VERSION_NEEDED = 20
const VERSION_MADE_BY = (3 << 8) | 20
const UNIX_FILE_ATTRS = (0o100644 << 16) >>> 0

export type FolderResult = { files: File[]; notes: string[] }

type EntryLike = {
  isFile?: boolean
  isDirectory?: boolean
  name?: string
  file?: (ok: (file: File) => void, fail?: (err: unknown) => void) => void
  createReader?: () => {
    readEntries: (ok: (entries: EntryLike[]) => void, fail?: (err: unknown) => void) => void
  }
}

type ItemLike = DataTransferItem & {
  webkitGetAsEntry?: () => EntryLike | null
}

type CapturedItem = { entry: EntryLike | null; file: File | null }
type FileSlot = { path: string; file: File }

const utf8 = new TextEncoder()

// Standard IEEE 802.3 CRC-32 lookup table.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32Update(crc: number, bytes: Uint8Array): number {
  let c = crc >>> 0
  for (let i = 0; i < bytes.length; i++) {
    c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]!) & 0xff]!
  }
  return c >>> 0
}

function crc32(bytes: Uint8Array): number {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0
}

function fmtNum(n: number): string {
  return n.toLocaleString("en-US")
}

function fmtBytes(n: number, overLimit = false): string {
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${Math.round(n / 1024)} KB`
  const mb = n / 1048576
  if (Number.isInteger(mb)) return `${mb} MB`
  const rounded = overLimit ? Math.ceil(mb * 10) / 10 : Math.round(mb * 10) / 10
  return Number.isInteger(rounded) ? `${rounded} MB` : `${rounded.toFixed(1)} MB`
}

function safeFolderName(name: string): string {
  const clean = name.replace(/[/\\]/g, "_").replace(/[\x00-\x1f\x7f]/g, "").trim()
  return clean && clean !== "." && clean !== ".." ? clean : "folder"
}

function cleanSegment(seg: string): string {
  return seg.replace(/[/\\]/g, "_").replace(/[\x00-\x1f\x7f]/g, "")
}

function normalizeRelPath(raw: string): string {
  const parts = raw.replace(/\\/g, "/").split("/")
  const out: string[] = []
  for (const part of parts) {
    const seg = part.replace(/[\x00-\x1f\x7f]/g, "")
    if (!seg || seg === "." || seg === "..") continue
    out.push(seg)
  }
  return out.join("/")
}

function toDosDateTime(ms: number | undefined): { dosTime: number; dosDate: number } {
  const d = new Date(typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : Date.now())
  const year = Math.min(2107, Math.max(1980, d.getFullYear()))
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f)
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f)
  return { dosTime, dosDate }
}

function makeLocalHeader(nameBytes: Uint8Array, crc: number, size: number, dosTime: number, dosDate: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(30 + nameBytes.length))
  const v = new DataView(buf.buffer)
  v.setUint32(0, 0x04034b50, true)
  v.setUint16(4, VERSION_NEEDED, true)
  v.setUint16(6, UTF8_FLAG, true)
  v.setUint16(8, 0, true) // method 0: stored (no compression)
  v.setUint16(10, dosTime, true)
  v.setUint16(12, dosDate, true)
  v.setUint32(14, crc >>> 0, true)
  v.setUint32(18, size >>> 0, true)
  v.setUint32(22, size >>> 0, true)
  v.setUint16(26, nameBytes.length, true)
  v.setUint16(28, 0, true)
  buf.set(nameBytes, 30)
  return buf
}

function makeCentralHeader(
  nameBytes: Uint8Array,
  crc: number,
  size: number,
  dosTime: number,
  dosDate: number,
  localOffset: number,
): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(46 + nameBytes.length))
  const v = new DataView(buf.buffer)
  v.setUint32(0, 0x02014b50, true)
  v.setUint16(4, VERSION_MADE_BY, true)
  v.setUint16(6, VERSION_NEEDED, true)
  v.setUint16(8, UTF8_FLAG, true)
  v.setUint16(10, 0, true) // method 0: stored (no compression)
  v.setUint16(12, dosTime, true)
  v.setUint16(14, dosDate, true)
  v.setUint32(16, crc >>> 0, true)
  v.setUint32(20, size >>> 0, true)
  v.setUint32(24, size >>> 0, true)
  v.setUint16(28, nameBytes.length, true)
  v.setUint16(30, 0, true) // extra length
  v.setUint16(32, 0, true) // comment length
  v.setUint16(34, 0, true) // disk start
  v.setUint16(36, 0, true) // internal attrs
  v.setUint32(38, UNIX_FILE_ATTRS, true)
  v.setUint32(42, localOffset >>> 0, true)
  buf.set(nameBytes, 46)
  return buf
}

function makeEocd(count: number, cdSize: number, cdOffset: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(22))
  const v = new DataView(buf.buffer)
  v.setUint32(0, 0x06054b50, true)
  v.setUint16(4, 0, true)
  v.setUint16(6, 0, true)
  v.setUint16(8, count, true)
  v.setUint16(10, count, true)
  v.setUint32(12, cdSize >>> 0, true)
  v.setUint32(16, cdOffset >>> 0, true)
  v.setUint16(20, 0, true)
  return buf
}

/** Reads one file to compute its CRC-32 and returns a BlobPart so the zip does not hold all files twice. */
async function readForZip(file: File): Promise<{ crc: number; size: number; part: BlobPart }> {
  const isBlob = typeof Blob !== "undefined" && file instanceof Blob
  const customArrayBuffer = !isBlob || file.arrayBuffer !== Blob.prototype.arrayBuffer
  const expectedSize = Number(file.size)

  if (!customArrayBuffer && expectedSize > STREAM_THRESHOLD && typeof file.stream === "function") {
    const reader = file.stream().getReader()
    let crc = 0xffffffff
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          crc = crc32Update(crc, value)
          total += value.byteLength
        }
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
    if (total === expectedSize) {
      return { crc: (crc ^ 0xffffffff) >>> 0, size: total, part: file }
    }
    const buf = new Uint8Array(await file.arrayBuffer())
    return { crc: crc32(buf), size: buf.byteLength, part: buf }
  }

  const buf = new Uint8Array(await file.arrayBuffer())
  const crc = crc32(buf)
  const part: BlobPart = !customArrayBuffer && buf.byteLength === expectedSize ? file : buf
  return { crc, size: buf.byteLength, part }
}

/** Validates count and total size before reading any file content, then builds `<folder>.zip` one file at a time. */
async function packFiles(folderName: string, slots: FileSlot[], notes: string[]): Promise<File | undefined> {
  const label = safeFolderName(folderName)
  if (slots.length === 0) {
    notes.push(`Folder "${label}" is empty.`)
    return undefined
  }
  if (slots.length > MAX_FILES) {
    notes.push(`Folder "${label}" has ${fmtNum(slots.length)} files; at most ${fmtNum(MAX_FILES)} files fit in one folder.`)
    return undefined
  }

  const prepared: Array<{ path: string; nameBytes: Uint8Array; file: File }> = []
  let rawBytes = 0
  let zipBytes = 22 // EOCD
  for (const slot of slots) {
    const path = normalizeRelPath(slot.path) || cleanSegment(slot.file.name || "file") || "file"
    const nameBytes = utf8.encode(path)
    if (nameBytes.length > 0xffff) {
      notes.push(`Could not include "${label}/${path}" because its path is too long.`)
      continue
    }
    const sz = Math.max(0, Number(slot.file.size) || 0)
    rawBytes += sz
    zipBytes += 30 + nameBytes.length + sz + 46 + nameBytes.length
    prepared.push({ path, nameBytes, file: slot.file })
  }

  if (prepared.length === 0) return undefined

  if (rawBytes > MOST || zipBytes > MOST) {
    const shown = rawBytes > MOST ? rawBytes : zipBytes
    notes.push(`Folder "${label}" is ${fmtBytes(shown, true)}; at most ${fmtBytes(MOST)} fits in one folder.`)
    return undefined
  }

  const parts: BlobPart[] = []
  const cdParts: Uint8Array<ArrayBuffer>[] = []
  let offset = 0
  let cdSize = 0
  let packed = 0

  for (const item of prepared) {
    let crc: number
    let byteLength: number
    let part: BlobPart
    try {
      const read = await readForZip(item.file)
      crc = read.crc
      byteLength = read.size
      part = read.part
    } catch {
      notes.push(`Could not read "${label}/${item.path}"; it was left out.`)
      continue
    }

    const nextOffset = offset + 30 + item.nameBytes.length + byteLength
    const nextCdSize = cdSize + 46 + item.nameBytes.length
    if (nextOffset + nextCdSize + 22 > MOST) {
      notes.push(`Folder "${label}" is ${fmtBytes(nextOffset + nextCdSize + 22, true)}; at most ${fmtBytes(MOST)} fits in one folder.`)
      return undefined
    }

    const { dosTime, dosDate } = toDosDateTime(item.file.lastModified)
    parts.push(makeLocalHeader(item.nameBytes, crc, byteLength, dosTime, dosDate), part)
    cdParts.push(makeCentralHeader(item.nameBytes, crc, byteLength, dosTime, dosDate, offset))
    offset = nextOffset
    cdSize = nextCdSize
    packed++
  }

  if (packed === 0) return undefined

  for (const cd of cdParts) parts.push(cd)
  parts.push(makeEocd(packed, cdSize, offset))
  return new File(parts, `${label}.zip`, { type: "application/zip" })
}

function readEntryFile(entry: EntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    if (typeof entry.file !== "function") {
      reject(new Error("Missing file reader."))
      return
    }
    try {
      entry.file(
        file => resolve(file),
        err => reject(err ?? new Error("Could not read file.")),
      )
    } catch (e) {
      reject(e)
    }
  })
}

function readAllDirEntries(dir: EntryLike): Promise<EntryLike[]> {
  return new Promise((resolve, reject) => {
    if (typeof dir.createReader !== "function") {
      reject(new Error("Missing directory reader."))
      return
    }
    let reader: { readEntries: (ok: (entries: EntryLike[]) => void, fail?: (err: unknown) => void) => void }
    try {
      reader = dir.createReader()
    } catch (e) {
      reject(e)
      return
    }
    const out: EntryLike[] = []
    const step = () => {
      try {
        reader.readEntries(
          batch => {
            if (!batch || batch.length === 0) {
              resolve(out)
              return
            }
            for (let i = 0; i < batch.length; i++) {
              const e = batch[i]
              if (e) out.push(e)
            }
            step()
          },
          err => reject(err ?? new Error("Could not read folder.")),
        )
      } catch (e) {
        reject(e)
      }
    }
    step()
  })
}

async function packDirEntry(dir: EntryLike, notes: string[]): Promise<File | undefined> {
  const folderName = safeFolderName(dir.name || "folder")
  const found: Array<{ path: string; entry: EntryLike }> = []
  let capped = false
  let hadError = false

  const walk = async (cur: EntryLike, prefix: string, depth: number): Promise<void> => {
    if (capped) return
    if (depth > MAX_DEPTH) {
      hadError = true
      notes.push(`Folder "${folderName}/${prefix}" is nested too deeply; it was left out.`)
      return
    }
    let children: EntryLike[]
    try {
      children = await readAllDirEntries(cur)
    } catch {
      hadError = true
      const where = prefix ? `${folderName}/${prefix}` : folderName
      notes.push(`Could not read folder "${where}"; it was left out.`)
      return
    }
    for (const child of children) {
      if (capped) return
      const seg = cleanSegment(child.name || "")
      const rel = prefix ? (seg ? `${prefix}/${seg}` : prefix) : seg
      if (child.isDirectory) {
        await walk(child, rel || "folder", depth + 1)
      } else if (child.isFile) {
        found.push({ path: rel || "file", entry: child })
        if (found.length >= WALK_CAP) {
          capped = true
          return
        }
      }
    }
  }

  await walk(dir, "", 0)

  if (capped) {
    notes.push(`Folder "${folderName}" has more than ${fmtNum(WALK_CAP)} files; at most ${fmtNum(MAX_FILES)} files fit in one folder.`)
    return undefined
  }
  if (found.length > MAX_FILES) {
    notes.push(`Folder "${folderName}" has ${fmtNum(found.length)} files; at most ${fmtNum(MAX_FILES)} files fit in one folder.`)
    return undefined
  }
  if (found.length === 0) {
    if (!hadError) notes.push(`Folder "${folderName}" is empty.`)
    return undefined
  }

  const slots: FileSlot[] = []
  for (const item of found) {
    try {
      const file = await readEntryFile(item.entry)
      const path = item.path || cleanSegment(file.name || "file") || "file"
      slots.push({ path, file })
    } catch {
      notes.push(`Could not read "${folderName}/${item.path}"; it was left out.`)
    }
  }

  if (slots.length === 0) return undefined
  return packFiles(folderName, slots, notes)
}

async function processDropped(captured: CapturedItem[]): Promise<FolderResult> {
  const files: File[] = []
  const notes: string[] = []
  try {
    for (const item of captured) {
      if (item.entry) {
        if (item.entry.isDirectory) {
          const zip = await packDirEntry(item.entry, notes)
          if (zip) files.push(zip)
        } else if (item.entry.isFile) {
          try {
            files.push(await readEntryFile(item.entry))
          } catch {
            const name = cleanSegment(item.entry.name || "file") || "file"
            notes.push(`Could not read "${name}"; it was left out.`)
          }
        }
      } else if (item.file) {
        files.push(item.file)
      }
    }
  } catch {
    notes.push("Could not read everything that was dropped.")
  }
  return { files, notes }
}

/**
 * Reads dropped files and folders from a DataTransfer.
 * Captures `webkitGetAsEntry()` synchronously before any await; falls back to `data.files` when unavailable.
 * Never throws.
 */
export function dropped(data: DataTransfer | null | undefined): Promise<FolderResult> {
  const fallbackFiles: File[] = []
  const captured: CapturedItem[] = []
  let hasGetAsEntry = false

  try {
    if (data?.files) {
      for (let i = 0; i < data.files.length; i++) {
        const f = data.files[i]
        if (f) fallbackFiles.push(f)
      }
    }
    const items = data?.items
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as ItemLike | undefined
        if (!item) continue
        if (typeof item.kind === "string" && item.kind !== "file") continue
        if (typeof item.webkitGetAsEntry === "function") {
          hasGetAsEntry = true
          let entry: EntryLike | null = null
          try { entry = item.webkitGetAsEntry() } catch { entry = null }
          let file: File | null = null
          if (!entry && typeof item.getAsFile === "function") {
            try { file = item.getAsFile() } catch { file = null }
          }
          if (entry || file) captured.push({ entry, file })
        }
      }
    }
  } catch {
    return Promise.resolve({
      files: fallbackFiles,
      notes: fallbackFiles.length ? [] : ["Could not read what was dropped."],
    })
  }

  if (!hasGetAsEntry || (captured.length === 0 && fallbackFiles.length > 0)) {
    return Promise.resolve({ files: fallbackFiles, notes: [] })
  }
  return processDropped(captured)
}

/**
 * Turns files from a `<input type="file" webkitdirectory>` (or mixed FileList/File[]) into loose files
 * and one `<folder>.zip` per top-level folder in `webkitRelativePath`. Never throws.
 */
export async function picked(list: FileList | File[] | null | undefined): Promise<FolderResult> {
  const files: File[] = []
  const notes: string[] = []
  try {
    if (!list) return { files, notes }
    const all: File[] = []
    for (let i = 0; i < list.length; i++) {
      const f = list[i]
      if (f) all.push(f)
    }
    if (all.length === 0) return { files, notes }

    type Group = { kind: "loose"; file: File } | { kind: "folder"; name: string; slots: FileSlot[] }
    const order: Group[] = []
    const folders = new Map<string, { kind: "folder"; name: string; slots: FileSlot[] }>()

    for (const file of all) {
      const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? ""
      const cleaned = rawRel.replace(/\\/g, "/").replace(/^\/+/, "")
      const slash = cleaned.indexOf("/")
      if (slash <= 0) {
        order.push({ kind: "loose", file })
        continue
      }
      const root = cleaned.slice(0, slash)
      const inside = normalizeRelPath(cleaned.slice(slash + 1)) || cleanSegment(file.name || "file") || "file"
      let group = folders.get(root)
      if (!group) {
        group = { kind: "folder", name: root, slots: [] }
        folders.set(root, group)
        order.push(group)
      }
      group.slots.push({ path: inside, file })
    }

    for (const item of order) {
      if (item.kind === "loose") {
        files.push(item.file)
      } else {
        const zip = await packFiles(item.name, item.slots, notes)
        if (zip) files.push(zip)
      }
    }
  } catch {
    notes.push("Could not read the selected folder.")
  }
  return { files, notes }
}

/** True only on pointer/mouse environments where `<input>` supports `webkitdirectory`. */
export function canPickFolder(): boolean {
  try {
    if (typeof window === "undefined" || typeof document === "undefined") return false
    if (typeof window.matchMedia !== "function") return false
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return false
    const input = document.createElement("input")
    return "webkitdirectory" in input
  } catch {
    return false
  }
}
