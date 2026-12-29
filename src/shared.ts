/** The chat of each God, shared by all who belong to it: what each of them sees, who is here, who writes, and the live connection. */
// The page does not talk to TerraScale itself: TerraScale has no access rules for single documents, so a member's token could
// read every workspace. The server holds the live store and sends each socket only what that user may see.
import { captureAdminNote } from "./admin/intake.ts"
import { affectedAnswers, answerRevision } from "./conversation-answer-feed.ts"
import { localOutcomes } from "./conversation-target.ts"
import { belongs, myGod } from "./access.ts"
import { agentsOfQuest, turnsOfProject } from "./agents.ts"
import { requireChatQuest } from "./god/quest-chat.ts"
import { live, type Me } from "./auth.ts"
import { isSecretPath } from "./changes.ts"
import { cut, fitCites, formatChangeWhere, MAX_CITE_CHARS, MAX_CITE_NOTE, MAX_CITES, MAX_CITES_TOTAL, standsInMarkdown } from "./cite.ts"
import { CHAT_PAGE as PAGE, REACH_MAX } from "./chat-history.ts"
import { freshNote } from "./fresh-notes.ts"
import { wish } from "./god.ts"
import { affectedQuests } from "./attribution-feed.ts"
import { questAttribution } from "./quest-attribution.ts"
import { changedQuest, mark, missed, told, toldOwner, unchangedOwnerQuest } from "./feed.ts"
import { personalSnoozes } from "./inbox-snooze-store.ts"
import { read as readMedia } from "./media.ts"
import { forOwner, hasPersonalFields } from "./owner-view.ts"
import { inside, isMember, member, roleOf, seen, type Seen } from "./member.ts"
import type { OwnUse } from "./own-use.ts"
import { rentalRecovery } from "./rent-recovery.ts"
import { isPureServerTelemetry, telemetryMoved } from "./servers.ts"
import { acceptConversationReply } from "./conversation-answer.ts"
import { acceptProjectReply, answerAgentQuestion } from "./project-answer.ts"
import { hiddenDoc, inTrash, projectOf, trashMark } from "./project-trash.ts"
import { pendingPrompts } from "./project-prompts.ts"
import { previewDoc } from "./report-preview.ts"
import { matchesProof } from "./proof-passages.ts"
import { matchesTimeline } from "./quest-timeline.ts"
import { noteTarget } from "./question-target.ts"
import { snippet } from "./reply.ts"
import { questionVersion } from "./question-version.ts"
import { hide } from "./secret.ts"
import { all, ensureMedia, get, listen, newId } from "./store.ts"
import { buildForecast } from "./eta/forecast.ts"
import { serializeEtaModel, type WireEtaModel } from "./eta/wire.ts"
import { isProofMedia } from "./proof-media.ts"
import { isFinishedQuest, selectOlderQuests, windowDocs } from "./quest-window.ts"
import { kinds } from "./schema.ts"
import type { AgentRun, Change, Cite, CiteChange, Docs, Kind, Leader, LogoFile, Media, Message, Quest, ReplyRef, Server, Task, Tavern, User } from "./types.ts"

const REACH_BEFORE = 20

// --- What somebody may see ---

/** What a member gets of a document: undefined for nothing. What it holds is decided in `member.ts`. */
export function partOf(s: Seen, kind: Kind, doc: Docs[Kind]): { id: string } | undefined {
  if (kind === "user" && doc.id === s.me.id) {
    const { id, name, email, role, at, seen, feast, looked, godCaptionStyle } = doc as Docs["user"]
    return { id, name, email, role, at, seen, ...(feast !== undefined && { feast }), ...(looked !== undefined && { looked }),
      ...("session" in s.me && typeof s.me.session === "string" &&
        personalSnoozes({ id, owner: false, session: s.me.session }, doc as User)),
      ...(godCaptionStyle !== undefined && { godCaptionStyle }) } as Docs["user"]
  }
  return member(s, kind, doc)
}

export const mayRead = (me: Me, media: string) => { const m = get("media", media); return m && !inTrash(m.project) && (me.owner || partOf(seen(me), "media", m)) ? m : undefined }
export const mayReadAsync = async (me: Me, media: string) => { await ensureMedia(media); return mayRead(me, media) }

/** A logo file that this user may fetch for a workspace, or undefined when they may not. */
export function maySeeLogo(me: Me, projectId: string, logoId: string): LogoFile | undefined {
  const logo = get("project", projectId)?.logo
  if (!logo || inTrash(projectId) || (!me.owner && !seen(me).gods.has(projectId))) return
  return [logo.show, logo.icon, logo.found, logo.own, ...(logo.list ?? [])].find(f => f?.id === logoId)
}

/** Read-only owner previews use the owner feed, but never inherit private deadline data. */
export function hiddenDeadlineMessage(me: Me, id: string) {
  return me.trying && id.startsWith("deadline-alert-")
}

function previewQuest(q: Quest) {
  const { deadline, deadlineRev, deadlineAlert, ...visible } = q
  return visible
}

/** One document as this user may see it, or undefined when they may not. */
export function view<K extends Kind>(me: Me, kind: K, doc: Docs[K]): Docs[K] | undefined {
  if (hiddenDoc(kind, doc)) return
  // What Ichor tells the God about a stuck quest never leaves the server, not even for the owner.
  if (kind === "message" && ((doc as Message).wake || hiddenDeadlineMessage(me, doc.id))) return
  if (!me.owner) return partOf(seen(me), kind, doc) as Docs[K] | undefined
  if (kind === "user") return ownerDoc(kind, doc, me)
  if (kind === "message") return forOwner(kind, doc, me.id)
  return kind === "quest" ? ownerQuest(me.trying ? previewQuest(doc as Quest) : doc as Quest) as Docs[K] : doc
}

function newest(messages: Message[], owner: boolean, owned?: ReadonlySet<string>) {
  const pending = owned?.size ? pendingPrompts(owned) : undefined
  const count = new Map<string, number>()
  return messages.sort((a, b) => b.at - a.at).filter(m => {
    // Keep a bounded preview across all quest chats without displacing workspace history.
    const key = m.questChat ? m.project + "\0chat" : m.project
    const n = (count.get(key) ?? 0) + 1
    count.set(key, n)
    return n <= PAGE || pending?.(m) || (owner && (freshNote(m) || m.suggest?.state === "open"))
  }).reverse()
}

function ownerQuest(q: Quest): Quest {
  const { attribution: _, ...shown } = forOwner("quest", q)
  const attribution = questAttribution(q, m => m.project === q.project && !m.wake, id => !!get("user", id))
  return attribution.length ? { ...shown, attribution } : shown
}

function ownerDoc<K extends Kind>(kind: K, doc: Docs[K], viewer?: Me): Docs[K] {
  if (kind === "server" && viewer?.owner && !viewer.trying) {
    const offer = rentalRecovery(doc as Server)
    if (offer) return { ...doc, rentalRecovery: offer }
  }
  if (kind === "user" && viewer?.id === doc.id) {
    return { ...forOwner(kind, doc, viewer?.id), ...personalSnoozes(viewer, doc as User) }
  }
  return previewDoc(kind, kind === "quest" ? ownerQuest(doc as Quest) as Docs[K] : forOwner(kind, doc, viewer?.id))
}

/** Every document that somebody starts with (trimmed to recent messages, open + recent finished quests, and non-proof media). */
export function docsFor(me: Me): { [K in Kind]: Docs[K][] } {
  const docs = visibleDocs(me)
  docs.message = newest(docs.message, me.owner, me.owner ? undefined : seen(me).owned)
  const win = windowDocs({
    quests: docs.quest,
    tasks: docs.task,
    tavern: docs.tavern,
    messages: docs.message,
    media: docs.media,
  })
  docs.quest = win.quests
  docs.task = win.tasks
  docs.tavern = win.tavern
  docs.media = win.media
  return docs
}

