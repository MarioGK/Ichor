/** The documents of the server, live. */
import { useCallback, useSyncExternalStore } from "react"
import type { AgentJoinEntry } from "../agents.ts"
import type { CommitEntry, HomeFile, HomeStatus, ReadResult, SaveResult } from "../home.ts"
import type { Hit } from "../search.ts"
import type { SkillsView } from "../skills.ts"
import { isOwner } from "../rights.ts"
import { hide } from "../secret.ts"
import type { Change, Docs, Kind, Leader, Message, Project, Quest, Task, User } from "../types.ts"
import type { MomentDetail } from "./effects/types.ts"
import { attach, hasVolatile, HIDDEN_NOTICE, onClose, onGot, onHello as onOutboxHello, onRefused } from "./outbox.ts"
import type { MemberQuota } from "../quota-member.ts"
import type { QuotaView } from "../quota-math.ts"
import { endSaying, forgetSaying, replaces, takePiece, type Piece } from "./saying.ts"
import { chatMark } from "./seen.ts"

type All = { [K in Kind]: Docs[K][] }
export type Store = { kind: string; ok: boolean; why?: string }
export type Here = { users: string[]; typing: string[] }
export type State = All & {
  /** "nogod" is somebody who is signed in but belongs to no God. */
  state: "opening" | "open" | "closed" | "locked" | "nogod"
  /** A first `hello` came, so there is something to show even without a connection. */
  seen: boolean
  wrong: string
  note: string
  me?: User
  store?: Store
  home?: HomeStatus
  skillsWaiting?: number
  speech: boolean
  here: Record<string, Here>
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
export type OlderReply = { key: string; to?: string; since?: number; count: number; lost?: boolean }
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
export type SkillTextFile = { path: string; text: string; was?: string; binary?: boolean }
export type SkillText = { name: string; hash: string; files: SkillTextFile[] }
export type SkillsReply = {
  skills?: SkillsView
  skillText?: SkillText | null
  name?: string
  skillTaken?: { ok: boolean; error?: string; name?: string }
  skillsRev?: number
  skillsWaiting?: number
}
export type AgentCode = { server: string; line: string; until: number }
export type AgentReply = {
  agentCode?: AgentCode
  agents?: AgentJoinEntry[]
}
/** Only the fields that changed. */
type Part = { kind: Kind; id: string; set: Record<string, unknown>; drop?: string[] }
/** With `more` only what this page missed, else everything. */
type Hello = { hello: string; more?: true; gone?: { kind: Kind; id: string }[]; mark?: string; me?: User; docs: Partial<All>; store?: Store; home?: HomeStatus; skillsWaiting?: number; speech?: boolean }
type Incoming = Hello | Change | FolderReply | SkillsReply | AgentReply | { got: string } | { ack: string; wrong?: string; again?: boolean } | { wrong: string; id?: string; again?: boolean } | { here: Here & { project: string } } | { older: Message[] } | { found: Found } | { store: Store } | { role: User["role"] } | { saying: Piece } | { quota: QuotaView } | { left: MemberQuota } | { mark: string } | Part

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
export const liveSnapshot = snapshot
export const onLive = subscribe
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
/** Whether the owner looks. What only the owner may do is not shown to others. */
export const useOwner = () => useSyncExternalStore(subscribe, () => isOwner(now.me), () => isOwner(now.me))
export const useRole = () => useSyncExternalStore(subscribe, () => now.me?.role, () => now.me?.role)

// Unread marks live apart from `now.user` / `now.me` so `look` never re-renders message lists.
const marks = new Map<string, number>()
const markListeners = new Map<string, Set<() => void>>()
const markValueListeners = new Map<string, Set<(mark: number | undefined) => void>>()
function subscribeMark(chatKey: string, f: () => void) {
  let set = markListeners.get(chatKey)
  if (!set) markListeners.set(chatKey, set = new Set())
  set.add(f)
  return () => {
    set!.delete(f)
    if (!set!.size) markListeners.delete(chatKey)
  }
}
export const currentMark = (chatKey: string): number | undefined => marks.get(chatKey)
export function onMark(chatKey: string, f: (mark: number | undefined) => void) {
  let set = markValueListeners.get(chatKey)
  if (!set) markValueListeners.set(chatKey, set = new Set())
  set.add(f)
  return () => {
    set!.delete(f)
    if (!set!.size) markValueListeners.delete(chatKey)
  }
}
export function useMark(chatKey: string): number | undefined {
  const sub = useCallback((f: () => void) => subscribeMark(chatKey, f), [chatKey])
  const get = () => marks.get(chatKey)
  return useSyncExternalStore(sub, get, get)
}

// Many changes in one moment render once.
const dirty = new Set<Kind>()
let pending: Partial<State> = {}, due: ReturnType<typeof setTimeout> | undefined
function set(x: Partial<State>) { Object.assign(pending, x); due ??= setTimeout(flush, 4) }
// Words of a God that are over. They go in the same moment as its message comes, so nothing jumps.
let silent: string[] = []
function flush() {
  due = undefined
  if (silent.length) { const keys = silent; silent = []; queueMicrotask(() => endSaying(keys)) }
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
const skillsListeners = new Set<(r: SkillsReply) => void>()
const agentListeners = new Set<(r: AgentReply) => void>()
const olderListeners = new Set<(r: OlderReply) => void>()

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
export const onSkills = (f: (reply: SkillsReply) => void) => {
  skillsListeners.add(f)
  return () => { skillsListeners.delete(f) }
}
export const onAgent = (f: (reply: AgentReply) => void) => {
  agentListeners.add(f)
  return () => { agentListeners.delete(f) }
}
export const onOlder = (f: (reply: OlderReply) => void) => {
  olderListeners.add(f)
  return () => { olderListeners.delete(f) }
}

const quotaListeners = new Set<(q: { quota: QuotaView } | { left: MemberQuota }) => void>()
/** The quota, each time it is read anew. The first numbers come from `GET /quota`. */
export const onQuota = (f: (q: { quota: QuotaView } | { left: MemberQuota }) => void) => {
  quotaListeners.add(f)
  return () => { quotaListeners.delete(f) }
}

function emitOlder(reply: OlderReply) {
  for (const f of olderListeners) f(reply)
}

function onlyLookedOrSeenChanged(old: User | undefined, next: User): boolean {
  if (!old) return false
  const keys = new Set([...Object.keys(old), ...Object.keys(next)])
  for (const k of keys) {
    if (k === "looked" || k === "seen") continue
    if ((old as Record<string, unknown>)[k] !== (next as Record<string, unknown>)[k]) return false
  }
  return true
}

function refreshMarks() {
  const users = [...maps.user.values()]
  const keys = new Set<string>(marks.keys())
  for (const k of markListeners.keys()) keys.add(k)
  for (const k of markValueListeners.keys()) keys.add(k)
  if (liveMe?.looked) for (const k of Object.keys(liveMe.looked)) keys.add(k)
  for (const u of users) {
    if (u.looked) for (const k of Object.keys(u.looked)) keys.add(k)
  }
  for (const k of keys) {
    const prev = marks.get(k)
    const next = chatMark(liveMe, users, k)
    if (prev === next) continue
    if (next === undefined) marks.delete(k)
    else marks.set(k, next)
    const ls = markListeners.get(k)
    if (ls) for (const f of ls) f()
    const vls = markValueListeners.get(k)
    if (vls) for (const f of vls) f(next)
  }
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

/** Up to where this page has heard everything. */
let mark = ""
let ws: WebSocket | undefined, version = "", tries = 0, again: ReturnType<typeof setTimeout> | undefined
// Which workspaces were asked for older messages, in the order of the answers.
type AskedOlder = { key: string; to?: string; since?: number }
let asked: AskedOlder[] = []
function dropAsked() {
  if (!asked.length) return
  const dropped = asked
  asked = []
  for (const req of dropped) {
    emitOlder({
      key: req.key,
      ...(req.to !== undefined ? { to: req.to } : {}),
      ...(req.since !== undefined ? { since: req.since } : {}),
      count: 0,
      lost: true,
    })
  }
}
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
  if ("saying" in m) {
    if (!takePiece(m.saying)) { silent.push(m.saying.key); set({}) }
  } else if ("quota" in m || "left" in m) { for (const f of quotaListeners) f(m) }
  else if ("hello" in m) {
    silent = []; forgetSaying()
    // A new version is live: take it.
    if (version && version !== m.hello) {
      update()
      if (!writing()) return
    } else version = m.hello
    set({ version })

    const reconnect = greeted
    const oldQuests = maps.quest
    greeted = true

    mark = m.mark ?? ""
    for (const k of names) {
      const next = new Map<string, { id: string }>(m.more ? maps[k] as Map<string, { id: string }> : [])
      for (const d of (m.docs[k] ?? []) as { id: string }[]) next.set(d.id, d)
      if (m.more) for (const g of m.gone ?? []) if (g.kind === k) next.delete(g.id)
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
    refreshMarks()

    const skillsWaiting = typeof m.skillsWaiting === "number"
      ? m.skillsWaiting
      : m.more ? (pending.skillsWaiting ?? now.skillsWaiting) : undefined
    set({ state: "open", seen: true, me: liveMe, store: m.store, home: m.home, skillsWaiting, speech: !!m.speech, ...(!m.more && { first: {} }), here: {}, hellos: (pending.hellos ?? now.hellos) + 1 })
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
  } else if ("ack" in m) {
    const { ack, wrong, again } = m
    // The change itself came just before, and shows after 4 ms. Its answer comes after that.
    setTimeout(() => answers.get(ack)?.(wrong === undefined ? { ok: true } : { ok: false, why: wrong, offline: again }), 12)
  } else if ("got" in m) {
    // The message itself came just before. It is drawn first, so that nothing blinks.
    if (due) { clearTimeout(due); flush() }
    onGot(m.got)
  }
  else if ("wrong" in m) {
    if (m.id) onRefused(m.id, m.wrong, !!m.again)
    else wrong(m.wrong)
  }
  else if ("here" in m) set({ here: { ...(pending.here ?? now.here), [m.here.project]: { users: m.here.users, typing: m.here.typing } } })
  else if ("store" in m) set({ store: m.store })
  else if ("role" in m) { if (liveMe) set({ me: liveMe = { ...liveMe, role: m.role } }) }
  else if ("found" in m) { for (const f of foundListeners) f(m.found) }
  else if ("home" in m || "homeFiles" in m || "homeFile" in m || "homeSaved" in m || "homeHistory" in m || "homeTakeBack" in m) {
    const reply = m as FolderReply
    if (reply.home) set({ home: reply.home })
    for (const f of folderListeners) f(reply)
  }
  else if ("skills" in m || "skillText" in m || "skillTaken" in m || "skillsRev" in m || "skillsWaiting" in m) {
    const reply = m as SkillsReply
    if (typeof reply.skillsWaiting === "number") {
      set({ skillsWaiting: reply.skillsWaiting })
    } else if (reply.skills) {
      set({ skillsWaiting: reply.skills.state === "off" ? 0 : reply.skills.skills.filter(s => !!s.waiting).length })
    }
    for (const f of skillsListeners) f(reply)
  }
  else if ("agentCode" in m || "agents" in m) {
    const reply = m as AgentReply
    for (const f of agentListeners) f(reply)
  }
  else if ("older" in m) {
    for (const x of m.older) maps.message.set(x.id, x)
    dirty.add("message")
    const req = asked.shift()
    if (req && req.to === undefined && req.since === undefined && !m.older.length) {
      set({ first: { ...(pending.first ?? now.first), [req.key]: true } })
    } else set({})
    if (req) {
      emitOlder({
        key: req.key,
        ...(req.to !== undefined ? { to: req.to } : {}),
        ...(req.since !== undefined ? { since: req.since } : {}),
        count: m.older.length,
      })
    }
  } else if ("mark" in m) mark = m.mark
  else if ("kind" in m && kinds[m.kind]) {
    if ("set" in m) {
      const old = maps[m.kind].get(m.id)
      // A part of something that is not here: this page has missed something, so it gets everything anew.
      if (!old) { mark = ""; ws?.close(); return }
      const doc = { ...old, ...m.set } as Record<string, unknown>
      for (const k of m.drop ?? []) delete doc[k]
      return take({ kind: m.kind, doc } as unknown as Change)
    }
    const map = maps[m.kind] as Map<string, { id: string }>
    if ("gone" in m) {
      const goneDoc = map.get(m.gone)
      map.delete(m.gone)
      if (m.kind === "task" && goneDoc) dirtyTaskQuests.add((goneDoc as Task).quest)
      else if (m.kind === "leader") leaderMapDirty = true
      else if (m.kind === "project") projectMapDirty = true
      else if (m.kind === "user") refreshMarks()
    } else {
      const old = map.get(m.doc.id)
      map.set(m.doc.id, m.doc)
      if (m.kind === "message" && !old && m.doc.from === "god") { const said = replaces(m.doc); if (said) silent.push(said) }
      if (m.kind === "user" && onlyLookedOrSeenChanged(old as User | undefined, m.doc)) {
        refreshMarks()
        return
      }
      if (m.kind === "task") {
        dirtyTaskQuests.add(m.doc.quest)
        if (old && (old as Task).quest !== m.doc.quest) dirtyTaskQuests.add((old as Task).quest)
      } else if (m.kind === "leader") {
        leaderMapDirty = true
      } else if (m.kind === "project") {
        projectMapDirty = true
      }
      if (m.kind === "user") {
        if (liveMe && m.doc.id === liveMe.id) {
          liveMe = { ...liveMe, ...m.doc, role: liveMe.role }
          set({ me: liveMe })
          if (typeof m.doc.feast === "number" && m.doc.feast !== (old as User | undefined)?.feast) {
            for (const f of feastListeners) f(m.doc.feast)
          }
        }
        refreshMarks()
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

let heard = Date.now(), begun = heard, asking: ReturnType<typeof setTimeout> | undefined
/** Asks whether the connection still lives. Without an answer it is made anew: a phone that slept, or changed its network, does not notice. */
function ask(ms: number) {
  const socket = ws
  if (asking || again || socket?.readyState !== 1) return
  const from = Date.now()
  try { socket.send("?") } catch {}
  asking = setTimeout(() => {
    asking = undefined
    if (ws === socket && heard < from) anew()
  }, ms)
}
/** Closing a dead connection takes long, so the new one does not wait for it. */
function anew() {
  const socket = ws
  ws = undefined
  try { socket?.close() } catch {}
  onClose(); lost(); tries = 0; open()
}

function open() {
  clearTimeout(again); again = undefined
  dropAsked()
  const socket = ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live?since=${encodeURIComponent(mark)}`)
  socket.onopen = () => { tries = 0; clearTimeout(slow) }
  heard = begun = Date.now()
  // A try from while there was no network can hang for minutes.
  const slow = setTimeout(() => { if (ws === socket && socket.readyState === 0) lost() }, 15_000)
  socket.onmessage = e => { heard = Date.now(); try { take(JSON.parse(e.data)) } catch (x) { console.error("Ichor sent something the page cannot read", x) } }
  const lost = () => {
    clearTimeout(slow)
    if (ws !== socket) return
    onClose()
    lost()
    dropAsked()
    set({ state: "closed" })
    // A socket does not say why it was refused; a plain request does.
    void fetch("/live").then(r => {
      if (ws === socket && (r.status === 401 || r.status === 403)) set({ state: r.status === 401 ? "locked" : "nogod" })
    }).catch(() => {})
    clearTimeout(again)
    again = setTimeout(open, Math.min(15_000, 400 * 2 ** tries++) * (0.8 + Math.random() * 0.4))
  }
  socket.onclose = lost
}
// Somebody who comes back to the page does not wait for the next try. After a long silence the connection is most likely dead,
// and a new one brings only what was missed.
const nudge = () => { if (document.hidden) return; if (again) { tries = 0; open() } else if (ws?.readyState === 1) { if (Date.now() - heard > 15_000) anew(); else ask(600) } else if (Date.now() - begun > 1_000) anew() }
if (typeof window !== "undefined" && typeof document !== "undefined" && typeof WebSocket !== "undefined") {
  addEventListener("online", nudge)
  document.addEventListener("visibilitychange", nudge)
  addEventListener("pageshow", nudge)
  // While it is looked at. The answer also says up to where this page has heard everything.
  const asks: unknown = setInterval(() => { if (typeof document !== "undefined" && !document.hidden) ask(5_000) }, 25_000)
  // Outside of a browser, in a test, it must not keep the process alive.
  if (typeof asks === "object") (asks as { unref?(): void } | null)?.unref?.()
  open()
}

const HIDDEN_ORDERS = new Set(["quest", "tavern", "memory.add"])

/** Takes keys out of what goes to a God or a leader, and says so. */
function clean(name: string, x: object) {
  const body = x as Record<string, unknown>, field = HIDDEN_ORDERS.has(name) ? "text" : name === "project" ? "routing" : ""
  if (!field || typeof body[field] !== "string") return body
  const text = hide(body[field])
  if (text === body[field]) return body
  notice(HIDDEN_NOTICE)
  return { ...body, [field]: text }
}

/** Sends an order. False when there is no connection, so that the caller keeps what was written. */
export function order(name: string, x: object = {}) {
  const quiet = name === "typing" || name === "look" || name === "push.look" || name === "search"
    || name === "home.list" || name === "home.read" || name === "home.history" || name === "home.refresh"
    || name === "skills.list" || name === "skills.text" || name === "agent.list"
  if (ws?.readyState !== 1) { if (!quiet) wrong("Ichor is not connected right now. Nothing was sent."); return false }
  if (!quiet) wrong("")
  const body = clean(name, x)
  ws.send(JSON.stringify({ order: name, ...body }))
  if (name === "older") {
    const o = body as { project?: string; to?: string; since?: number }
    asked.push({
      key: o.project ?? "",
      ...(typeof o.to === "string" && o.to ? { to: o.to } : {}),
      ...(typeof o.since === "number" && Number.isFinite(o.since) ? { since: o.since } : {}),
    })
  }
  return true
}

/** What came of a change. `offline`: no answer, so it may have arrived or not, and sending the same again is safe. */
export type Answer = { ok: true } | { ok: false; why: string; offline?: boolean }
const answers = new Map<string, (a: Answer) => void>()
let acks = 0
const lost = () => { for (const f of [...answers.values()]) f({ ok: false, why: "No connection.", offline: true }) }

/** Sends an order and waits for what Ichor says to it. A refusal is told only here, not in the general notice. */
export function change(name: string, x: object = {}, ms = 8_000): Promise<Answer> {
  const socket = ws
  if (socket?.readyState !== 1) return Promise.resolve({ ok: false, why: "No connection.", offline: true })
  const ack = `c${++acks}`
  return new Promise(done => {
    const end = (a: Answer) => { clearTimeout(late); answers.delete(ack); done(a) }
    const late = setTimeout(() => end({ ok: false, why: "Ichor does not answer.", offline: true }), ms)
    answers.set(ack, end)
    socket.send(JSON.stringify({ ...clean(name, x), order: name, ack }))
  })
}
