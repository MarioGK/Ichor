/**
 * Pending private-store queue (`home_pending`), in-memory cache state, listeners, overlay, and local save queueing.
 * Contents are never stored in store.ts.
 */
import { privateTable } from "../private-store.ts"
import { get, listen, newId } from "../store.ts"
import { hasSecretInSave, parseSkill, sanitizeWho, sanitizeWhy, validateOps } from "./paths.ts"
import {
  homeTiming,
  SECRET_REFUSAL,
  SKILL_MD_PATH,
  type Cache,
  type ChangeOp,
  type HomeStatus,
  type OverlayEntry,
  type PendingRow,
  type QueuedOp,
} from "./types.ts"

// --- Pending private-store queue (never in store.ts) ---

const pendingTable = privateTable<PendingRow>("home_pending")
const pendingKey = (url: string, id: string) => `${url}\0${id}`
let lastSeq = 0
function nextSeq(): number {
  let max = lastSeq
  for (const r of pendingTable.all()) if (r.seq > max) max = r.seq
  lastSeq = max + 1
  return lastSeq
}

export const qInsert = {
  run(id: string, url: string, ops: string, why: string, who: string, at: number) {
    const k = pendingKey(url, id)
    if (pendingTable.has(k)) return
    pendingTable.set(k, { seq: nextSeq(), id, url, ops, why, who, at, tries: 0, next_at: 0, error: null, dead: 0 })
  },
}
export const qById = {
  get: (url: string, id: string) => pendingTable.get(pendingKey(url, id)),
}
export const qDelete = {
  run: (url: string, id: string) => pendingTable.del(pendingKey(url, id)),
}
export const qUpdateOps = {
  run(ops: string, url: string, id: string) {
    const k = pendingKey(url, id)
    const cur = pendingTable.get(k)
    if (cur) pendingTable.set(k, { ...cur, ops })
  },
}
export const qLiveForUrl = {
  all: (url: string) => pendingTable.all().filter(r => r.url === url && r.dead === 0).sort((a, b) => a.seq - b.seq),
}
export const qReadyForUrl = {
  get: (url: string, now: number) => qLiveForUrl.all(url).find(r => r.next_at <= now),
}
export const qFailedForUrl = {
  all: (url: string) => pendingTable.all().filter(r => r.url === url && r.dead === 1).sort((a, b) => b.seq - a.seq).slice(0, 20),
}
export const qBump = {
  run(tries: number, next_at: number, error: string, url: string, id: string) {
    const k = pendingKey(url, id)
    const cur = pendingTable.get(k)
    if (cur) pendingTable.set(k, { ...cur, tries, next_at, error })
  },
}
export const qMarkDead = {
  run(error: string, url: string, id: string) {
    const k = pendingKey(url, id)
    const cur = pendingTable.get(k)
    if (cur) pendingTable.set(k, { ...cur, dead: 1, error })
  },
}

export const address = (): string => get("settings", "main")?.home?.trim() ?? ""
export const backoffMs = (tries: number) => Math.min(homeTiming.backoffMaxMs, homeTiming.backoffBaseMs * 2 ** Math.max(0, Math.min(tries - 1, 10)))

// --- In-memory cache of the synced remote repository ---

export const state = {
  cache: undefined as Cache | undefined,
  lastUrl: "",
  lastOffline: undefined as string | undefined,
  nextSyncAt: 0,
  syncWanted: false,
  syncFails: 0,
  stepChain: Promise.resolve() as Promise<unknown>,
  stepping: false,
  flushingUrl: undefined as string | undefined,
  flushingId: undefined as string | undefined,
  homeRev: 0,
}

const homeListeners = new Set<() => void>()

/** Subscribe to folder state changes (syncs, saves, offline state, take-backs). */
export const listenHome = (f: () => void) => (homeListeners.add(f), () => void homeListeners.delete(f))
export function notifyHome() {
  state.homeRev++
  for (const f of homeListeners) try { f() } catch {}
}

/** Resets in-memory cache when Settings.home changes and asks for a sync on the next tick. */
export function onAddressChange() {
  const url = address()
  if (url !== state.lastUrl) {
    state.lastUrl = url
    state.cache = undefined
    state.lastOffline = undefined
    state.nextSyncAt = 0
    state.syncFails = 0
    state.syncWanted = !!url
    notifyHome()
  }
}

