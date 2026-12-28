/** Sent messages wait here until the server confirms them with "got". */
import { useSyncExternalStore } from "react"
import type { Kind } from "../kinds.ts"
import { cut, MAX_CITE_CHARS, MAX_CITE_NOTE, MAX_CITES, MAX_CITES_TOTAL } from "../cite.ts"
import { hide } from "../secret.ts"
import type { CiteChange } from "../types.ts"
import { currentRttMs } from "./rtt.ts"

export type Target = { project?: string; questChat?: string }

/** Stable draft/outbox/composer identity per person, workspace and quest. */
export function questChatKey(person: string, projectId: string, questId: string): string {
  return `quest-chat:${person}:${projectId}:${questId}`
}

export function matchesChat(person: string, chat: string, target: Target) {
  if (!target.project) return false
  return chat === (target.questChat ? questChatKey(person, target.project, target.questChat) : target.project)
}

function normalizeTarget(raw: Record<string, unknown>): Target | undefined {
  const project = typeof raw.project === "string" && raw.project ? raw.project : undefined
  if (!project) return undefined
  const questChat = typeof raw.questChat === "string" && raw.questChat ? raw.questChat : undefined
  return { project, ...(questChat ? { questChat } : {}) }
}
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
  question?: string
  message?: string
  quest?: string
  who: string
  text: string
}
function wireReply(re: DraftReply | undefined) {
  if (re?.message) return { re: { message: re.message, ...(re.question?.startsWith("rich/") && { version: re.question }) } }
  return re?.quest ? { re: { quest: re.quest } } : {}
}
export type DraftCiteChange = Omit<CiteChange, "commit">
export type DraftCite = {
  key: string
  message?: string
  sourceAt?: number
  quest?: string
  project?: string
  part?: string
  task?: string
  agent?: string
  turn?: number
  change?: DraftCiteChange
  where: string
  text: string
  of?: number
  note?: string
}
export type WireCite = {
  message?: string
  quest?: string
  part?: string
  task?: string
  agent?: string
  turn?: number
  change?: DraftCiteChange
  text: string
  of?: number
  note?: string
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
  cites?: DraftCite[]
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
  return { ...(message ? { message } : { quest: quest! }), who, text, ...(typeof o.question === "string" && { question: o.question }) }
}

export function parseDraftCiteChange(x: unknown): DraftCiteChange | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const o = x as Record<string, unknown>
  const view = typeof o.view === "string" && o.view ? o.view : undefined
  const path = typeof o.path === "string" && o.path ? o.path : undefined
  const line = typeof o.line === "number" && Number.isInteger(o.line) && o.line >= 1 ? o.line : undefined
  const to = typeof o.to === "number" && Number.isInteger(o.to) && o.to >= 1 ? o.to : undefined
  const side = o.side === "old" || o.side === "new" ? o.side : undefined
  if (!view || !path || line === undefined || !side) return undefined
  return { view, path, line, ...(to !== undefined && to >= line ? { to } : {}), side }
}

