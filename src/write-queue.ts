import { resetDetail, retryHeaders, writeRoute, type WriteRoute } from "./write-recovery.ts"
import { writeHistory, type Recovery } from "./write-history.ts"
import { isDeepStrictEqual } from "node:util"
import type { DatabaseClient, SdkError, TransactionResponse } from "@terrascale/sdk"

// One slot owns a key until its latest immutable snapshot is durable. Replacing
// the snapshot never releases the lock or discards an uncertain predecessor.
export type Write = Readonly<{
  key: string
  collection: string
  id: string
  rev: number
  json: string | null
  newer?: (data: Record<string, unknown>, updatedAt?: string) => void
  /** For records where the first one wins. Returns how to keep the stored one, or nothing when it is not that record. */
  first?: (data: Record<string, unknown>, updatedAt?: string) => (() => void) | undefined
}>
type Slot = {
  current: Write
  base?: number
  // Every snapshot that may have reached the server, newest last. A late
  // commit can be older than the last attempt, and is still our own.
  sent: Write[]
  since: number
  cause?: string
  busy: boolean
  failures: number
  resets?: number
  due: number
  verifyAt?: number
  split?: symbol
  after?: Slot[]
  changed?: boolean
}
type Failure = Pick<SdkError, "kind" | "status" | "retryable" | "outcomeUnknown" | "retryAfterSeconds" | "cause" | "elapsedMs" | "responseHeadersReceived" | "originHost">
type Remote = { data: Record<string, unknown>; updatedAt: string } | null
export type Storage = {
  version?(key: string, base: number): string | undefined
  seedVersion?(key: string, rev: number, updatedAt: string): void
  read(row: Write): Promise<{ value: Remote } | { error: Failure }>
  send(rows: Write[], guard?: string | null, route?: WriteRoute): Promise<Failure | undefined>
}
const readRequest = { timeoutMs: 5000, maxAttempts: 1 }
const writeRequest = { timeoutMs: 10_000, maxAttempts: 1 }
export const freshRead = { ...readRequest, cache: "no-store", headers: {} } as const
const freshReadClose = { ...readRequest, cache: "no-store", headers: { connection: "close" } } as const
export const missing = (e: SdkError) => e.status === 404 && (e.code === "not_found" || e.code === "document_not_found")
const MAX_SENT = 32
const unknown: Failure = { kind: "network", status: null, outcomeUnknown: true }
const conflict: Failure = { kind: "http", status: 412 }

/** Current servers return ordered receipts even when document echoes are off.
 * Older servers can acknowledge the whole transaction with a count. */
export function confirmed(reply: TransactionResponse & { committed?: boolean; operations?: number },
  rows: readonly Pick<Write, "collection" | "id">[], op: "Upsert" | "Create") {
  if (!reply || reply.committed === false) return false
  if (reply.results === undefined) return reply.committed === true && reply.operations === rows.length
  return Array.isArray(reply.results) && reply.results.length === rows.length && rows.every((row, i) => {
    const item = reply.results[i]
    return item?.op === op && item.collection === row.collection && item.id === row.id && !item.missing
  })
}
/** Only counts, an age and bounded labels. Never a key, a collection, an id or a message. */
export type WriteDiagnostics = {
  pending: number
  /** Requests of fresh work under way, at most two. */
  writing: number
  /** Requests of recovering work under way, at most two. */
  recovering: number
  /** Unconfirmed writes that wait for their next try. */
  waiting: number
  oldestMs: number
  /** Why writes are unconfirmed. "conflict": other data is stored, and is never replaced. */
  causes: Record<string, number>
}
// Match the SDK's isSocketReset traversal (bounded to 5 cause links).
function isSocketReset(cause: unknown) {
  for (let depth = 0; depth < 5 && typeof cause === "object" && cause !== null; depth++) {
    if ("code" in cause && (cause.code === "ECONNRESET" || cause.code === "UND_ERR_SOCKET")) return true
    cause = "cause" in cause ? cause.cause : undefined
  }
  return false
}
// Retain only a bounded label. SDK messages, codes and causes can contain request data.
function failureClass(error: Failure) {
  if (error === unknown) return "unknown"
  const { kind, status, cause } = error
  switch (kind) {
    case "network":
      return isSocketReset(cause) ? "network_reset" : "network"
    case "http":
      return status !== null && Number.isInteger(status) && status >= 400 && status <= 599 ? `http_${status}` : "http"
    case "timeout": case "aborted": case "parse": case "invalid": return kind
    default: return "unknown"
  }
}

