/** Rooms, and who sees what: every socket gets only what its user may see. Invitations, presence and room messages. */
// The page does not talk to TerraScale itself: TerraScale has no access rules for single documents, so a guest's token could
// read every workspace. The server holds the live store and sends each socket only what that user may see.
import * as access from "./access.ts"
import { db, sha, signedInAs, token, type Me } from "./auth.ts"
import { cut, fitCites, MAX_CITE_CHARS, MAX_CITE_NOTE, MAX_CITES, MAX_CITES_TOTAL, standsInMarkdown } from "./cite.ts"
import { wish } from "./god.ts"
import { heard, member, roleOf, seen, type Seen } from "./member.ts"
import { mark, missed, told, toldOwner } from "./feed.ts"
import { snippet } from "./reply.ts"
import { hide } from "./secret.ts"
import { isStateLine } from "./status.ts"
import { all, get, listen, newId, save } from "./store.ts"
import { kinds } from "./schema.ts"
import type { Change, Cite, CiteChange, Docs, Kind, LogoFile, Message, Quest, ReplyRef, Room, Task } from "./types.ts"

/** The newest messages that a page starts with, for each workspace or room. The rest comes when it is asked for. */
const PAGE = 300
const REACH_MAX = 5_000
const REACH_BEFORE = 20
const MEMBERS = 100

export const roomsOf = (user: string) => all("room").filter(r => !r.archived && r.members.includes(user))
/** A room that this user may use. The same words for "not yours" and "not there", so nobody can look for rooms. */
export function mine(me: Me, id: string): Room {
  const room = get("room", id)
  if (!room || (!me.owner && (room.archived || !room.members.includes(me.id)))) throw new Error("There is no such room.")
  return room
}

// --- What somebody may see ---

export type Scope = { me: Me; rooms: Set<string>; gods: Set<string>; members: Set<string>; /** What they see as a member of a God. */ seen: Seen }
export function scope(me: Me): Scope {
  const rooms = roomsOf(me.id)
  return { me, rooms: new Set(rooms.map(r => r.id)), gods: new Set([...rooms.flatMap(r => r.gods), ...access.godsOf({ id: me.id, owner: false }).map(p => p.id)]), members: new Set(rooms.flatMap(r => r.members)), seen: seen(me) }
}

/** When the God reads in their rooms. */
function hallsOf(s: Scope, p: Docs["project"]) {
  const own = Object.entries(p.halls ?? {}).filter(([r]) => s.rooms.has(r))
    .map(([r, run]) => [r, { started: run.started, ...(run.ended !== undefined && { ended: run.ended }) }])
  return own.length ? { halls: Object.fromEntries(own) } : {}
}

