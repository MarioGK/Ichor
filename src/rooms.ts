/** Rooms, and who sees what: every socket gets only what its user may see. Invitations, presence and room messages. */
// The page does not talk to TerraScale itself: TerraScale has no access rules for single documents, so a guest's token could
// read every workspace. The server holds the live store and sends each socket only what that user may see.
import * as access from "./access.ts"
import { db, sha, signedInAs, token, type Me } from "./auth.ts"
import { wish } from "./god.ts"
import { heard, member, roleOf, seen, type Seen } from "./member.ts"
import { mark, missed, told, toldOwner } from "./feed.ts"
import { snippet } from "./reply.ts"
import { hide } from "./secret.ts"
import { isStateLine } from "./status.ts"
import { all, get, listen, newId, save } from "./store.ts"
import { kinds } from "./schema.ts"
import type { Change, Docs, Kind, LogoFile, Message, ReplyRef, Room, Run } from "./types.ts"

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

/** Rewrites legacy engine-written mentions or links of T3 Code in stored documents without touching a person's words. */
export function scrubEngineText(text: string): string {
  if (!text || !/t3\s*code|t3\.codes|t3(?:code)?:\/\//i.test(text)) return text
  return text
    .replace(/\bT3 Code on ([\w.-]+) started nothing:/gi, "The server $1 started nothing:")
    .replace(/\bT3 Code on ([\w.-]+) did not take the message:/gi, "The server $1 did not take the message:")
    .replace(/\bT3 Code on ([\w.-]+) does not list its threads\./gi, "The server $1 does not list its agents.")
    .replace(/\bThe thread is gone from T3 Code\./gi, "The agent's messages are gone from its server.")
    .replace(/\boutside T3 Code's worktree folder\b/gi, "outside the worktree folder")
    .replace(/\band T3 Code takes at most\b/gi, "and an agent takes at most")
    .replace(/\bOpen the thread in T3 Code\b/gi, "Open the agent")
    .replace(/\bOpen the thread to give it\./gi, "Open the agent to give it.")
    .replace(/https?:\/\/[^\s)>"']*t3\.codes[^\s)>"']*/gi, "")
    .replace(/\bt3(?:code)?:\/\/[^\s)>"']*/gi, "")
    .replace(/\bT3 Code's\b/gi, "the server's")
    .replace(/\b(?:in|from|on|of)\s+T3 Code\b/gi, "on the server")
    .replace(/\bT3 Code\b/gi, "the server")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
}

function stripRun(r?: Run): Run | undefined {
  if (!r) return undefined
  const { link: _, ...rest } = r
  return rest as Run
}

/**
 * Browser border for the owner: strips Run.link (including Project.leaving), cleanup.left[].link, Quest.agents,
 * Project.turns and Project.godTurns, and scrubs legacy engine-written mentions of T3 Code without mutating stored
 * documents or a person's words. Server documents stay untouched so server settings keep their T3 Code diagnostics.
 */
export function forOwner<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  switch (kind) {
    case "project": {
      const p = doc as Docs["project"]
      if (!p.god && !p.halls && !p.turns && !p.godTurns && !p.leaving) return doc
      const { turns: _t, godTurns: _gt, ...rest } = p
      const halls = p.halls
        ? Object.fromEntries(Object.entries(p.halls).map(([r, run]) => [r, stripRun(run)!]))
        : undefined
      const leaving = p.leaving ? p.leaving.map(run => stripRun(run)!) : undefined
      return {
        ...rest,
        ...(p.god && { god: stripRun(p.god) }),
        ...(halls && { halls }),
        ...(leaving && { leaving }),
      } as Docs[K]
    }
    case "quest": {
      const q = doc as Docs["quest"]
      const { agents: _, ...rest } = q
      const out: Docs["quest"] = { ...rest }
      if (q.leader) out.leader = stripRun(q.leader)
      if (q.judge) out.judge = stripRun(q.judge)
      if (q.short) out.short = q.short.by ? { ...q.short, by: stripRun(q.short.by) } : q.short
      if (q.why) out.why = scrubEngineText(q.why)
      if (q.replanned) out.replanned = scrubEngineText(q.replanned)
      if (q.events) {
        let evChanged = false
        const evs = q.events.map(e => {
          if (!e.why) return e
          const cleaned = scrubEngineText(e.why)
          if (cleaned === e.why) return e
          evChanged = true
          return { ...e, why: cleaned }
        })
        if (evChanged) out.events = evs
      }
      if (q.cleanup) {
        out.cleanup = {
          ...q.cleanup,
          left: q.cleanup.left.map(item => {
            const why = scrubEngineText(item.why)
            if (item.kind === "thread") {
              const { link: _, ...tRest } = item
              return { ...tRest, why }
            }
            return why === item.why ? item : { ...item, why }
          }),
        }
      }
      return out as Docs[K]
    }
    case "task": {
      const t = doc as Docs["task"]
      if (!t.run && !t.check && !t.why && !t.tried?.length) return doc
      const out: Docs["task"] = { ...t }
      if (t.run) out.run = stripRun(t.run)
      if (t.check) out.check = stripRun(t.check)
      if (t.why) out.why = scrubEngineText(t.why)
      if (t.tried?.length) out.tried = t.tried.map(scrubEngineText)
      return out as Docs[K]
    }
    case "routine": {
      const r = doc as Docs["routine"]
      if (!r.run && !r.why) return doc
      return {
        ...r,
        ...(r.run && { run: stripRun(r.run) }),
        ...(r.why && { why: scrubEngineText(r.why) }),
      } as Docs[K]
    }
    case "message": {
      const m = doc as Docs["message"]
      const text = m.from === "god" ? scrubEngineText(m.text) : m.text
      const becameWhy = m.became?.why ? scrubEngineText(m.became.why) : m.became?.why
      if (text === m.text && becameWhy === m.became?.why) return doc
      return {
        ...m,
        text,
        ...(m.became && becameWhy !== m.became.why && { became: { ...m.became, why: becameWhy } }),
      } as Docs[K]
    }
    default:
      return doc
  }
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
      const { id, project, room, from, by, text, media, at, note, became, quest, state, asks, re } = m
      if (!inRoom(room)) return
      const cleanText = from === "god" ? scrubEngineText(text) : text
      const cleanBecame = became?.why ? { ...became, why: scrubEngineText(became.why) } : became
      return heard(s.seen, { id, project, room, from, by, text: cleanText, media, at, note, became: cleanBecame, quest, state, asks, ...(re && { re }) } as Message)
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
  return me.owner ? forOwner(kind, doc) : guest(scope(me), kind, doc) as Docs[K] | undefined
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
    else docs = docs.map(d => forOwner(k, d))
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
      return take(m => m.room === room).map(m => forOwner("message", m))
    }
    return take(since !== undefined ? m => m.project === x.project && !m.room : m => m.project === x.project).map(m => forOwner("message", m))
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
  const peer: Peer = { me, send, close, see: feed ? c => feed.see(c) : (c, text) => send(parts ? text() : JSON.stringify("gone" in c ? c : { kind: c.kind, doc: forOwner(c.kind, c.doc) })) }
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
  const seen = "gone" in c ? c : { kind: c.kind, doc: forOwner(c.kind, c.doc) } as Change
  const whole = () => (text ??= toldOwner(seen))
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
/** Same sentence for missing and out-of-scope reply targets so nobody can probe. */
export const BAD_REPLY = "What you replied to is not here."

/** Looks up the reply target within the chat's scope and builds the server-trusted snapshot. */
export function resolveReply(input: ReplyInput | undefined, x: { project?: string; room?: string }): ReplyRef | undefined {
  if (!input) return undefined
  if (input.message !== undefined) {
    const m = get("message", input.message)
    if (!m || m.wake) throw new Error(BAD_REPLY)
    if (x.room !== undefined ? m.room !== x.room : m.project !== x.project || !!m.room) throw new Error(BAD_REPLY)
    let questId: string | undefined
    if (isStateLine(m) && m.quest) {
      const q = get("quest", m.quest)
      if (!q || (x.room !== undefined ? q.room === x.room : q.project === x.project)) questId = m.quest
    }
    return {
      message: m.id,
      ...(questId && { quest: questId }),
      ...(m.project && { project: m.project }),
      from: m.from,
      ...(m.by && { by: m.by }),
      text: snippet(m.text),
      ...(m.media?.length && { files: m.media.length }),
    }
  }
  const q = get("quest", input.quest!)
  if (!q) throw new Error(BAD_REPLY)
  if (x.room !== undefined ? q.room !== x.room : q.project !== x.project) throw new Error(BAD_REPLY)
  const qMedia = x.room !== undefined ? (q.media ?? []).filter(id => get("media", id)?.room === x.room) : (q.media ?? [])
  return {
    quest: q.id,
    project: q.project,
    from: "quest",
    text: snippet(q.title),
    ...(qMedia.length && { files: qMedia.length }),
  }
}

/** A message in a room. A God hears it when it is named, or when it is the only one there. Replies route to the quest's or message's God. */
export function say(me: Me, x: { id?: string; room: string; project?: string; text: string; media: string[]; re?: ReplyInput }) {
  const old = x.id ? get("message", x.id) : undefined
  if (old && !me.owner && old.by === me.id && old.room === x.room) return
  let room = mine(me, x.room)
  if (old) return
  if (room.archived) throw new Error("This room is archived. Bring it back first.")
  if (x.media.some(id => get("media", id)?.room !== room.id)) throw new Error("That file does not belong to this room.")
  const re = resolveReply(x.re, { room: room.id })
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
    for (const p of asked.slice(1)) wish(p, { id: x.id ? derived(x.id, p.id) : undefined, text, by: me.id, room: room.id, media, re })
    wish(asked[0]!, { id: x.id, text, by: me.id, room: room.id, media, re })
  } else save("message", { id: x.id ?? newId(), project: (gods.find(p => p.id === x.project) ?? gods[0])?.id ?? "", room: room.id, from: "you", by: me.id, text, media, ...(re && { re }), at: Math.max(Date.now(), room.fresh?.at(-1)?.at ?? 0) })
}