export function terraStorage(db: DatabaseClient): Storage {
  // Reuse only a receipt for the exact local base. The server still checks
  // the version atomically, and recovery always reads the current document.
  const MAX_VERSIONS = 4096
  const versions = new Map<string, { rev: number; at: string }>()
  function setVersion(key: string, rev: number, at: string) {
    versions.delete(key)
    if (versions.size >= MAX_VERSIONS) versions.delete(versions.keys().next().value!)
    versions.set(key, { rev, at })
  }
  return {
    version(key, base) {
      const v = versions.get(key)
      if (v?.rev !== base) return undefined
      versions.delete(key)
      versions.set(key, v)
      return v.at
    },
    seedVersion(key, rev, updatedAt) {
      if (!updatedAt || !Number.isSafeInteger(rev) || rev <= 0) return
      const prev = versions.get(key)
      if (prev && prev.rev > rev) return
      setVersion(key, rev, updatedAt)
    },
    async read(row) {
      let r = await db.collection(row.collection).get(row.id, freshRead)
      if (!r.ok && failureClass(r.error) === "network_reset") {
        await Bun.sleep(30)
        // Force a fresh socket on retry so a second stale pooled connection cannot cascade ECONNRESET.
        r = await db.collection(row.collection).get(row.id, freshReadClose)
      }
      if (!r.ok) return missing(r.error) ? { value: null } : { error: r.error }
      if (r.data.id !== row.id || !r.data.updatedAt || !r.data.data) return { error: unknown }
      return { value: r.data }
    },
    async send(rows, guard, route = "direct") {
      const headers = retryHeaders(route)
      const request = headers ? { ...writeRequest, headers } : writeRequest
      const first = rows[0]!
      const collection = db.collection(first.collection)
      if (first.json === null) {
        if (!guard) return conflict
        versions.delete(first.key)
        const r = await collection.delete(first.id, { ...request, expectedUpdatedAt: guard })
        if (!r.ok) return missing(r.error) ? undefined : r.error
        return r.data.deleted && r.data.id === first.id ? undefined : unknown
      }
      if (typeof guard === "string") {
        if (route === "transaction") {
          if (!guard || rows.length !== 1) return conflict
          const r = await db.runTransaction({
            operations: [{ op: "Upsert", collection: first.collection, id: first.id, ifUpdatedAt: guard, data: JSON.parse(first.json) }],
            returnDocuments: true,
          }, request)
          if (!r.ok) return r.error
          const doc = r.data?.results?.[0]?.document
          if (!confirmed(r.data, rows, "Upsert") || doc?.id !== first.id || !doc.updatedAt || !matches(first, doc)) return unknown
          setVersion(first.key, first.rev, doc.updatedAt)
          return undefined
        }
        const r = await collection.upsert(first.id, JSON.parse(first.json), { ...request, expectedUpdatedAt: guard })
        if (!r.ok) return r.error
        if (r.data.id !== first.id || !matches(first, r.data)) return unknown
        if (r.data.updatedAt) setVersion(first.key, first.rev, r.data.updatedAt)
        return undefined
      }
      const r = await db.transaction(tx => {
        for (const row of rows) {
          tx.create(row.collection, JSON.parse(row.json!), { id: row.id })
        }
      }, { ...request, returnDocuments: false })
      if (!r.ok) return r.error
      return confirmed(r.data, rows, "Create") ? undefined : unknown
    },
  }
}

// TerraScale materializes absent declared fields as null. Nested nulls and
// explicit nulls (including ssh) are part of the value.
function matches(row: Write, value: Remote) {
  if (!value || !row.json) return !value && row.json === null
  return value.data.rev === row.rev && sameContent(row, value)
}
function sameContent(row: Write, value: Remote) {
  if (!value || !row.json) return false
  const expected = JSON.parse(row.json), actual: Record<string, unknown> = { ...value.data, rev: row.rev }
  for (const k in actual) if (actual[k] === null && !Object.hasOwn(expected, k)) delete actual[k]
  return isDeepStrictEqual(actual, expected)
}

