/** What a member of a God gets of each document. Every field is named, so a new one stays unseen until somebody decides.
 *  What they may do is in `rights.ts`; who is a member is in `access.ts`. */
import { secretQuestion, settingsParts } from "./ask-risk.ts"
import { createHash } from "node:crypto"
import { godsOf } from "./access.ts"
import { formerly } from "./address.ts"
import { archivedNote } from "./owner-note.ts"
import { quickAnswers } from "./quick-answer.ts"
import { moves } from "./rights.ts"
import { hide } from "./secret.ts"
import { running } from "./servers.ts"
import { all, get } from "./store.ts"
import type { Cite, Docs, Kind, LogoFile, Media, Message, Project, Quest, Question, Run, Server, Task, Went } from "./types.ts"

type Me = { id: string }
export const OTHER_AWAY = "This server does not answer."

/** Takes the named fields that are there. */
function pick<T extends object, const K extends keyof T>(x: T, ...keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>
  for (const k of keys) if (x[k] !== undefined) out[k] = x[k]
  return out
}

// --- Words: no key, no address of a machine, and no path to a secret ---

const LOGIN_AT = /\b[a-z_][\w.-]{0,31}@(?:\d{1,3}(?:\.\d{1,3}){3}|[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:local|lan|internal|ts\.net))(?![\w-])/gi
const INNER_IP = /\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.\d{1,3}){2,3}(?::\d{1,5})?\b/g
const THREAD = /\bmcp:[0-9a-f]{8}-[0-9a-f-]{27}/gi
const SECRET_PATH = /(?:~|\/)[\w./~-]*\/(?:secrets?|\.ssh|\.aws|\.config|credentials?)(?:\/[\w./-]*)?/gi
export function clean(text: string): string {
  let out = hide(text).replace(SECRET_PATH, "(hidden)").replace(THREAD, "(a thread)").replace(LOGIN_AT, "(a server)").replace(INNER_IP, "(a server)")
  for (const s of all("server")) {
    if (s.ssh && s.ssh !== s.id && s.ssh.length > 3) out = out.replaceAll(s.ssh, s.id)
    if (out.includes(`@${s.id}`)) out = out.replace(new RegExp(`[\\w.-]+@${s.id}(?![\\w-])`, "g"), s.id)
    if (s.rented?.instance) out = out.replaceAll(s.rented.instance, s.id)
  }
  return out
}
/** Cleans every text in a value. */
function deep<T>(v: T): T {
  if (typeof v === "string") return clean(v) as T
  if (Array.isArray(v)) return v.map(deep) as T
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) as T
  return v
}

const wentOf = (w: Went[] | undefined): Went[] | undefined => w?.map(x => ({
  media: x.media,
  way: x.way,
  model: x.model,
  ...(x.why && { why: clean(x.why) }),
}))

/** An agent at work, without its thread in T3 Code: only a mark that keeps two of them apart. */
const agent = (r: Run | undefined): Run | undefined => r && {
  ...pick(r, "server", "model", "branch", "started", "ended"),
  ...(r.went && { went: wentOf(r.went) }),
  thread: createHash("sha256").update(r.thread).digest("hex").slice(0, 12), link: "",
} as Run
const file = (f: LogoFile): LogoFile => pick(f, "id", "type", "size", "w", "h", "path")

// --- Each kind of document. The same for every member, so it is made once for each version of a document. ---

const made = new WeakMap<object, Map<string, unknown>>()
function once<T extends object>(s: Seen, doc: T, make: () => T): T {
  let all = made.get(doc)
  if (!all) made.set(doc, all = new Map())
  let v = all.get(s.unnamed?.source ?? "") as T | undefined
  if (!v) all.set(s.unnamed?.source ?? "", v = unname(s, make()))
  return v
}
/** Takes the names of Gods that are not theirs out of every text. */
export function unname<T>(s: Seen, v: T): T {
  if (!s.unnamed) return v
  if (typeof v === "string") return v.replace(s.unnamed, "another God") as T
  if (Array.isArray(v)) return v.map(x => unname(s, x)) as T
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unname(s, x)])) as T
  return v
}

