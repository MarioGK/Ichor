/**
 * Server-only key-value tables kept in memory for synchronous reads and backed by one TerraScale collection
 * (`private_kv`). Because `private_kv` is intentionally absent from `src/schema.ts` and `src/types.ts`, nothing
 * stored here can ever enter `docsFor`, WebSockets, `/api/state`, or member views.
 */
import { noteRevision } from "./write-revision.ts"
import { defineCollection, field, type CollectionChangeEvent, type SdkError } from "@terrascale/sdk"
import type { Verify } from "./store-sync.ts"
import { confirmed, terraStorage, waitForWrites, writeQueue } from "./write-queue.ts"
import { db, storageFailure } from "./store.ts"

export const PRIVATE_COLLECTION = "private_kv"
export const privateCollection = defineCollection({
  name: PRIVATE_COLLECTION,
  mode: "hybrid",
  fields: { ns: field.text(), rev: field.whole() },
  indexes: [{ name: "by_ns", fields: ["ns"] }],
})

export type PrivateTable<T extends Record<string, unknown>> = {
  get(id: string): T | undefined
  all(): T[]
  entries(): [string, T][]
  has(id: string): boolean
  set(id: string, value: T): T
  del(id: string): boolean
  delWhere(pred: (value: T, id: string) => boolean): number
  clear(): void
}

type KeyRef = { ns: string; id: string }

const NS_NAME = /^[a-z0-9_]+$/
const SAFE_KEY = /^[A-Za-z0-9._-]{1,64}$/
// High-volume webhook deduplication rows are checked on demand via ensurePrivate() rather than streamed on every boot.
const LAZY_PRIVATE_NS = new Set(["github_events"])

const tables = new Map<string, Map<string, Record<string, unknown>>>()
const keyOfDoc = new Map<string, KeyRef>()
const pending = writeQueue((...args) => storageFailure("private", ...args))
let storage: ReturnType<typeof terraStorage> | undefined
const getStorage = () => (storage ??= db ? terraStorage(db) : undefined)
const revs = new Map<string, number>()

let last = 0
const newRev = () => (last = Math.max(Date.now() * 1000, last + 1))
const creating = new Set<{ since: number }>()
const wrong = (e: SdkError) => `${e.code}: ${e.message}`

function tableMap(ns: string): Map<string, Record<string, unknown>> {
  let map = tables.get(ns)
  if (!map) {
    map = new Map()
    tables.set(ns, map)
  }
  return map
}

/** Deterministic, URL-safe, collision-free TerraScale document ID for any `(ns, id)` pair. */
function docIdOf(ns: string, id: string): string {
  if (SAFE_KEY.test(id) && ns.length + id.length + 5 <= 120) return `${ns}__k_${id}`
  const hash = new Bun.CryptoHasher("sha256").update(`${ns}\0${id}`).digest("hex").slice(0, 40)
  return `${ns}__h_${hash}`
}

function enqueue(ns: string, id: string, value: Record<string, unknown> | null) {
  const docId = docIdOf(ns, id)
  const rev = newRev()
  noteRevision("private", ns, id, rev)
  const base = keyOfDoc.has(docId) ? revs.get(docId) : undefined
  revs.set(docId, rev)
  if (value === null) keyOfDoc.delete(docId)
  else keyOfDoc.set(docId, { ns, id })
  if (db) pending.enqueue({
    key: docId, collection: PRIVATE_COLLECTION, id: docId, rev,
    json: value === null ? null : JSON.stringify({ ns, k: id, v: value, rev }),
    newer: (data, updatedAt) => take(docId, data, updatedAt),
    // A lazy row can exist without being known here. It is a receipt, so the stored one stays.
    ...(value !== null && LAZY_PRIVATE_NS.has(ns) && { first(data: Record<string, unknown>, updatedAt?: string) {
      const v = data.v
      if (data.ns !== ns || data.k !== id || !v || typeof v !== "object" || Array.isArray(v)
        || !Number.isSafeInteger(data.rev) || Number(data.rev) <= 0) return
      return () => {
        revs.delete(docId)
        take(docId, data, updatedAt)
      }
    } }),
  }, base)
}

