/**
 * IndexedDB persistence for voice takes, 16 kHz PCM audio chunks, and MediaRecorder blobs.
 * Scoped per signed-in person, expires after 7 days, and falls back to memory when
 * IndexedDB is unavailable or full (e.g. private browsing).
 */
import type { Target } from "../outbox.ts"
import { int16ToFloat } from "./wav.ts"

const DB_NAME = "ichor-voice"
const DB_VERSION = 1
const TAKES = "takes"
const CHUNKS = "chunks"

export const KEEP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
export const MEMORY_ONLY_NOTE = "This browser cannot keep recordings across reloads; keep this page open until it finishes."

export type StoredPiece = {
  n: number
  startSample: number
  endSample: number
  overlapped: boolean
  text?: string
  lang?: string
  done: boolean
  failed?: string
}

export type StoredTake = {
  id: string
  person: string
  field: string
  target: Target
  since: number
  updated: number
  seconds: number
  finished: boolean
  textHandled?: boolean
  recordingOnly?: boolean
  whole: boolean
  mediaType?: string
  mediaName?: string
  pieces: StoredPiece[]
  rawSamples: number
  mediaCount: number
  why?: string
  failed?: boolean
}

type StoredChunk =
  | { take: string; kind: "pcm"; seq: number; data: ArrayBuffer }
  | { take: string; kind: "media"; seq: number; data: ArrayBuffer; type: string }

let dbPromise: Promise<IDBDatabase | null> | null = null
let dbInstance: IDBDatabase | null = null
let memoryOnly = false

const memTakes = new Map<string, StoredTake>()
const memPcm = new Map<string, Map<number, Int16Array>>()
const memMedia = new Map<string, Map<number, { data: ArrayBuffer; type: string }>>()

export function isMemoryOnly(): boolean {
  return memoryOnly
}

function failToMemory() {
  memoryOnly = true
}

function openDb(): Promise<IDBDatabase | null> {
  if (memoryOnly) return Promise.resolve(null)
  if (dbInstance) return Promise.resolve(dbInstance)
  if (dbPromise) return dbPromise

  if (typeof indexedDB === "undefined" || !indexedDB) {
    failToMemory()
    return Promise.resolve(null)
  }

  dbPromise = new Promise<IDBDatabase | null>(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(TAKES)) {
          db.createObjectStore(TAKES, { keyPath: "id" })
        }
        if (!db.objectStoreNames.contains(CHUNKS)) {
          const store = db.createObjectStore(CHUNKS, { keyPath: ["take", "kind", "seq"] })
          store.createIndex("byTake", "take", { unique: false })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          db.close()
          if (dbInstance === db) dbInstance = null
          dbPromise = null
        }
        dbInstance = db
        resolve(db)
      }
      req.onerror = () => {
        failToMemory()
        dbPromise = null
        resolve(null)
      }
      req.onblocked = () => {
        failToMemory()
        dbPromise = null
        resolve(null)
      }
    } catch {
      failToMemory()
      dbPromise = null
      resolve(null)
    }
  })
  return dbPromise
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."))
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."))
  })
}

function reqValue<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."))
  })
}

function cloneTake(take: StoredTake): StoredTake {
  return {
    ...take,
    target: {
      ...(take.target.project ? { project: take.target.project } : {}),
      ...(take.target.questChat ? { questChat: take.target.questChat } : {}),
    },
    pieces: take.pieces.map(p => ({ ...p })),
  }
}

/** Saves or updates take metadata. Returns true if stored in IndexedDB, false if memory-only. */
export async function saveTake(take: StoredTake): Promise<boolean> {
  const copy = cloneTake(take)
  memTakes.set(copy.id, copy)
  const db = await openDb()
  if (!db) return false
  try {
    const tx = db.transaction(TAKES, "readwrite")
    tx.objectStore(TAKES).put(copy)
    await txDone(tx)
    return true
  } catch {
    failToMemory()
    return false
  }
}

/** Appends a 16 kHz Int16 PCM chunk to IndexedDB (and memory fallback if needed). */
export async function appendPcm(takeId: string, seq: number, pcm: Int16Array): Promise<boolean> {
  const copy = new Int16Array(pcm)
  const buf = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)
  let bySeq = memPcm.get(takeId)
  if (!bySeq) memPcm.set(takeId, bySeq = new Map())
  bySeq.set(seq, copy)

  const db = await openDb()
  if (!db) return false
  try {
    const tx = db.transaction(CHUNKS, "readwrite")
    const entry: StoredChunk = { take: takeId, kind: "pcm", seq, data: buf }
    tx.objectStore(CHUNKS).put(entry)
    await txDone(tx)
    return true
  } catch {
    failToMemory()
    return false
  }
}

/** Appends a MediaRecorder chunk to IndexedDB (and memory fallback if needed). */
export async function appendMedia(takeId: string, seq: number, data: ArrayBuffer, type: string): Promise<boolean> {
  const copy = data.slice(0)
  let bySeq = memMedia.get(takeId)
  if (!bySeq) memMedia.set(takeId, bySeq = new Map())
  bySeq.set(seq, { data: copy, type })

  const db = await openDb()
  if (!db) return false
  try {
    const tx = db.transaction(CHUNKS, "readwrite")
    const entry: StoredChunk = { take: takeId, kind: "media", seq, data: copy, type }
    tx.objectStore(CHUNKS).put(entry)
    await txDone(tx)
    return true
  } catch {
    failToMemory()
    return false
  }
}