function projectOf(p: Project): Project {
  const { logo } = p
  return {
    ...deep(pick(p, "id", "name", "branch", "rule", "servers", "push", "live", "models", "allowed", "fallback", "archived")),
    ...pick(p, "members", "reading", "was", "places", "named"),
    ...(p.names && { names: formerly(p.names) }),
    ...(p.memory && { memory: p.memory.map(m => deep(pick(m, "id", "text", "from", "at"))) }),
    ...(p.god && { god: agent(p.god) }), ...(p.memberGod && { memberGod: agent(p.memberGod) }),
    ...(p.fresh && { fresh: p.fresh.map(f => pick(f, "id", "at")) }),
    ...(logo && { logo: {
      ...pick(logo, "pick", "mark", "at"), ...(logo.show && { show: file(logo.show) }), ...(logo.icon && { icon: file(logo.icon) }),
      ...(logo.found && { found: file(logo.found) }), ...(logo.own && { own: file(logo.own) }), ...(logo.list && { list: logo.list.map(file) }),
    } }),
  } as Project
}

const helpOf = (h: Quest["help"]): Quest["help"] => h && {
  ...deep(pick(h, "state", "n", "after", "afterId", "forIchor", "until")),
  reasons: [],
  total: 0,
  ...(h.case && { case: { ...pick(h.case, "what", "step", "n", "since", "fromHistory"), key: "", line: "" } }),
}

const questOf = (q: Quest): Quest => ({
  ...deep(pick(q, "id", "n", "project", "campaign", "title", "goal", "wish", "better", "joined", "words", "small", "wished", "large", "media", "state", "before", "why", "wants", "instead", "ready", "behind", "behindStuck",
    "after", "anyway", "pushed", "replanned", "shots", "hero", "plan", "built", "look", "round", "merges", "evidence", "proofs", "asked", "files", "notes", "learned",
    "helped", "found", "findings", "left", "laterQuest", "report", "tries", "starts", "closed", "cleaned", "at", "ended", "events")),
  ...pick(q, "commit"),
  // Of a quest that is taken back, only that it is out. What was found and asked is the owner's.
  ...((q.undo?.state === "taken" || q.undo?.state === "bringing") && { undo: pick(q.undo, "state", "at", "seen", "bad") }),
  ...(q.help && { help: helpOf(q.help) }),
  ...(q.leader && { leader: agent(q.leader) }), ...(q.judge && { judge: agent(q.judge) }),
  ...(q.short && { short: { ...pick(q.short, "judged", "tries", "checks", "commit", "files"), ...(q.short.by && { by: agent(q.short.by) }) } }),
}) as Quest

const taskOf = (t: Task): Task => ({
  ...deep(pick(t, "id", "quest", "n", "title", "plain", "brief", "role", "model", "done_means", "prove", "proofs", "files", "after", "held", "state", "tries", "tried",
    "result", "summary", "suggests", "why", "notes")),
  ...pick(t, "base", "commit", "checked"),
  ...(t.run && { run: agent(t.run) }), ...(t.check && { check: agent(t.check) }),
}) as Task

/** How many agents of Gods that are not theirs work on a server. Only the number: no name, no quest. */
function otherWork(server: string, gods: ReadonlySet<string>): number {
  const own = new Set<Run>()
  const add = (r?: Run) => { if (r) own.add(r) }
  for (const p of all("project")) if (gods.has(p.id)) { add(p.god); add(p.memberGod) }
  for (const q of all("quest")) if (gods.has(q.project)) { add(q.leader); add(q.judge) }
  for (const t of all("task")) if (gods.has(get("quest", t.quest)?.project ?? "")) { add(t.run); add(t.check) }
  return running(server).filter(r => !own.has(r)).length
}

