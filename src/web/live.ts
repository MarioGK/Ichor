/** The documents of the server, live. */
import { createStore } from "zustand"
import type { WatchView } from "../quest-watch.ts"
import { activeAnswer } from "./answer-session.ts"
import { answerView } from "./answer-view.ts"
import { useShallow } from "zustand/react/shallow"
import { historyStart, REACH_MAX } from "../chat-history.ts"
import type { AgentJoinEntry } from "../agents.ts"
import type { CommitEntry, HomeFile, HomeStatus, ReadResult, SaveResult } from "../home.ts"
import type { Hit } from "../search.ts"
import type { SkillsView } from "../skills.ts"
import { confirmGodPicks } from "./god-picks.ts"
import { canAnswerQuest, openGodQuestion, questionVersion } from "./decisions.ts"
import { isOwner } from "../rights.ts"
import { hide } from "../secret.ts"
import type { Change, Docs, Kind, Leader, Media, Message, Project, Quest, Task, Tavern, User } from "../types.ts"
import { setServerEtaModel, setServerEtaModels } from "../eta/forecast.ts"
import { deserializeEtaModel, type WireEtaModel } from "../eta/wire.ts"
import { isFinishedQuest, questFinishedAt } from "../quest-window.ts"
import { confirmedDelivery, leaderMoments, questMoments, taskMoments } from "./effects/happened.ts"
import type { MomentDetail } from "./effects/types.ts"
import { attach, hasVolatile, HIDDEN_NOTICE, onClose, onGot, onHello as onOutboxHello, onRefused } from "./outbox.ts"
import type { MemberQuota, OwnerLine } from "../quota-member.ts"
import type { OwnUse } from "../own-use.ts"
import { endSaying, forgetSaying, replaces, sayingKeys, stillSaying, takePiece, type Piece } from "./saying.ts"
import { connect, type Outage } from "./connection.ts"
import { changeTimeoutMs } from "./rtt.ts"
import { chatMark } from "./seen.ts"

export { useShallow }

type All = { [K in Kind]: Docs[K][] }
export type Store = import("../store-status.ts").StoreStatus
export type Here = { users: string[]; typing: string[] }
export type State = All & {
  /** "nogod" is somebody who is signed in but belongs to no God. */
  state: "opening" | "open" | "closed" | "locked" | "nogod"
  /** A first `hello` came, so there is something to show even without a connection. */
  seen: boolean
  outage?: Outage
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
  /** Unloaded older finished quests remaining per workspace. */
  moreQuests?: Record<string, number>
  /** Oldest timestamp reached without gaps, independent of pending messages. */
  historyStart?: Record<string, number>
  version: string
  /** Increments on each socket `hello`. */
  hellos: number
}
export type LiveStore = State & {
  /** Stable `State` snapshot excluding task-only, unread-mark, and `ownUse` updates. */
  snap: State
  tasksByQuest: Map<string, Task[]>
  allTasks: Task[]
  leaderById: Map<string, Leader>
  projectById: Map<string, Project>
  /** Unread marks live apart from `user`/`me` so `look` never re-renders message lists. */
  marks: Map<string, number>
  /** Ichor's own container usage, kept apart so 2-second updates only re-render its card. */
  ownUse?: OwnUse
}
export type LiveHello = {
  reconnect: boolean
  userId?: string
  feast: number | undefined
  delivered: Quest[]
  newlyDelivered: Quest[]
  newlyLive?: ReadonlySet<string>
  previous?: ReadonlyMap<string, Quest>
}

export type Found = { ask: number; hits: Hit[] }
export type OlderReply = { token?: symbol; key: string; to?: string; since?: number; count: number; lost?: boolean }
export type FolderReply = {
  localFile?: import("../local-files.ts").LocalResult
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
  skillGateway?: import("../skill-gateway.ts").GatewayReport
  skills?: SkillsView
  skillText?: SkillText | null
  name?: string
  skillTaken?: { ok: boolean; error?: string; name?: string }
  skillsRev?: number
  skillsWaiting?: number
}
export type AgentCode = { server: string; line: string; until: number }
export type AgentReply = { agentCode?: AgentCode; agents?: AgentJoinEntry[] }
/** Only the fields that changed. */
type Part = { kind: Kind; created?: true; id: string; set: Record<string, unknown>; drop?: string[] }
/** With `more` only what this page missed, else everything. */
type Hello = { hello: string; more?: true; gone?: { kind: Kind; id: string }[]; mark?: string; me?: User; docs: Partial<All>; moreQuests?: Record<string, number>; etaModels?: Record<string, WireEtaModel>; store?: Store; home?: HomeStatus; skillsWaiting?: number; speech?: boolean }
type OlderQuestsPayload = { project?: string; id?: string; quests: Quest[]; tasks: Task[]; tavern: Tavern[]; media: Media[]; remainingByProject: Record<string, number> }
type Incoming = { brainstorm: { ticket: string; output: string } } | { skillDraft: { ticket: string; output: string } } | { projectTrash: { ticket: string; output: string } } | { rentConsole: { ticket: string; output: string } } | { retryPreview: { ticket: string; output: string } } | Hello | Change | FolderReply | SkillsReply | AgentReply | { got: string } | { ack: string; watch?: WatchView; wrong?: string; again?: boolean; output?: string } | { wrong: string; id?: string; ask?: string; again?: boolean } | { here: Here & { project: string } } | { older: Message[]; media?: Media[]; ask?: string } | { olderQuests: OlderQuestsPayload } | { etaModel: { project: string; model: WireEtaModel } } | { found: Found } | { store: Store } | { role: User["role"] } | { saying: Piece } | { quota: OwnerLine } | { left: MemberQuota } | { own: OwnUse } | { mark: string } | Part