/** Parses one DraftCite keeping only known fields. Drops unknown or malformed fields. */
export function parseDraftCite(x: unknown, makeKey: () => string = makeId): DraftCite | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const o = x as Record<string, unknown>
  const message = typeof o.message === "string" && o.message ? o.message : undefined
  const quest = typeof o.quest === "string" && o.quest ? o.quest : undefined
  const project = typeof o.project === "string" && o.project ? o.project : undefined
  const part = typeof o.part === "string" && o.part ? o.part : undefined
  const task = typeof o.task === "string" && o.task ? o.task : undefined
  const agent = typeof o.agent === "string" && o.agent ? o.agent : undefined
  const turn = typeof o.turn === "number" && Number.isInteger(o.turn) && o.turn >= 0 ? o.turn : undefined
  const sourceAt = message && typeof o.sourceAt === "number" && Number.isInteger(o.sourceAt)
    && Math.abs(o.sourceAt) <= 8_640_000_000_000_000 ? o.sourceAt : undefined
  const change = parseDraftCiteChange(o.change)
  if (!message && !quest && turn === undefined) return undefined
  if (typeof o.text !== "string") return undefined
  const rawText = o.text.replace(/\r\n?/g, "\n").trim()
  if (!rawText) return undefined
  const rawOf = typeof o.of === "number" && Number.isInteger(o.of) && o.of > rawText.length && o.of <= 1_000_000 ? o.of : undefined
  const cutRes = cut(rawText, MAX_CITE_CHARS, rawOf)
  const where = typeof o.where === "string" ? o.where.slice(0, 200) : ""
  const note = typeof o.note === "string" ? o.note.replace(/\r\n?/g, "\n").slice(0, MAX_CITE_NOTE) : undefined
  const key = typeof o.key === "string" && o.key ? o.key : makeKey()
  return {
    key,
    ...(message ? { message } : {}),
    ...(sourceAt !== undefined ? { sourceAt } : {}),
    ...(quest ? { quest } : {}),
    ...(project ? { project } : {}),
    ...(part ? { part } : {}),
    ...(task ? { task } : {}),
    ...(agent ? { agent } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(change ? { change } : {}),
    where,
    text: cutRes.text,
    ...(cutRes.of !== undefined ? { of: cutRes.of } : {}),
    ...(note !== undefined && note !== "" ? { note } : {}),
  }
}

export function parseDraftCites(x: unknown, makeKey: () => string = makeId): DraftCite[] {
  if (!Array.isArray(x)) return []
  const out: DraftCite[] = []
  for (const item of x) {
    if (out.length >= MAX_CITES) break
    const parsed = parseDraftCite(item, makeKey)
    if (parsed) out.push(parsed)
  }
  return out
}

/** Strips client-only display metadata before sending cites over the WebSocket: pointer, passage and comment only. */
export function toWireCite(c: DraftCite): WireCite {
  const note = c.note?.trim()
  return {
    ...(c.message ? { message: c.message } : {}),
    ...(c.quest ? { quest: c.quest } : {}),
    ...(c.part ? { part: c.part } : {}),
    ...(c.task ? { task: c.task } : {}),
    ...(c.agent ? { agent: c.agent } : {}),
    ...(c.turn !== undefined ? { turn: c.turn } : {}),
    ...(c.change ? { change: c.change } : {}),
    text: c.text,
    ...(c.of !== undefined && c.of > c.text.length ? { of: c.of } : {}),
    ...(note ? { note } : {}),
  }
}

/** Water-fills total passage characters across DraftCites so total stays within `MAX_CITES_TOTAL`. */
function fitDraftCites(cites: readonly DraftCite[]): DraftCite[] {
  if (!cites.length) return []
  const capped = cites.slice(0, MAX_CITES).map(c => {
    const res = cut(c.text, MAX_CITE_CHARS, c.of)
    return { ...c, text: res.text, ...(res.of !== undefined ? { of: res.of } : { of: undefined }) }
  })
  const sum = capped.reduce((acc, c) => acc + c.text.length, 0)
  if (sum <= MAX_CITES_TOTAL) {
    return capped.map(c => {
      const next = { ...c }
      if (next.of === undefined) delete next.of
      return next
    })
  }
  const alloc = new Array<number>(capped.length).fill(0)
  const order = capped.map((_, i) => i).sort((a, b) => capped[a]!.text.length - capped[b]!.text.length)
  let rem = MAX_CITES_TOTAL
  for (let idx = 0; idx < order.length; idx++) {
    const i = order[idx]!
    const share = Math.floor(rem / (order.length - idx))
    const take = Math.min(capped[i]!.text.length, share)
    alloc[i] = take
    rem -= take
  }
  return capped.map((c, i) => {
    const limit = alloc[i]!
    const res = c.text.length <= limit ? { text: c.text, of: c.of } : cut(c.text, Math.max(0, limit), c.of ?? c.text.length)
    const next: DraftCite = { ...c, text: res.text }
    if (res.of !== undefined) next.of = res.of
    else delete next.of
    return next
  })
}

