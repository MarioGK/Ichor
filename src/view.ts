/** Cached safe file reading (`view`) and cheap ZIP-aware file kind detection (`kindOfFile`). */
import { mkdirSync, readFileSync } from "node:fs"
import { open, readFile, rename, rm } from "node:fs/promises"
import { kindOfFile, type ReadRange } from "./file-kind.ts"
import type { Readable } from "./kinds.ts"
import { processingLimit, tooLarge } from "./processing-limit.ts"
import { read as readMedia } from "./media.ts"
import { isTransient, readable, type ReadableOptions } from "./readable.ts"
import { home } from "./store.ts"
import type { Media } from "./types.ts"

export { kindOfFile, type ReadRange }

const VALID_ID = /^\w+$/

const cacheDir = `${home}/media-view`
mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

const inflight = new Map<string, Promise<Readable>>()
let tmpSeq = 0

function isReadableShape(x: unknown): x is Readable {
  if (!x || typeof x !== "object") return false
  const r = x as Partial<Readable>
  return typeof r.kind === "string" && typeof r.text === "string" && Array.isArray(r.missing)
}

/** Applying a reply is synchronous. Only verify against the view prepared at dispatch. */
export function preparedText(id: string): string | undefined {
  if (!VALID_ID.test(id)) return
  try {
    const value: unknown = JSON.parse(readFileSync(`${cacheDir}/${id}.json`, "utf8"))
    if (isReadableShape(value)) return value.text
  } catch {
    // A missing view cannot substantiate a quote.
  }
}

async function readCache(path: string): Promise<Readable | undefined> {
  try {
    const raw = await readFile(path, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!isReadableShape(parsed)) return undefined
    if (parsed.kind === "program" && !parsed.text &&
      parsed.missing.includes("Programs are kept as files and are never opened or run.")) return undefined
    return parsed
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
  if (tooLarge(fileBytes.length)) return { kind: m.kind ?? "unknown", text: "", missing: [processingLimit] }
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

  if (tooLarge(m.size)) return Promise.resolve({ kind: m.kind ?? "unknown", text: "", missing: [processingLimit] })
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