const kinds: Record<Kind, true> = { server: true, project: true, message: true, quest: true, task: true, leader: true, tavern: true, user: true, room: true, media: true, routine: true, habit: true, schedule: true, todo: true, settings: true }
const names = Object.keys(kinds) as Kind[]
const maps = Object.fromEntries(names.map(k => [k, new Map()])) as unknown as { [K in Kind]: Map<string, Docs[K]> }
const lists = () => Object.fromEntries(names.map(k => [k, [...maps[k].values()]])) as unknown as All

const EMPTY_TASKS: Task[] = []
const dirtyTaskQuests = new Set<string>()
const questFrontier = new Map<string, { at: number; id: string }>()
let rebuildAllTaskQuests = false
let leaderMapDirty = false
let projectMapDirty = false

function recordFrontier(quests: Iterable<Quest>, reset: boolean) {
  if (reset) questFrontier.clear()
  for (const q of quests) {
    if (!isFinishedQuest(q)) continue
    const at = questFinishedAt(q)
    const cur = questFrontier.get(q.project)
    if (!cur || at < cur.at || (at === cur.at && q.id.localeCompare(cur.id) < 0)) {
      questFrontier.set(q.project, { at, id: q.id })
    }
  }
}

const initialState: State = { ...lists(), state: "opening", seen: false, wrong: "", note: "", speech: false, here: {}, update: false, first: {}, moreQuests: {}, version: "", hellos: 0 }
export const useLiveStore = answerView(createStore<LiveStore>((_set, get, api) => {
  // Ichor is client-rendered only; let static-markup tests read the live store state.
  api.getInitialState = get
  return {
    ...initialState,
    snap: initialState,
    tasksByQuest: new Map<string, Task[]>(),
    allTasks: [],
    leaderById: new Map<string, Leader>(),
    projectById: new Map<string, Project>(),
    marks: new Map<string, number>(),
  }
}))

export const liveSnapshot = () => useLiveStore.getState().snap
/** The quests as last heard, also when the page has not drawn them yet. */
export const questsHeard = () => maps.quest.values()
// Effects can arrive before the next React snapshot is published.
export const projectHeard = (id: string) => maps.project.has(id)
export const projectLiveHeard = (id: string) => maps.project.get(id)?.live
export const questHeard = (id: string) => maps.quest.get(id)
export const leaderHeard = (id: string) => maps.leader.get(id)
export const onLive = (f: () => void) => useLiveStore.subscribe((s, prev) => { if (s.snap !== prev.snap) f() })
export const useLive = () => useLiveStore(s => s.snap)
export const useLiveSlice = <T>(selector: (s: State) => T): T => useLiveStore(useShallow(selector))
export const useProjects = () => useLiveStore(s => s.project)
export const useProject = (id?: string) => useLiveStore(s => (id ? s.projectById.get(id) : undefined))
export const useQuests = () => useLiveStore(s => s.quest)
export const useQuest = (id?: string) => useLiveStore(s => (id ? s.quest.find(q => q.id === id) : undefined))
export const useMessages = () => useLiveStore(s => s.message)
export const useServers = () => useLiveStore(s => s.server)
export const useUsers = () => useLiveStore(s => s.user)
export const useMe = () => useLiveStore(s => s.me)
export const useConnectionState = () => useLiveStore(s => s.state)
export const useHere = (projectId: string) => useLiveStore(s => s.here[projectId])
export const useAllTasks = () => useLiveStore(s => s.allTasks)
export const useTasks = (questId: string) => useLiveStore(s => s.tasksByQuest.get(questId) ?? EMPTY_TASKS)
export const useLeader = (id?: string) => useLiveStore(s => (id ? s.leaderById.get(id) : undefined))
export const useProjectArchived = (id?: string) => useLiveStore(s => !!(id && s.projectById.get(id)?.archived))
export const useProjectLogoId = (id?: string) => useLiveStore(s => (id ? s.projectById.get(id)?.logo?.show?.id : undefined))
/** Whether the owner looks. What only the owner may do is not shown to others. */
export const useOwner = () => useLiveStore(s => isOwner(s.me))
export const useRole = () => useLiveStore(s => s.me?.role)
export const currentMark = (chatKey: string): number | undefined => useLiveStore.getState().marks.get(chatKey)
export const onMark = (chatKey: string, f: (mark: number | undefined) => void) =>
  useLiveStore.subscribe((s, prev) => {
    const next = s.marks.get(chatKey)
    if (next !== prev.marks.get(chatKey)) f(next)
  })