/** What a guest gets of a document: undefined for nothing. Every field is named, so a new one stays unseen. */
export function guest(s: Scope, kind: Kind, doc: Docs[Kind]): { id: string } | undefined {
  const inRoom = (room?: string) => !!room && s.rooms.has(room)
  const full = member(s.seen, kind, doc)
  if (full) {
    if (kind === "quest" && inRoom((doc as Docs["quest"]).room)) return { ...full, room: (doc as Docs["quest"]).room } as Docs["quest"]
    if (kind === "project") return { ...full, ...hallsOf(s, doc as Docs["project"]) } as Docs["project"]
    return full
  }
  switch (kind) {
    case "room": {
      const { id, name, owner, members, gods, at, fresh } = doc as Docs["room"]
      const lines = fresh?.length ? fresh.map(f => ({ id: f.id, at: f.at })) : undefined
      return s.rooms.has(id) ? { id, name, owner, members, gods, at, ...(lines && { fresh: lines }) } as Room : undefined
    }
    case "message": {
      const m = doc as Docs["message"]
      if (m.wake) return
      const { id, project, room, from, by, text, media, at, note, became, quest, state, asks, re, cites } = m
      return inRoom(room) ? heard(s.seen, { id, project, room, from, by, text, media, at, note, became, quest, state, asks, ...(re && { re }), ...(cites && { cites }) } as Message) : undefined
    }
    case "user": {
      const { id, name, email, role, at, seen, feast, looked } = doc as Docs["user"]
      return s.members.has(id) || id === s.me.id
        ? { id, name, role, at, seen, email: id === s.me.id ? email : "", ...(id === s.me.id && feast !== undefined && { feast }), ...(id === s.me.id && looked !== undefined && { looked }) } as Docs["user"]
        : undefined
    }
    case "quest": {
      const { id, n, project, room, title, state, plan, built, at, ended, report } = doc as Docs["quest"]
      return inRoom(room) ? { id, n, project, room, title, state, at, ended, goal: "", round: 0, built, report: report && { short: report.short, text: report.text, suggests: report.suggests.map(({ title, goal }) => ({ title, goal })), parts: report.parts?.map(({ title, text }) => ({ title, text })) }, plan: plan && { summary: plan.summary, tests: [], risks: [], assumed: [] } } as Docs["quest"] : undefined
    }
    case "media": {
      const { id, name, type, size, by, at, room, kind, odd, macros } = doc as Docs["media"]
      return inRoom(room)
        ? {
            id, name, type, size, by, at, room,
            ...(kind !== undefined && { kind }),
            ...(odd !== undefined && { odd }),
            ...(macros !== undefined && { macros }),
          } as Docs["media"]
        : undefined
    }
    case "project": {
      const { id, name, logo, archived } = doc as Docs["project"]
      if (!s.gods.has(id)) return
      const cleanFile = (f: LogoFile): LogoFile => ({ id: f.id, type: f.type, size: f.size, ...(f.w !== undefined && { w: f.w }), ...(f.h !== undefined && { h: f.h }) })
      const shown = logo?.show ? { pick: logo.pick, show: cleanFile(logo.show), ...(logo.icon && { icon: cleanFile(logo.icon) }) } : undefined
      return { id, name, ...(archived !== undefined && { archived }), ...hallsOf(s, doc as Docs["project"]), ...(shown && { logo: shown }) } as Docs["project"]
    }
    default: return
  }
}

export const mayRead = (me: Me, media: string) => { const m = get("media", media); return m && (me.owner || guest(scope(me), "media", m)) ? m : undefined }

/** A logo file that this user may fetch for a workspace, or undefined when they may not. */
export function maySeeLogo(me: Me, projectId: string, logoId: string): LogoFile | undefined {
  const p = get("project", projectId)
  if (!p?.logo) return
  if (!me.owner) {
    const s = scope(me)
    if (!s.gods.has(projectId)) return
    // Members choose the picture too, so they see all there are.
    if (s.seen.gods.has(projectId)) return [p.logo.show, p.logo.icon, p.logo.found, p.logo.own, ...(p.logo.list ?? [])].find(f => f?.id === logoId)
    if (p.logo.show?.id === logoId) return p.logo.show
    if (p.logo.icon?.id === logoId) return p.logo.icon
    return
  }
  for (const f of [p.logo.show, p.logo.icon, p.logo.found, p.logo.own, ...(p.logo.list ?? [])]) {
    if (f?.id === logoId) return f
  }
}

/** One document as this user may see it, or undefined when they may not. Wake notes never leave the server. */
export function view<K extends Kind>(me: Me, kind: K, doc: Docs[K]): Docs[K] | undefined {
  if (kind === "message" && (doc as Docs["message"]).wake) return
  return me.owner ? doc : guest(scope(me), kind, doc) as Docs[K] | undefined
}

function newest(messages: Message[], by: (m: Message) => string) {
  const count = new Map<string, number>()
  return messages.sort((a, b) => b.at - a.at).filter(m => { const n = (count.get(by(m)) ?? 0) + 1; count.set(by(m), n); return n <= PAGE }).reverse()
}

/** Every document that somebody starts with. */
export function docsFor(me: Me): { [K in Kind]: Docs[K][] } {
  const s = me.owner ? undefined : scope(me)
  return Object.fromEntries(kinds.map(k => {
    let docs: Docs[Kind][] = all(k)
    if (k === "message") docs = (docs as Message[]).filter(m => !m.wake)
    if (s) docs = docs.flatMap(d => (guest(s, k, d) as Docs[Kind]) ?? [])
    if (k === "message") docs = newest(docs as Message[], m => (me.owner ? m.project : m.room!))
    return [k, docs]
  })) as unknown as { [K in Kind]: Docs[K][] }
}

/** The page before: of a workspace or room for the owner, of one of their own rooms for a guest, and then only what a guest may see.
 *  When `to` names a message to reach, brings everything from a little before it up to `before`, without a gap, at most 5,000.
 *  When `since` gives a time, brings everything from a little before the first message with `at > since` up to `before`, newest 5,000 if more. */