/** A machine rented for another God never works for theirs, so it is not there for them. */
export const seesServer = (s: Server, gods: ReadonlySet<string>) => !s.rented?.project || gods.has(s.rented.project)
const serverOf = (s: Server, gods: ReadonlySet<string>): Server => ({
  id: s.id, ssh: null, on: s.on, ...(s.only && { only: s.only }), other: otherWork(s.id, gods),
  ...(s.load && { load: { ...pick(s.load, "at", "online", "cores", "load1", "freeGb", "totalGb", "diskGb"), ...(s.load.error && { error: OTHER_AWAY }) } }),
  ...(s.rented && { rented: { instance: "", state: s.rented.state, made: s.rented.made } }),
})

/** What a God is called: its name, also written apart ("TerraScale" as "terra scale"), and its repository. */
const namesOf = (p: Project) => [
  p.name.trim().replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").toLowerCase(),
  p.url.toLowerCase().replace(/\/+$/, "").split(/[/:]/).at(-1)!.replace(/\.git$/, ""),
].filter((n, i) => n.length > (i ? 3 : 1))

export type Seen = { me: Me; gods: ReadonlySet<string>; people: ReadonlySet<string>; /** Finds the names of the Gods that are not theirs in a text. */ unnamed?: RegExp }
/** Finds the names of all Gods but these. */
function notNamed(own: readonly Project[]): RegExp | undefined {
  const gods = new Set(own.map(p => p.id)), mine = new Set(own.flatMap(namesOf))
  const full = [...new Set(all("project").filter(p => !gods.has(p.id)).flatMap(namesOf).filter(n => ![...mine].some(m => m.includes(n))))]
  const word = (n: string) => { const w = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[\s_-]+/g, "[\\s_-]*"); return n.length < 6 ? `(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])` : w }
  return full.length ? new RegExp(full.sort((a, b) => b.length - a.length).map(word).join("|"), "giu") : undefined
}
/** Whose Gods these are, who else is in them, and what the others are called. */
export function seen(me: Me): Seen {
  const own = godsOf({ id: me.id, owner: false }).filter(p => !p.archived), gods = new Set(own.map(p => p.id))
  const owners = gods.size ? all("user").filter(u => u.role === "owner").map(u => u.id) : []
  const unnamed = notNamed(own)
  return {
    ...(unnamed && { unnamed }),
    me, gods, people: new Set([...own.flatMap(p => p.members ?? []), ...owners]),
  }
}
/** What the God may be told, or show, in a turn with a member's words: nothing by which it could tell of another God, of machines or of keys. */
export function onlyOf<T>(p: Project, v: T): T {
  const unnamed = notNamed([p])
  return unname({ me: { id: "" }, gods: new Set([p.id]), people: new Set(), ...(unnamed && { unnamed }) }, deep(v))
}
/** What others and the God said, as a member may read it. One's own words stay as they are. */
export const heard = <T extends { by?: string }>(s: Seen, m: T): T => !s.gods.size || m.by === s.me.id ? m : unname(s, deep(m))
/** What is inside a file of a God, as a member may read it: the outputs of proofs name machines, paths and other Gods too. */
export const inside = <T>(me: Me, v: T): T => unname(seen(me), deep(v))
/** What somebody is for the page. */
export const roleOf = (me: Me & { owner: boolean }) => me.owner ? "owner" as const : isMember(me) ? "member" as const : "guest" as const
/** Whether somebody is a member of any God. */
export const isMember = (me: Me) => seen(me).gods.size > 0
const names = (s: Seen, text: string) => !!s.unnamed && text.search(s.unnamed) >= 0
/** Somebody who wrote: a person, or one of their Gods. Another God stays unnamed. */
const writer = (s: Seen, by: string | undefined) => by && get("project", by) && !s.gods.has(by) ? undefined : by

