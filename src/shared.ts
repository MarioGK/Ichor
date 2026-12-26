/** The chat of each God, shared by all who belong to it: what each of them sees, who is here, who writes, and the live connection. */
// The page does not talk to TerraScale itself: TerraScale has no access rules for single documents, so a member's token could
// read every workspace. The server holds the live store and sends each socket only what that user may see.
import { belongs, myGod } from "./access.ts"
import type { Me } from "./auth.ts"
import { hasOpenSecretQuestion } from "./decide.ts"
import { wish } from "./god.ts"
import { mark, missed, told, toldOwner } from "./feed.ts"
import { forOwner } from "./owner-view.ts"
import { member, roleOf, seen, type Seen } from "./member.ts"
import { snippet } from "./reply.ts"
import { hide, looksSecret } from "./secret.ts"
import { isStateLine } from "./status.ts"
import { all, get, listen } from "./store.ts"
import { kinds } from "./schema.ts"
import type { Change, Docs, Kind, LogoFile, Message, ReplyRef } from "./types.ts"

/** The newest messages that a page starts with, for each workspace. The rest comes when it is asked for. */
const PAGE = 300
const REACH_MAX = 5_000
const REACH_BEFORE = 20

// --- What somebody may see ---

/** What a member gets of a document: undefined for nothing. What it holds is decided in `member.ts`. */
export function partOf(s: Seen, kind: Kind, doc: Docs[Kind]): { id: string } | undefined {
  if (kind === "user" && doc.id === s.me.id) {
    const { id, name, email, role, at, seen, feast, looked } = doc as Docs["user"]
    return { id, name, email, role, at, seen, ...(feast !== undefined && { feast }), ...(looked !== undefined && { looked }) } as Docs["user"]
  }
  return member(s, kind, doc)
}

export const mayRead = (me: Me, media: string) => { const m = get("media", media); return m && (me.owner || partOf(seen(me), "media", m)) ? m : undefined }

/** A logo file that this user may fetch for a workspace, or undefined when they may not. */
export function maySeeLogo(me: Me, projectId: string, logoId: string): LogoFile | undefined {
  const logo = get("project", projectId)?.logo
  if (!logo || (!me.owner && !seen(me).gods.has(projectId))) return
  return [logo.show, logo.icon, logo.found, logo.own, ...(logo.list ?? [])].find(f => f?.id === logoId)
}

/** One document as this user may see it, or undefined when they may not. */
export function view<K extends Kind>(me: Me, kind: K, doc: Docs[K]): Docs[K] | undefined {
  // What Ichor tells the God about a stuck quest never leaves the server, not even for the owner.
  if (kind === "message" && (doc as Message).wake) return
  return me.owner ? doc : partOf(seen(me), kind, doc) as Docs[K] | undefined
}

function newest(messages: Message[]) {
  const count = new Map<string, number>()
  return messages.sort((a, b) => b.at - a.at).filter(m => { const n = (count.get(m.project) ?? 0) + 1; count.set(m.project, n); return n <= PAGE }).reverse()
}

/** Every document that somebody starts with. */
export function docsFor(me: Me): { [K in Kind]: Docs[K][] } {
  const s = me.owner ? undefined : seen(me)
  return Object.fromEntries(kinds.map(k => {
    let docs: Docs[Kind][] = all(k)
    if (k === "message") docs = (docs as Message[]).filter(m => !m.wake)
    if (s) docs = docs.flatMap(d => (partOf(s, k, d) as Docs[Kind]) ?? [])
    else docs = docs.map(d => forOwner(k, d))
    if (k === "message") docs = newest(docs as Message[])
    return [k, docs]
  })) as unknown as { [K in Kind]: Docs[K][] }
}

/** The page before, of the chat of one God.
 *  When `to` names a message to reach, brings everything from a little before it up to `before`, without a gap, at most 5,000.
 *  When `since` gives a time, brings everything from a little before the first message with `at > since` up to `before`, newest 5,000 if more. */
