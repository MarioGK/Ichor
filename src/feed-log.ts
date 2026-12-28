/**
 * Compact persistent journal of feed sequence numbers, changed keys and deletions.
 * Stored at `$ICHOR_HOME/feed-log.json` when `ICHOR_HOME` is set; otherwise purely in memory.
 * Keeps `epoch` stable across restarts so returning pages get small deltas instead of full resyncs.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { kinds } from "./schema.ts"
import type { Kind } from "./types.ts"

export const GONE_CAP = 2_000
export const CHANGED_CAP = 50_000
export const FEED_LOG_DEBOUNCE_MS = 2_000

const VALID_KINDS = new Set<string>(kinds)
const EPOCH_RE = /^[A-Za-z0-9_-]{4,64}$/

export type GoneEntry = { seq: number; kind: Kind; id: string; project?: string }

export type PersistedFeedLog = {
  epoch: string
  seq: number
  forgotten: number
  changed: [string, number][]
  gone: GoneEntry[]
  hashes?: [string, string][]
}

export type FeedLogState = {
  epoch: string
  seq: number
  forgotten: number
  changed: Map<string, number>
  gone: GoneEntry[]
  hashes: Map<string, string>
}

const newEpoch = () => Bun.randomUUIDv7().slice(-12)

export const emptyFeedLog = (epoch = newEpoch()): FeedLogState => ({
  epoch,
  seq: 0,
  forgotten: 0,
  changed: new Map(),
  gone: [],
  hashes: new Map(),
})

/** Returns the journal path when explicitly given a dir or when `ICHOR_HOME` is set. */
export function feedLogPath(dir?: string): string | undefined {
  const base = dir ?? process.env.ICHOR_HOME
  if (!base || !base.trim()) return undefined
  return join(base, "feed-log.json")
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function isSafeInt(v: unknown, min = 0): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min
}

function parsePersisted(raw: unknown): FeedLogState | undefined {
  if (!isPlainObject(raw)) return undefined
  const { epoch, seq, forgotten, changed, gone } = raw
  if (typeof epoch !== "string" || !EPOCH_RE.test(epoch)) return undefined
  if (!isSafeInt(seq, 0)) return undefined
  if (!isSafeInt(forgotten, 0) || forgotten > seq) return undefined
  if (!Array.isArray(changed) || !Array.isArray(gone)) return undefined

  let floor = forgotten
  const parsedGone: GoneEntry[] = []
  let prevGoneSeq = 0
  for (const item of gone) {
    if (!isPlainObject(item)) return undefined
    const gSeq = item.seq, gKind = item.kind, gId = item.id, gProj = item.project
    if (!isSafeInt(gSeq, 1) || gSeq > seq || gSeq < prevGoneSeq) return undefined
    if (typeof gKind !== "string" || !VALID_KINDS.has(gKind)) return undefined
    if (typeof gId !== "string" || !gId) return undefined
    if (gProj !== undefined && (typeof gProj !== "string" || !gProj)) return undefined
    prevGoneSeq = gSeq
    parsedGone.push({
      seq: gSeq,
      kind: gKind as Kind,
      id: gId,
      ...(gProj !== undefined && { project: gProj }),
    })
  }
  while (parsedGone.length > GONE_CAP) {
    floor = Math.max(floor, parsedGone.shift()!.seq)
  }

  const changedEntries: [string, number][] = []
  for (const pair of changed) {
    if (!Array.isArray(pair) || pair.length !== 2) return undefined
    const [key, at] = pair
    if (typeof key !== "string" || !key || !isSafeInt(at, 0) || at > seq) return undefined
    if (at > floor) changedEntries.push([key, at])
  }
  if (changedEntries.length > CHANGED_CAP) {
    changedEntries.sort((a, b) => a[1] - b[1])
    const dropCount = changedEntries.length - CHANGED_CAP
    for (let i = 0; i < dropCount; i++) floor = Math.max(floor, changedEntries[i]![1])
    changedEntries.splice(0, dropCount)
  }

  const keptGone = parsedGone.filter(g => g.seq > floor)
  const keptChanged = new Map<string, number>()
  for (const [k, at] of changedEntries) {
    if (at > floor) keptChanged.set(k, at)
  }

  const hashes = new Map<string, string>()
  if (Array.isArray(raw.hashes)) {
    for (const pair of raw.hashes) {
      if (!Array.isArray(pair) || pair.length !== 2) continue
      const [k, h] = pair
      if (typeof k === "string" && k && typeof h === "string" && h) hashes.set(k, h)
    }
  }

  return { epoch, seq, forgotten: floor, changed: keptChanged, gone: keptGone, hashes }
}

