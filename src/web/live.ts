/** The documents of the server, live. */
import { useCallback, useSyncExternalStore } from "react"
import type { CommitEntry, HomeFile, HomeStatus, ReadResult, SaveResult } from "../home.ts"
import type { Hit } from "../search.ts"
import { hide } from "../secret.ts"
import type { Change, Docs, Kind, Leader, Message, Project, Quest, Task, User } from "../types.ts"
import type { MomentDetail } from "./effects/types.ts"
import { attach, hasVolatile, HIDDEN_NOTICE, onClose, onGot, onHello as onOutboxHello, onRefused } from "./outbox.ts"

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
  home?: HomeStatus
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
export type LiveHello = {
  reconnect: boolean
  feast: number | undefined
  delivered: Quest[]
  newlyDelivered: Quest[]
}

export type Found = { ask: number; hits: Hit[] }
export type FolderReply = {
  ask?: number
  homeFiles?: HomeFile[]
  homeFile?: ReadResult | null
  homePath?: string
  homeVersion?: string
  homeSaved?: SaveResult
  homeHistory?: CommitEntry[]
  homeTakeBack?: { ok: true; commit: string } | { ok: false; error: string }
  home?: HomeStatus
}
type Hello = { hello: string; me?: User; docs: Partial<All>; store?: Store; home?: HomeStatus; speech?: boolean }
type Incoming = Hello | Change | FolderReply | { got: string } | { wrong: string; id?: string; again?: boolean } | { here: Here & { room: string } } | { invite: { room: string; url: string } } | { older: Message[] } | { found: Found } | { store: Store }

const kinds: Record<Kind, true> = { server: true, project: true, message: true, quest: true, task: true, leader: true, tavern: true, user: true, room: true, media: true, routine: true, habit: true, settings: true }
const names = Object.keys(kinds) as Kind[]
const maps = Object.fromEntries(names.map(k => [k, new Map()])) as unknown as { [K in Kind]: Map<string, Docs[K]> }
const lists = () => Object.fromEntries(names.map(k => [k, [...maps[k].values()]])) as unknown as All

const EMPTY_TASKS: Task[] = []
let tasksByQuest = new Map<string, Task[]>()
let allTasks: Task[] = []
let leaderById = new Map<string, Leader>()
let projectById = new Map<string, Project>()
const dirtyTaskQuests = new Set<string>()
let rebuildAllTaskQuests = false
let leaderMapDirty = false
let projectMapDirty = false

let now: State = { ...lists(), state: "opening", seen: false, wrong: "", note: "", speech: false, here: {}, update: false, first: {}, version: "", hellos: 0 }
const listeners = new Set<() => void>()
const questTaskListeners = new Map<string, Set<() => void>>()
const allTaskListeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const subscribeAllTasks = (f: () => void) => (allTaskListeners.add(f), () => void allTaskListeners.delete(f))
const subscribeQuestTasks = (questId: string) => (f: () => void) => {
  let set = questTaskListeners.get(questId)
  if (!set) questTaskListeners.set(questId, set = new Set())
  set.add(f)
  return () => {
    set!.delete(f)
    if (!set!.size) questTaskListeners.delete(questId)
  }
}
const snapshot = () => now
export const useLive = () => useSyncExternalStore(subscribe, snapshot, snapshot)
export const useAllTasks = () => useSyncExternalStore(subscribeAllTasks, () => allTasks, () => allTasks)
export function useTasks(questId: string) {
  const sub = useCallback((f: () => void) => subscribeQuestTasks(questId)(f), [questId])
  const get = () => tasksByQuest.get(questId) ?? EMPTY_TASKS
  return useSyncExternalStore(sub, get, get)
}
export const useLeader = (id?: string) => useSyncExternalStore(subscribe, () => (id ? leaderById.get(id) : undefined), () => (id ? leaderById.get(id) : undefined))
export const useProjectArchived = (id?: string) => useSyncExternalStore(subscribe, () => !!(id && projectById.get(id)?.archived), () => !!(id && projectById.get(id)?.archived))
export const useProjectLogoId = (id?: string) => useSyncExternalStore(subscribe, () => (id ? projectById.get(id)?.logo?.show?.id : undefined), () => (id ? projectById.get(id)?.logo?.show?.id : undefined))
export const useRole = () => useSyncExternalStore(subscribe, () => now.me?.role, () => now.me?.role)