export function older(me: Me, x: { project?: string; room?: string }, before: number, to?: string, since?: number) {
  const take = (f: (m: Message) => boolean) => {
    if (!to && since === undefined) return all("message").filter(m => !m.wake && m.at < before && f(m)).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).slice(-PAGE)
    const list = all("message").filter(m => !m.wake && f(m)).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    if (to) {
      const hit = list.findIndex(m => m.id === to)
      if (hit < 0) return []
      const start = Math.max(0, hit - REACH_BEFORE)
      const cut = list.findIndex(m => m.at > before)
      const upTo = cut < 0 ? list.length : cut
      const end = Math.max(upTo, Math.min(list.length, hit + 1))
      return list.slice(start, Math.min(end, start + REACH_MAX))
    }
    const hit = list.findIndex(m => m.at > since!)
    if (hit < 0) return []
    const start = Math.max(0, hit - REACH_BEFORE)
    const cut = list.findIndex(m => m.at > before)
    const upTo = cut < 0 ? list.length : cut
    if (start >= upTo) return []
    return list.slice(Math.max(start, upTo - REACH_MAX), upTo)
  }
  if (me.owner) {
    if (x.room !== undefined) {
      const room = mine(me, x.room).id
      return take(m => m.room === room)
    }
    return take(since !== undefined ? m => m.project === x.project && !m.room : m => m.project === x.project)
  }
  const room = mine(me, x.room ?? "").id, s = scope(me)
  return take(m => m.room === room).flatMap(m => (guest(s, "message", m) as Message | undefined) ?? [])
}

// --- Sockets and presence, in memory only ---

type Peer = { me: Me; send(text: string): void; close(): void; see(c: Change, text: () => string): void }
const peers = new Set<Peer>()
const typed = new Map<string, number>()
const TYPING_MS = 4_000

/** What one guest was told, so that what is taken away is said to be gone. */
function guestFeed(me: Me, send: (text: string) => void, parts: boolean) {
  const known = new Map<string, { kind: Kind; id: string; text: string }>()
  const tell = (kind: Kind, doc: { id: string }) => {
    const text = JSON.stringify(doc), key = `${kind} ${doc.id}`, old = known.get(key)?.text
    if (old === text) return
    known.set(key, { kind, id: doc.id, text })
    send(told(kind, doc, parts ? old : undefined, text))
  }
  const gone = (kind: Kind, id: string) => { if (known.delete(`${kind} ${id}`)) send(JSON.stringify({ kind, gone: id })) }
  const look = (s: Scope, kind: Kind, id: string, doc: Docs[Kind] | undefined) => {
    const view = doc && guest(s, kind, doc)
    view ? tell(kind, view) : gone(kind, id)
  }
  // Which Gods, rooms and people they have. When that changes, all that was told is looked at again.
  const reach = (s: Scope) => JSON.stringify([[...s.gods], [...s.seen.gods], [...s.rooms], [...s.seen.people], s.seen.unnamed?.source])
  let had = "", role = roleOf(me)
  return {
    /** What this user may see now, as one text. */
    sees: () => had + role,
    /** The start: everything, remembered as told. */
    start() {
      had = reach(scope(me)); role = roleOf(me)
      const docs = docsFor(me)
      for (const k of kinds) for (const doc of docs[k]) known.set(`${k} ${doc.id}`, { kind: k, id: doc.id, text: JSON.stringify(doc) })
      return docs
    },
    see(c: Change) {
      const s = scope(me)
      const has = c.kind === "project" || c.kind === "user" ? reach(s) : had
      // A room or a God decides what else is seen: look again at all that was told, and at all there is now.
      if (c.kind === "room" || has !== had) {
        had = has
        for (const x of [...known.values()]) look(s, x.kind, x.id, get(x.kind, x.id))
        const docs = docsFor(me)
        for (const k of kinds) for (const doc of docs[k]) if (!known.has(`${k} ${doc.id}`)) tell(k, doc)
        if (role !== roleOf(me)) send(JSON.stringify({ role: role = roleOf(me) }))
      } else if ("gone" in c) gone(c.kind, c.gone)
      else look(s, c.kind, c.doc.id, c.doc)
    },
  }
}

