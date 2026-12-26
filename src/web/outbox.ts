/** Sent messages wait here until the server confirms them with "got". */
import { useSyncExternalStore } from "react"
import type { Kind } from "../kinds.ts"
import { hide } from "../secret.ts"

export type Target = { project?: string }
export type StoredFile = { id: string; name: string; type: string; size: number; kind?: Kind; odd?: string; macros?: boolean; seconds?: number; peaks?: number[] }

export const VALID_KINDS: ReadonlySet<Kind> = new Set<Kind>([
  "picture", "sound", "video", "pdf", "word", "excel", "powerpoint",
  "oldoffice", "table", "code", "html", "svg", "text", "zip",
  "archive", "program", "unknown",
])

export function parseKind(x: unknown): Kind | undefined {
  return typeof x === "string" && VALID_KINDS.has(x as Kind) ? (x as Kind) : undefined
}
export type DraftReply = {
  message?: string
  quest?: string
  who: string
  text: string
}
export type OutboxItem = {
  id: string
  person: string
  chat: string
  target: Target
  text: string
  media?: string[]
  files?: StoredFile[]
  re?: DraftReply
  at: number
  wrong?: string
}

export function parseDraftReply(x: unknown): DraftReply | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const o = x as Record<string, unknown>
  const message = typeof o.message === "string" && o.message ? o.message : undefined
  const quest = typeof o.quest === "string" && o.quest ? o.quest : undefined
  if (Boolean(message) === Boolean(quest)) return undefined
  const who = typeof o.who === "string" ? o.who : ""
  const text = typeof o.text === "string" ? o.text : ""
  return { ...(message ? { message } : { quest: quest! }), who, text }
}

export const HIDDEN_NOTICE = "A key was hidden. Ichor does not keep keys or show them to agents."
const KEY = "ichor.outbox"
const RESEND_MS = 10_000

/** 12 hex digits of the time, then 12 random ones. Works without HTTPS. */
export function makeId(at = Date.now()): string {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  let rand = ""
  for (const b of bytes) rand += b.toString(16).padStart(2, "0")
  return at.toString(16).padStart(12, "0").slice(-12) + rand
}

export function parseStoredFile(x: unknown): StoredFile | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const o = x as Record<string, unknown>
  if (typeof o.id !== "string" || !o.id) return undefined
  if (typeof o.name !== "string") return undefined
  if (typeof o.type !== "string") return undefined
  if (typeof o.size !== "number" || !Number.isFinite(o.size) || o.size < 0) return undefined
  const kind = parseKind(o.kind)
  const odd = typeof o.odd === "string" && o.odd.trim() ? o.odd : undefined
  const macros = o.macros === true ? true : undefined
  const seconds = typeof o.seconds === "number" && Number.isFinite(o.seconds) && o.seconds > 0 ? o.seconds : undefined
  const rawPeaks = Array.isArray(o.peaks)
    ? o.peaks.slice(0, 64).filter((n): n is number => typeof n === "number" && Number.isFinite(n)).map(n => Math.max(0, Math.min(100, Math.round(n))))
    : undefined
  const peaks = rawPeaks?.length ? rawPeaks : undefined
  return {
    id: o.id,
    name: o.name,
    type: o.type,
    size: o.size,
    ...(kind ? { kind } : {}),
    ...(odd ? { odd } : {}),
    ...(macros ? { macros: true } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
    ...(peaks ? { peaks } : {}),
  }
}

function parse(raw: string | null): OutboxItem[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: OutboxItem[] = []
    for (const x of parsed) {
      if (!x || typeof x !== "object" || Array.isArray(x)) continue
      const o = x as Record<string, unknown>
      if (typeof o.id !== "string" || !/^[0-9a-f]{24}$/.test(o.id)) continue
      if (typeof o.person !== "string" || !o.person) continue
      if (typeof o.chat !== "string" || !o.chat) continue
      if (typeof o.text !== "string") continue
      if (typeof o.at !== "number" || !Number.isFinite(o.at)) continue
      if (!o.target || typeof o.target !== "object" || Array.isArray(o.target)) continue
      const t = o.target as Record<string, unknown>
      const project = typeof t.project === "string" && t.project ? t.project : undefined
      if (!project) continue
      if (o.media !== undefined && (!Array.isArray(o.media) || o.media.some(m => typeof m !== "string"))) continue
      const media = Array.isArray(o.media) && o.media.length ? o.media as string[] : undefined
      const files = Array.isArray(o.files)
        ? o.files.map(parseStoredFile).filter((f): f is StoredFile => f !== undefined)
        : undefined
      const re = parseDraftReply(o.re)
      const wrong = typeof o.wrong === "string" && o.wrong ? o.wrong : undefined
      out.push({
        id: o.id,
        person: o.person,
        chat: o.chat,
        target: { project },
        text: o.text,
        ...(media ? { media } : {}),
        ...(files?.length ? { files } : {}),
        ...(re ? { re } : {}),
        at: o.at,
        ...(wrong ? { wrong } : {}),
      })
    }
    return out
  } catch {
    return []
  }
}

function readStored(): OutboxItem[] {
  try { return parse(localStorage.getItem(KEY)) } catch { return [] }
}

function writeStored(list: OutboxItem[]): boolean {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list))
    else localStorage.removeItem(KEY)
    return true
  } catch {
    return false
  }
}

const byAge = (a: OutboxItem, b: OutboxItem) => a.at - b.at || a.id.localeCompare(b.id)

// Memory-only fallback when localStorage cannot take writes (full or private window).
let volatile: OutboxItem[] = []
let snapshot: OutboxItem[] = []
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const emit = () => { for (const f of listeners) f() }