/** Visible questions on a quest for a member: strips internal/secret fields. */
function visibleQuestionsOf(s: Seen, q: Quest): Question[] | undefined {
  if (!q.questions?.length) return undefined
  const visible = q.questions
    .map(x => ({
      id: x.id,
      n: x.n,
      who: x.who,
      ...(x.task !== undefined && { task: x.task }),
      at: x.at,
      parts: (secretQuestion(x) ? settingsParts(x.parts) : x.parts).map(p => ({
        text: unname(s, clean(p.text)),
        choices: p.choices.map(c => unname(s, clean(c))),
        ...(p.multi && { multi: true }),
      })),
      kind: x.kind,
      ...(secretQuestion(x) && { secret: true }),
      state: x.state,
      ...(x.answer !== undefined && { answer: unname(s, clean(x.answer)) }),
      ...(x.by !== undefined && { by: x.by }),
      ...(x.ended !== undefined && { ended: x.ended }),
    })) as Question[]
  return visible.length ? visible : undefined
}
const citeOf = (c: Cite): Cite => ({
  ...deep(pick(c, "message", "sourceAt", "quest", "project", "from", "by", "part", "task", "agent", "turn", "where", "text", "of", "note")),
  ...(c.change && { change: deep(pick(c.change, "view", "path", "line", "to", "side", "commit")) }),
}) as Cite

/** Stills inherit their source's visibility, including ones produced after the move. */
export function ownerOnlyMedia(file: Media): boolean {
  const seen = new Set<string>()
  let m: Media | undefined = file
  while (m && !seen.has(m.id)) {
    if (m.ownerOnly) return true
    seen.add(m.id)
    m = m.of ? get("media", m.of) : undefined
  }
  // Before startup has marked the files, the only link may be on the original note.
  return all("room").some(r => r.archived) && all("message").some(n =>
    archivedNote(n) && n.media?.some(id => seen.has(id)))
}

/** Replies and citations can alternate, branch, or point back to an earlier message. */
export function ownerOnlyMessage(m: Message): boolean {
  const pending = [m], visited = new Set<string>()
  while (pending.length) {
    const cur = pending.pop()!
    if (visited.has(cur.id)) continue
    visited.add(cur.id)
    if (cur.ownerOnly || archivedNote(cur) || cur.suggest?.kind === "rule" || cur.suggest?.kind === "skill"
      || cur.todo || cur.todos || cur.todoOnly) return true
    for (const id of cur.media ?? []) {
      const file = get("media", id)
      if (file && ownerOnlyMedia(file)) return true
    }
    const follow = (id?: string) => {
      const target = id && get("message", id)
      if (target && !visited.has(target.id)) pending.push(target)
    }
    follow(cur.re?.message)
    for (const c of cur.cites ?? []) follow(c.message)
    if (cur.from === "god") {
      follow(cur.about)
      // Earlier God replies and failure notices only identify their note in the document id.
      follow(/^reply-(.+)-\d+$/.exec(cur.id)?.[1] ?? /^missed-(.+)$/.exec(cur.id)?.[1])
    }
  }
  return false
}

/** The words of a message, for whoever may read it. What the owner is asked about settings stays a line without its buttons. */
function messageOf(s: Seen, m: Message): Message {
  // A reply must survive both privacy filters unchanged, even when an earlier choice disappears.
  const answers = quickAnswers(m.answers).filter(a => m.answers?.includes(a) && clean(a) === a && unname(s, a) === a)
  return {
    ...(answers.length && { answers }),
    ...deep(pick(m, "id", "project", "from", "by", "text", "media", "at", "note", "became", "missed", "state", "quest", "question", "asks", "to", "about", "habit", "wishes")),
    ...(m.re && { re: deep(pick(m.re, "message", "quest", "project", "from", "by", "text", "files")) }),
    ...(m.went && { went: wentOf(m.went) }),
    ...(m.cites && { cites: m.cites.map(citeOf) }),
  } as Message
}