function visibleDocs(me: Me) {
  const s = me.owner ? undefined : seen(me)
  return Object.fromEntries(kinds.map(k => {
    let docs: Docs[Kind][] = (all(k) as Docs[Kind][]).filter(d => !hiddenDoc(k, d))
    if (k === "message") docs = (docs as Message[]).filter(m => !m.wake && !hiddenDeadlineMessage(me, m.id))
    if (k === "media") docs = (docs as Media[]).filter(m => !isProofMedia(m))
    if (me.trying && k === "quest") docs = (docs as Quest[]).map(previewQuest)
    if (s) docs = docs.flatMap(d => { const v = partOf(s, k, d) as Docs[Kind] | undefined; return v ? [previewDoc(k, v)] : [] })
    else docs = docs.map(d => ownerDoc(k, d, me))
    return [k, docs]
  })) as unknown as { [K in Kind]: Docs[K][] }
}

/** Synchronously projects already-loaded non-proof media referenced by a set of messages or quests. */
export function mediaForDocsSync(me: Me, rows: readonly { media?: string[] }[]): Media[] {
  const ids = new Set<string>()
  for (const row of rows) if (row.media) for (const id of row.media) ids.add(id)
  if (!ids.size) return []
  const s = me.owner ? undefined : seen(me)
  const out: Media[] = []
  for (const id of ids) {
    const raw = get("media", id)
    if (!raw || isProofMedia(raw)) continue
    const shown = s ? partOf(s, "media", raw) as Media | undefined : ownerDoc("media", raw, me)
    if (shown) out.push(previewDoc("media", shown))
  }
  return out
}

/** Loads and projects any visible non-proof media referenced by a set of messages or quests. */
export async function mediaForDocs(me: Me, rows: readonly { media?: string[] }[]): Promise<Media[]> {
  const ids = new Set<string>()
  for (const row of rows) if (row.media) for (const id of row.media) ids.add(id)
  if (!ids.size) return []
  const s = me.owner ? undefined : seen(me)
  const out: Media[] = []
  for (const id of ids) {
    const raw = await ensureMedia(id)
    if (!raw || isProofMedia(raw)) continue
    const shown = s ? partOf(s, "media", raw) as Media | undefined : ownerDoc("media", raw, me)
    if (shown) out.push(previewDoc("media", shown))
  }
  return out
}

export type OlderQuestsReply = {
  project?: string
  id?: string
  quests: Quest[]
  tasks: Task[]
  tavern: Tavern[]
  media: Media[]
  remainingByProject: Record<string, number>
}

/** Loads older finished quests (or a single quest by ID) on demand, along with their tasks, tavern notes, and attached media. */
export async function olderQuests(
  me: Me,
  opts: { project?: string; id?: string; before?: number; beforeId?: string; limit?: number; all?: boolean },
  socket?: unknown,
): Promise<OlderQuestsReply> {
  const project = opts.project ? myGod(me, opts.project).id : undefined
  const s = me.owner ? undefined : seen(me)
  const allVisibleQuests: Quest[] = []
  for (const raw of all("quest")) {
    if (inTrash(raw.project) || (project && raw.project !== project)) continue
    const base = me.trying ? previewQuest(raw) : raw
    const shown = s ? partOf(s, "quest", base) as Quest | undefined : ownerDoc("quest", base, me)
    if (shown) allVisibleQuests.push(s ? previewDoc("quest", shown) : shown)
  }
  const { picked, remainingByProject } = selectOlderQuests(allVisibleQuests, { ...opts, project })
  const pickedIds = new Set(picked.map(q => q.id))
  const tasks: Task[] = []
  const tavern: Tavern[] = []
  if (pickedIds.size) {
    for (const raw of all("task")) {
      if (!pickedIds.has(raw.quest)) continue
      const shown = s ? partOf(s, "task", raw) as Task | undefined : ownerDoc("task", raw, me)
      if (shown) tasks.push(s ? previewDoc("task", shown) : shown)
    }
    for (const raw of all("tavern")) {
      if (!raw.quest || !pickedIds.has(raw.quest)) continue
      const shown = s ? partOf(s, "tavern", raw) as Tavern | undefined : ownerDoc("tavern", raw, me)
      if (shown) tavern.push(s ? previewDoc("tavern", shown) : shown)
    }
  }
  const media = await mediaForDocs(me, picked)
  const peer = socket !== undefined ? peerBySocket.get(socket) : undefined
  if (peer) {
    for (const id of pickedIds) peer.deferredQuests?.delete(id)
    peer.rememberExtra?.(picked, tasks, tavern, media)
  }
  return {
    ...(project && { project }),
    ...(opts.id && { id: opts.id }),
    quests: picked,
    tasks,
    tavern,
    media,
    remainingByProject,
  }
}

/** The page before, of the chat of one God.
 *  When `to` names a message to reach, brings everything from a little before it up to `before`, without a gap, at most 5,000.
 *  When `since` gives a time, brings everything from a little before the first message with `at > since` up to `before`, newest 5,000 if more. */
export function older(me: Me, project: string, before: number, to?: string, since?: number, questChat?: string): Message[] {
  const p = myGod(me, project).id, s = me.owner ? undefined : seen(me)
  if (questChat !== undefined && (!me.owner || get("quest", questChat)?.project !== p)) return []
  const chat = all("message").flatMap(m => m.wake || hiddenDeadlineMessage(me, m.id) || m.project !== p || m.questChat !== questChat ? [] : s ? (partOf(s, "message", m) as Message | undefined) ?? [] : forOwner("message", m))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  if (!to && since === undefined) return chat.filter(m => m.at < before).slice(-PAGE)
  const hit = chat.findIndex(m => to ? m.id === to : m.at > since!)
  if (hit < 0) return []
  const start = Math.max(0, hit - REACH_BEFORE), cut = chat.findIndex(m => m.at > before)
  const upTo = cut < 0 ? chat.length : cut
  if (to) return chat.slice(start, Math.min(Math.max(upTo, hit + 1), start + REACH_MAX))
  return start >= upTo ? [] : chat.slice(Math.max(start, upTo - REACH_MAX), upTo)
}

// --- Sockets, who is here and who writes: in memory only ---

type Peer = {
  me: Me
  send(text: string): void
  close(): void
  see(c: Change, text: () => string): void
  socket?: unknown
  watchServers?: boolean
  deferredQuests?: Set<string>
  rememberExtra?: (quests: Quest[], tasks: Task[], tavern: Tavern[], media: Media[]) => void
}
const peers = new Set<Peer>()
const peerBySocket = new Map<unknown, Peer>()
const serverWatchers = new Map<unknown, { me: Me; send(text: string): void }>()
const watcherListeners = new Set<(count: number) => void>()
const lastBroadcastServer = new Map<string, Server>()
const typed = new Map<string, number>()
const TYPING_MS = 4_000

function reminderAccount(me: Me, change: Change) {
  if (!["quest", "message", "project", "user"].includes(change.kind)) return
  const user = get("user", me.id)
  return user?.inboxSnoozes?.length ? user : undefined
}

const mayWatchServers = (me: Me) => me.owner || isMember(me)
const isWatchingPeer = (p: Peer) => !!(p.watchServers || (p.socket !== undefined && serverWatchers.has(p.socket))) && mayWatchServers(p.me)