// Many changes in one moment render once.
const dirty = new Set<Kind>()
let pending: Partial<State> = {}, due: ReturnType<typeof setTimeout> | undefined
function set(x: Partial<State>) { Object.assign(pending, x); due ??= setTimeout(flush, 4) }
function flush() {
  due = undefined
  const hasPending = Object.keys(pending).length > 0
  const taskOnly = !hasPending && dirty.size === 1 && dirty.has("task") && !rebuildAllTaskQuests
  let notifiedQuests: string[] | undefined
  let tasksChanged = false

  if (rebuildAllTaskQuests) {
    rebuildAllTaskQuests = false
    dirtyTaskQuests.clear()
    const grouped = new Map<string, Task[]>()
    for (const t of maps.task.values()) {
      let arr = grouped.get(t.quest)
      if (!arr) grouped.set(t.quest, arr = [])
      arr.push(t)
    }
    for (const arr of grouped.values()) arr.sort((a, b) => a.n - b.n)
    tasksByQuest = grouped
    allTasks = [...maps.task.values()]
    tasksChanged = true
  } else if (dirtyTaskQuests.size) {
    const grouped = new Map(tasksByQuest)
    notifiedQuests = [...dirtyTaskQuests]
    for (const qid of notifiedQuests) {
      const arr: Task[] = []
      for (const t of maps.task.values()) if (t.quest === qid) arr.push(t)
      if (arr.length) {
        arr.sort((a, b) => a.n - b.n)
        grouped.set(qid, arr)
      } else {
        grouped.delete(qid)
      }
    }
    dirtyTaskQuests.clear()
    tasksByQuest = grouped
    allTasks = [...maps.task.values()]
    tasksChanged = true
  }

  if (taskOnly) {
    dirty.clear()
    now.task = allTasks
    if (notifiedQuests) {
      for (const qid of notifiedQuests) {
        const ls = questTaskListeners.get(qid)
        if (ls) for (const f of ls) f()
      }
    }
    for (const f of allTaskListeners) f()
    return
  }

  const next = { ...now, ...pending }
  for (const k of dirty) (next as any)[k] = k === "task" ? allTasks : [...maps[k].values()]
  if (leaderMapDirty) {
    leaderMapDirty = false
    leaderById = new Map(maps.leader)
  }
  if (projectMapDirty) {
    projectMapDirty = false
    projectById = new Map(maps.project)
  }
  dirty.clear(); pending = {}; now = next
  for (const f of listeners) f()
  if (tasksChanged) {
    if (notifiedQuests) {
      for (const qid of notifiedQuests) {
        const ls = questTaskListeners.get(qid)
        if (ls) for (const f of ls) f()
      }
    } else {
      for (const ls of questTaskListeners.values()) for (const f of ls) f()
    }
    for (const f of allTaskListeners) f()
  }
}

// --- Moment and unseen-delivery hooks ---

let greeted = false
let liveMe: User | undefined
const momentListeners = new Set<(m: MomentDetail) => void>()
const helloListeners = new Set<(h: LiveHello) => void>()
const feastListeners = new Set<(feast: number) => void>()
const foundListeners = new Set<(f: Found) => void>()
const folderListeners = new Set<(r: FolderReply) => void>()

export const onMoment = (f: (m: MomentDetail) => void) => {
  momentListeners.add(f)
  return () => { momentListeners.delete(f) }
}
export const onHello = (f: (h: LiveHello) => void) => {
  helloListeners.add(f)
  return () => { helloListeners.delete(f) }
}
export const onFeastUpdate = (f: (feast: number) => void) => {
  feastListeners.add(f)
  return () => { feastListeners.delete(f) }
}
export const onFound = (f: (found: Found) => void) => {
  foundListeners.add(f)
  return () => { foundListeners.delete(f) }
}
export const onFolder = (f: (reply: FolderReply) => void) => {
  folderListeners.add(f)
  return () => { folderListeners.delete(f) }
}