export const useMark = (chatKey: string): number | undefined => useLiveStore(s => s.marks.get(chatKey))
export const useOwn = () => useLiveStore(s => s.ownUse)
export const useMoreQuests = (projectId?: string) => useLiveStore(s => {
  const mq = s.moreQuests ?? {}
  if (projectId) return mq[projectId] ?? 0
  let total = 0
  for (const n of Object.values(mq)) total += n
  return total
})

// Many changes in one moment render once.
const dirty = new Set<Kind>()
let pending: Partial<State> = {}, due: ReturnType<typeof setTimeout> | undefined
function set(x: Partial<State>) { Object.assign(pending, x); due ??= setTimeout(flush, 4) }
// Words of a God that are over. They go in the same moment as its message comes, so nothing jumps.
let silent: string[] = []
function flush() {
  due = undefined
  if (silent.length) { const keys = silent; silent = []; endSaying(keys) }
  const cur = useLiveStore.getState()
  const hasPending = Object.keys(pending).length > 0
  const taskOnly = !hasPending && dirty.size === 1 && dirty.has("task") && !rebuildAllTaskQuests
  let { tasksByQuest, allTasks, leaderById, projectById } = cur
  let tasksChanged = false, leaderChanged = false, projectChanged = false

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
    for (const qid of dirtyTaskQuests) {
      const arr: Task[] = []
      for (const t of maps.task.values()) if (t.quest === qid) arr.push(t)
      if (arr.length) { arr.sort((a, b) => a.n - b.n); grouped.set(qid, arr) }
      else grouped.delete(qid)
    }
    dirtyTaskQuests.clear()
    tasksByQuest = grouped
    allTasks = [...maps.task.values()]
    tasksChanged = true
  }

  if (taskOnly) {
    dirty.clear()
    cur.snap.task = allTasks
    useLiveStore.setState({ task: allTasks, tasksByQuest, allTasks })
    return
  }

  const patch: Partial<State> = { ...pending }
  for (const k of dirty) (patch as Record<string, unknown>)[k] = k === "task" ? allTasks : [...maps[k].values()]
  if (leaderMapDirty) { leaderMapDirty = false; leaderById = new Map(maps.leader); leaderChanged = true }
  if (projectMapDirty) { projectMapDirty = false; projectById = new Map(maps.project); projectChanged = true }
  dirty.clear(); pending = {}
  const next: State = { ...cur.snap, ...patch }
  if (patch.message && next.state === "open") confirmGodPicks(next.me, maps.project, maps.message)
  useLiveStore.setState({
    ...patch,
    snap: next,
    ...(tasksChanged ? { tasksByQuest, allTasks } : {}),
    ...(leaderChanged ? { leaderById } : {}),
    ...(projectChanged ? { projectById } : {}),
  })
}

// --- Moment and unseen-delivery hooks ---

let greeted = false
let liveMe: User | undefined
function channel<T>() {
  const ls = new Set<(v: T) => void>()
  return [(f: (v: T) => void) => (ls.add(f), () => { ls.delete(f) }), (v: T) => { for (const f of ls) f(v) }] as const
}
const [onMoment, emitMoment] = channel<MomentDetail>()
const [onHello, emitHello] = channel<LiveHello>()
const [onFeastUpdate, emitFeast] = channel<number>()
const [onFound, emitFound] = channel<Found>()
const [onFolder, emitFolder] = channel<FolderReply>()
const [onSkills, emitSkills] = channel<SkillsReply>()
const [onAgent, emitAgent] = channel<AgentReply>()
const [onOlder, emitOlder] = channel<OlderReply>()
/** The quota, each time it is read anew. The first numbers come from `GET /quota`. */
const [onQuota, emitQuota] = channel<{ quota: OwnerLine } | { left: MemberQuota }>()
export { onMoment, onHello, onFeastUpdate, onFound, onFolder, onSkills, onAgent, onOlder, onQuota }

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
  const prevMarks = useLiveStore.getState().marks
  const keys = new Set<string>(prevMarks.keys())
  if (liveMe?.looked) for (const k of Object.keys(liveMe.looked)) keys.add(k)
  for (const u of users) if (u.looked) for (const k of Object.keys(u.looked)) keys.add(k)
  let nextMarks: Map<string, number> | undefined
  for (const k of keys) {
    const prev = prevMarks.get(k)
    const next = chatMark(liveMe, users, k)
    if (prev === next) continue
    nextMarks ??= new Map(prevMarks)
    if (next === undefined) nextMarks.delete(k)
    else nextMarks.set(k, next)
  }
  if (nextMarks) useLiveStore.setState({ marks: nextMarks })
}