export function serverWatcherCount(): number {
  const seenSockets = new Set<unknown>()
  let count = 0
  for (const p of peers) {
    if (!isWatchingPeer(p)) continue
    if (p.socket !== undefined) seenSockets.add(p.socket)
    count++
  }
  for (const [sock, entry] of serverWatchers) {
    if (!mayWatchServers(entry.me) || seenSockets.has(sock)) continue
    count++
  }
  return count
}

let lastWatcherCount = 0
function notifyServerWatchers() {
  const count = serverWatcherCount()
  if (count === lastWatcherCount) return
  lastWatcherCount = count
  for (const fn of watcherListeners) {
    try { fn(count) } catch (e) { console.error("A server watcher listener failed", e) }
  }
}

export function onServerWatchersChange(fn: (count: number) => void) {
  watcherListeners.add(fn)
  return () => { watcherListeners.delete(fn) }
}

const socketSender = (socket: unknown, peer?: Peer, fallback?: (text: string) => void) =>
  fallback ?? peer?.send ?? (socket && typeof (socket as { send?: unknown }).send === "function"
    ? (t: string) => (socket as { send(t: string, compress?: boolean): void }).send(t, t.length > 128)
    : undefined)

/** Subscribes or unsubscribes a socket from live server & container telemetry. Never subscribes guests. */
export function setWatchServers(socket: unknown, on: boolean, me?: Me, send?: (text: string) => void): boolean {
  const peer = socket !== undefined ? peerBySocket.get(socket) : undefined
  const who = peer?.me ?? me
  if (on && (!who || !mayWatchServers(who))) {
    if (peer) peer.watchServers = false
    if (socket !== undefined) serverWatchers.delete(socket)
    notifyServerWatchers()
    return false
  }
  if (peer) peer.watchServers = on
  if (socket !== undefined && socket !== null) {
    if (on && who) {
      const sockSend = socketSender(socket, peer, send)
      if (sockSend) serverWatchers.set(socket, { me: who, send: sockSend })
    } else {
      serverWatchers.delete(socket)
    }
  }
  notifyServerWatchers()
  return on
}

export function unwatchServers(socket: unknown) {
  if (socket === undefined) return
  const peer = peerBySocket.get(socket)
  if (peer) peer.watchServers = false
  serverWatchers.delete(socket)
  notifyServerWatchers()
}

export function watchingServers(socket: unknown): boolean {
  if (socket === undefined) return false
  const peer = peerBySocket.get(socket)
  if (peer) return isWatchingPeer(peer)
  const entry = serverWatchers.get(socket)
  return !!entry && mayWatchServers(entry.me)
}

/** Sends `{ own }` ONLY to sockets currently watching the Servers page (never to guests). */
export function broadcastOwn(own: OwnUse) {
  const text = JSON.stringify({ own })
  const sentSockets = new Set<unknown>()
  for (const p of [...peers]) {
    if (!isWatchingPeer(p)) continue
    if (p.socket !== undefined) sentSockets.add(p.socket)
    try { p.send(text) } catch (e) { console.error("A socket missed own use", e); p.close() }
  }
  for (const [sock, entry] of [...serverWatchers]) {
    if (sentSockets.has(sock) || !mayWatchServers(entry.me)) continue
    try { entry.send(text) } catch (e) { console.error("A socket missed own use", e) }
  }
}

/** Immediately sends the latest `{ own }` snapshot to one subscribed socket. */
export function sendOwnSnapshot(socket: unknown, own: OwnUse | undefined, me?: Me) {
  if (!own || socket === undefined) return
  const peer = peerBySocket.get(socket)
  const entry = serverWatchers.get(socket)
  const who = peer?.me ?? entry?.me ?? me
  if (!who || !mayWatchServers(who)) return
  const send = socketSender(socket, peer, entry?.send)
  if (!send) return
  try { send(JSON.stringify({ own })) } catch (e) { console.error("A socket missed own snapshot", e) }
}

/** Immediately sends current visible server documents (with fresh member `other` counts) to one socket. */
export function sendServerSnapshot(socket: unknown, me?: Me) {
  if (socket === undefined) return
  const peer = peerBySocket.get(socket)
  const entry = serverWatchers.get(socket)
  const who = peer?.me ?? entry?.me ?? me
  if (!who || !mayWatchServers(who)) return
  const send = socketSender(socket, peer, entry?.send)
  if (!send) return
  const s = who.owner ? undefined : seen(who)
  for (const srv of all("server")) {
    const doc = s ? partOf(s, "server", srv) : ownerDoc("server", srv, who)
    if (!doc) continue
    try { send(JSON.stringify({ kind: "server", doc })) } catch (e) { console.error("A socket missed server snapshot", e) }
  }
}

/** What one member was told, so that what is taken away is said to be gone. */
function memberFeed(me: Me, send: (text: string) => void, parts: boolean, onDemoted?: () => void) {
  const cards = new Map<string, string>()
  const olderAnswers = new Set<string>()
  const rememberCard = (m: Message) => {
    if (m.question && m.quest) cards.set(m.id, m.quest)
    else cards.delete(m.id)
  }
  const known = new Map<string, { kind: Kind; id: string; text: string }>()
  const tell = (kind: Kind, doc: { id: string }, created?: true) => {
    const shown = previewDoc(kind, doc as Docs[Kind])
    const text = JSON.stringify(shown), key = `${kind} ${shown.id}`, old = known.get(key)?.text
    if (old === text) return
    if (kind === "message") rememberCard(shown as Message)
    known.set(key, { kind, id: shown.id, text })
    send(told(kind, shown, parts ? old : undefined, text, created))
  }
  const gone = (kind: Kind, id: string) => {
    if (kind === "message") cards.delete(id)
    const wasAnswer = kind === "message" && olderAnswers.delete(id)
    if (known.delete(`${kind} ${id}`) || wasAnswer) send(JSON.stringify({ kind, gone: id }))
  }
  const look = (s: Seen, kind: Kind, id: string, doc: Docs[Kind] | undefined, created?: true) => {
    const view = doc && partOf(s, kind, doc)
    view ? tell(kind, view, created) : gone(kind, id)
  }
  // Which Gods and people they have. When that changes, all that was told is looked at again.
  const reach = (s: Seen) => JSON.stringify([me.id, [...s.gods].map(id => [id, get("project", id)?.members]), [...(s.owned ?? [])], [...s.people], s.unnamed?.source])
  let previous = seen(me), had = reach(previous), role = roleOf(me)
  return {
    // A page can hold a promotion received after its last mark, even if demoted or taken out before returning. A God that
    // they left is not in `gods`, so every change of people counts. The page gets only a hash of it.
    sees: () => had + role + JSON.stringify([all("project").flatMap(p => p.peopleRev ? [[p.id, p.peopleRev]] : []).sort(), [...previous.gods].map(id => answerRevision(id)), [...cards.keys()].sort()]),
    scan(messages: Message[]) {
      for (const m of messages) {
        if (m.question) rememberCard(m)
        // History fetched separately may still need a removal when the question becomes private.
        if (m.conversationAnswer) olderAnswers.add(m.id)
      }
    },
    /** Keep only the snapshot and any older messages actually sent in a delta. */
    remember(docs: ReturnType<typeof visibleDocs>, extra?: { id: string }[]) {
      for (const m of docs.message) olderAnswers.delete(m.id)
      for (const m of extra ?? []) known.set(`message ${m.id}`, { kind: "message", id: m.id, text: JSON.stringify(m) })
      for (const k of kinds) for (const doc of docs[k]) known.set(`${k} ${doc.id}`, { kind: k, id: doc.id, text: JSON.stringify(doc) })
    },
    rememberDocs(kind: Kind, docs: { id: string }[]) {
      for (const doc of docs) known.set(`${kind} ${doc.id}`, { kind, id: doc.id, text: JSON.stringify(doc) })
    },
    see(c: Change) {
      const s = seen(me)
      const has = c.kind === "project" || c.kind === "user" ? reach(s) : had
      // A God decides what else is seen: look again at all that was told, and at all there is now.
      if (has !== had) {
        had = has
        // Older pages fetched separately can still be in the browser after reconnect.
        for (const m of all("message")) {
          if (known.has(`message ${m.id}`) || !previous.gods.has(m.project)) continue
          if (!s.gods.has(m.project) && partOf(previous, "message", m)) {
            olderAnswers.delete(m.id)
            send(JSON.stringify({ kind: "message", gone: m.id }))
          } else if (m.projectAnswerTo && previous.owned?.has(m.project) && !s.owned?.has(m.project)) look(s, "message", m.id, m)
        }
        const docs = docsFor(me)
        const recent = new Set(docs.message.map(m => m.id))
        for (const x of [...known.values()]) {
          const m = x.kind === "message" && get("message", x.id)
          if (m && m.asks && !m.to && previous.owned?.has(m.project) && !s.owned?.has(m.project) && !recent.has(x.id)) gone(x.kind, x.id)
          else look(s, x.kind, x.id, get(x.kind, x.id))
        }
        previous = s
        for (const k of kinds) for (const doc of docs[k]) if (!known.has(`${k} ${doc.id}`)) tell(k, doc)
        if (role !== roleOf(me)) {
          role = roleOf(me)
          send(JSON.stringify({ role }))
          if (role === "guest") onDemoted?.()
        }
      } else if ("gone" in c) { gone(c.kind, c.gone); if (c.kind === "message" || c.kind === "quest") for (const q of all("quest")) if (s.gods.has(q.project)) look(s, "quest", q.id, q) }
      else look(s, c.kind, c.doc.id, c.doc, c.created)
      const account = reminderAccount(me, c)
      if (account) look(s, "user", me.id, account)
      // A card's visibility and safe text depend on the current quest, even if its message did not change.
      if (c.kind === "quest" && s.owned?.size) {
        const id = "gone" in c ? c.gone : c.doc.id
        if (!("gone" in c) && c.doc.questions?.some(x => x.state === "open") && s.owned.has(c.doc.project)) {
          for (const m of all("message")) if (m.quest === id && m.question && m.project === c.doc.project) look(s, "message", m.id, m)
        } else {
          for (const [mid, quest] of cards) if (quest === id) gone("message", mid)
        }
      }
    },
  }
}