/** A socket joins. It gets its documents now, or with the mark of before only what it missed, and every change that it may see afterwards. */
export function connect(me: Me, send: (text: string) => void, close: () => void, since?: string | null) {
  // A page of an older version says no `since`, and gets whole documents.
  const parts = typeof since === "string"
  const feed = me.owner ? undefined : guestFeed(me, send, parts)
  const peer: Peer = { me, send, close, see: feed ? c => feed.see(c) : (c, text) => send(parts ? text() : JSON.stringify(c)) }
  const docs = feed ? feed.start() : docsFor(me), sees = () => feed?.sees() ?? "owner"
  const less = missed(since, sees(), docs, me.owner)
  peers.add(peer)
  return {
    start: less ? { ...less, more: true } : { docs },
    /** Up to where this page has heard everything. */
    mark: () => mark(sees()),
    /** Says who is here, once the page has its documents. */
    greet: () => { for (const r of all("room")) if (me.owner || (!r.archived && r.members.includes(me.id))) here(r.id) },
    off: () => { peers.delete(peer); for (const r of roomsOf(me.id)) here(r.id) },
  }
}

listen(c => {
  if (c.kind === "message" && (("doc" in c && c.doc.wake) || ("gone" in c && c.gone.startsWith("wake-")))) return
  let text: string | undefined
  const whole = () => (text ??= toldOwner(c))
  // What was told before has to be right, also while no page of the owner is open.
  whole()
  for (const p of peers) try { p.see(c, whole) } catch (e) { console.error("A socket missed a change", e); p.close() }
})

export const sockets = () => [...peers].map(p => ({ me: p.me, send: p.send, close: p.close }))

/** Tells a room who is in it and who writes. */
function here(id: string) {
  const room = get("room", id)
  if (!room) return
  const users = [...new Set([...peers].map(p => p.me.id).filter(u => room.members.includes(u)))]
  const typing = users.filter(u => (typed.get(`${id} ${u}`) ?? 0) > Date.now())
  const text = JSON.stringify({ here: { room: id, users, typing } })
  for (const p of peers) if (p.me.owner || (!room.archived && room.members.includes(p.me.id))) p.send(text)
}

export function typing(me: Me, id: string) {
  const room = mine(me, id), key = `${room.id} ${me.id}`
  // One word to the room is enough while it still shows.
  if ((typed.get(key) ?? 0) - Date.now() > TYPING_MS - 1_500) return
  typed.set(key, Date.now() + TYPING_MS)
  here(room.id)
  setTimeout(() => { if ((typed.get(key) ?? 0) <= Date.now()) { typed.delete(key); here(room.id) } }, TYPING_MS + 50)
}

// --- Rooms and their members ---

export function setRoom(me: Me, x: { id?: string; name?: string; gods?: string[]; archived?: boolean }) {
  const gods = x.gods && [...new Set(x.gods)]
  if (gods?.some(g => !get("project", g))) throw new Error("There is no such workspace.")
  if (x.id) {
    const old = mine(me, x.id)
    const archived = x.archived === undefined ? old.archived : x.archived ? (old.archived ?? Date.now()) : undefined
    const saved = save("room", { ...old, name: x.name ?? old.name, gods: gods ?? old.gods, archived })
    if (!old.archived && archived) {
      for (const k of [...typed.keys()]) if (k.startsWith(`${old.id} `)) typed.delete(k)
      here(old.id)
    } else if (old.archived && !archived) here(old.id)
    return saved
  }
  if (!x.name) throw new Error("A room needs a name.")
  return save("room", { id: newId(), name: x.name, owner: me.id, members: [me.id], gods: gods ?? [], at: Date.now(), ...(x.archived ? { archived: Date.now() } : {}) })
}

function add(room: Room, user: string) {
  if (room.members.includes(user)) return room
  if (room.members.length >= MEMBERS) throw new Error("This room is full.")
  return save("room", { ...room, members: [...room.members, user] }) as Room
}
export function remove(id: string, user: string) {
  const room = get("room", id)
  if (!room?.members.includes(user)) return
  save("room", { ...room, members: room.members.filter(m => m !== user) })
  typed.delete(`${id} ${user}`)
  here(id)
  // Until rooms are gone: whom the owner takes out of a room is out of its God too, unless another room still has both.
  for (const g of room.gods) if (get("project", g) && !roomsOf(user).some(r => r.gods.includes(g))) access.removePerson(g, user)
}