/** Returns a synchronous handle backed by the `ns` namespace inside `private_kv`. */
export function privateTable<T extends Record<string, unknown>>(ns: string): PrivateTable<T> {
  if (!NS_NAME.test(ns)) throw new Error(`Invalid private table namespace: ${JSON.stringify(ns)}`)
  const map = tableMap(ns)
  return {
    get: id => map.get(id) as T | undefined,
    all: () => [...map.values()] as T[],
    entries: () => [...map.entries()] as [string, T][],
    has: id => map.has(id),
    set(id, value) {
      map.set(id, value)
      enqueue(ns, id, value)
      return value
    },
    del(id) {
      if (!map.delete(id)) return false
      enqueue(ns, id, null)
      return true
    },
    delWhere(pred) {
      const ids: string[] = []
      for (const [id, value] of map) if (pred(value as T, id)) ids.push(id)
      for (const id of ids) {
        map.delete(id)
        enqueue(ns, id, null)
      }
      return ids.length
    },
    clear() {
      for (const id of [...map.keys()]) {
        map.delete(id)
        enqueue(ns, id, null)
      }
    },
  }
}

/** Use a dedicated key for immutable records. Ordinary set/del remain explicit replacements/removals. */
export async function createPrivateOnce<T extends Record<string, unknown>>(ns: string, id: string, value: T): Promise<T> {
  const table = privateTable<T>(ns)
  const docId = docIdOf(ns, id)
  const candidate = JSON.parse(JSON.stringify(value)) as T
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new Error("Invalid private value")
  if (!db) {
    const existing = table.get(id)
    if (existing) return structuredClone(existing)
    take(docId, { ns, k: id, v: candidate, rev: newRev() })
    return structuredClone(candidate)
  }

  const operation = { since: Date.now() }
  creating.add(operation)
  try {
    // A queued put is still speculative, and a queued delete must finish before reuse.
    const deadline = Date.now() + 5_000
    while (pending.has(docId)) {
      if (Date.now() >= deadline) throw new Error("Pending private write did not settle")
      await Bun.sleep(20)
    }
    const previous = revs.get(docId)
    const row = { ns, k: id, v: candidate, rev: newRev() }
    // One conditional Create. Never let the SDK resend a claim without a fresh read.
    const result = await db.transaction(tx => { tx.create(PRIVATE_COLLECTION, row, { id: docId }) },
      { returnDocuments: false, maxAttempts: 1, timeoutMs: 3_000 })
    let winner: Record<string, unknown> = row
    let winnerAt: string | undefined
    if (!result.ok || !confirmed(result.data, [{ collection: PRIVATE_COLLECTION, id: docId }], "Create")) {
      if (!result.ok && result.error.status !== 409 && !result.error.outcomeUnknown) throw new Error("Private write refused")
      const stored = await getStorage()!.read({ key: docId, collection: PRIVATE_COLLECTION, id: docId, rev: 0, json: null })
      if ("error" in stored || !stored.value) throw new Error("Private write could not be confirmed")
      winner = stored.value.data
      winnerAt = stored.value.updatedAt
    }
    const v = winner.v
    if (winner.ns !== ns || winner.k !== id || !v || typeof v !== "object" || Array.isArray(v)
      || !Number.isSafeInteger(winner.rev) || Number(winner.rev) <= 0) throw new Error("Invalid private document")
    // A remote winner can predate a local tombstone. Respect mutations made during the request.
    if (revs.get(docId) === previous && !pending.has(docId)) {
      revs.delete(docId)
      take(docId, winner, winnerAt)
    }
    return structuredClone(v) as T
  } finally {
    creating.delete(operation)
  }
}

function take(docId: string, data: Record<string, unknown>, updatedAt?: string) {
  const ns = data.ns, k = data.k, v = data.v
  if (typeof ns !== "string" || typeof k !== "string" || typeof v !== "object" || v === null || Array.isArray(v)) return
  const rev = Number(data.rev ?? 0)
  if (!Number.isSafeInteger(rev)) return
  const known = revs.get(docId) ?? 0
  if (rev <= known) {
    if (updatedAt && rev === known && rev > 0 && !pending.has(docId)) getStorage()?.seedVersion?.(docId, rev, updatedAt)
    return
  }
  if (pending.has(docId)) return pending.changed(docId)
  last = Math.max(last, rev)
  revs.set(docId, rev)
  keyOfDoc.set(docId, { ns, id: k })
  if (updatedAt) getStorage()?.seedVersion?.(docId, rev, updatedAt)
  tableMap(ns).set(k, v as Record<string, unknown>)
}

function forget(docId: string) {
  const ref = keyOfDoc.get(docId)
  if (!ref) return
  keyOfDoc.delete(docId)
  revs.delete(docId)
  tables.get(ref.ns)?.delete(ref.id)
}