/** Reads the current user's feast watermark from the live user document first, then hello.me. */
export function currentFeast(): number | undefined {
  if (!liveMe) return undefined
  const docFeast = maps.user.get(liveMe.id)?.feast
  return docFeast !== undefined ? docFeast : liveMe.feast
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
let ws: WebSocket | undefined, version = ""
type AskedOlder = { ask: string; token?: symbol; key: string; before?: number; to?: string; since?: number; timer?: ReturnType<typeof setTimeout> }
let olderSeq = 0
let asked: AskedOlder[] = []
function emitLostOlder(req: AskedOlder) {
  if (req.timer) clearTimeout(req.timer)
  emitOlder({
    key: req.key, ...(req.token && { token: req.token }),
    ...(req.to !== undefined ? { to: req.to } : {}),
    ...(req.since !== undefined ? { since: req.since } : {}),
    count: 0,
    lost: true,
  })
}
function takeAsked(askId?: string): AskedOlder | undefined {
  if (typeof askId === "string" && askId) {
    const idx = asked.findIndex(r => r.ask === askId)
    if (idx === -1) return undefined
    const [req] = asked.splice(idx, 1)
    if (req?.timer) clearTimeout(req.timer)
    return req
  }
  const req = asked.shift()
  if (req?.timer) clearTimeout(req.timer)
  return req
}
function dropAsked() {
  if (!asked.length) return
  const dropped = asked
  asked = []
  for (const req of dropped) emitLostOlder(req)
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
holds.add(() => !!activeAnswer())
attach(payload => {
  if (ws?.readyState !== 1) return false
  try { ws.send(JSON.stringify(payload)); return true } catch { return false }
}, notice, item => {
  // A hello replaces the maps before React receives its next snapshot.
  const note = maps.message.get(item.re?.message ?? "")
  if (!note || !liveMe || liveMe.id !== item.person || note.project !== item.target.project || note.questChat !== item.target.questChat ||
      item.re?.question !== questionVersion(note)) return "stale"
  const sent = maps.message.get(item.id)
  if (sent?.from === "you" && sent.project === note.project && sent.re?.message === note.id) return "sent"
  return openGodQuestion(liveMe, [...maps.project.values()], [...maps.user.values()], [...maps.message.values()], note) ? "open" : "stale"
})

function take(m: Incoming, ready?: () => void) {
  const cur = useLiveStore.getState()
  if ("saying" in m) {
    const piece = m.saying
    if (!takePiece(piece)) { silent.push(piece.key); set({}) }
    else if (silent.length && stillSaying(piece)) silent = silent.filter(key => key !== piece.key)
  } else if ("quota" in m || "left" in m) emitQuota(m)
  else if ("own" in m) useLiveStore.setState({ ownUse: m.own })
  else if ("hello" in m) {
    // A hello can include the final reply, followed immediately by resumed streams.
    // Retire missing rows with the document batch so the reading position never sees an empty gap.
    if (m.me?.id !== liveMe?.id) forgetSaying()
    silent = sayingKeys()
    for (const doc of m.docs.message ?? []) {
      if (doc.from === "god" && !maps.message.has(doc.id)) replaces(doc)
    }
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
      ;(maps as Record<Kind, Map<string, { id: string }>>)[k] = next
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
      : m.more ? (pending.skillsWaiting ?? cur.skillsWaiting) : undefined
    ready?.()
    if (!m.more) {
      recordFrontier(maps.quest.values(), true)
      if (m.etaModels) {
        const models: Record<string, ReturnType<typeof deserializeEtaModel>> = {}
        for (const [pid, wire] of Object.entries(m.etaModels)) models[pid] = deserializeEtaModel(wire)
        setServerEtaModels(models)
      } else {
        setServerEtaModels(undefined)
      }
    }
    set({
      state: "open", outage: undefined, seen: true, me: liveMe, store: m.store, home: m.home, skillsWaiting, speech: !!m.speech,
      ...(!m.more && { first: {}, moreQuests: m.moreQuests ?? {}, historyStart: historyStart(maps.message.values()) }),
      here: {}, hellos: (pending.hellos ?? cur.hellos) + 1,
    })
    onOutboxHello(liveMe?.id)

    const delivered = [...maps.quest.values()].filter(q => q.state === "delivered")
    const newlyDelivered = reconnect
      ? delivered.filter(q => {
          const prev = oldQuests.get(q.id)
          return prev?.project === q.project && prev.state !== "delivered"
        })
      : []
    // Read the incoming access-filtered projects. React still has the previous snapshot.
    const newlyLive = new Set(newlyDelivered.filter(q => confirmedDelivery(q, maps.project.get(q.project)?.live)).map(q => q.id))
    emitHello({ reconnect, userId: liveMe?.id, feast: currentFeast(), delivered, newlyDelivered, newlyLive, previous: reconnect ? oldQuests : undefined })
  } else if ("rentConsole" in m) {
    answers.get(m.rentConsole.ticket)?.({ ok: true, output: m.rentConsole.output })
  } else if ("brainstorm" in m) {
    answers.get(m.brainstorm.ticket)?.({ ok: true, output: m.brainstorm.output })
  } else if ("skillDraft" in m) {
    answers.get(m.skillDraft.ticket)?.({ ok: true, output: m.skillDraft.output })
  } else if ("projectTrash" in m) {
    answers.get(m.projectTrash.ticket)?.({ ok: true, output: m.projectTrash.output })
  } else if ("retryPreview" in m) {
    answers.get(m.retryPreview.ticket)?.({ ok: true, output: m.retryPreview.output })
  } else if ("ack" in m) {
    const { ack, wrong, again, output } = m
    // The change itself came just before, and shows after 4 ms. Its answer comes after that.
    setTimeout(() => answers.get(ack)?.(wrong === undefined ? { ok: true, ...(m.watch && { watch: m.watch }), ...(output !== undefined && { output }) } : { ok: false, why: wrong, offline: again }), 12)
  } else if ("got" in m) {
    // The message itself came just before. It is drawn first, so that nothing blinks.
    if (due) { clearTimeout(due); flush() }
    onGot(m.got)
  } else if ("wrong" in m) {
    if (m.id) onRefused(m.id, m.wrong, !!m.again)
    else if (m.ask) {
      const req = takeAsked(m.ask)
      if (req) emitLostOlder(req)
      wrong(m.wrong)
    } else wrong(m.wrong)
  } else if ("here" in m) set({ here: { ...(pending.here ?? cur.here), [m.here.project]: { users: m.here.users, typing: m.here.typing } } })
  else if ("store" in m) set({ store: m.store })
  else if ("role" in m) {
    if (liveMe) set({ me: liveMe = { ...liveMe, role: m.role } })
    if (m.role === "guest" && cur.ownUse !== undefined) useLiveStore.setState({ ownUse: undefined })
  } else if ("found" in m) emitFound(m.found)
  else if ("localFile" in m || "home" in m || "homeFiles" in m || "homeFile" in m || "homeSaved" in m || "homeHistory" in m || "homeTakeBack" in m) {
    const reply = m as FolderReply
    if (reply.home) set({ home: reply.home })
    emitFolder(reply)
  } else if ("skillGateway" in m || "skills" in m || "skillText" in m || "skillTaken" in m || "skillsRev" in m || "skillsWaiting" in m) {
    const reply = m as SkillsReply
    if (typeof reply.skillsWaiting === "number") set({ skillsWaiting: reply.skillsWaiting })
    else if (reply.skills) set({ skillsWaiting: reply.skills.state === "off" ? 0 : reply.skills.skills.filter(s => !!s.waiting).length })
    emitSkills(reply)
  } else if ("agentCode" in m || "agents" in m) emitAgent(m as AgentReply)
  else if ("etaModel" in m) {
    setServerEtaModel(m.etaModel.project, deserializeEtaModel(m.etaModel.model))
    dirty.add("quest")
    set({})
  } else if ("olderQuests" in m) {
    const { project, id: singleId, quests, tasks, tavern, media, remainingByProject } = m.olderQuests
    for (const q of quests) maps.quest.set(q.id, q)
    for (const t of tasks) { maps.task.set(t.id, t); dirtyTaskQuests.add(t.quest) }
    for (const n of tavern) maps.tavern.set(n.id, n)
    for (const f of media) maps.media.set(f.id, f)
    if (quests.length) dirty.add("quest")
    if (tasks.length) dirty.add("task")
    if (tavern.length) dirty.add("tavern")
    if (media.length) dirty.add("media")
    if (!singleId) {
      recordFrontier(quests, false)
      const prev = pending.moreQuests ?? cur.moreQuests ?? {}
      const next = project ? { ...prev } : {}
      if (project) {
        const rem = remainingByProject[project] ?? 0
        if (rem > 0) next[project] = rem
        else delete next[project]
      } else {
        for (const [pid, rem] of Object.entries(remainingByProject)) if (rem > 0) next[pid] = rem
      }
      set({ moreQuests: next })
    } else if (quests.length || tasks.length || tavern.length || media.length) {
      set({})
    }
  } else if ("older" in m) {
    for (const x of m.older) maps.message.set(x.id, x)
    dirty.add("message")
    if (m.media?.length) {
      for (const f of m.media) maps.media.set(f.id, f)
      dirty.add("media")
    }
    const req = takeAsked(m.ask)
    if (req && req.to === undefined && req.since === undefined && !m.older.length) {
      set({ first: { ...(pending.first ?? cur.first), [req.key]: true } })
    } else if (req && m.older.length) {
      const starts = pending.historyStart ?? cur.historyStart ?? {}
      const start = starts[req.key] ?? Infinity
      // Targeted replies start near the hit. A capped reply can stop short of the loaded page.
      const gap = (req.before !== undefined && req.before < start && Number.isFinite(start))
        || (req.to && m.older.length === REACH_MAX && m.older.at(-1)!.at < start)
      const at = m.older[0]!.at
      // A short since page includes context before the first hit. If even
      // that context is newer than since, all earlier history is exhausted.
      if (!gap && req.token && req.since !== undefined && !req.to && m.older.length < REACH_MAX && at > req.since) {
        set({ first: { ...(pending.first ?? cur.first), [req.key]: true } })
      }
      set(!gap && at < start ? { historyStart: { ...starts, [req.key]: at } } : {})
    } else set({})
    if (req) {
      emitOlder({
        key: req.key, ...(req.token && { token: req.token }),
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
      return take({ kind: m.kind, doc, created: m.created } as unknown as Change)
    }
    const map = maps[m.kind] as Map<string, { id: string }>
    if ("gone" in m) {
      const goneDoc = map.get(m.gone)
      map.delete(m.gone)
      if (m.kind === "task" && goneDoc) dirtyTaskQuests.add((goneDoc as Task).quest)
      else if (m.kind === "leader") leaderMapDirty = true
      else if (m.kind === "project") projectMapDirty = true
      else if (m.kind === "user") {
        if (liveMe && liveMe.id === m.gone) {
          liveMe = { ...liveMe, inboxSnoozes: undefined }
          set({ me: liveMe })
        }
        refreshMarks()
      }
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
      } else if (m.kind === "leader") leaderMapDirty = true
      else if (m.kind === "project") projectMapDirty = true
      if (m.kind === "user") {
        if (liveMe && m.doc.id === liveMe.id) {
          // A replacement (including a patch with a dropped field) can remove every reminder.
          liveMe = { ...liveMe, ...m.doc, role: liveMe.role, inboxSnoozes: m.doc.inboxSnoozes }
          set({ me: liveMe })
          if (typeof m.doc.feast === "number" && m.doc.feast !== (old as User | undefined)?.feast) emitFeast(m.doc.feast)
        }
        refreshMarks()
      }
      if (greeted) {
        const moments = m.kind === "quest" ? questMoments(old as Quest | undefined, m.doc, maps.quest.values(), m.doc.hero ? maps.leader.get(m.doc.hero)?.name : undefined,
          (old as Quest | undefined)?.state !== m.doc.state || !!(old as Quest | undefined)?.short !== !!m.doc.short ? [...maps.task.values()].filter(t => t.quest === m.doc.id) : undefined,
          maps.project.get(m.doc.project)?.live, m.created === true)
          : m.kind === "task" ? taskMoments(old as Task | undefined, m.doc, maps.quest.get(m.doc.quest), [...maps.task.values()].filter(t => t.quest === m.doc.quest))
          : m.kind === "leader" ? leaderMoments(old as Leader | undefined, m.doc) : []
        for (const x of moments) emitMoment(x)
      }
    }
    dirty.add(m.kind)
    set({})
  }
}

export let retryConnection = () => {}
if (typeof window !== "undefined" && typeof document !== "undefined" && typeof WebSocket !== "undefined") {
  retryConnection = connect({
    mark: () => mark,
    receive: (data, ready) => take(JSON.parse(data), ready),
    ready: socket => { ws = socket },
    lost: () => {
      ws = undefined
      onClose()
      unanswered()
      dropAsked()
    },
    report: outage => {
      const state = outage.status === 401 ? "locked" : outage.status === 403 ? "nogod" : "closed"
      if (state !== "closed") {
        // Access was revoked. Re-enter through the gate with a full snapshot, never replay
        // against the previous person's documents.
        mark = ""
        liveMe = undefined
        forgetSaying()
        for (const k of names) { maps[k].clear(); dirty.add(k) }
        questFrontier.clear()
        setServerEtaModels(undefined)
        rebuildAllTaskQuests = leaderMapDirty = projectMapDirty = true
        set({ seen: false, me: undefined, here: {}, home: undefined, first: {}, moreQuests: {}, historyStart: {}, wrong: "", note: "", skillsWaiting: undefined, store: undefined })
        useLiveStore.setState({ marks: new Map(), ownUse: undefined })
      }
      set({ state, outage })
    },
  })
}

/** Loads the next batch (or all remaining) older finished quests on demand. */
export async function loadOlderQuests(opts: { project?: string; limit?: number; all?: boolean } = {}): Promise<Answer> {
  if (opts.project) {
    const frontier = questFrontier.get(opts.project)
    return change("quests.older", {
      project: opts.project,
      ...(frontier && { before: frontier.at, beforeId: frontier.id }),
      ...(opts.limit !== undefined && { limit: opts.limit }),
      ...(opts.all && { all: true }),
    }, 15_000)
  }
  const more = useLiveStore.getState().moreQuests ?? {}
  const projects = Object.entries(more).filter(([, n]) => n > 0).map(([pid]) => pid)
  if (!projects.length) return { ok: true }
  const results = await Promise.all(projects.map(project => loadOlderQuests({ project, limit: opts.limit, all: opts.all })))
  return results.find(r => !r.ok) ?? { ok: true }
}

/** Loads a single older finished quest (and its tasks/tavern/media) on demand when opened by link. */
export function loadQuestById(id: string, project?: string): Promise<Answer> {
  return change("quests.older", { id, ...(project && { project }) }, 10_000)
}

const HIDDEN_ORDERS = new Set(["quest", "tavern", "memory.add", "brainstorm"])
const QUIET_ORDERS = new Set(["typing", "look", "push.look", "search", "quests.older", "home.list", "home.read", "home.history", "home.refresh", "skills.list", "skills.text", "skills.gateway", "agent.list", "watch.servers"])

/** Takes keys out of what goes to a God or a leader, and says so. */
function clean(name: string, x: object) {
  const body = x as Record<string, unknown>, field = HIDDEN_ORDERS.has(name) ? "text" : name === "project" ? "routing" : ""
  if (!field || typeof body[field] !== "string") return body
  const text = hide(body[field])
  if (text === body[field]) return body
  notice(HIDDEN_NOTICE)
  return { ...body, [field]: text }
}

type RetryPreviewIntercept = {
  order: (x: object) => boolean
  change: (x: object, ms: number) => Promise<Answer>
}
let retryPreviewIntercept: RetryPreviewIntercept | undefined
export function registerRetryPreview(handler: RetryPreviewIntercept | undefined) {
  retryPreviewIntercept = handler
}
const isRetryQuestOrder = (name: string, x: object) => name === "quest" && (x as { what?: unknown }).what === "again"

// Local correlation only. Retain FIFO identity even after a caller times out.
function sendOrder(name: string, x: object = {}, token?: symbol) {
  const action = x as { id?: string; what?: string; quest?: string; question?: string }
  if (name === "answer") {
    const quest = maps.quest.get(action.quest ?? "")
    if (!canAnswerQuest(liveMe, quest && maps.project.get(quest.project), quest, action.question)) return false
  }
  if (name === "quest" && action.what === "push") {
    const quest = maps.quest.get(action.id ?? "")
    const project = quest && maps.project.get(quest.project)
    if (!liveMe || !quest || quest.state !== "push?" || quest.wants || !project || project.archived ||
        !(isOwner(liveMe) || (liveMe.role === "member" && project.projectOwner && quest.may?.includes("push")))) return false
  }
  const quiet = QUIET_ORDERS.has(name)
  if (ws?.readyState !== 1) { if (!quiet) wrong("Ichor is not connected right now. Nothing was sent."); return false }
  if (!quiet) wrong("")
  const body = clean(name, x)
  const askId = name === "older" ? `o${++olderSeq}` : undefined
  try {
    ws.send(JSON.stringify({ order: name, ...body, ...(askId ? { ask: askId } : {}) }))
  } catch {
    if (!quiet) wrong("Ichor is not connected right now. Nothing was sent.")
    return false
  }
  if (name === "older" && askId) {
    const o = body as { project?: string; before?: number; to?: string; since?: number; questChat?: string }
    const key = typeof o.questChat === "string" && o.questChat ? `${o.project ?? ""}\0${o.questChat}` : (o.project ?? "")
    const timer = setTimeout(() => {
      const req = takeAsked(askId)
      if (req) emitLostOlder(req)
    }, changeTimeoutMs(30_000))
    if (typeof timer === "object") (timer as { unref?: () => void }).unref?.()
    asked.push({
      ask: askId,
      key, token,
      before: o.before,
      ...(typeof o.to === "string" && o.to ? { to: o.to } : {}),
      ...(typeof o.since === "number" && Number.isFinite(o.since) ? { since: o.since } : {}),
      timer,
    })
  }
  return true
}

/** Sends an order. False when there is no connection or when a retry waits for preview confirmation. */
export function order(name: string, x: object = {}, token?: symbol) {
  if (isRetryQuestOrder(name, x)) {
    if (ws?.readyState !== 1) { wrong("Ichor is not connected right now. Nothing was sent."); return false }
    wrong("")
    return retryPreviewIntercept ? retryPreviewIntercept.order(x) : false
  }
  return sendOrder(name, x, token)
}

/** What came of a change. `offline`: no answer, so it may have arrived or not, and sending the same again is safe. */
export type Answer = { ok: true; output?: string; watch?: WatchView } | { ok: false; why: string; offline?: boolean; cancelled?: boolean }
const answers = new Map<string, (a: Answer) => void>()
let acks = 0
const unanswered = () => { for (const f of [...answers.values()]) f({ ok: false, why: "No connection.", offline: true }) }

function sendChange(name: string, x: object = {}, ms = 8_000): Promise<Answer> {
  const socket = ws
  if (socket?.readyState !== 1) return Promise.resolve({ ok: false, why: "No connection.", offline: true })
  const ack = `c${++acks}`
  const timeoutMs = changeTimeoutMs(ms)
  return new Promise(done => {
    const end = (a: Answer) => { clearTimeout(late); answers.delete(ack); done(a) }
    const late = setTimeout(() => end({ ok: false, why: "Ichor does not answer.", offline: true }), timeoutMs)
    answers.set(ack, end)
    try {
      socket.send(JSON.stringify({ ...clean(name, x), ...((name === "rent.console" || name === "brainstorm" || name === "quest.retryPreview" || name === "skills.draft" || name === "project.delete") && { ticket: ack }), order: name, ack }))
    } catch {
      end({ ok: false, why: "No connection.", offline: true })
    }
  })
}

/** Sends an order and waits for what Ichor says to it. A refusal is told only here, not in the general notice. */
export function change(name: string, x: object = {}, ms = 8_000): Promise<Answer> {
  if (isRetryQuestOrder(name, x)) {
    if (ws?.readyState !== 1) return Promise.resolve({ ok: false, why: "No connection.", offline: true })
    if (!retryPreviewIntercept) return Promise.resolve({ ok: false, why: "Retry preview is unavailable right now. Nothing was sent." })
    return retryPreviewIntercept.change(x, ms)
  }
  return sendChange(name, x, ms)
}

/** Sends a quest retry order only after explicit confirmation in RetryPreviewHost. */
export function confirmQuestRetryOrder(x: { id: string; what: "again"; confirmation: string; [key: string]: unknown }) {
  if (x.what !== "again" || typeof x.confirmation !== "string" || !x.confirmation.trim()) return false
  return sendOrder("quest", x)
}

/** Sends a quest retry change only after explicit confirmation in RetryPreviewHost. */
export function confirmQuestRetryChange(
  x: { id: string; what: "again"; confirmation: string; [key: string]: unknown },
  ms = 8_000,
): Promise<Answer> {
  if (x.what !== "again" || typeof x.confirmation !== "string" || !x.confirmation.trim()) {
    return Promise.resolve({ ok: false, why: "Review the retry preview before trying again." })
  }
  return sendChange("quest", x, ms)
}

// Keep the private sheet and its receipt adapter out of the initial page.
export const subscribeAdmin: import("./game/admin-model.ts").AdminSubscribe = (listener, scope) => {
  let gone = false, off: (() => void) | undefined
  void import("./admin-channel.ts").then(channel => {
    if (!gone) off = channel.subscribeAdmin(listener, scope)
  })
  return () => { gone = true; off?.() }
}
export const sendAdmin: import("./game/admin-model.ts").AdminSend = async action =>
  (await import("./admin-channel.ts")).sendAdmin(action)
export { subscribeAdminProgress, type AdminProgress } from "./admin-progress.ts"