export function older(me: Me, project: string, before: number, to?: string, since?: number): Message[] {
  const p = myGod(me, project).id, s = me.owner ? undefined : seen(me)
  const chat = all("message").flatMap(m => m.wake || m.project !== p ? [] : s ? (partOf(s, "message", m) as Message | undefined) ?? [] : forOwner("message", m))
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

type Peer = { me: Me; send(text: string): void; close(): void; see(c: Change, text: () => string): void }
const peers = new Set<Peer>()
const typed = new Map<string, number>()
const TYPING_MS = 4_000

/** What one member was told, so that what is taken away is said to be gone. */
function memberFeed(me: Me, send: (text: string) => void, parts: boolean) {
  const known = new Map<string, { kind: Kind; id: string; text: string }>()
  const tell = (kind: Kind, doc: { id: string }) => {
    const text = JSON.stringify(doc), key = `${kind} ${doc.id}`, old = known.get(key)?.text
    if (old === text) return
    known.set(key, { kind, id: doc.id, text })
    send(told(kind, doc, parts ? old : undefined, text))
  }
  const gone = (kind: Kind, id: string) => { if (known.delete(`${kind} ${id}`)) send(JSON.stringify({ kind, gone: id })) }
  const look = (s: Seen, kind: Kind, id: string, doc: Docs[Kind] | undefined) => {
    const view = doc && partOf(s, kind, doc)
    view ? tell(kind, view) : gone(kind, id)
  }
  // Which Gods and people they have. When that changes, all that was told is looked at again.
  const reach = (s: Seen) => JSON.stringify([[...s.gods], [...s.people], s.unnamed?.source])
  let had = "", role = roleOf(me)
  return {
    /** What this user may see now, as one text. */
    sees: () => had + role,
    /** The start: everything, remembered as told. */
    start() {
      had = reach(seen(me)); role = roleOf(me)
      const docs = docsFor(me)
      for (const k of kinds) for (const doc of docs[k]) known.set(`${k} ${doc.id}`, { kind: k, id: doc.id, text: JSON.stringify(doc) })
      return docs
    },
    see(c: Change) {
      const s = seen(me)
      const has = c.kind === "project" || c.kind === "user" ? reach(s) : had
      // A God decides what else is seen: look again at all that was told, and at all there is now.
      if (has !== had) {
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
  const feed = me.owner ? undefined : memberFeed(me, send, parts)
  const peer: Peer = { me, send, close, see: feed ? c => feed.see(c) : (c, text) => send(parts ? text() : JSON.stringify("gone" in c ? c : { kind: c.kind, doc: forOwner(c.kind, c.doc) })) }
  const docs = feed ? feed.start() : docsFor(me), sees = () => feed?.sees() ?? "owner"
  const less = missed(since, sees(), docs, me.owner)
  peers.add(peer)
  const tellAll = () => { for (const p of all("project")) if (belongs(me, p.id)) here(p.id) }
  return {
    start: less ? { ...less, more: true } : { docs },
    /** Up to where this page has heard everything. */
    mark: () => mark(sees()),
    /** Says who is here, once the page has its documents. */
    greet: tellAll,
    off: () => { peers.delete(peer); tellAll() },
  }
}

const people = new Map<string, string>()
listen(c => {
  if (c.kind === "message" && (("doc" in c && c.doc.wake) || ("gone" in c && c.gone.startsWith("wake-")))) return
  let text: string | undefined
  const owners = "gone" in c ? c : { kind: c.kind, doc: forOwner(c.kind, c.doc) } as Change
  const whole = () => (text ??= toldOwner(owners))
  // What was told before has to be right, also while no page of the owner is open.
  whole()
  for (const p of [...peers]) try { p.see(c, whole) } catch (e) { console.error("A socket missed a change", e); p.close() }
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

export type ReplyInput = { message: string; quest?: undefined } | { quest: string; message?: undefined }
/** Same sentence for missing and out-of-scope reply targets so nobody can probe. */
export const BAD_REPLY = "What you replied to is not here."

/** Looks up what is replied to within the chat of a God, as this user sees it, and builds the snapshot that all trust. */
export function resolveReply(me: Me, input: ReplyInput | undefined, project: string): ReplyRef | undefined {
  if (!input) return undefined
  const s = me.owner ? undefined : seen(me)
  if (input.message !== undefined) {
    const m = get("message", input.message)
    if (!m || m.wake || m.project !== project || (s && !partOf(s, "message", m))) throw new Error(BAD_REPLY)
    const q = isStateLine(m) && m.quest ? get("quest", m.quest) : undefined
    return {
      message: m.id,
      ...(q?.project === project && { quest: q.id }),
      project: m.project,
      from: m.from,
      ...(m.by && { by: m.by }),
      text: snippet(m.text),
      ...(m.media?.length && { files: m.media.length }),
    }
  }
  const q = get("quest", input.quest)
  if (!q || q.project !== project || (s && !partOf(s, "quest", q))) throw new Error(BAD_REPLY)
  return { quest: q.id, project: q.project, from: "quest", text: snippet(q.title), ...(q.media?.length && { files: q.media.length }) }
}

/** A message in the chat of a God, by whoever belongs to it. The same id again, after a lost connection, changes nothing. */
export function say(me: Me, x: { id?: string; project: string; text: string; media: string[]; re?: ReplyInput }) {
  const p = myGod(me, x.project), old = x.id ? get("message", x.id) : undefined
  // Also an id of somebody else: nothing is written over, and nothing is said about it.
  if (old) return
  if (x.media.some(id => !mayRead(me, id) || (!me.owner && get("media", id)!.project !== p.id))) throw new Error("That file is not there.")
  const text = hasOpenSecretQuestion(p.id) && looksSecret(x.text) ? "(hidden)" : hide(x.text)
  wish(p, { id: x.id, text, by: me.id, media: x.media.length ? x.media : undefined, re: resolveReply(me, x.re, p.id) })
  // What they were writing is here now.
  if (typed.delete(`${p.id} ${me.id}`)) here(p.id)
}