/** A document as a member may see it, or undefined for nothing. */
export function member(s: Seen, kind: Kind, doc: Docs[Kind]): { id: string } | undefined {
  if (!s.gods.size) return
  switch (kind) {
    case "project": {
      if (!s.gods.has(doc.id)) return
      const p = once(s, doc as Project, () => projectOf(doc as Project))
      // A note that is about another God is left out as a whole.
      const kept = new Set((doc as Project).memory?.filter(m => !names(s, m.text)).map(m => m.id))
      return p.memory && kept.size !== p.memory.length ? { ...p, memory: p.memory.filter(m => kept.has(m.id)) } as Project : p
    }
    case "quest": {
      const q = doc as Quest
      if (!s.gods.has(q.project)) return
      const by = writer(s, q.by)
      const better = q.better?.some(b => b.by && !writer(s, b.by)) ? unname(s, deep(q.better.map(({ by, ...b }) => ({ ...b, ...(writer(s, by) && { by }) })))) : undefined
      const visible = visibleQuestionsOf(s, q)
      return { ...once(s, q, () => questOf(q)), ...(better && { better }), ...(by && { by }), ...(visible && { questions: visible }), may: moves(q, s.me.id) } as Quest
    }
    case "task": {
      const t = doc as Task
      return s.gods.has(get("quest", t.quest)?.project ?? "") ? once(s, t, () => taskOf(t)) : undefined
    }
    case "server": return seesServer(doc as Server, s.gods) ? serverOf(doc as Server, s.gods) : undefined
    case "leader": {
      const l = doc as Docs["leader"]
      if (!s.gods.has(l.project)) return
      return once(s, l, () => deep(pick(l, "id", "project", "name", "field", "named", "avatar", "xp", "level", "delivered", "memory", "skills", "at", "quest", "rested", "done", "archived")) as Docs["leader"])
    }
    case "tavern": {
      const t = doc as Docs["tavern"]
      return s.gods.has(t.project) ? once(s, t, () => deep(pick(t, "id", "project", "quest", "from", "kind", "text", "at")) as Docs["tavern"]) : undefined
    }
    case "media": {
      const m = doc as Media
      if (!m.project || !s.gods.has(m.project) || ownerOnlyMedia(m)) return
      const makeMedia = (): Media => ({
        ...pick(m, "id", "name", "type", "size", "by", "at", "project", "kind", "odd", "macros", "hearing", "seconds", "peaks"),
        ...(m.voice === true && { voice: true }),
        ...(m.words !== undefined && { words: m.by === s.me.id ? m.words : clean(m.words) }),
      }) as Media
      return m.by === s.me.id ? makeMedia() : once(s, m, makeMedia)
    }
    case "user": {
      const u = doc as Docs["user"]
      return s.people.has(u.id) && u.id !== s.me.id ? { ...pick(u, "id", "name", "role", "at", "seen"), email: "" } as Docs["user"] : undefined
    }
    case "message": {
      const m = doc as Message
      // What two Gods say to each other is only for who belongs to both. What Ichor tells the God about a stuck quest never leaves the server.
      // Rule and skill cards quote the owner's private instructions and folder skills, so neither they nor replies quoting them go to members.
      if (!s.gods.has(m.project) || m.wake || ownerOnlyMessage(m) || [m.other, m.by].some(x => x && get("project", x) && !s.gods.has(x))) return
      // One's own words stay as one wrote them.
      return m.by === s.me.id ? messageOf(s, m) : once(s, m, () => messageOf(s, m))
    }
    // Money, schedules, care runs, routines, to-dos, the God's folder and the models at their limit are the owner's.
    case "settings": case "room": case "schedule": case "routine": case "habit": case "todo": return
    default: return undecided(kind)
  }
}
const undecided = (_: never): undefined => undefined