/** A socket joins. It gets its documents now, or with the mark of before only what it missed, and every change that it may see afterwards. */
export function connect(me: Me, send: (text: string) => void, close: () => void, since?: string | null, socket?: unknown) {
  // A page of an older version says no `since`, and gets whole documents.
  const parts = typeof since === "string"
  let peerRef: Peer | undefined
  const onDemoted = () => {
    if (peerRef) peerRef.watchServers = false
    if (socket !== undefined) serverWatchers.delete(socket)
    notifyServerWatchers()
  }
  const feed = me.owner ? undefined : memberFeed(me, send, parts, onDemoted)
  const docs = visibleDocs(me)
  const user = docs.user.find(u => u.id === me.id)
  let reminders = JSON.stringify(user?.inboxSnoozes)
  const refreshReminders = (c: Change) => {
    const account = reminderAccount(me, c)
    if (!account) return
    const doc = ownerDoc("user", account, me)
    const next = JSON.stringify(doc.inboxSnoozes)
    if (next !== reminders) send(JSON.stringify({ kind: "user", doc }))
    reminders = next
  }
  const deferredQuests = new Set<string>()
  const sendFullForOwner = <K extends Kind>(kind: K, doc: Docs[K]) => {
    const shown = me.trying && kind === "quest" ? ownerDoc("quest", previewQuest(doc as Quest), me) : ownerDoc(kind, doc, me)
    send(JSON.stringify({ kind, doc: shown }))
  }
  const peer: Peer = {
    me,
    send,
    close,
    socket,
    deferredQuests,
    rememberExtra: feed
      ? (quests, tasks, tavern, media) => {
          feed.rememberDocs("quest", quests)
          feed.rememberDocs("task", tasks)
          feed.rememberDocs("tavern", tavern)
          feed.rememberDocs("media", media)
        }
      : undefined,
    see(c, text) {
      if (c.kind === "media" && "doc" in c && isProofMedia(c.doc)) return
      if (c.kind === "quest") {
        const qid = "gone" in c ? c.gone : c.doc.id
        if (deferredQuests.has(qid)) {
          deferredQuests.delete(qid)
          if ("gone" in c) return
          if (feed) {
            feed.see(c)
            if (!isFinishedQuest(c.doc)) {
              for (const t of all("task")) if (t.quest === qid) feed.see({ kind: "task", doc: t })
              for (const n of all("tavern")) if (n.quest === qid) feed.see({ kind: "tavern", doc: n })
            }
            return
          }
          sendFullForOwner("quest", c.doc)
          refreshReminders(c)
          if (!isFinishedQuest(c.doc)) {
            for (const t of all("task")) if (t.quest === qid) sendFullForOwner("task", t)
            for (const n of all("tavern")) if (n.quest === qid) sendFullForOwner("tavern", n)
          }
          return
        }
      }
      if (c.kind === "task" && "doc" in c && deferredQuests.has(c.doc.quest)) return
      if (c.kind === "tavern" && "doc" in c && c.doc.quest && deferredQuests.has(c.doc.quest)) return
      if (feed) return feed.see(c)
      // Only an active operator needs live offers. Keep them out of the shared replay log and preview.
      if (c.kind === "server" && "doc" in c && c.doc.rented?.state === "asleep" && !me.trying && isWatchingPeer(peer)) {
        return sendFullForOwner("server", c.doc)
      }
      if (me.trying) {
        if (c.kind === "message" && hiddenDeadlineMessage(me, "gone" in c ? c.gone : c.doc.id)) return
        if (c.kind === "quest" && "doc" in c) return send(JSON.stringify({ ...c, doc: ownerDoc("quest", previewQuest(c.doc), me) }))
      }
      // The shared owner delta never contains personal fields. Send the account its own full document.
      if (c.kind === "user" && "doc" in c && c.doc.id === me.id && hasPersonalFields(c.doc)) {
        const doc = ownerDoc("user", c.doc, me)
        reminders = JSON.stringify(doc.inboxSnoozes)
        return send(JSON.stringify({ kind: "user", doc }))
      }
      send(parts ? text() : JSON.stringify("gone" in c ? c : { ...c, doc: ownerDoc(c.kind, c.doc, me) }))
      refreshReminders(c)
    },
  }
  peerRef = peer
  // A pending message resolved while offline is no longer in newest(). Include its change in the delta.
  const sees = () => feed?.sees() ?? JSON.stringify([me.trying ? "preview" : "owner", me.id, answerRevision(), trashMark()])
  feed?.scan(docs.message)
  const less = missed(since, sees(), docs, me.owner && !me.trying, me.owner ? undefined : seen(me).gods)
  // Expiry or settlement while offline need not change the stored account.
  if (less && user?.inboxSnoozes !== undefined && !less.docs.user?.some(u => u.id === me.id))
    (less.docs.user ??= []).push(user)
  let moreQuests: Record<string, number> | undefined
  let etaModels: Record<string, WireEtaModel> | undefined
  if (feed || !less) {
    const fullQuests = docs.quest
    const fullTasks = docs.task
    docs.message = newest(docs.message, me.owner, me.owner ? undefined : seen(me).owned)
    const win = windowDocs({
      quests: fullQuests,
      tasks: fullTasks,
      tavern: docs.tavern,
      messages: docs.message,
      media: docs.media,
    })
    docs.quest = win.quests
    docs.task = win.tasks
    docs.tavern = win.tavern
    docs.media = win.media
    if (!less) {
      for (const id of win.deferredQuests) deferredQuests.add(id)
      const trimmedProjects = Object.keys(win.moreQuests)
      if (trimmedProjects.length) {
        moreQuests = win.moreQuests
        // Send compact authoritative ETA models for trimmed workspaces so browser ETAs match server /eta/seen.
        const models: Record<string, WireEtaModel> = {}
        for (const pid of trimmedProjects) {
          const f = buildForecast(fullQuests, fullTasks, pid)
          if (f) models[pid] = serializeEtaModel(f.model)
        }
        if (Object.keys(models).length) etaModels = models
      }
    }
  }
  feed?.remember(docs, less?.docs.message)
  peers.add(peer)
  if (socket !== undefined) peerBySocket.set(socket, peer)
  const tellAll = () => { for (const p of all("project")) if (belongs(me, p.id)) here(p.id) }
  return {
    user,
    start: less ? { ...less, more: true } : { docs, ...(moreQuests && { moreQuests }), ...(etaModels && { etaModels }) },
    /** Up to where this page has heard everything. */
    mark: () => mark(sees()),
    /** Says who is here, once the page has its documents. */
    greet: tellAll,
    off: () => {
      peers.delete(peer)
      if (socket !== undefined) {
        peerBySocket.delete(socket)
        serverWatchers.delete(socket)
      }
      peer.watchServers = false
      notifyServerWatchers()
      tellAll()
    },
  }
}