const MAX_SOCKET_BYTES = 256 * 1024

export const HIDDEN_NOTICE = "A key was hidden. Ichor does not keep keys or show them to agents."
const KEY = "ichor.outbox"
const resendMs = () => Math.max(10_000, Math.min(30_000, Math.round(currentRttMs() * 6)))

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
      const target = normalizeTarget(o.target as Record<string, unknown>)
      if (!target) continue
      if (o.media !== undefined && (!Array.isArray(o.media) || o.media.some(m => typeof m !== "string"))) continue
      const media = Array.isArray(o.media) && o.media.length ? o.media as string[] : undefined
      const files = Array.isArray(o.files)
        ? o.files.map(parseStoredFile).filter((f): f is StoredFile => f !== undefined)
        : undefined
      const re = parseDraftReply(o.re)
      const cites = parseDraftCites(o.cites)
      const wrong = !matchesChat(o.person, o.chat, target) || (o.re != null && !re)
        ? "Could not verify the original reply target."
        : typeof o.wrong === "string" && o.wrong ? o.wrong : undefined
      out.push({
        id: o.id,
        person: o.person,
        chat: o.chat,
        target,
        text: o.text,
        ...(media ? { media } : {}),
        ...(files?.length ? { files } : {}),
        ...(re ? { re } : {}),
        ...(cites.length ? { cites } : {}),
        at: o.at,
        ...(wrong ? { wrong } : {}),
      })
    }
    return out
  } catch {
    return []
  }
}

// A stored wish can outlive a failed write of its rejection or removal.
// Apply those changes before replay and retry saving when space returns.
const pending = new Map<string, { person: string; wrong?: string }>()
function readStored(): OutboxItem[] {
  try {
    const stored = parse(localStorage.getItem(KEY))
    if (!pending.size) return stored
    const next = stored.flatMap(m => {
      const edit = pending.get(m.id)
      if (edit?.person !== m.person) return [m]
      return edit.wrong ? [{ ...m, wrong: edit.wrong }] : []
    })
    writeStored(next)
    return next
  } catch { return [] }
}

function writeStored(list: OutboxItem[]): boolean {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list))
    else localStorage.removeItem(KEY)
    pending.clear()
    return true
  } catch {
    return false
  }
}

// Memory-only fallback when localStorage cannot take writes (full or private window).
let volatile: OutboxItem[] = []
let snapshot: OutboxItem[] = []
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const emit = () => { for (const f of listeners) f() }

function refresh(stored = readStored()) {
  // Storage is append-ordered even when the device clock moves backwards.
  // Keep memory-only submissions in their previous positions as storage recovers.
  if (volatile.length && stored.length) {
    const seen = new Set(stored.map(m => m.id))
    const prior = new Map(snapshot.map((m, i) => [m.id, i]))
    const rank = (m: OutboxItem) => prior.get(m.id) ?? snapshot.length
    snapshot = [...stored, ...volatile.filter(m => !seen.has(m.id))].sort((a, b) => rank(a) - rank(b))
  } else snapshot = [...stored, ...volatile]
  emit()
}
refresh()

export const queuedReply = (person: string | undefined, project: string, message: string) =>
  snapshot.find(item => item.person === person && item.target.project === project && item.re?.message === message && !item.wrong)
export function watchOutbox(listener: (items: readonly OutboxItem[]) => void) {
  const read = () => listener(snapshot)
  read()
  return subscribe(read)
}
export const useOutbox = () => useSyncExternalStore(subscribe, () => snapshot, () => snapshot)
export const hasVolatile = () => volatile.length > 0 || pending.size > 0

let checkReply: ((item: OutboxItem) => "open" | "sent" | "stale") | undefined
let sendRaw: (payload: object) => boolean = () => false
let notify: (text: string) => void = () => {}
let connected = false
let who = ""
let inFlight: { id: string; sentAt: number } | undefined
let timer: ReturnType<typeof setTimeout> | undefined
const retries = new Map<string, number>()
const retryAt = new Map<string, number>()