listen(c => {
  if (c.kind === "settings") onAddressChange()
})

export function resetIfUrlChanged(): string {
  const url = address()
  if (url !== state.lastUrl) {
    state.lastUrl = url
    state.cache = undefined
    state.lastOffline = undefined
    state.nextSyncAt = 0
    state.syncFails = 0
    state.syncWanted = !!url
    notifyHome()
  }
  return url
}

/** Runs one serialized step so ticks, direct saves, and takeBacks never race on pending rows. */
export function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = state.stepChain.catch(() => {}).then(fn)
  state.stepChain = next.catch(() => {})
  return next
}

// --- Overlay: cached remote files + queued pending saves ---

function applyOpMemory(files: Map<string, OverlayEntry>, op: ChangeOp, meta: { at: number; who: string; why: string }) {
  const cur = files.get(op.path)?.text
  if (op.op === "write") {
    files.set(op.path, { text: op.text, pending: true, ...meta })
  } else if (op.op === "append") {
    const start = cur ?? ""
    const sep = start.length > 0 && !start.endsWith("\n") && !op.text.startsWith("\n") ? "\n" : ""
    files.set(op.path, { text: start + sep + op.text, pending: true, ...meta })
  } else if (op.op === "replace") {
    if (cur !== undefined) {
      const idx = cur.indexOf(op.old)
      if (idx >= 0) files.set(op.path, { text: cur.slice(0, idx) + op.text + cur.slice(idx + op.old.length), pending: true, ...meta })
    }
  } else if (op.op === "remove") {
    files.delete(op.path)
  }
}

export function overlaidFiles(url: string): Map<string, OverlayEntry> {
  const out = new Map<string, OverlayEntry>()
  if (state.cache && state.cache.url === url) {
    for (const [p, f] of state.cache.files) {
      out.set(p, {
        text: f.text,
        pending: false,
        version: state.cache.head || undefined,
        ...(f.at !== undefined && { at: f.at }),
        ...(f.who && { who: f.who }),
        ...(f.why && { why: f.why }),
      })
    }
  }
  for (const row of qLiveForUrl.all(url)) {
    try {
      const ops = JSON.parse(row.ops) as ChangeOp[]
      const meta = { at: row.at, who: row.who, why: row.why }
      for (const op of ops) applyOpMemory(out, op, meta)
    } catch {}
  }
  return out
}

// --- Local validation, queueing, and status ---

/** Validates a save synchronously without writing to the pending queue. Catches bad paths, secrets, and invalid SKILL.md early. */
export function checkSave(
  ops: ChangeOp[],
  why: string,
  who: string,
): { ok: true } | { ok: false; error: string; secret?: boolean } {
  const url = resetIfUrlChanged()
  if (!url) return { ok: false, error: "The God's folder is turned off." }
  if (hasSecretInSave(ops, why, who)) return { ok: false, secret: true, error: SECRET_REFUSAL }
  const opErr = validateOps(ops)
  if (opErr) return { ok: false, error: opErr }
  if (state.cache && state.cache.url === url && !state.cache.offline) {
    const curFiles = overlaidFiles(url)
    for (const op of ops) {
      if (op.op === "append" && SKILL_MD_PATH.test(op.path) && !curFiles.has(op.path)) {
        const parsed = parseSkill(op.path, op.text)
        if (!parsed.ok) return { ok: false, error: parsed.error }
      } else if (op.op === "replace") {
        const existing = curFiles.get(op.path)?.text
        if (existing === undefined || !existing.includes(op.old)) {
          return { ok: false, error: `Could not find the passage to replace in ${op.path}.` }
        }
      }
    }
  }
  return { ok: true }
}