function broadcast(c: Change, derived = false) {
  if (c.kind === "media" && "doc" in c && isProofMedia(c.doc)) return
  if (c.kind === "message" && (!peers.size || ("doc" in c && c.doc.wake) || ("gone" in c && c.gone.startsWith("wake-")))) return
  if (c.kind === "server") {
    if ("gone" in c) lastBroadcastServer.delete(c.gone)
    else {
      const prev = lastBroadcastServer.get(c.doc.id)
      if (isPureServerTelemetry(prev, c.doc)) {
        if (!telemetryMoved(prev?.load, c.doc.load) && (c.doc.load?.at ?? 0) - (prev?.load?.at ?? 0) < 30_000) return
        lastBroadcastServer.set(c.doc.id, c.doc)
        let text: string | undefined
        const owners = { kind: "server", doc: ownerDoc("server", c.doc) } as Change
        const whole = () => (text ??= toldOwner(owners))
        for (const p of [...peers]) {
          if (!isWatchingPeer(p)) continue
          try { p.see(c, whole) } catch (e) { console.error("A socket missed a change", e); p.close() }
        }
        return
      }
      lastBroadcastServer.set(c.doc.id, c.doc)
    }
  }
  let text: string | undefined
  const owners = "gone" in c ? c : { ...c, doc: ownerDoc(c.kind, c.doc) } as Change
  const whole = () => (text ??= toldOwner(owners))
  // What was told before has to be right, also while no page of the owner is open.
  const unchanged = derived && "doc" in owners && unchangedOwnerQuest(owners.doc)
  if (!unchanged) whole()
  // An owner's page has nothing of a deleted project. What was told stays right for when it is put back.
  const hidden = "doc" in c && hiddenDoc(c.kind, c.doc)
  for (const p of [...peers]) try { if (!p.me.owner || (!unchanged && !hidden)) p.see(c, whole) } catch (e) { console.error("A socket missed a change", e); p.close() }
}

/** A project was deleted or put back: every open page of the owner loses or gets all of it at once. Members never saw it archived. */
export function projectMoved(project: string) {
  const away = inTrash(project)
  for (const p of [...peers]) {
    if (!p.me.owner) continue
    try {
      if (away) for (const kind of kinds) for (const doc of all(kind)) {
        if (projectOf(kind, doc) === project && !(kind === "media" && isProofMedia(doc as Media))) p.send(JSON.stringify({ kind, gone: doc.id }))
      }
      else for (const [kind, docs] of Object.entries(docsFor(p.me)) as [Kind, Docs[Kind][]][]) for (const doc of docs) {
        if (projectOf(kind, doc) === project) p.send(JSON.stringify({ kind, doc }))
      }
    } catch (e) { console.error("A socket missed a deleted project", e); p.close() }
  }
}

const people = new Map<string, string>()
listen(c => {
  const answers = affectedAnswers(c)
  for (const q of affectedQuests(c)) {
    changedQuest(q.id)
    broadcast({ kind: "quest", doc: q }, true)
  }
  broadcast(c)
  for (const doc of answers) broadcast({ kind: "message", doc })
  if (c.kind === "quest" && "doc" in c && c.doc.state === "delivered" && peers.size) {
    const pid = c.doc.project
    const rawQuests = all("quest").filter(q => q.project === pid)
    const rawTasks = all("task")
    const ownerModel = buildForecast(rawQuests, rawTasks, pid)
    const ownerFrame = ownerModel ? JSON.stringify({ etaModel: { project: pid, model: serializeEtaModel(ownerModel.model) } }) : undefined
    for (const p of [...peers]) {
      if (!p.deferredQuests?.size) continue
      if (p.me.owner) {
        if (ownerFrame) try { p.send(ownerFrame) } catch {}
      } else if (belongs(p.me, pid)) {
        const s = seen(p.me)
        const vq = rawQuests.flatMap(q => { const v = partOf(s, "quest", q) as Quest | undefined; return v ? [v] : [] })
        const vt = rawTasks.flatMap(t => { const v = partOf(s, "task", t) as Task | undefined; return v ? [v] : [] })
        const f = buildForecast(vq, vt, pid)
        if (f) try { p.send(JSON.stringify({ etaModel: { project: pid, model: serializeEtaModel(f.model) } })) } catch {}
      }
    }
  }
  if (c.kind === "project" && "doc" in c) {
    const now = c.doc.members?.join() ?? "", before = people.get(c.doc.id)
    people.set(c.doc.id, now)
    if (before !== undefined && before !== now) here(c.doc.id)
  }
})

export const sockets = () => [...peers].map(p => ({ me: p.me, send: p.send, close: p.close }))

/** Tells all who belong to a God who of them is here and who writes. Where the owner is alone there is nobody to tell. */
function here(project: string) {
  const p = get("project", project)
  if (!p || p.archived || (!p.members?.length && !people.get(project))) return
  const inIt = [...peers].filter(x => belongs(x.me, project))
  const users = [...new Set(inIt.map(x => x.me.id))]
  const typing = users.filter(u => (typed.get(`${project} ${u}`) ?? 0) > Date.now())
  const text = JSON.stringify({ here: { project, users, typing } })
  for (const x of inIt) x.send(text)
}

export function typing(me: Me, project: string) {
  const id = myGod(me, project).id, key = `${id} ${me.id}`
  // One word to the others is enough while it still shows.
  if ((typed.get(key) ?? 0) - Date.now() > TYPING_MS - 1_500) return
  typed.set(key, Date.now() + TYPING_MS)
  here(id)
  setTimeout(() => { if ((typed.get(key) ?? 0) <= Date.now()) { typed.delete(key); here(id) } }, TYPING_MS + 50)
}