const clock = {
  now: () => Date.now(),
  random: () => Math.random(),
  alarm(ms: number, run: () => void) {
    const timer = setTimeout(run, Math.min(ms, 2_147_483_647))
    return () => clearTimeout(timer)
  },
}

export function writeQueue(report: (failed: boolean, reason: string, pending: number, recovery?: Recovery) => void, time = clock) {
  const slots = new Map<string, Slot>()
  const history = writeHistory()
  let firstFailure: string | undefined
  let io: Storage | undefined, cancel: (() => void) | undefined
  let fresh = 0, recovering = 0, failed = false, retryReadsAt = 0
  let armed = Infinity
  function enqueue(row: Write, base?: number, since?: number) {
    const slot = slots.get(row.key)
    const after = since === undefined ? undefined : [...slots.values()].filter(s =>
      s.current.rev > since && s.current.key !== row.key && s.current.json !== null)
    if (slot) {
      slot.current = row
      slot.after = after
    } else {
      const due = time.now() + 15
      slots.set(row.key, { current: row, base, sent: [], since: time.now(), busy: false, failures: 0, due, after })
      if (due >= armed) return
    }
    schedule()
  }

  // Separate capacity for new work and recovery, including stalled reads.
  // Only arm one alarm, and reconsider it on every arrival and completion.
  function due(slot: Slot) {
    if (slot.after?.some(s => slots.get(s.current.key) === s)) return Infinity
    return slot.failures ? Math.max(slot.verifyAt ?? slot.due, retryReadsAt) : slot.due
  }
  function schedule() {
    if (!io) return
    cancel?.()
    cancel = undefined
    let next = Infinity
    for (const slot of slots.values()) {
      if (!slot.busy && (slot.failures || slot.split ? recovering : fresh) < 2) next = Math.min(next, due(slot))
    }
    armed = next
    if (next < Infinity) cancel = time.alarm(Math.max(0, next - time.now()), pump)
  }
  function pump() {
    cancel = undefined
    armed = Infinity
    const now = time.now()
    for (const first of slots.values()) {
      const retry = !!(first.failures || first.split)
      if (first.busy || due(first) > now || (retry ? recovering : fresh) >= 2) continue
      const batch = [first]
      if (!first.failures && first.base === undefined && first.current.json !== null) {
        let size = Buffer.byteLength(first.current.json)
        for (const slot of slots.values()) {
          if (slot === first || slot.busy || slot.failures || slot.base !== undefined || slot.split !== first.split || slot.current.json === null || due(slot) > now) continue
          size += Buffer.byteLength(slot.current.json)
          if (size >= 1_000_000 || batch.length === 200) break
          batch.push(slot)
        }
      }
      for (const slot of batch) slot.busy = true
      if (retry) recovering++
      else fresh++
      void run(batch).finally(() => {
        for (const slot of batch) slot.busy = false
        if (retry) recovering--
        else fresh--
        const unhealthy = [...slots.values()].some(s => s.failures || s.split)
        const recovery = unhealthy ? undefined : history.recovered(time.now())
        if (unhealthy !== failed) {
          report(failed = unhealthy, firstFailure ?? "changed", slots.size, recovery)
          if (!unhealthy) firstFailure = undefined
        }
        schedule()
      })
    }
    schedule()
  }

  function acknowledged(slot: Slot, row: Write) {
    slot.resets = 0
    slot.base = row.json === null ? undefined : row.rev
    // An earlier delete cannot explain a row that goes missing after this.
    slot.sent = slot.sent.filter(s => s.json !== null)
    if (slot.changed) defer(slot, unknown)
    else if (slot.current === row) slots.delete(row.key)
    else {
      // This save is durable. The edit that waits behind it is new work, not a failure.
      slot.failures = 0
      slot.split = slot.verifyAt = slot.cause = undefined
      slot.since = slot.due = time.now()
    }
  }
  function defer(slot: Slot, error: Failure) {
    firstFailure ??= failureClass(error)
    slot.cause = error === conflict ? "conflict" : failureClass(error)
    slot.split = undefined
    slot.failures++
    const transient = error.outcomeUnknown || error.retryable || error.kind !== "http" || (error.status ?? 0) >= 500
    const delay = Math.min(30_000, (transient ? 300 : 5000) * 2 ** Math.min(slot.failures - 1, 8))
    slot.due = time.now() + Math.max((error.retryAfterSeconds ?? 0) * 1000, delay * (0.8 + time.random() * 0.2))
    // Move behind already waiting work even with a continuously edited key.
    slots.delete(slot.current.key)
    slots.set(slot.current.key, slot)
  }

  async function run(batch: Slot[]) {
    const rows = batch.map(slot => slot.current)
    const slot = batch[0]!
    // A lost response may precede the original commit. Guard the first
    // mutation too, so a late request cannot undo a replacement or delete.
    let guard = slot.base === undefined ? null : io!.version?.(slot.current.key, slot.base)
    if (slot.failures || guard === undefined || slot.current.json === null && guard === null) {
      slot.changed = false
      const early = time.now() < slot.due
      slot.verifyAt = undefined
      const requested = rows[0]!
      const began = time.now()
      const result = await io!.read(requested).catch(() => ({ error: unknown }))
      const readFailure = "error" in result ? failureClass(result.error) : undefined
      history.request("read", began, time.now(), slots.size, slot.failures + 1, readFailure, undefined,
        readFailure === "network_reset" && "error" in result ? resetDetail(result.error, 0) : undefined)
      if ("error" in result) {
        defer(slot, result.error)
        if ((result.error.status ?? 500) >= 500 || result.error.status === 429) {
          // Throttle outage probes across keys, but only share a long delay when the server requests it.
          const until = time.now() + 1000 * Math.max(1, result.error.retryAfterSeconds ?? 0)
          retryReadsAt = Math.max(retryReadsAt, Math.min(slot.due, until))
        }
        return
      }
      // A recovery read checks the remote document, so local edits can
      // share it. Recheck deletes and any overlapping remote change.
      const row = slot.current
      if (slot.changed || (row !== requested && (row.json === null || requested.json === null))) {
        slot.due = Math.max(slot.due, time.now() + 15)
        return
      }
      rows[0] = row
      const remote = result.value
      if (matches(row, remote)) return acknowledged(slot, row)
      // A read before the retry deadline can only confirm. If the original
      // request may still be in flight, read again at the normal deadline.
      if (early) return
      // A strictly newer durable revision wins, but cannot acknowledge a
      // local worker intent. Remove the old slot before notifying listeners
      // so that a synchronous save from a listener gets a new slot.
      const rev = remote?.data.rev
      if (remote && row.newer && typeof rev === "number" && Number.isSafeInteger(rev) && rev > row.rev) {
        slots.delete(row.key)
        row.newer(remote.data, remote.updatedAt)
        return
      }
      if (remote && slot.base === undefined && !slot.sent.some(s => matches(s, remote))) {
        const keep = row.first?.(remote.data, remote.updatedAt)
        if (keep) {
          slots.delete(row.key)
          keep()
          return
        }
      }
      // Only the known base, our own unacknowledged predecessor or the very
      // same content can authorize replacement. Missing after an update can
      // be a remote delete.
      const predecessor = slot.sent.some(s => matches(s, remote)) || sameContent(row, remote)
      if (!predecessor && (remote ? slot.base === undefined || remote.data.rev !== slot.base : slot.base !== undefined)) {
        history.request("check", time.now(), time.now(), slots.size, slot.failures + 1, "conflict")
        return defer(slot, conflict)
      }
      if (predecessor) {
        const base = remote ? Number(remote.data.rev) : undefined
        // Each newly stored attempt is progress, although its reply was lost and
        // a later edit waits. Seeing the same one again keeps the backoff.
        if (base !== slot.base && slot.sent.some(s => matches(s, remote))) {
          slot.failures = 0
          slot.resets = 0
          slot.cause = undefined
          slot.since = time.now()
          // As after a receipt: an earlier delete cannot explain a later absence.
          if (remote) slot.sent = slot.sent.filter(s => s.json !== null)
        }
        slot.base = base
      }
      if (remote && !remote.updatedAt) return defer(slot, unknown)
      guard = remote?.updatedAt ?? null
    }

    const began = time.now()
    const phase = rows[0]!.json === null ? "delete" : typeof guard === "string" ? "replace" : "create"
    const route = writeRoute(slot.resets ?? 0, phase === "replace")
    const error = await io!.send(rows, guard, route).catch(() => unknown)
    const failure = error && failureClass(error)
    const reset = failure === "network_reset"
    history.request(phase, began, time.now(), slots.size, slot.failures + 1, failure, route,
      reset && error ? resetDetail(error, rows.reduce((n, row) => n + Buffer.byteLength(row.json ?? ""), 0), route) : undefined)
    for (const s of batch) s.resets = reset ? (s.resets ?? 0) + 1 : 0
    if (!error) {
      batch.forEach((s, i) => acknowledged(s, rows[i]!))
      return
    }
    // A conflict can be the replay of a request that did commit. Matching
    // compares revision and content, so remembering it never claims other data.
    if (error.outcomeUnknown || error.kind !== "http" || (error.status ?? 0) >= 500 || error.status === 409 || error.status === 412) {
      const refused = error.status === 409 || error.status === 412
      batch.forEach((s, i) => {
        // A refused delete did not happen. The row may since be gone by another hand.
        if (refused && !error.outcomeUnknown && rows[i]!.json === null) return
        if (s.sent.at(-1) !== rows[i]) s.sent.push(rows[i]!)
        if (s.sent.length > MAX_SENT) s.sent.shift()
      })
    }
    // Only subdivide a definite document rejection, never an outage or an
    // ambiguous commit. Acknowledged deletes and puts have separate requests.
    if (batch.length > 1 && !error.outcomeUnknown && !error.retryable && !error.retryAfterSeconds &&
        (error.kind === "invalid" || [400, 409, 413, 422].includes(error.status ?? 0))) {
      firstFailure ??= failureClass(error)
      const left = Symbol(), right = Symbol()
      batch.forEach((s, i) => {
        if (s.changed) defer(s, unknown)
        else {
          s.cause = failureClass(error)
          s.split = i < batch.length / 2 ? left : right
        }
      })
      return
    }
    // Probe small, ambiguous resets once, using the two existing recovery
    // lanes. Large batches and rate limits keep the ordinary backoff.
    const probe = batch.length <= 2 && error.outcomeUnknown && !error.retryAfterSeconds && failureClass(error) === "network_reset"
    batch.forEach((s, i) => {
      defer(s, error)
      if (probe && s.failures === 1 && s.current === rows[i]) s.verifyAt = time.now() + 30
    })
  }

  return {
    enqueue,
    start(storage: Storage) { io ??= storage; schedule() },
    // Remote changes invalidate an overlapping read or acknowledgement.
    // A live event itself is never a durable acknowledgement.
    changed(key: string) {
      const slot = slots.get(key)
      if (!slot) return
      slot.changed = true
      if (!slot.busy && !slot.failures) {
        slot.failures = 1
        slot.cause = "changed"
        slot.split = undefined
        schedule()
      }
    },
    has: (key: string) => slots.has(key),
    keys: () => new Set(slots.keys()),
    get size() { return slots.size },
    history: history.snapshot,
    diagnostics(): WriteDiagnostics {
      const causes: Record<string, number> = {}
      let waiting = 0, oldestMs = 0
      for (const slot of slots.values()) {
        oldestMs = Math.max(oldestMs, time.now() - slot.since)
        if (!slot.failures && !slot.split) continue
        if (!slot.busy) waiting++
        const cause = slot.cause ?? "unknown"
        causes[cause] = (causes[cause] ?? 0) + 1
      }
      return { pending: slots.size, writing: fresh, recovering, waiting, oldestMs, causes }
    },
  }
}

/** One deadline across both stores, even if writes arrive during shutdown. */
export async function waitForWrites(pending: () => boolean, ms: number,
  now = () => Date.now(), sleep: (ms: number) => Promise<void> = ms => Bun.sleep(ms)) {
  const end = now() + ms
  while (pending()) {
    const remaining = end - now()
    if (remaining <= 0) return
    await sleep(Math.min(20, remaining))
  }
}