/** Removes a take and all its chunks from IndexedDB and memory. */
export async function removeTake(takeId: string): Promise<void> {
  memTakes.delete(takeId)
  memPcm.delete(takeId)
  memMedia.delete(takeId)

  const db = await openDb()
  if (!db) return
  try {
    const tx = db.transaction([TAKES, CHUNKS], "readwrite")
    tx.objectStore(TAKES).delete(takeId)
    const idx = tx.objectStore(CHUNKS).index("byTake")
    const keys = await reqValue(idx.getAllKeys(IDBKeyRange.only(takeId)))
    const store = tx.objectStore(CHUNKS)
    for (const key of keys) store.delete(key)
    await txDone(tx)
  } catch {
    // Best-effort deletion if storage is unavailable.
  }
}

/** Deletes all takes older than 7 days (along with their audio chunks). */
export async function pruneOld(now = Date.now()): Promise<number> {
  const cutoff = now - KEEP_MAX_AGE_MS
  const expired: string[] = []

  for (const [id, t] of memTakes) {
    if (t.updated < cutoff) expired.push(id)
  }

  const db = await openDb()
  if (db) {
    try {
      const tx = db.transaction(TAKES, "readonly")
      const all = await reqValue(tx.objectStore(TAKES).getAll()) as StoredTake[]
      for (const t of all) {
        if (t && typeof t.id === "string" && typeof t.updated === "number" && t.updated < cutoff) {
          if (!expired.includes(t.id)) expired.push(t.id)
        }
      }
    } catch {
      failToMemory()
    }
  }

  for (const id of expired) await removeTake(id)
  return expired.length
}

/** Lists all stored takes belonging strictly to `person`, after pruning takes older than 7 days. */
export async function listTakes(person: string, now = Date.now()): Promise<StoredTake[]> {
  if (!person) return []
  await pruneOld(now)

  const byId = new Map<string, StoredTake>()
  const db = await openDb()
  if (db) {
    try {
      const tx = db.transaction(TAKES, "readonly")
      const all = await reqValue(tx.objectStore(TAKES).getAll()) as StoredTake[]
      for (const t of all) {
        if (t && typeof t.id === "string" && t.person === person) {
          byId.set(t.id, cloneTake(t))
        }
      }
    } catch {
      failToMemory()
    }
  }

  for (const t of memTakes.values()) {
    if (t.person === person) byId.set(t.id, cloneTake(t))
  }

  return [...byId.values()].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id))
}

/** Reads all 16 kHz PCM audio chunks for a take in sequence order and returns Float32 samples. */
export async function readPcm(takeId: string, preserveBytes = false): Promise<Float32Array> {
  const bySeq = new Map<number, Int16Array>()
  const mem = memPcm.get(takeId)
  if (mem) {
    for (const [seq, arr] of mem) bySeq.set(seq, arr)
  }

  const db = await openDb()
  if (db) {
    try {
      const tx = db.transaction(CHUNKS, "readonly")
      const idx = tx.objectStore(CHUNKS).index("byTake")
      const rows = await reqValue(idx.getAll(IDBKeyRange.only(takeId))) as StoredChunk[]
      for (const row of rows) {
        if (row && row.kind === "pcm" && row.data instanceof ArrayBuffer && !bySeq.has(row.seq)) {
          bySeq.set(row.seq, new Int16Array(row.data))
        }
      }
    } catch {
      failToMemory()
    }
  }

  const seqs = [...bySeq.keys()].sort((a, b) => a - b)
  let total = 0
  for (const seq of seqs) total += bySeq.get(seq)!.length
  const joined = new Int16Array(total)
  let offset = 0
  for (const seq of seqs) {
    const arr = bySeq.get(seq)!
    joined.set(arr, offset)
    offset += arr.length
  }
  const pcm = int16ToFloat(joined)
  // Invert floatToInt16's asymmetric scale when re-encoding the original WAV.
  if (preserveBytes) {
    for (let i = 0; i < joined.length; i++) if (joined[i]! > 0) pcm[i] = joined[i]! / 32767
  }
  return pcm
}

/** Reads all MediaRecorder chunks for a take in sequence order. */
export async function readMedia(takeId: string): Promise<{ data: ArrayBuffer; type: string }[]> {
  const bySeq = new Map<number, { data: ArrayBuffer; type: string }>()
  const mem = memMedia.get(takeId)
  if (mem) {
    for (const [seq, item] of mem) bySeq.set(seq, item)
  }

  const db = await openDb()
  if (db) {
    try {
      const tx = db.transaction(CHUNKS, "readonly")
      const idx = tx.objectStore(CHUNKS).index("byTake")
      const rows = await reqValue(idx.getAll(IDBKeyRange.only(takeId))) as StoredChunk[]
      for (const row of rows) {
        if (row && row.kind === "media" && row.data instanceof ArrayBuffer && !bySeq.has(row.seq)) {
          bySeq.set(row.seq, { data: row.data, type: row.type })
        }
      }
    } catch {
      failToMemory()
    }
  }

  const seqs = [...bySeq.keys()].sort((a, b) => a - b)
  return seqs.map(seq => bySeq.get(seq)!)
}

/** Closes the open IndexedDB connection and resets volatile caches (used for clean teardown/tests). */
export function closeKeep(): void {
  if (dbInstance) {
    dbInstance.close()
    dbInstance = null
  }
  dbPromise = null
  memoryOnly = false
  memTakes.clear()
  memPcm.clear()
  memMedia.clear()
}