// --- Messages ---

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** Whether a text calls somebody by @name. */
export const names = (text: string, name: string) => new RegExp(`(^|[\\s(,:;])@${literal(name)}(?![\\p{L}\\p{N}_-])`, "iu").test(text)

export type ReplyInput = { message: string; version?: string; quest?: undefined } | { quest: string; message?: undefined }
export type CiteInput = {
  message?: string
  quest?: string
  part?: string
  task?: string
  agent?: string
  turn?: number
  change?: Omit<CiteChange, "commit">
  text: string
  of?: number
  note?: string
}

/** Same sentence for missing and out-of-scope reply targets so nobody can probe. */
export const BAD_REPLY = "What you replied to is not here."
/** Same sentence for missing, out-of-scope, disallowed and non-matching cite targets so nobody can probe. */
export const BAD_CITE = "What you cited is not here."

type ResolvedTarget =
  | { kind: "message"; message: Message; visible: Message; questId?: string; project: string; from: "you" | "god"; by?: string }
  | { kind: "quest"; quest: Quest; visible: Quest; project: string; from: "quest" }

/** Shared pointer resolver used by both `re` and `cites`: enforces God scope and member visibility in one place. */
export function resolveTarget(me: Me, input: ReplyInput, project: string, badError: string, questChat?: string): ResolvedTarget {
  const s = me.owner ? undefined : seen(me)
  if (input.message !== undefined) {
    const m = get("message", input.message)
    const visible = m && !m.wake && m.project === project && m.questChat === questChat ? (s ? partOf(s, "message", m) as Message | undefined : m) : undefined
    if (!m || !visible || input.quest !== undefined || !localOutcomes(m)) throw new Error(badError)
    const q = m.quest && !m.became?.also?.length ? get("quest", m.quest) : undefined
    return { kind: "message", message: m, visible, questId: q?.project === project ? q.id : undefined, project: m.project, from: m.from, by: m.by }
  }
  const q = get("quest", input.quest!)
  const visible = q && q.project === project ? (s ? partOf(s, "quest", q) as Quest | undefined : q) : undefined
  if (!q || !visible) throw new Error(badError)
  return { kind: "quest", quest: q, visible, project: q.project, from: "quest" }
}

/** Looks up what is replied to within the chat of a God, as this user sees it, and builds the snapshot that all trust. */
export function resolveReply(me: Me, input: ReplyInput | undefined, project: string, questChat?: string): ReplyRef | undefined {
  if (!input) return undefined
  const t = resolveTarget(me, input, project, BAD_REPLY, questChat)
  if (t.kind === "message") {
    if (input.message && input.version !== undefined && (!t.visible.asks || t.visible.from !== "god"
      || input.version !== questionVersion(me.owner ? forOwner("message", t.message, me.id) : t.visible))) throw new Error(BAD_REPLY)
    return {
      message: t.message.id,
      ...(t.questId && { quest: t.questId }),
      project: t.project,
      from: t.from,
      ...(t.by && { by: t.by }),
      text: snippet(t.visible.text),
      ...(t.message.media?.length && { files: t.message.media.length }),
    }
  }
  return { quest: t.quest.id, project: t.project, from: "quest", text: snippet(t.visible.title), ...(t.quest.media?.length && { files: t.quest.media.length }) }
}

