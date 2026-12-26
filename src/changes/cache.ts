/** Bounded LRU+TTL cache, signed change marks, and per-project concurrency slots for open worktree reads. */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import {
  CACHE_MAX_BYTES,
  CACHE_TTL_MS,
  EMPTY_TREE,
  MAX_OPEN_READS,
  SHA_RE,
  type MarkData,
} from "./types.ts"

// --- Bounded LRU + TTL cache (at most 8 MB total and 60 seconds) ---

type CacheEntry = { value: unknown; bytes: number; until: number }

class ByteCache {
  private map = new Map<string, CacheEntry>()
  private used = 0

  get<T>(key: string): T | undefined {
    const e = this.map.get(key)
    if (!e) return undefined
    if (e.until < Date.now()) {
      this.map.delete(key)
      this.used -= e.bytes
      return undefined
    }
    this.map.delete(key)
    this.map.set(key, e)
    return e.value as T
  }

  set(key: string, value: unknown, bytes: number) {
    if (bytes <= 0 || bytes > CACHE_MAX_BYTES / 2) return
    const now = Date.now()
    for (const [k, v] of this.map) {
      if (v.until < now) {
        this.map.delete(k)
        this.used -= v.bytes
      }
    }
    const old = this.map.get(key)
    if (old) {
      this.map.delete(key)
      this.used -= old.bytes
    }
    while (this.used + bytes > CACHE_MAX_BYTES && this.map.size > 0) {
      const oldest = this.map.keys().next().value as string
      const ev = this.map.get(oldest)!
      this.map.delete(oldest)
      this.used -= ev.bytes
    }
    this.map.set(key, { value, bytes, until: now + CACHE_TTL_MS })
    this.used += bytes
  }

  clear() {
    this.map.clear()
    this.used = 0
  }

  stats() {
    return { entries: this.map.size, bytes: this.used }
  }
}

export const cache = new ByteCache()
export const clearChangesCache = () => cache.clear()
export const changesCacheStats = () => cache.stats()

// --- Signed `mark` binding (questId, view) to exact commits/worktree snapshot ---

const markSecret = randomBytes(32)

export function signMark(questId: string, view: string, data: MarkData): string {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url")
  const mac = createHmac("sha256", markSecret)
    .update(`${questId}\0${view}\0${payload}`)
    .digest()
    .subarray(0, 16)
    .toString("base64url")
  return `${payload}.${mac}`
}

export function isValidRev(s: unknown): s is string {
  return typeof s === "string" && (SHA_RE.test(s) || s === EMPTY_TREE)
}

export function verifyMark(questId: string, view: string, mark: string): MarkData | undefined {
  const parts = mark.split(".")
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined
  const [payload, mac] = parts
  const expected = createHmac("sha256", markSecret)
    .update(`${questId}\0${view}\0${payload}`)
    .digest()
    .subarray(0, 16)
  let given: Buffer
  try { given = Buffer.from(mac!, "base64url") } catch { return undefined }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  try {
    const data = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as MarkData
    if (!data || typeof data !== "object") return undefined
    if (data.k === "e") return data
    if (data.k === "g") {
      if (!isValidRev(data.b) || !SHA_RE.test(data.h)) return undefined
      if (data.m !== undefined && !SHA_RE.test(data.m)) return undefined
      return data
    }
    if (data.k === "o") {
      if (typeof data.s !== "string" || !data.s || typeof data.br !== "string" || !data.br) return undefined
      if (!isValidRev(data.h) || typeof data.st !== "string" || !data.st) return undefined
      return data
    }
  } catch {}
  return undefined
}

// --- Per-project read slot for open-<n> worktree reads ---

type OpenSlot = { active: number; waiters: (() => void)[] }
const openSlots = new Map<string, OpenSlot>()

export async function withOpenSlot<T>(key: string, fn: () => Promise<T>): Promise<T> {
  let slot = openSlots.get(key)
  if (!slot) {
    slot = { active: 0, waiters: [] }
    openSlots.set(key, slot)
  }
  if (slot.active >= MAX_OPEN_READS) {
    await new Promise<void>(resolve => slot!.waiters.push(resolve))
  }
  slot.active++
  try {
    return await fn()
  } finally {
    slot.active--
    const next = slot.waiters.shift()
    if (next) next()
    else if (slot.active === 0) openSlots.delete(key)
  }
}