function refresh(stored = readStored()) {
  const seen = new Set(stored.map(m => m.id))
  snapshot = [...stored, ...volatile.filter(m => !seen.has(m.id))].sort(byAge)
  emit()
}
refresh()

export const useOutbox = () => useSyncExternalStore(subscribe, () => snapshot)
export const hasVolatile = () => volatile.some(m => !m.wrong)

let sendRaw: (payload: object) => boolean = () => false
let notify: (text: string) => void = () => {}
let connected = false
let who = ""
let inFlight: { id: string; sentAt: number } | undefined
let timer: ReturnType<typeof setTimeout> | undefined
const retries = new Map<string, number>()
const retryAt = new Map<string, number>()

export function attach(send: (payload: object) => boolean, notice: (text: string) => void) {
  sendRaw = send
  notify = notice
}

function schedule(ms: number) {
  clearTimeout(timer)
  timer = setTimeout(() => { timer = undefined; drain() }, Math.max(20, ms))
}

function clearTimer() {
  clearTimeout(timer)
  timer = undefined
}

function drain() {
  if (!connected || !who) return
  const mine = snapshot.filter(m => m.person === who && !m.wrong)
  if (!mine.length) { inFlight = undefined; clearTimer(); return }

  const next = mine[0]!
  const now = Date.now()
  if (inFlight) {
    if (inFlight.id !== next.id) {
      inFlight = undefined
    } else {
      const left = RESEND_MS - (now - inFlight.sentAt)
      if (left > 0) return schedule(left)
    }
  }

  const wait = (retryAt.get(next.id) ?? 0) - now
  if (wait > 0) return schedule(wait)

  const ok = sendRaw({
    order: "say",
    id: next.id,
    ...(next.target.project ? { project: next.target.project } : {}),
    text: next.text,
    ...(next.media?.length ? { media: next.media } : {}),
    ...(next.re?.message ? { re: { message: next.re.message } } : next.re?.quest ? { re: { quest: next.re.quest } } : {}),
  })
  if (!ok) { inFlight = undefined; clearTimer(); return }
  inFlight = { id: next.id, sentAt: now }
  schedule(RESEND_MS)
}

export function onHello(person?: string) {
  who = person ?? ""
  connected = !!who
  inFlight = undefined
  retryAt.clear()
  retries.clear()
  clearTimer()
  refresh()
  drain()
}

export function onClose() {
  connected = false
  inFlight = undefined
  clearTimer()
}

export function onGot(id: string) {
  if (inFlight?.id === id) { inFlight = undefined; clearTimer() }
  retries.delete(id)
  retryAt.delete(id)
  volatile = volatile.filter(m => m.id !== id)
  const stored = readStored()
  const next = stored.filter(m => m.id !== id)
  if (next.length !== stored.length) writeStored(next)
  refresh(next)
  drain()
}

export function onRefused(id: string, why: string, again: boolean) {
  if (inFlight?.id === id) { inFlight = undefined; clearTimer() }
  if (again) {
    const n = (retries.get(id) ?? 0) + 1
    retries.set(id, n)
    const delay = Math.min(30_000, 2_000 * 2 ** (n - 1))
    retryAt.set(id, Date.now() + delay)
    drain()
    return
  }
  retries.delete(id)
  retryAt.delete(id)
  volatile = volatile.map(m => m.id === id ? { ...m, wrong: why } : m)
  const stored = readStored()
  let changed = false
  const next = stored.map(m => m.id === id ? (changed = true, { ...m, wrong: why }) : m)
  if (changed) writeStored(next)
  refresh(next)
  drain()
}

export function removeQueued(id: string) {
  if (inFlight?.id === id) { inFlight = undefined; clearTimer() }
  retries.delete(id)
  retryAt.delete(id)
  volatile = volatile.filter(m => m.id !== id)
  const stored = readStored()
  const next = stored.filter(m => m.id !== id)
  if (next.length !== stored.length) writeStored(next)
  refresh(next)
  drain()
}

export function enqueue(input: { person?: string; chat: string; target: (text: string) => Target; text: string; files: StoredFile[]; re?: DraftReply }): { ok: true } | { ok: false; note: string } {
  const person = input.person || who
  if (!person) return { ok: false, note: "Still signing in. Try again in a moment." }
  const clean = hide(input.text)
  const hid = clean !== input.text
  const at = Date.now()
  const rawTarget = input.target(clean)
  const target: Target = { ...(rawTarget.project ? { project: rawTarget.project } : {}) }
  const files = input.files.map(parseStoredFile).filter((f): f is StoredFile => f !== undefined)
  const media = files.length ? files.map(f => f.id) : undefined
  const parsedRe = parseDraftReply(input.re)
  const re = parsedRe ? { ...parsedRe, text: hide(parsedRe.text) } : undefined
  const item: OutboxItem = {
    id: makeId(at),
    person,
    chat: input.chat,
    target,
    text: clean,
    ...(media ? { media, files } : {}),
    ...(re ? { re } : {}),
    at,
  }
  const stored = readStored()
  const next = [...stored.filter(m => m.id !== item.id), item]
  if (writeStored(next)) {
    refresh(next)
  } else if (connected) {
    volatile = [...volatile, item]
    refresh(stored)
  } else {
    return { ok: false, note: "No connection, and this browser cannot store messages to send later. Your words stayed here." }
  }
  if (hid) notify(HIDDEN_NOTICE)
  drain()
  return { ok: true }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", e => {
    if (e.key !== null && e.key !== KEY) return
    refresh()
    drain()
  })
}