export function takePrivateEvent(e: CollectionChangeEvent<Record<string, unknown>>, verify: Verify) {
  if (e.collection !== PRIVATE_COLLECTION || !e.documentId) return
  const docId = e.documentId
  if (e.eventType !== "delete" && e.document) return take(docId, e.document)
  if (!db) return
  if (pending.has(docId)) {
    if (keyOfDoc.has(docId) || e.eventType !== "delete") pending.changed(docId)
    return
  }
  const before = revs.get(docId)
  verify(PRIVATE_COLLECTION, docId, () => !pending.has(docId) && revs.get(docId) === before,
    data => take(docId, data), () => forget(docId))
}

export async function loadPrivate(removed?: ReadonlySet<string>) {
  if (!db) return
  // Only evict entries unchanged since this scan began, regardless of writer clock.
  const unseen = new Map(keyOfDoc)
  const writing = pending.keys()
  for (const docId of writing) unseen.delete(docId)
  for await (const r of db.collection(PRIVATE_COLLECTION).query().where({ ns: { neq: "github_events" } }).limit(500).includeTotal(false).streamItems()) {
    if (!r.ok) throw new Error(`TerraScale does not give ${PRIVATE_COLLECTION}: ${wrong(r.error)}`)
    if (removed?.has(PRIVATE_COLLECTION + "/" + r.data.id)) continue
    unseen.delete(r.data.id)
    if (!writing.has(r.data.id) || pending.has(r.data.id)) take(r.data.id, r.data.data, r.data.updatedAt)
  }
  for (const [docId, ref] of unseen) {
    if (LAZY_PRIVATE_NS.has(ref.ns)) continue
    if (keyOfDoc.get(docId) === ref && !pending.has(docId)) forget(docId)
  }
}

/** Loads a single row from a lazy private_kv namespace (e.g. github_events) on demand and caches it in memory. */
export async function ensurePrivate<T extends Record<string, unknown>>(ns: string, id: string): Promise<T | undefined> {
  const existing = tableMap(ns).get(id)
  if (existing) return existing as T
  if (!db) return undefined
  const docId = docIdOf(ns, id)
  if (pending.has(docId)) return tableMap(ns).get(id) as T | undefined
  // The queue's own read, which tries once more on a fresh socket after a reset.
  const r = await getStorage()!.read({ key: docId, collection: PRIVATE_COLLECTION, id: docId, rev: 0, json: null })
  if ("value" in r && r.value) take(docId, r.value.data, r.value.updatedAt)
  return tableMap(ns).get(id) as T | undefined
}

/** Creates `private_kv` (ignoring 409), streams all items into memory, and starts the background flush loop. */
export async function openPrivateStore() {
  if (!db) return
  for (let n = 1; ; n++) {
    const r = await db.createCollection(privateCollection)
    if (r.ok || r.error.status === 409) break
    if (n > 30 || (!r.error.retryable && r.error.kind === "http")) {
      throw new Error(`TerraScale private store is not ready: ${wrong(r.error)}`)
    }
    await Bun.sleep(1_000)
  }
  await loadPrivate()
  startPrivateWrites()
}

export function startPrivateWrites() {
  const s = getStorage()
  if (s) pending.start(s)
}

/** Counts and causes for the log and health. Holds no namespace, key or value. */
export function privateWriteDiagnostics() {
  const stats = pending.diagnostics()
  const now = Date.now()
  for (const op of creating) stats.oldestMs = Math.max(stats.oldestMs, now - op.since)
  return { ...stats, pending: stats.pending + creating.size, creating: creating.size }
}

export const privateWriteHistory = () => pending.history()

export const privateWritesPending = () => pending.size > 0 || creating.size > 0

/** Waits until all pending private writes have been flushed to TerraScale. */
export async function settledPrivate(ms = 5_000) {
  if (db) await waitForWrites(privateWritesPending, ms)
}

/** Only acknowledge a planning decision once this row, independently of unrelated writes, is durable. */
export async function confirmPrivate(ns: string, id: string) {
  if (!db) return
  const key = docIdOf(ns, id)
  await waitForWrites(() => pending.has(key), 5_000)
  if (pending.has(key)) throw new Error("Storage has not confirmed the draft yet. Reopen it before continuing.")
}

/** Same revision used by the private write queue, without returning the contents. */
export function privateRevision(ns: string, id: string): number {
  return revs.get(docIdOf(ns, id)) ?? 0
}
