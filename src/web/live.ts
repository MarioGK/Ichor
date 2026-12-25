/** The documents of the server, live. */
import { useSyncExternalStore } from "react"
import { hide } from "../secret.ts"
import type { Change, Docs, Kind, Message, Quest, User } from "../types.ts"
import { attach, hasVolatile, HIDDEN_NOTICE, onClose, onGot, onHello, onRefused } from "./outbox.ts"

type All = { [K in Kind]: Docs[K][] }
export type Store = { kind: string; ok: boolean; why?: string }
export type Here = { users: string[]; typing: string[] }
export type State = All & {
  /** "noroom" is a guest who is signed in but whom no room lets in. */
  state: "opening" | "open" | "closed" | "locked" | "noroom"
  /** A first `hello` came, so there is something to show even without a connection. */
  seen: boolean
  wrong: string
  note: string
  me?: User
  store?: Store
  speech: boolean
  here: Record<string, Here>
  invite?: { room: string; url: string }
  /** A new version is live and the page waits for a good moment to load it. */
  update: boolean
  /** Workspaces that have no older messages than the ones here. */
  first: Record<string, boolean>
  version: string
  /** Increments on each socket `hello`. */
  hellos: number
}
type Hello = { hello: string; me?: User; docs: Partial<All>; store?: Store; speech?: boolean }
type Incoming = Hello | Change | { got: string } | { wrong: string; id?: string; again?: boolean } | { here: Here & { room: string } } | { invite: { room: string; url: string } } | { older: Message[] } | { store: Store }

const kinds: Record<Kind, true> = { server: true, project: true, message: true, quest: true, task: true, leader: true, tavern: true, user: true, room: true, media: true, routine: true, settings: true }
const names = Object.keys(kinds) as Kind[]
const maps = Object.fromEntries(names.map(k => [k, new Map()])) as unknown as { [K in Kind]: Map<string, Docs[K]> }
const lists = () => Object.fromEntries(names.map(k => [k, [...maps[k].values()]])) as unknown as All

let now: State = { ...lists(), state: "opening", seen: false, wrong: "", note: "", speech: false, here: {}, update: false, first: {}, version: "", hellos: 0 }
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const snapshot = () => now
export const useLive = () => useSyncExternalStore(subscribe, snapshot)

// Many changes in one moment render once.
const dirty = new Set<Kind>()
let pending: Partial<State> = {}, due: ReturnType<typeof setTimeout> | undefined
function set(x: Partial<State>) { Object.assign(pending, x); due ??= setTimeout(flush, 16) }
function flush() {
  due = undefined
  const next = { ...now, ...pending }
  for (const k of dirty) (next as any)[k] = [...maps[k].values()]
  dirty.clear(); pending = {}; now = next
  for (const f of listeners) f()
}

const feasts = new Set<(q: Quest) => void>()
/** Calls `f` when a quest gets delivered while the page is open. */
export const onDelivered = (f: (q: Quest) => void) => (feasts.add(f), () => void feasts.delete(f))
function compare(old: Quest | undefined, q: Quest) {
  if (old && old.state !== "delivered" && q.state === "delivered") for (const f of feasts) f(q)
}

/** What else must not be cut off by loading a new version, such as a file on its way up. */
export const holds = new Set<() => boolean>()

/** Whether somebody is in the middle of writing, so that nothing may be taken from under their hands. */
const writing = () => {
  if ([...holds].some(f => f())) return true
  const e = document.activeElement
  return (e instanceof HTMLTextAreaElement || (e instanceof HTMLInputElement && !["checkbox", "radio", "range", "button", "submit"].includes(e.type))) && !!e.value.trim()
}
let waiting: ReturnType<typeof setInterval> | undefined
function update() {
  if (!writing()) return location.reload()
  set({ update: true })
  waiting ??= setInterval(() => { if (!writing()) location.reload() }, 2000)
}

let ws: WebSocket | undefined, version = "", tries = 0, again: ReturnType<typeof setTimeout> | undefined
// Which workspaces, or rooms of a guest, were asked for older messages, in the order of the answers.
let asked: string[] = []
let clear: ReturnType<typeof setTimeout> | undefined
let clearNote: ReturnType<typeof setTimeout> | undefined
function wrong(text: string) {
  set({ wrong: text })
  clearTimeout(clear)
  if (text) clear = setTimeout(() => set({ wrong: "" }), 9000)
}
export function notice(text: string) {
  set({ note: text })
  clearTimeout(clearNote)
  if (text) clearNote = setTimeout(() => set({ note: "" }), 8000)
}