/** Reads the current user's feast watermark from the live user document first, then hello.me. */
export function currentFeast(): number | undefined {
  if (!liveMe) return undefined
  const docFeast = maps.user.get(liveMe.id)?.feast
  return docFeast !== undefined ? docFeast : liveMe.feast
}

function emitMoment(m: MomentDetail) {
  for (const f of momentListeners) f(m)
}

function compareQuest(old: Quest | undefined, q: Quest) {
  const leaderName = q.hero ? maps.leader.get(q.hero)?.name : undefined
  if (!old) {
    emitMoment({ name: "posted", questId: q.id, questN: q.n, questTitle: q.title })
    if (q.state === "planning") {
      emitMoment({ name: "taken", questId: q.id, questN: q.n, questTitle: q.title, leaderId: q.hero, leaderName })
    } else if (q.state === "delivered") {
      emitMoment({ name: "delivered", questId: q.id, questN: q.n, questTitle: q.title, ended: q.ended, delivery: true })
    }
    return
  }
  if (old.state === "posted" && q.state === "planning") {
    emitMoment({ name: "taken", questId: q.id, questN: q.n, questTitle: q.title, leaderId: q.hero, leaderName })
  }
  if (old.state !== "judging" && q.state === "judging") {
    emitMoment({ name: "judge", questId: q.id, questN: q.n, questTitle: q.title })
  }
  if (old.state === "judging" && q.state === "working") {
    emitMoment({ name: "back", questId: q.id, questN: q.n, questTitle: q.title })
  }
  if (old.state !== "asking" && q.state === "asking") {
    emitMoment({ name: "asks", questId: q.id, questN: q.n, questTitle: q.title, why: q.why })
  }
  if (old.state === "judging" && (q.state === "push?" || q.state === "pushing")) {
    emitMoment({ name: "passed", questId: q.id, questN: q.n, questTitle: q.title })
  }
  if (old.state !== "delivered" && q.state === "delivered") {
    emitMoment({ name: "delivered", questId: q.id, questN: q.n, questTitle: q.title, ended: q.ended, delivery: true })
  }
  if (old.state !== "stuck" && q.state === "stuck") {
    emitMoment({ name: "stuck", questId: q.id, questN: q.n, questTitle: q.title, why: q.why })
  }
}

function compareTask(old: Task | undefined, t: Task) {
  if (old?.state !== "done" && t.state === "done") {
    const q = maps.quest.get(t.quest)
    emitMoment({ name: "task", questId: t.quest, questN: q?.n, taskN: t.n, taskTitle: t.title })
  }
}