function hhmmUtc(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`
}

function messageWhere(m: Message, questId: string | undefined, s?: Seen): string {
  const time = hhmmUtc(m.at)
  let whoLabel: string
  if (m.from === "god") {
    const raw = questId ? get("quest", questId) : undefined
    const q = raw && s ? partOf(s, "quest", raw) as Quest | undefined : raw
    whoLabel = q ? `The God (Quest ${q.n}: ${snippet(q.title, 60)})` : "The God"
  } else {
    const user = m.by ? get("user", m.by) : undefined
    const other = !user?.name && m.by && (!s || s.gods.has(m.by)) ? get("project", m.by) : undefined
    whoLabel = user?.name?.trim() || (other ? `The God of ${other.name}` : "Person")
  }
  return `${whoLabel}, ${time}`
}

function questPartLabel(q: Quest, part: string): string {
  const finding = /^finding[:-](\d+)$/.exec(part)
  if (finding) {
    const f = q.findings?.find(x => x.n === Number(finding[1]))
    const round = f?.rounds.at(-1)
    return round ? `finding of the Angel in round ${round}` : "finding of the Angel"
  }
  const roundM = /^round[:-](\d+)$/.exec(part)
  if (roundM) return `Angel round ${roundM[1]}`
  const evM = /^evidence[:-](\d+)$/.exec(part)
  if (evM) return `evidence of the Angel, round ${evM[1]}`
  switch (part) {
    case "plan": return "plan"
    case "asked": return "what was asked"
    case "built": return "what was built"
    case "rounds": return q.findings?.length
      ? `finding of the Angel${q.round ? ` in round ${q.round}` : ""}`
      : `Angel round ${q.round || 1}`
    case "evidence": return "evidence of the Angel"
    case "later": return "later findings of the Angel"
    case "proof": return "proof"
    case "report": return "report"
    case "why": return "status"
    case "learned": return "learned"
    case "timeline": return "timeline"
    case "leftover": return "leftover work"
    case "party": return "party"
    case "way": return "tasks"
    case "details": return "details"
    case "shots": return "pictures"
    case "threads": return "threads"
    case "commit": return "commit"
    case "hardness": return "difficulty"
    default: return part
  }
}

function questWhere(q: Quest, part?: string, task?: Task): string {
  const head = `Quest ${q.n}: ${snippet(q.title, 80)}`
  if (task) return `${head}, task ${task.n}${task.title ? `: ${snippet(task.title, 50)}` : ""}`
  if (part) return `${head}, ${questPartLabel(q, part)}`
  return head
}

const matchesTextList = (passage: string, raw: (string | undefined)[]) => { const v = raw.filter((s): s is string => !!s && s.trim().length > 0); return v.length > 0 && standsInMarkdown(passage, v.join("\n")) }

function roundTexts(q: Quest, round?: number): (string | undefined)[] {
  const events = q.events ?? [], hasRoundEvents = events.some(e => e.what === "judge" || e.what === "back" || e.what === "passed")
  const fromEvents = events.filter(e => (e.what === "back" || e.what === "passed") && (round === undefined || (e.n ?? 1) === round)).map(e => e.why)
  const fromFindings = (q.findings ?? []).filter(f => round === undefined || f.rounds.includes(round)).flatMap(f => [f.text, f.plain])
  const fromFound = hasRoundEvents && (round !== undefined || !!q.findings?.length) ? [] : (q.found ?? []).flatMap((raw, i) => { const m = /^Round\s+(\d+)\s*:\s*(.*)$/is.exec(raw); return round === undefined || (m ? Number(m[1]) : i + 1) === round ? [(m ? m[2] : raw)!.trim()] : [] })
  return [...fromFindings, ...fromEvents, ...fromFound]
}

function memberCiteContext(me: Me, s: Seen, project: string) {
  const outputs = new Map<string, Promise<string | undefined>>(), tasks = new Map<string, Task[]>()
  let leaders: Leader[] | undefined, users: User[] | undefined
  const readOutput = async (id: string): Promise<string | undefined> => {
    const m = mayRead(me, id)
    if (!m || m.project !== project || m.type !== "text/plain") return undefined
    const file = await readMedia(m.id).catch(() => undefined)
    if (!file) return undefined
    const text = new TextDecoder().decode(file.bytes)
    return !me.owner && !get("user", m.by) ? inside(me, text) : text
  }
  return {
    output: (id: string) => { let p = outputs.get(id); if (!p) outputs.set(id, p = readOutput(id)); return p },
    tasks: (qid: string) => { let l = tasks.get(qid); if (!l) tasks.set(qid, l = all("task").flatMap(x => x.quest === qid ? (partOf(s, "task", x) as Task | undefined) ?? [] : []).sort((a, b) => a.n - b.n)); return l },
    leaders: () => (leaders ??= all("leader").flatMap(x => (partOf(s, "leader", x) as Leader | undefined) ?? [])),
    users: () => (users ??= all("user").flatMap(x => (partOf(s, "user", x) as User | undefined) ?? [])),
  }
}

async function matchesMemberQuest(passage: string, q: Quest, part: string | undefined, task: Task | undefined, ctx: ReturnType<typeof memberCiteContext>): Promise<boolean> {
  if (part === "proof") return matchesProof(passage, q, ctx.tasks(q.id), task, ctx.output)
  if (task && part) return false
  if (part === "timeline") { const leaders = ctx.leaders(); return matchesTimeline(passage, q, ctx.tasks(q.id), leaders, ctx.users(), q.hero ? leaders.find(l => l.id === q.hero) : undefined) }
  if (task) {
    return matchesTextList(passage, [
      task.title, task.plain, task.brief, task.done_means, task.result, task.summary, task.checked, task.why, ...(task.tried ?? []),
      ...(task.prove?.flatMap(p => [p.run, p.why, p.picture, p.page]) ?? []),
      ...(task.proofs?.flatMap(p => [p.what.run, p.why, p.what.picture, p.what.page]) ?? []),
    ])
  }
  const finding = part ? /^finding[:-](\d+)$/.exec(part) : null
  if (finding) { const f = q.findings?.find(x => x.n === Number(finding[1])); return !!f && matchesTextList(passage, [f.text, f.plain]) }
  if (part === "plan") return matchesTextList(passage, [q.plan?.summary, ...(q.plan?.assumed ?? []), ...(q.plan?.risks ?? []), ...(q.plan?.tests ?? [])])
  if (part === "built") return matchesTextList(passage, [q.built, q.look])
  if (part === "asked") return matchesTextList(passage, [q.title, q.goal, q.wish, ...(q.words ?? []), ...(q.better?.flatMap(b => [b.text, b.words]) ?? [])])
  if (part === "later") return matchesTextList(passage, q.findings?.filter(f => f.weight === "later").flatMap(f => [f.text, f.plain]) ?? [])
  if (part === "evidence" || (part && /^evidence[:-](\d+)$/.test(part))) return matchesTextList(passage, [...(q.evidence ?? []), ...(q.asked?.flatMap(a => [a.what, a.saw]) ?? [])])
  const roundM = part ? /^round[:-](\d+)$/.exec(part) : null
  if (part === "rounds" || roundM) return matchesTextList(passage, roundTexts(q, roundM ? Number(roundM[1]) : undefined))
  if (part === "report") return matchesTextList(passage, [q.report?.short, q.report?.text, ...(q.report?.parts?.flatMap(p => [p.title, p.text]) ?? []), ...(q.report?.suggests.flatMap(s => [s.title, s.goal]) ?? [])])
  if (part === "why") return matchesTextList(passage, [q.why, q.replanned])
  if (part === "learned") return matchesTextList(passage, [...(q.learned?.memory ?? []), ...(q.learned?.skills.flatMap(s => [s.name, s.text]) ?? [])])
  return matchesTextList(passage, [q.title, q.goal, q.plan?.summary, q.built, q.look])
}

const VIEW_TASK_RE = /^task-([1-9]\d{0,5})$/
const VIEW_OPEN_RE = /^open-([1-9]\d{0,5})$/
const VIEW_COMMIT_RE = /^commit-([0-9a-f]{7,64})$/

function agentRoleLabel(q: Quest, a: Pick<AgentRun, "role" | "n" | "round">): string {
  switch (a.role) {
    case "leader": {
      const name = q.hero ? get("leader", q.hero)?.name : undefined
      return name ? `Leader ${name}` : "Leader"
    }
    case "judge":
      return a.round ? `Angel in round ${a.round}` : "Angel"
    case "short":
      return "Short check"
    case "check":
      return a.n !== undefined ? `Check of task ${a.n}` : "Check"
    case "builder":
    case "scout":
    case "tester":
    case "repair":
      return a.n !== undefined ? `Task ${a.n}` : `${a.role[0]!.toUpperCase()}${a.role.slice(1)}`
  }
}

function agentWhere(q: Quest, a: Pick<AgentRun, "role" | "n" | "round">): string {
  return `Quest ${q.n}: ${snippet(q.title, 60)}, ${agentRoleLabel(q, a)}`
}

function isSafeChangePath(path: string): boolean {
  if (!path || path.length > 400 || path.includes("\0") || path.startsWith("/") || path.endsWith("/") || path.includes("\\")) {
    return false
  }
  if (path.split("/").some(seg => seg === "" || seg === "." || seg === "..")) return false
  if (isSecretPath(path)) return false
  return true
}

function resolveChangeCite(q: Quest, ch: Omit<CiteChange, "commit">): CiteChange {
  if (!isSafeChangePath(ch.path)) throw new Error(BAD_CITE)
  if (!Number.isInteger(ch.line) || ch.line < 1 || ch.line > 10_000_000) throw new Error(BAD_CITE)
  if (ch.to !== undefined && (!Number.isInteger(ch.to) || ch.to < ch.line || ch.to > 10_000_000)) throw new Error(BAD_CITE)
  if (ch.side !== "new" && ch.side !== "old") throw new Error(BAD_CITE)

  let commit: string | undefined
  const taskMatch = VIEW_TASK_RE.exec(ch.view)
  const openMatch = VIEW_OPEN_RE.exec(ch.view)
  const commitMatch = VIEW_COMMIT_RE.exec(ch.view)

  if (ch.view === "quest") {
    const tasks = all("task").filter(t => t.quest === q.id)
    commit = q.tip ?? q.commit ?? [...tasks].reverse().find(t => t.commit)?.commit
  } else if (taskMatch) {
    const n = Number(taskMatch[1])
    const task = all("task").find(t => t.quest === q.id && t.n === n)
    if (!task) throw new Error(BAD_CITE)
    commit = task.commit
  } else if (openMatch) {
    const n = Number(openMatch[1])
    const task = all("task").find(t => t.quest === q.id && t.n === n)
    if (!task) throw new Error(BAD_CITE)
    commit = undefined
  } else if (commitMatch) {
    commit = commitMatch[1]
  } else {
    throw new Error(BAD_CITE)
  }

  return {
    view: ch.view,
    path: ch.path,
    line: ch.line,
    ...(ch.to !== undefined && ch.to !== ch.line ? { to: ch.to } : {}),
    side: ch.side,
    ...(commit ? { commit } : {}),
  }
}

/** Resolves and validates cited passages within a God's scope as this user sees it, building server-trusted snapshots and hiding secrets. */
export async function resolveCites(me: Me, inputs: readonly CiteInput[] | undefined, project: string, questChat?: string): Promise<Cite[] | undefined> {
  if (!inputs?.length) return undefined
  if (inputs.length > MAX_CITES) throw new Error("At most 10 passages can be cited in one message.")
  const s = me.owner ? undefined : seen(me)
  const memberCtx = s ? memberCiteContext(me, s, project) : undefined
  const out: Cite[] = []

  for (const input of inputs) {
    const rawText = input.text.replace(/\r\n?/g, "\n").trim()
    if (!rawText) throw new Error(BAD_CITE)

    if ((input.agent !== undefined || input.turn !== undefined || input.change !== undefined) && !me.owner) {
      throw new Error(BAD_CITE)
    }

    let base: Omit<Cite, "text" | "of" | "note">
    if (input.turn !== undefined) {
      if (input.message !== undefined || input.quest !== undefined || input.part !== undefined || input.task !== undefined || input.agent !== undefined || input.change !== undefined) {
        throw new Error(BAD_CITE)
      }
      const p = get("project", project)
      if (!p) throw new Error(BAD_CITE)
      const turnRec = turnsOfProject(p).find(x => x.started === input.turn)
      if (!turnRec) throw new Error(BAD_CITE)
      base = {
        project: p.id,
        from: "god",
        turn: turnRec.started,
        where: `God's turn, ${hhmmUtc(turnRec.started)}`,
      }
    } else if (input.message !== undefined) {
      if (input.quest !== undefined || input.part !== undefined || input.task !== undefined || input.agent !== undefined || input.change !== undefined) {
        throw new Error(BAD_CITE)
      }
      const t = resolveTarget(me, { message: input.message }, project, BAD_CITE, questChat)
      if (t.kind !== "message") throw new Error(BAD_CITE)
      if (!me.owner && !standsInMarkdown(rawText, t.visible.text)) throw new Error(BAD_CITE)
      base = {
        message: t.message.id,
        ...(t.questId && { quest: t.questId }),
        project: t.project,
        from: t.from,
        ...(t.by && { by: t.by }),
        sourceAt: t.message.at,
        where: messageWhere(t.visible, t.questId, s),
      }
    } else if (input.quest !== undefined && input.agent !== undefined) {
      if (input.part !== undefined || input.task !== undefined || input.change !== undefined) {
        throw new Error(BAD_CITE)
      }
      const t = resolveTarget(me, { quest: input.quest }, project, BAD_CITE)
      if (t.kind !== "quest") throw new Error(BAD_CITE)
      const found = agentsOfQuest(t.quest).find(a => a.thread === input.agent)
      if (!found) throw new Error(BAD_CITE)
      base = {
        quest: t.quest.id,
        project: t.project,
        from: "quest",
        agent: found.thread,
        where: agentWhere(t.quest, found),
      }
    } else if (input.quest !== undefined && input.change !== undefined) {
      if (input.part !== undefined || input.task !== undefined) {
        throw new Error(BAD_CITE)
      }
      const t = resolveTarget(me, { quest: input.quest }, project, BAD_CITE)
      if (t.kind !== "quest") throw new Error(BAD_CITE)
      const resolvedChange = resolveChangeCite(t.quest, input.change)
      base = {
        quest: t.quest.id,
        project: t.project,
        from: "quest",
        change: resolvedChange,
        where: formatChangeWhere(resolvedChange, t.quest),
      }
    } else if (input.quest !== undefined) {
      const t = resolveTarget(me, { quest: input.quest }, project, BAD_CITE)
      if (t.kind !== "quest") throw new Error(BAD_CITE)
      let task: Task | undefined, visibleTask: Task | undefined
      if (input.task !== undefined) {
        task = get("task", input.task)
        visibleTask = task && task.quest === t.quest.id ? (s ? partOf(s, "task", task) as Task | undefined : task) : undefined
        if (!task || !visibleTask) throw new Error(BAD_CITE)
      }
      if (!me.owner && !(await matchesMemberQuest(rawText, t.visible, input.part, visibleTask, memberCtx!))) throw new Error(BAD_CITE)
      base = {
        quest: t.quest.id,
        project: t.project,
        from: "quest",
        ...(input.part && { part: input.part }),
        ...(task && { task: task.id }),
        where: questWhere(t.visible, input.part, visibleTask),
      }
    } else {
      throw new Error(BAD_CITE)
    }

    const hiddenText = hide(rawText).replace(/\r\n?/g, "\n").trim()
    if (!hiddenText) throw new Error(BAD_CITE)
    const clientOf = typeof input.of === "number" && Number.isInteger(input.of) && input.of > hiddenText.length && input.of <= 1_000_000 && hiddenText.includes("[...]")
      ? input.of
      : undefined
    const cutRes = cut(hiddenText, MAX_CITE_CHARS, clientOf)
    const note = input.note !== undefined ? hide(input.note).replace(/\r\n?/g, "\n").trim().slice(0, MAX_CITE_NOTE) : ""
    out.push({
      ...base,
      text: cutRes.text,
      ...(cutRes.of !== undefined && { of: cutRes.of }),
      ...(note && { note }),
    })
  }

  return fitCites(out, MAX_CITES_TOTAL, MAX_CITE_CHARS)
}