// --- Invitations: for one room, for seven days, and only their hash is stored ---

db.run("CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, room TEXT, until INTEGER)")
const invitation = db.query<{ room: string }, [string, number]>("SELECT room FROM invites WHERE hash = ? AND until > ?")

export function invite(room: string) {
  const t = token()
  db.run("DELETE FROM invites WHERE until < ?", [Date.now()])
  db.run("INSERT INTO invites VALUES (?, ?, ?)", [sha(t), room, Date.now() + 7 * 86_400_000])
  return t
}
/** Ends every invitation to a room. */
export const revoke = (room: string) => { db.run("DELETE FROM invites WHERE room = ?", [room]) }
export function invited(t: string | undefined) {
  const row = t ? invitation.get(sha(t), Date.now()) : undefined
  const room = row ? get("room", row.room) : undefined
  return room && !room.archived ? room : undefined
}
/** Rooms that expect this address. It has to be one that TerraScale has checked: whoever has it gets in. */
const expecting = (email: string) => email ? all("room").filter(r => !r.archived && r.expected?.includes(email)) : []
export const admits = (user: string, t?: string, email = "") => !!invited(t) || roomsOf(user).length > 0 || expecting(email).length > 0 || access.admits(user, email)
/** Somebody whom the owner let in by address has signed in. */
export function arrive(user: string, email: string) {
  access.arrive(user, email)
  for (const room of expecting(email)) {
    const left = room.expected!.filter(e => e !== email)
    add(save("room", { ...room, expected: left.length ? left : undefined }) as Room, user)
  }
}
/** Lets one person into a room by address: at once when they are known here, else as soon as they sign in with it. */
export function expect(me: Me, id: string, email: string) {
  const room = mine(me, id)
  const known = signedInAs(email)
  if (known) return void add(room, known)
  if (room.expected?.includes(email)) return
  if ((room.expected?.length ?? 0) + room.members.length >= MEMBERS) throw new Error("This room is full.")
  save("room", { ...room, expected: [...(room.expected ?? []), email] })
}
export function unexpect(me: Me, id: string, email: string) {
  const room = mine(me, id), left = room.expected?.filter(e => e !== email)
  save("room", { ...room, expected: left?.length ? left : undefined })
}
export function join(user: string, t: string) {
  const room = invited(t)
  if (room) add(room, user)
}

/** Takes somebody out of a room. The links that are out would let them back in, so they end too. */
export function kick(me: Me, id: string, user: string) {
  mine(me, id)
  revoke(id)
  remove(id, user)
}

// --- Messages ---

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
export const names = (text: string, name: string) => new RegExp(`(^|[\\s(,:;])@${literal(name)}(?![\\p{L}\\p{N}_-])`, "iu").test(text)

/** First 12 digits of the page's id and 12 hex digits hashed from both, so each God gets its own tag. */
const derived = (id: string, project: string) => id.slice(0, 12) + sha(`${id}:${project}`).slice(0, 12)

export type ReplyInput = { message: string; quest?: undefined } | { quest: string; message?: undefined }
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
/** Plain sentence when citing Quest 15 items (agent work, turns, changes) while Quest 15 is not in this checkout. */
export const NO_Q15_CITE = "Citing agent work, turns or changes is not available yet."

type ResolvedTarget =
  | { kind: "message"; message: Message; questId?: string; project?: string; from: "you" | "god"; by?: string }
  | { kind: "quest"; quest: Quest; project: string; from: "quest" }

/** Shared pointer resolver used by both `re` and `cites`: enforces workspace and room scope in one place. */
export function resolveTarget(input: ReplyInput, x: { project?: string; room?: string }, badError: string): ResolvedTarget {
  if (input.message !== undefined) {
    const m = get("message", input.message)
    if (!m || m.wake) throw new Error(badError)
    if (x.room !== undefined ? m.room !== x.room : m.project !== x.project || !!m.room) throw new Error(badError)
    let questId: string | undefined
    if (isStateLine(m) && m.quest) {
      const q = get("quest", m.quest)
      if (!q || (x.room !== undefined ? q.room === x.room : q.project === x.project)) questId = m.quest
    }
    return { kind: "message", message: m, questId, project: m.project || undefined, from: m.from, by: m.by }
  }
  const q = get("quest", input.quest!)
  if (!q) throw new Error(badError)
  if (x.room !== undefined ? q.room !== x.room : q.project !== x.project) throw new Error(badError)
  return { kind: "quest", quest: q, project: q.project, from: "quest" }
}