const sendingId = () => inFlight?.id
export const useSendingId = () => useSyncExternalStore(subscribe, sendingId, sendingId)

function setFlight(next: typeof inFlight) {
  const changed = inFlight?.id !== next?.id
  inFlight = next
  if (changed) emit()
}

export function attach(send: (payload: object) => boolean, notice: (text: string) => void, check?: typeof checkReply) {
  checkReply = check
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

function drain(): void {
  if (!connected || !who) return
  const mine = snapshot.filter(m => m.person === who && !m.wrong)
  if (!mine.length) { setFlight(undefined); clearTimer(); return }

  const now = performance.now()
  const waitMs = resendMs()
  if (inFlight) {
    if (!mine.some(m => m.id === inFlight!.id)) {
      setFlight(undefined)
    } else {
      const left = waitMs - (now - inFlight.sentAt)
      if (left > 0) return schedule(left)
    }
  }

  // Per-chat FIFO: only the first unsent item in each chat may go next, so a backed-off chat
  // never blocks unrelated chats behind it.
  const seenChats = new Set<string>()
  const heads: OutboxItem[] = []
  for (const m of mine) {
    if (seenChats.has(m.chat)) continue
    seenChats.add(m.chat)
    heads.push(m)
  }

  let next: OutboxItem | undefined
  let earliestWait = Infinity
  for (const candidate of heads) {
    const wait = (retryAt.get(candidate.id) ?? 0) - now
    if (wait <= 0) { next = candidate; break }
    if (wait < earliestWait) earliestWait = wait
  }
  if (!next) return schedule(earliestWait)

  if (next.re?.question && checkReply) {
    const state = checkReply(next)
    if (state !== "open") {
      // The acknowledgement can be lost even when the accepted reply is already in the feed.
      if (state === "sent") onGot(next.id)
      else onRefused(next.id, "This question changed or closed. Your reply was not sent.", false)
      return
    }
  }
  const wireCites = next.cites?.length ? fitDraftCites(next.cites).map(toWireCite) : undefined
  const payload = {
    order: "say",
    id: next.id,
    ...(next.target.project ? { project: next.target.project } : {}),
    ...(next.target.questChat ? { questChat: next.target.questChat } : {}),
    text: next.text,
    ...(next.media?.length ? { media: next.media } : {}),
    ...wireReply(next.re),
    ...(wireCites?.length ? { cites: wireCites } : {}),
  }
  const ok = sendRaw(payload)
  if (!ok) { setFlight(undefined); clearTimer(); return }
  setFlight({ id: next.id, sentAt: now })
  schedule(waitMs)
}

export function onHello(person?: string) {
  who = person ?? ""
  connected = !!who
  setFlight(undefined)
  retryAt.clear()
  retries.clear()
  clearTimer()
  refresh()
  drain()
}

export function onClose() {
  connected = false
  setFlight(undefined)
  clearTimer()
}

export function onGot(id: string) {
  removeQueued(id)
}

export function onRefused(id: string, why: string, again: boolean) {
  if (!snapshot.some(m => m.id === id && m.person === who)) return
  if (inFlight?.id === id) { setFlight(undefined); clearTimer() }
  if (again) {
    const n = (retries.get(id) ?? 0) + 1
    retries.set(id, n)
    const jitter = 0.8 + Math.random() * 0.4
    const delay = Math.round(Math.min(30_000, 2_000 * 2 ** (n - 1)) * jitter)
    retryAt.set(id, performance.now() + delay)
    drain()
    return
  }
  retries.delete(id)
  retryAt.delete(id)
  volatile = volatile.map(m => m.id === id && m.person === who ? { ...m, wrong: why } : m)
  const stored = readStored()
  let changed = false
  const next = stored.map(m => m.id === id && m.person === who ? (changed = true, { ...m, wrong: why }) : m)
  if (changed && !writeStored(next)) pending.set(id, { person: who, wrong: why })
  refresh(next)
  drain()
}

export function removeQueued(id: string) {
  if (!snapshot.some(m => m.id === id && m.person === who)) return
  if (inFlight?.id === id) { setFlight(undefined); clearTimer() }
  retries.delete(id)
  retryAt.delete(id)
  volatile = volatile.filter(m => m.id !== id || m.person !== who)
  const stored = readStored()
  const next = stored.filter(m => m.id !== id || m.person !== who)
  if (next.length !== stored.length && !writeStored(next)) pending.set(id, { person: who })
  refresh(next)
  drain()
}

// Only the exact draft rendered by the composer can enter the outgoing queue.
export const visibleCites = new WeakSet<DraftCite[]>()

export function enqueue(input: { person?: string; chat: string; target: (text: string) => Target; text: string; files: StoredFile[]; re?: DraftReply; cites?: DraftCite[] }): { ok: true } | { ok: false; note: string } {
  if (input.cites?.length && !visibleCites.has(input.cites)) {
    return { ok: false, note: "Wait for your citations to appear, then review them and send again." }
  }
  const person = input.person || who
  if (!person) return { ok: false, note: "Still signing in. Try again in a moment." }
  const clean = hide(input.text)
  let hid = clean !== input.text
  const at = Date.now()
  const rawTarget = input.target(clean)
  const target: Target = {
    ...(rawTarget.project ? { project: rawTarget.project } : {}),
    ...(rawTarget.questChat ? { questChat: rawTarget.questChat } : {}),
  }
  const files = input.files.map(parseStoredFile).filter((f): f is StoredFile => f !== undefined)
  const media = files.length ? files.map(f => f.id) : undefined
  const parsedRe = parseDraftReply(input.re)
  if (!matchesChat(person, input.chat, target) || (input.re && !parsedRe)) {
    return { ok: false, note: "Check the original workspace and reply target before sending." }
  }
  const re = parsedRe ? { ...parsedRe, text: parsedRe.question ? "Question" : hide(parsedRe.text) } : undefined
  const cleanedCites: DraftCite[] = []
  for (const raw of input.cites ?? []) {
    const parsed = parseDraftCite(raw)
    if (!parsed) continue
    const cleanText = hide(parsed.text)
    const cleanNote = parsed.note !== undefined ? hide(parsed.note) : undefined
    if (cleanText !== parsed.text || cleanNote !== parsed.note) hid = true
    const cleanRes = cut(cleanText, MAX_CITE_CHARS, parsed.of)
    const trimmedNote = cleanNote?.trim()
    cleanedCites.push({
      ...parsed,
      text: cleanRes.text,
      ...(cleanRes.of !== undefined ? { of: cleanRes.of } : { of: undefined }),
      ...(trimmedNote ? { note: trimmedNote } : { note: undefined }),
    })
  }
  const cites = cleanedCites.length
    ? fitDraftCites(cleanedCites).map(c => {
        const next = { ...c }
        if (next.of === undefined) delete next.of
        if (next.note === undefined) delete next.note
        return next
      })
    : undefined
  const id = makeId(at)
  if (cites?.length) {
    const wire = JSON.stringify({
      order: "say",
      id,
      ...(target.project ? { project: target.project } : {}),
      ...(target.questChat ? { questChat: target.questChat } : {}),
      text: clean,
      ...(media ? { media } : {}),
      ...wireReply(re),
      cites: cites.map(toWireCite),
    })
    if (new TextEncoder().encode(wire).byteLength > MAX_SOCKET_BYTES) {
      return { ok: false, note: "This message is too large to send. Shorten it or remove a citation." }
    }
  }
  const item: OutboxItem = {
    id,
    person,
    chat: input.chat,
    target,
    text: clean,
    ...(media ? { media, files } : {}),
    ...(re ? { re } : {}),
    ...(cites?.length ? { cites } : {}),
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