/** Check before consuming deferred voice words and again after resolving citations. */
export function checkQuestChat(me: Me, project: string, questChat?: string) {
  if (questChat === undefined) return
  const current = me.session ? live(me.session) : me
  if (!me.owner || !current?.owner || current.trying || current.id !== me.id) throw new Error("This quest chat is unavailable.")
  requireChatQuest(project, questChat, me.id)
}

/** A message in the chat of a God, by whoever belongs to it. The same id again, after a lost connection, changes nothing. */
export async function say(me: Me, x: { id?: string; questChat?: string; project: string; text: string; media: string[]; re?: ReplyInput; cites?: CiteInput[] }, socket?: unknown) {
  const p = myGod(me, x.project), old = x.id ? get("message", x.id) : undefined
  checkQuestChat(me, p.id, x.questChat)
  // Also an id of somebody else: nothing is written over, and nothing is said about it.
  if (old) return
  if (x.media.length) await Promise.all(x.media.map(id => ensureMedia(id)))
  if (x.media.some(id => !mayRead(me, id) || (!me.owner && get("media", id)!.project !== p.id))) throw new Error("That file is not there.")
  const re = resolveReply(me, x.re, p.id, x.questChat)
  const original = re?.message ? get("message", re.message) : undefined
  // Citation reads can yield while another session changes the question or corrects a repeat.
  const snapshot = () => noteTarget(p.id, x.text, re?.message, re?.quest)
  const before = original?.question && x.cites?.length ? snapshot() : undefined
  const cites = x.cites?.length ? await resolveCites(me, x.cites, p.id, x.questChat) : undefined
  checkQuestChat(me, p.id, x.questChat)
  if (x.id && get("message", x.id)) return
  if (before !== undefined && before !== snapshot()) throw new Error(BAD_REPLY)
  if (original?.question && me.owner) {
    const actor = live(me.session)
    if (!actor?.owner || actor.trying || actor.id !== me.id) throw new Error(BAD_REPLY)
  }
  const current = myGod(me, p.id)
  const id = x.id ?? newId()
  if (original && x.cites?.length) {
    const latest = get("message", original.id)
    if (latest !== original && (original.asks || latest?.asks)) throw new Error(BAD_REPLY)
    resolveReply(me, x.re, p.id, x.questChat)
  }
  if (original && re && answerAgentQuestion(me, original, { id, text: x.text, re, extras: !!x.media.length || !!cites?.length })) {
    if (typed.delete(`${p.id} ${me.id}`)) here(p.id)
    return
  }
  const target = original && acceptProjectReply(me, p.id, original.id, x.text, id)
  const answer = original && acceptConversationReply(me, original, target)
  const note = wish(current, { id, ...answer, questChat: x.questChat, text: x.text, by: me.id, media: x.media.length ? x.media : undefined, re, cites })
  captureAdminNote(socket, me, note, x.text)
  // What they were writing is here now.
  if (typed.delete(`${p.id} ${me.id}`)) here(p.id)
}