/** Looks up the reply target within the chat's scope and builds the server-trusted snapshot. */
export function resolveReply(input: ReplyInput | undefined, x: { project?: string; room?: string }): ReplyRef | undefined {
  if (!input) return undefined
  const t = resolveTarget(input, x, BAD_REPLY)
  if (t.kind === "message") {
    return {
      message: t.message.id,
      ...(t.questId && { quest: t.questId }),
      ...(t.project && { project: t.project }),
      from: t.from,
      ...(t.by && { by: t.by }),
      text: snippet(t.message.text),
      ...(t.message.media?.length && { files: t.message.media.length }),
    }
  }
  const qMedia = x.room !== undefined ? (t.quest.media ?? []).filter(id => get("media", id)?.room === x.room) : (t.quest.media ?? [])
  return {
    quest: t.quest.id,
    project: t.project,
    from: "quest",
    text: snippet(t.quest.title),
    ...(qMedia.length && { files: qMedia.length }),
  }
}

const ROOM_QUEST_PARTS = new Set(["plan", "built"])
const alnum = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")

function hhmmUtc(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`
}

function messageWhere(m: Message, questId: string | undefined, roomId: string | undefined): string {
  const time = hhmmUtc(m.at)
  let whoLabel: string
  if (m.from === "god") {
    const room = roomId ? get("room", roomId) : undefined
    const proj = m.project ? get("project", m.project) : undefined
    const baseGod = room && room.gods.length > 1 && proj ? `The God of ${proj.name}` : "The God"
    const q = questId ? get("quest", questId) : undefined
    whoLabel = q ? `${baseGod} (Quest ${q.n}: ${snippet(q.title, 60)})` : baseGod
  } else {
    const user = m.by ? get("user", m.by) : undefined
    const other = !user?.name && m.by ? get("project", m.by) : undefined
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

function matchesRoomQuest(passage: string, q: Quest, part: string | undefined): boolean {
  if (part === "plan") return !!q.plan?.summary && standsInMarkdown(passage, q.plan.summary)
  if (part === "built") return !!q.built && standsInMarkdown(passage, q.built)
  const visible = [q.title, q.plan?.summary, q.built].filter((s): s is string => !!s && s.trim().length > 0)
  if (!visible.length) return false
  if (standsInMarkdown(passage, visible.join("\n"))) return true
  const needle = alnum(passage)
  return !!needle && alnum(q.title).includes(needle)
}

/** Resolves and validates cited passages within the chat's scope, building server-trusted snapshots and hiding secrets. */
export function resolveCites(inputs: readonly CiteInput[] | undefined, x: { project?: string; room?: string }): Cite[] | undefined {
  if (!inputs?.length) return undefined
  if (inputs.length > MAX_CITES) throw new Error("At most 10 passages can be cited in one message.")
  const inRoom = x.room !== undefined
  const out: Cite[] = []

  for (const input of inputs) {
    const rawText = input.text.replace(/\r\n?/g, "\n").trim()
    if (!rawText) throw new Error(BAD_CITE)

    let base: Omit<Cite, "text" | "of" | "note">
    if (inRoom) {
      if (input.task !== undefined || input.agent !== undefined || input.turn !== undefined || input.change !== undefined) {
        throw new Error(BAD_CITE)
      }
      if ((input.message !== undefined) === (input.quest !== undefined)) throw new Error(BAD_CITE)
      if (input.message !== undefined) {
        if (input.part !== undefined) throw new Error(BAD_CITE)
        const t = resolveTarget({ message: input.message }, { room: x.room }, BAD_CITE)
        if (t.kind !== "message") throw new Error(BAD_CITE)
        if (!standsInMarkdown(rawText, t.message.text)) throw new Error(BAD_CITE)
        base = {
          message: t.message.id,
          ...(t.questId && { quest: t.questId }),
          ...(t.project && { project: t.project }),
          from: t.from,
          ...(t.by && { by: t.by }),
          where: messageWhere(t.message, t.questId, x.room),
        }
      } else {
        if (input.part !== undefined && !ROOM_QUEST_PARTS.has(input.part)) throw new Error(BAD_CITE)
        const t = resolveTarget({ quest: input.quest! }, { room: x.room }, BAD_CITE)
        if (t.kind !== "quest") throw new Error(BAD_CITE)
        if (!matchesRoomQuest(rawText, t.quest, input.part)) throw new Error(BAD_CITE)
        base = {
          quest: t.quest.id,
          project: t.project,
          from: "quest",
          ...(input.part && { part: input.part }),
          where: questWhere(t.quest, input.part),
        }
      }
    } else {
      if (input.agent !== undefined || input.turn !== undefined || input.change !== undefined) {
        throw new Error(NO_Q15_CITE)
      }
      if ((input.message !== undefined) === (input.quest !== undefined)) throw new Error(BAD_CITE)
      if (input.message !== undefined) {
        if (input.part !== undefined || input.task !== undefined) throw new Error(BAD_CITE)
        const t = resolveTarget({ message: input.message }, { project: x.project }, BAD_CITE)
        if (t.kind !== "message") throw new Error(BAD_CITE)
        base = {
          message: t.message.id,
          ...(t.questId && { quest: t.questId }),
          ...(t.project && { project: t.project }),
          from: t.from,
          ...(t.by && { by: t.by }),
          where: messageWhere(t.message, t.questId, undefined),
        }
      } else {
        const t = resolveTarget({ quest: input.quest! }, { project: x.project }, BAD_CITE)
        if (t.kind !== "quest") throw new Error(BAD_CITE)
        let task: Task | undefined
        if (input.task !== undefined) {
          task = get("task", input.task)
          if (!task || task.quest !== t.quest.id) throw new Error(BAD_CITE)
        }
        base = {
          quest: t.quest.id,
          project: t.project,
          from: "quest",
          ...(input.part && { part: input.part }),
          ...(task && { task: task.id }),
          where: questWhere(t.quest, input.part, task),
        }
      }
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

/** A message in a room. A God hears it when it is named, or when it is the only one there. Replies route to the quest's or message's God; cites do not change routing. */
export function say(me: Me, x: { id?: string; room: string; project?: string; text: string; media: string[]; re?: ReplyInput; cites?: CiteInput[] }) {
  const old = x.id ? get("message", x.id) : undefined
  if (old && !me.owner && old.by === me.id && old.room === x.room) return
  let room = mine(me, x.room)
  if (old) return
  if (room.archived) throw new Error("This room is archived. Bring it back first.")
  if (x.media.some(id => get("media", id)?.room !== room.id)) throw new Error("That file does not belong to this room.")
  const re = resolveReply(x.re, { room: room.id })
  const cites = resolveCites(x.cites, { room: room.id })
  const text = hide(x.text).trim().slice(0, 20_000)
  // The others have to know who spoke.
  if (me.owner) room = add(room, me.id)
  const gods = room.gods.flatMap(id => { const p = get("project", id); return p && !p.archived ? [p] : [] })
  const named = gods.filter(p => names(text, p.name))
  let asked: typeof gods
  if (re?.quest) {
    const qProject = re.project ?? get("quest", re.quest)?.project
    const questGod = qProject ? gods.find(p => p.id === qProject) : undefined
    asked = questGod
      ? [questGod, ...named.filter(p => p.id !== questGod.id)]
      : named.length ? named : gods.length === 1 ? gods : []
  } else if (re?.from === "god" && !named.length) {
    const reGod = re.project ? gods.find(p => p.id === re.project) : undefined
    asked = reGod ? [reGod] : gods.length === 1 ? gods : []
  } else {
    asked = named.length ? named : gods.length === 1 ? gods : []
  }
  const media = x.media.length ? x.media : undefined
  if (asked.length) {
    // Derived ids go first and the page's own id last, so a resend after a crash completes what is missing.
    for (const p of asked.slice(1)) wish(p, { id: x.id ? derived(x.id, p.id) : undefined, text, by: me.id, room: room.id, media, re, cites })
    wish(asked[0]!, { id: x.id, text, by: me.id, room: room.id, media, re, cites })
  } else save("message", { id: x.id ?? newId(), project: (gods.find(p => p.id === x.project) ?? gods[0])?.id ?? "", room: room.id, from: "you", by: me.id, text, media, ...(re && { re }), ...(cites && { cites }), at: Math.max(Date.now(), room.fresh?.at(-1)?.at ?? 0) })
}