const runQueueTx = (id: string, url: string, ops: ChangeOp[], why: string, who: string): { ok: true; id: string; inserted: boolean } | { ok: false; error: string } => {
  const existing = qById.get(url, id)
  if (existing) {
    if (existing.dead) return { ok: false, error: existing.error ?? "This save previously failed." }
    return { ok: true, id, inserted: false }
  }

  const overlay = overlaidFiles(url)
  const liveRows = qLiveForUrl.all(url)
  const seenHead = state.cache && state.cache.url === url ? (state.cache.empty ? "" : state.cache.head) : undefined
  const parsedRows = liveRows.map(row => {
    let rowOps: QueuedOp[] = []
    try { rowOps = JSON.parse(row.ops) as QueuedOp[] } catch {}
    return { row, ops: rowOps, dirty: false }
  })

  const prepared: QueuedOp[] = ops.map(op => {
    if ((op.op === "write" || op.op === "remove") && op.base === undefined) {
      const ov = overlay.get(op.path)
      if (ov?.pending) {
        const matching = parsedRows.filter(r => r.ops.some(ro => ro.path === op.path))
        const anyFlushing = matching.some(r => state.flushingUrl === url && state.flushingId === r.row.id)
        if (matching.length && !anyFlushing) {
          // A save made on top of pending saves replaces them and inherits their original base commit.
          let inheritedBase: string | undefined
          let inheritedBaseText: string | undefined
          const supersedes: string[] = []
          for (const r of matching) {
            for (const po of r.ops) {
              if (po.path !== op.path) continue
              if (inheritedBase === undefined && inheritedBaseText === undefined) {
                if (po.base !== undefined) inheritedBase = po.base
                else if (po.baseText !== undefined) inheritedBaseText = po.baseText
              }
              if (po.supersedes) supersedes.push(...po.supersedes)
            }
            supersedes.push(r.row.id)
            r.ops = r.ops.filter(ro => ro.path !== op.path)
            r.dirty = true
          }
          if (inheritedBase === undefined && inheritedBaseText === undefined && seenHead !== undefined) {
            inheritedBase = seenHead
          }
          const uniqSupersedes = [...new Set(supersedes)]
          return {
            ...op,
            ...(inheritedBase !== undefined ? { base: inheritedBase } : {}),
            baseText: ov.text,
            ...(uniqSupersedes.length ? { supersedes: uniqSupersedes } : {}),
          }
        }
        return { ...op, baseText: ov.text }
      }
      if (seenHead !== undefined) return { ...op, base: seenHead }
    }
    return op
  })

  for (const r of parsedRows) {
    if (!r.dirty) continue
    if (r.ops.length === 0) qDelete.run(url, r.row.id)
    else qUpdateOps.run(JSON.stringify(r.ops), url, r.row.id)
  }

  qInsert.run(id, url, JSON.stringify(prepared), sanitizeWhy(why), sanitizeWho(who), Date.now())
  return { ok: true, id, inserted: true }
}

/** Queues a save synchronously in private-store without waiting for Git. Never stores secrets. */
export function queueSave(
  ops: ChangeOp[],
  why: string,
  who: string,
  id = newId(),
): { ok: true; id: string; inserted: boolean } | { ok: false; error: string; secret?: boolean } {
  if (!id || typeof id !== "string" || id.length > 120 || /[\x00-\x1f\x7f\s]/.test(id)) return { ok: false, error: "Invalid save id." }
  const checked = checkSave(ops, why, who)
  if (!checked.ok) return checked
  const url = resetIfUrlChanged()

  const res = runQueueTx(id, url, ops, why, who)
  if (!res.ok) return res
  if (res.inserted) notifyHome()
  return res
}

/** Returns the current push/error status of a queued save id (used when a multi-step God turn posts its final reply later). */
export function saveState(saveId: string): { pushed?: boolean; error?: string } {
  const url = address()
  if (!url) return {}
  const row = qById.get(url, saveId)
  if (!row) return { pushed: true }
  if (row.dead) return { error: row.error || "Could not save." }
  return {}
}

/** Synchronous status of the God's folder: off, ok, or offline with reason and pending count. */
export function status(): HomeStatus {
  const url = resetIfUrlChanged()
  if (!url) return { state: "off", pending: 0, failed: [] }
  const pending = qLiveForUrl.all(url).length
  const failed = qFailedForUrl.all(url).map(r => ({ id: r.id, why: r.why, error: r.error ?? "Failed", at: r.at }))
  const offline = state.cache?.url === url ? state.cache.offline : state.lastOffline
  return {
    state: offline ? "offline" : "ok",
    url,
    branch: state.cache?.url === url ? state.cache.branch : undefined,
    ...(state.cache?.url === url && state.cache.head && { head: state.cache.head }),
    rev: state.homeRev,
    ...(offline && { offline }),
    pending,
    failed,
    ...(state.cache?.url === url && { syncedAt: state.cache.syncedAt }),
  }
}
