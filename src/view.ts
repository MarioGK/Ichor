/** Cached safe file reading (`view`) and cheap ZIP-aware file kind detection (`kindOfFile`). */
import { mkdirSync } from "node:fs"
import { open, readFile, rename, rm } from "node:fs/promises"
import { kindOf, type Readable } from "./kinds.ts"
import { read as readMedia } from "./media.ts"
import { isTransient, readable, type ReadableOptions } from "./readable.ts"
import { home } from "./store.ts"
import type { Media } from "./types.ts"
import { names as zipNames } from "./zip.ts"

export type ReadRange = (start: number, length: number) => Promise<Uint8Array> | Uint8Array

const VALID_ID = /^\w+$/
// 22-byte EOCD + max 65,535-byte comment + ZIP64 locator/EOCD
const ZIP_TAIL_BYTES = 65_664

const cacheDir = `${home}/media-view`
mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

const inflight = new Map<string, Promise<Readable>>()
let tmpSeq = 0

function hasZipMagic(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (
    (b[2] === 0x03 && b[3] === 0x04)
    || (b[2] === 0x05 && b[3] === 0x06)
    || (b[2] === 0x07 && b[3] === 0x08)
  )
}

/**
 * Classifies a file using its leading bytes, name, declared MIME type, and (for ZIP files)
 * entry names read only from the end of the file via `names()` of src/zip.ts.
 */
export async function kindOfFile(
  head: Uint8Array,
  name: string,
  said: string | undefined,
  readRange: ReadRange,
  size: number,
): Promise<ReturnType<typeof kindOf>> {
  let entries: string[] | undefined
  if (hasZipMagic(head) && size >= 22) {
    try {
      const tailLen = Math.min(size, ZIP_TAIL_BYTES)
      const tailStart = size - tailLen
      const tail = tailStart === 0 && head.length >= size
        ? head.subarray(0, size)
        : await readRange(tailStart, tailLen)
      if (tail.length >= 22) {
        entries = await zipNames(tail, readRange, { totalSize: size })
      }
    } catch {
      // Truncated or malformed zip: fall back to head/name detection without entry list.
    }
  }
  return kindOf({ head, name, type: said, entries })
}

function isReadableShape(x: unknown): x is Readable {
  if (!x || typeof x !== "object") return false
  const r = x as Partial<Readable>
  return typeof r.kind === "string" && typeof r.text === "string" && Array.isArray(r.missing)
}

async function readCache(path: string): Promise<Readable | undefined> {
  try {
    const raw = await readFile(path, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (isReadableShape(parsed)) return parsed
  } catch {
    // Missing or unreadable cache file: recompute.
  }
  return undefined
}

async function writePrivateFile(path: string, data: Uint8Array): Promise<void> {
  const fh = await open(path, "w", 0o600)
  try {
    for (let at = 0; at < data.byteLength; ) {
      const { bytesWritten } = await fh.write(data, at)
      if (bytesWritten <= 0) throw new Error("Short write")
      at += bytesWritten
    }
  } finally {
    await fh.close()
  }
}

async function writeCache(cacheFile: string, id: string, res: Readable): Promise<void> {
  const stage = `${cacheDir}/.${id}.${process.pid}.${++tmpSeq}.json.tmp`
  const payload = new TextEncoder().encode(JSON.stringify(res))
  try {
    await writePrivateFile(stage, payload)
    await rename(stage, cacheFile)
  } finally {
    await rm(stage, { force: true })
  }
}

async function computeView(m: Media, cacheFile: string, opts?: ReadableOptions): Promise<Readable> {
  const cached = await readCache(cacheFile)
  if (cached) return cached

  const got = await readMedia(m.id)
  if (!got) {
    return { kind: m.kind ?? "unknown", text: "", missing: ["This file is gone."] }
  }

  const fileBytes = got.bytes
  const kind = m.kind ?? (await kindOfFile(
    fileBytes.subarray(0, 4096),
    m.name,
    m.type,
    (start, length) => fileBytes.subarray(start, Math.min(fileBytes.length, start + length)),
    fileBytes.length,
  )).kind

  const tmpFile = `${cacheDir}/.${m.id}.${process.pid}.${++tmpSeq}.tmp`
  let res: Readable
  try {
    await writePrivateFile(tmpFile, fileBytes)
    res = await readable(tmpFile, kind, m.name, opts)
  } finally {
    await rm(tmpFile, { force: true })
  }

  if (!isTransient(res)) {
    await writeCache(cacheFile, m.id, res)
  }
  return res
}

/**
 * Returns the Readable view of a stored Media file, caching non-transient results
 * on disk at `${home}/media-view/<id>.json` and deduplicating concurrent reads.
 */
export function view(m: Media, opts?: ReadableOptions): Promise<Readable> {
  if (!VALID_ID.test(m.id)) {
    return Promise.resolve({ kind: m.kind ?? "unknown", text: "", missing: ["Invalid file id."] })
  }

  const running = inflight.get(m.id)
  if (running) return running

  const cacheFile = `${cacheDir}/${m.id}.json`
  const promise = (async () => {
    const cached = await readCache(cacheFile)
    if (cached) return cached
    return computeView(m, cacheFile, opts)
  })().finally(() => {
    inflight.delete(m.id)
  })
  inflight.set(m.id, promise)
  return promise
}