/** Loads and validates `$ICHOR_HOME/feed-log.json`, falling back safely to a fresh ephemeral state. */
export function loadFeedLog(dir?: string): FeedLogState {
  const path = feedLogPath(dir)
  if (!path) return emptyFeedLog()
  try {
    if (!existsSync(path)) return emptyFeedLog()
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return parsePersisted(raw) ?? emptyFeedLog()
  } catch {
    return emptyFeedLog()
  }
}

/** Produces a compact, capped snapshot safe to write to disk while keeping `missed()` sound. */
export function serializeFeedLog(state: FeedLogState): PersistedFeedLog {
  let floor = state.forgotten
  const gone = state.gone.length > GONE_CAP ? state.gone.slice(-GONE_CAP) : state.gone.slice()
  if (state.gone.length > GONE_CAP) {
    const dropped = state.gone[state.gone.length - GONE_CAP - 1]
    if (dropped) floor = Math.max(floor, dropped.seq)
  }

  let changed: [string, number][] = []
  for (const [k, at] of state.changed) {
    if (at > floor && at <= state.seq) changed.push([k, at])
  }
  if (changed.length > CHANGED_CAP) {
    changed.sort((a, b) => a[1] - b[1])
    const dropCount = changed.length - CHANGED_CAP
    for (let i = 0; i < dropCount; i++) floor = Math.max(floor, changed[i]![1])
    changed = changed.slice(dropCount).filter(([, at]) => at > floor)
  }

  const hashes: [string, string][] = []
  for (const [k, h] of state.hashes) {
    if (hashes.length >= CHANGED_CAP) break
    hashes.push([k, h])
  }

  return {
    epoch: state.epoch,
    seq: state.seq,
    forgotten: floor,
    changed,
    gone: gone.filter(g => g.seq > floor).map(g => ({
      seq: g.seq,
      kind: g.kind,
      id: g.id,
      ...(g.project !== undefined && { project: g.project }),
    })),
    hashes,
  }
}

/** Atomically writes the snapshot to disk (`tmp` + `renameSync`). Returns false if skipped or failed. */
export function writeFeedLog(state: FeedLogState, dir?: string): boolean {
  const path = feedLogPath(dir)
  if (!path) return false
  const tmp = `${path}.${process.pid}.${Bun.randomUUIDv7().slice(-8)}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const data = JSON.stringify(serializeFeedLog(state))
    writeFileSync(tmp, data, { mode: 0o600 })
    renameSync(tmp, path)
    return true
  } catch {
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

// --- Debounced persistence for the active process feed ---

let source: (() => FeedLogState) | undefined
let dirty = false
let dirtyDir: string | undefined
let timer: ReturnType<typeof setTimeout> | undefined

export function setFeedLogSource(fn: () => FeedLogState) {
  source = fn
}

export function markFeedLogDirty(dir?: string) {
  if (!feedLogPath(dir)) return
  dirty = true
  dirtyDir = dir
  if (timer) return
  timer = setTimeout(() => {
    timer = undefined
    flushFeedLog(dirtyDir)
  }, FEED_LOG_DEBOUNCE_MS)
  if (typeof timer === "object") (timer as { unref?(): void }).unref?.()
}

/** Immediately writes any pending feed-log changes to disk (safe for graceful shutdown). */
export function flushFeedLog(dir?: string): boolean {
  if (timer) {
    clearTimeout(timer)
    timer = undefined
  }
  if (!dirty || !source) return false
  const targetDir = dir ?? dirtyDir
  const ok = writeFeedLog(source(), targetDir)
  if (ok) {
    dirty = false
    dirtyDir = undefined
  }
  return ok
}