holds.add(hasVolatile)
attach(payload => {
  if (ws?.readyState !== 1) return false
  try { ws.send(JSON.stringify(payload)); return true } catch { return false }
}, notice)

function take(m: Incoming) {
  if ("hello" in m) {
    // A new version is live: take it.
    if (version && version !== m.hello) {
      update()
      if (!writing()) return
    } else version = m.hello
    set({ version })
    for (const k of names) {
      const old = maps[k]
      const next = new Map(((m.docs[k] ?? []) as { id: string }[]).map(d => [d.id, d]))
      if (k === "quest" && now.seen) for (const q of next.values()) compare(old.get(q.id) as Quest | undefined, q as Quest)
      ;(maps as any)[k] = next
      dirty.add(k)
    }
    set({ state: "open", seen: true, me: m.me, store: m.store, speech: !!m.speech, first: {}, here: {}, hellos: (pending.hellos ?? now.hellos) + 1 })
    onHello(m.me?.id)
  } else if ("got" in m) onGot(m.got)
  else if ("wrong" in m) {
    if (m.id) onRefused(m.id, m.wrong, !!m.again)
    else wrong(m.wrong)
  }
  else if ("here" in m) set({ here: { ...(pending.here ?? now.here), [m.here.room]: { users: m.here.users, typing: m.here.typing } } })
  else if ("invite" in m) set({ invite: m.invite })
  else if ("store" in m) set({ store: m.store })
  else if ("older" in m) {
    for (const x of m.older) maps.message.set(x.id, x)
    dirty.add("message")
    const project = asked.shift()
    if (project && !m.older.length) set({ first: { ...(pending.first ?? now.first), [project]: true } })
  } else if (kinds[m.kind]) {
    const map = maps[m.kind] as Map<string, { id: string }>
    if ("gone" in m) map.delete(m.gone)
    else {
      if (m.kind === "quest") compare(map.get(m.doc.id) as Quest | undefined, m.doc)
      map.set(m.doc.id, m.doc)
    }
    dirty.add(m.kind)
    set({})
  }
}

function open() {
  clearTimeout(again); again = undefined
  const socket = ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`)
  asked = []
  socket.onopen = () => { tries = 0 }
  socket.onmessage = e => { try { take(JSON.parse(e.data)) } catch (x) { console.error("Ichor sent something the page cannot read", x) } }
  socket.onclose = () => {
    if (ws !== socket) return
    onClose()
    set({ state: "closed" })
    // A socket does not say why it was refused; a plain request does.
    void fetch("/live").then(r => {
      if (ws === socket && (r.status === 401 || r.status === 403)) set({ state: r.status === 401 ? "locked" : "noroom" })
    }).catch(() => {})
    again = setTimeout(open, Math.min(15_000, 400 * 2 ** tries++) * (0.8 + Math.random() * 0.4))
  }
}
// Somebody who comes back to the page does not wait for the next try.
const nudge = () => { if (again && !document.hidden) { tries = 0; open() } }
addEventListener("online", nudge)
document.addEventListener("visibilitychange", nudge)
open()

const HIDDEN_ORDERS = new Set(["quest", "tavern", "memory.add"])

/** Sends an order. False when there is no connection, so that the caller keeps what was written. */
export function order(name: string, x: object = {}) {
  const quiet = name === "typing" || name === "push.look"
  if (ws?.readyState !== 1) { if (!quiet) wrong("Ichor is not connected right now. Nothing was sent."); return false }
  if (!quiet) wrong("")
  let body = x as Record<string, unknown>
  if (HIDDEN_ORDERS.has(name) && typeof body.text === "string") {
    const clean = hide(body.text)
    if (clean !== body.text) {
      body = { ...body, text: clean }
      notice(HIDDEN_NOTICE)
    }
  } else if (name === "project" && typeof body.routing === "string") {
    const clean = hide(body.routing)
    if (clean !== body.routing) {
      body = { ...body, routing: clean }
      notice(HIDDEN_NOTICE)
    }
  }
  if (name === "older") asked.push((body as { project?: string }).project ?? (body as { room: string }).room)
  ws.send(JSON.stringify({ order: name, ...body }))
  return true
}
export const forgetInvite = () => set({ invite: undefined })