function compareLeader(old: Leader | undefined, l: Leader) {
  if (old && l.level > old.level) {
    const questId = l.quest ?? old.quest ?? l.done?.at(-1)
    emitMoment({ name: "level", leaderId: l.id, leaderName: l.name, level: l.level, questId })
  }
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
// Which workspaces, or rooms, were asked for older messages, in the order of the answers.
let asked: { key: string; to: boolean }[] = []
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
export function clearWrong() { clearTimeout(clear); set({ wrong: "" }) }
export function clearNotice() { clearTimeout(clearNote); set({ note: "" }) }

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

    const reconnect = greeted
    const oldQuests = maps.quest
    greeted = true

    for (const k of names) {
      const next = new Map(((m.docs[k] ?? []) as { id: string }[]).map(d => [d.id, d]))
      ;(maps as any)[k] = next
      dirty.add(k)
    }
    rebuildAllTaskQuests = true
    leaderMapDirty = true
    projectMapDirty = true

    if (m.me) {
      const doc = maps.user.get(m.me.id)
      liveMe = doc ? { ...m.me, feast: doc.feast ?? m.me.feast } : m.me
    } else {
      liveMe = undefined
    }

    set({ state: "open", seen: true, me: liveMe, store: m.store, home: m.home, speech: !!m.speech, first: {}, here: {}, hellos: (pending.hellos ?? now.hellos) + 1 })
    onOutboxHello(liveMe?.id)

    const delivered = [...maps.quest.values()].filter(q => q.state === "delivered")
    const newlyDelivered = reconnect
      ? delivered.filter(q => {
          const prev = oldQuests.get(q.id)
          return prev !== undefined && prev.state !== "delivered"
        })
      : []
    const helloInfo: LiveHello = { reconnect, feast: currentFeast(), delivered, newlyDelivered }
    for (const f of helloListeners) f(helloInfo)
  } else if ("got" in m) onGot(m.got)
  else if ("wrong" in m) {
    if (m.id) onRefused(m.id, m.wrong, !!m.again)
    else wrong(m.wrong)
  }
  else if ("here" in m) set({ here: { ...(pending.here ?? now.here), [m.here.room]: { users: m.here.users, typing: m.here.typing } } })
  else if ("invite" in m) set({ invite: m.invite })
  else if ("store" in m) set({ store: m.store })
  else if ("found" in m) { for (const f of foundListeners) f(m.found) }
  else if ("home" in m || "homeFiles" in m || "homeFile" in m || "homeSaved" in m || "homeHistory" in m || "homeTakeBack" in m) {
    const reply = m as FolderReply
    if (reply.home) set({ home: reply.home })
    for (const f of folderListeners) f(reply)
  }
  else if ("older" in m) {
    for (const x of m.older) maps.message.set(x.id, x)
    dirty.add("message")
    const req = asked.shift()
    if (req && !req.to && !m.older.length) set({ first: { ...(pending.first ?? now.first), [req.key]: true } })
    else set({})
  } else if ("kind" in m && kinds[m.kind]) {
    const map = maps[m.kind] as Map<string, { id: string }>
    if ("gone" in m) {
      const goneDoc = map.get(m.gone)
      map.delete(m.gone)
      if (m.kind === "task" && goneDoc) dirtyTaskQuests.add((goneDoc as Task).quest)
      else if (m.kind === "leader") leaderMapDirty = true
      else if (m.kind === "project") projectMapDirty = true
    } else {
      const old = map.get(m.doc.id)
      map.set(m.doc.id, m.doc)
      if (m.kind === "task") {
        dirtyTaskQuests.add(m.doc.quest)
        if (old && (old as Task).quest !== m.doc.quest) dirtyTaskQuests.add((old as Task).quest)
      } else if (m.kind === "leader") {
        leaderMapDirty = true
      } else if (m.kind === "project") {
        projectMapDirty = true
      }
      if (m.kind === "user" && liveMe && m.doc.id === liveMe.id) {
        liveMe = { ...liveMe, ...m.doc, role: liveMe.role }
        set({ me: liveMe })
        if (typeof m.doc.feast === "number") {
          for (const f of feastListeners) f(m.doc.feast)
        }
      }
      if (greeted) {
        if (m.kind === "quest") compareQuest(old as Quest | undefined, m.doc)
        else if (m.kind === "task") compareTask(old as Task | undefined, m.doc)
        else if (m.kind === "leader") compareLeader(old as Leader | undefined, m.doc)
      }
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
if (typeof window !== "undefined" && typeof document !== "undefined" && typeof WebSocket !== "undefined") {
  addEventListener("online", nudge)
  document.addEventListener("visibilitychange", nudge)
  open()
}

const HIDDEN_ORDERS = new Set(["quest", "tavern", "memory.add"])

/** Sends an order. False when there is no connection, so that the caller keeps what was written. */
export function order(name: string, x: object = {}) {
  const quiet = name === "typing" || name === "push.look" || name === "search" || name === "home.list" || name === "home.read" || name === "home.history" || name === "home.refresh"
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
  if (name === "older") {
    const o = body as { project?: string; room?: string; to?: string }
    asked.push({ key: o.room ?? o.project ?? "", to: !!o.to })
  }
  ws.send(JSON.stringify({ order: name, ...body }))
  return true
}
export const forgetInvite = () => set({ invite: undefined })
