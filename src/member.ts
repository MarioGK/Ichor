/** What a member of a God gets of each document. Every field is named, so a new one stays unseen until somebody decides.
 *  What they may do is in `rights.ts`; who is a member is in `access.ts`. */
import { createHash } from "node:crypto"
import { godsOf } from "./access.ts"
import { formerly } from "./address.ts"
import { moves } from "./rights.ts"
import { hide } from "./secret.ts"
import { running } from "./servers.ts"
import { all, get, listen } from "./store.ts"
import type { Cite, Docs, Kind, LogoFile, Media, Message, Project, Quest, Run, Server, Task } from "./types.ts"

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

/** An agent at work, without its thread in T3 Code: only a mark that keeps two of them apart. */
const agent = (r: Run | undefined): Run | undefined => r && {
  ...pick(r, "server", "model", "branch", "started", "ended"),
  thread: createHash("sha256").update(r.thread).digest("hex").slice(0, 12), link: "",
} as Run
const file = (f: LogoFile): LogoFile => pick(f, "id", "type", "size", "w", "h", "path")

// --- Each kind of document. The same for every member, so it is made once for each version of a document. ---

const made = new WeakMap<object, Map<string, unknown>>()
let questMade = new WeakMap<object, Map<string, unknown>>()
let privateTargets: Set<string> | undefined
let joinedByTarget: Map<string, string[]> | undefined
let copiedByProject: Map<string, { words: Set<string>; whys: Set<string> }> | undefined
function once<T extends object>(s: Seen, doc: T, make: () => T, cache = made): T {
  let all = cache.get(doc)
  if (!all) cache.set(doc, all = new Map())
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

type BetterEntry = NonNullable<Quest["better"]>[number]

const IMPROVED_HEAD = "Improved. These newer words win over everything below that says otherwise:"
const FOLLOW_UP_GOAL = /^(Builds on quest \d+ \("[\s\S]*?"\), which (?:is nearly live|is live|was stopped)\.) What is wanted now:\n([\s\S]+)$/
const REST_WHOLE_GOAL = /(\n\nThe whole wish, to understand it \(what quest (\d+) did is no part of this one\):\n)([\s\S]*)$/

const composeGoal = (wish: string, better: readonly Pick<BetterEntry, "text">[]) =>
  better.length ? `${IMPROVED_HEAD}\n${[...better].reverse().map(b => `- ${b.text}`).join("\n")}\n\n${wish}`.slice(0, 16_000) : wish

function stripFollowUpFallback(q: Quest, text: string): string {
  const m = FOLLOW_UP_GOAL.exec(text)
  if (!m) return text
  const tail = m[2]!.trim()
  if (!tail) return text
  const words = q.words
  const rolledOff = !words?.length || words.length >= 30 || (q.events?.filter(e => e.what === "added").length ?? 0) >= 29
  return rolledOff || words.some(w => hide(w).trim().startsWith(tail)) ? m[1]! : text
}

function sanitizeGoalText(q: Quest, text: string, visited: Set<string>): string {
  let out = stripFollowUpFallback(q, text)
  const rest = REST_WHOLE_GOAL.exec(out)
  if (rest) {
    const parentN = Number(rest[2])
    const parent = all("quest").find(o => o.project === q.project && o.n === parentN)
    if (parent && !visited.has(parent.id) && hasPrivateSource(parent)) {
      const nextVisited = new Set(visited)
      nextVisited.add(q.id)
      const parentSafe = safeGoalParts(parent, true, visibleBetter(parent, true), nextVisited).goal
      out = out.slice(0, rest.index) + rest[1]! + parentSafe
    }
  }
  return out
}

const isCopiedWordsText = (b: BetterEntry) => {
  if (b.from) return false
  const text = b.text.trim()
  const words = b.words.trim()
  return !!text && !!words && words.startsWith(text)
}

const isPrivateBetterText = (b: BetterEntry, hideSource: boolean) => {
  if (!hideSource || !isCopiedWordsText(b)) return false
  if (b.notes?.length && !hasPrivateNoteIds(b.notes)) return false
  if (b.by && get("user", b.by)?.role === "guest") return false
  return true
}

function visibleBetter(q: Quest, hideSource: boolean): BetterEntry[] | undefined {
  if (!q.better) return undefined
  if (!hideSource) return q.better
  return q.better.filter(b => !isPrivateBetterText(b, true))
}

export const joinedGoal = (src: Quest, goal: string) =>
  `Quest ${src.n} ("${src.title}") is now part of this one. It wants:\n${goal}`

function safeGoalParts(
  q: Quest,
  hideSource: boolean,
  keptBetter: BetterEntry[] | undefined,
  visited = new Set<string>(),
): { goal: string; wish?: string; better?: BetterEntry[] } {
  const baseWish = q.wish !== undefined
    ? (hideSource ? sanitizeGoalText(q, q.wish, visited) : q.wish)
    : undefined
  if (!q.better) {
    const goal = hideSource ? sanitizeGoalText(q, q.goal, visited) : q.goal
    return { goal, ...(baseWish !== undefined && { wish: baseWish }) }
  }
  const rawKept = keptBetter ?? q.better
  const dropped = rawKept.length !== q.better.length
  let changedText = dropped || baseWish !== q.wish
  const mapped: BetterEntry[] = rawKept.map(b => {
    let text = b.text
    if (b.from && !visited.has(b.from)) {
      const src = get("quest", b.from)
      if (src && hasPrivateSource(src)) {
        const nextVisited = new Set(visited)
        nextVisited.add(q.id)
        const srcSafe = safeGoalParts(src, true, visibleBetter(src, true), nextVisited).goal
        // A saved join may contain a shortened, whitespace-collapsed copy of the owner's goal.
        text = joinedGoal(src, srcSafe)
        if (text !== b.text) changedText = true
      }
    }
    return {
      ...pick(b, "at", "by", "from"),
      text,
      words: hideSource ? "" : b.words,
    }
  })
  let goal = q.goal
  let wish = baseWish
  const improvedFallbackTail = baseWish === undefined && hideSource && goal.startsWith(IMPROVED_HEAD)
    ? (() => {
        const sep = goal.indexOf("\n\n")
        const rawTail = sep >= 0 ? goal.slice(sep + 2) : ""
        const safeTail = sanitizeGoalText(q, rawTail, visited)
        return safeTail !== rawTail ? safeTail : undefined
      })()
    : undefined
  if (changedText || improvedFallbackTail !== undefined) {
    if (baseWish !== undefined) {
      goal = composeGoal(baseWish, mapped)
      wish = mapped.length ? baseWish : undefined
    } else if (goal.startsWith(IMPROVED_HEAD)) {
      const sep = goal.indexOf("\n\n")
      const tail = improvedFallbackTail ?? (sep >= 0 ? goal.slice(sep + 2) : "")
      goal = composeGoal(tail, mapped)
    }
  }
  const better = mapped.length ? mapped : (dropped ? undefined : [])
  return {
    goal,
    ...(wish !== undefined && { wish }),
    ...(better !== undefined && { better }),
  }
}

function eventsOf(q: Quest, hideAddedWhy: boolean): Quest["events"] {
  if (!q.events) return undefined
  if (!hideAddedWhy) return deep(q.events)
  return deep(q.events.map(e => {
    if (e.what !== "added" || e.why === undefined) return e
    const { why: _, ...rest } = e
    return rest
  }))
}

function notesOf(q: Quest): string[] | undefined {
  if (!q.notes?.length) return undefined
  const kept = q.notes.filter(id => !isPrivateNote(get("message", id)))
  return kept.length ? deep(kept) : undefined
}

function questOf(q: Quest): Quest {
  const hideSource = hasPrivateSource(q)
  const keptBetter = visibleBetter(q, hideSource)
  const parts = safeGoalParts(q, hideSource, keptBetter)
  const notes = notesOf(q)
  const events = eventsOf(q, hideSource)
  return {
    ...deep(pick(q, "id", "n", "project", "campaign", "title", "joined", "small", "wished", "large", "media", "state", "before", "why", "wants", "instead", "ready", "behind", "behindStuck",
      "after", "anyway", "pushed", "replanned", "shots", "hero", "plan", "built", "look", "round", "merges", "evidence", "proofs", "asked", "files", "learned",
      "helped", "found", "findings", "left", "laterQuest", "report", "tries", "starts", "closed", "cleaned", "at", "ended")),
    goal: deep(parts.goal),
    ...(parts.wish !== undefined && { wish: deep(parts.wish) }),
    ...(!hideSource && q.words && { words: deep(q.words) }),
    ...(parts.better !== undefined && { better: deep(parts.better) }),
    ...(notes && { notes }),
    ...(events && { events }),
    ...pick(q, "commit"),
    // Of a quest that is taken back, only that it is out. What was found and asked is the owner's.
    ...((q.undo?.state === "taken" || q.undo?.state === "bringing") && { undo: pick(q.undo, "state", "at", "seen", "bad") }),
    ...(q.help && { help: helpOf(q.help) }),
    ...(q.leader && { leader: agent(q.leader) }), ...(q.judge && { judge: agent(q.judge) }),
    ...(q.short && { short: { ...pick(q.short, "judged", "tries", "checks", "commit", "files"), ...(q.short.by && { by: agent(q.short.by) }) } }),
  } as Quest
}

/** Member-safe quest projection without private owner/to-do source text (reused by member God prompts). */
export const publicQuest = (q: Quest): Quest => questOf(q)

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

const citeOf = (c: Cite): Cite => ({
  ...deep(pick(c, "message", "sourceAt", "quest", "project", "from", "by", "part", "task", "agent", "turn", "where", "text", "of", "note")),
  ...(c.change && { change: deep(pick(c.change, "view", "path", "line", "to", "side", "commit")) }),
}) as Cite

const isOwners = (m: Message | undefined) => m?.suggest?.kind === "rule" || m?.suggest?.kind === "skill" || !!m?.todo || !!m?.todos || !!m?.todoOnly

/** True for owner-only care cards (rule, skill), to-dos and any reply chain that quotes one. */
export function ownerOnlyMessage(m: Message): boolean {
  if (isOwners(m)) return true
  const visited = new Set<string>([m.id])
  let ref = m.re?.message
  while (ref && !visited.has(ref)) {
    visited.add(ref)
    const target = get("message", ref)
    if (!target) break
    if (isOwners(target)) return true
    ref = target.re?.message
  }
  return false
}

const isPrivateNote = (m: Message | undefined) => !!m && !m.wake && ownerOnlyMessage(m)
const hasPrivateNoteIds = (notes: readonly string[] | undefined) => !!notes?.some(id => isPrivateNote(get("message", id)))

function privateQuestTargets(): ReadonlySet<string> {
  if (privateTargets) return privateTargets
  const out = new Set<string>()
  for (const m of all("message")) {
    if (!isPrivateNote(m)) continue
    if (m.became?.quest && (m.became.kind === "quest" || m.became.kind === "steer")) out.add(m.became.quest)
    for (const a of m.became?.also ?? []) {
      if (a.kind === "quest" || a.kind === "steer") out.add(a.quest)
    }
    if (!m.became && m.quest) out.add(m.quest)
  }
  return (privateTargets = out)
}

function joinedSourcesMap(): ReadonlyMap<string, string[]> {
  if (joinedByTarget) return joinedByTarget
  const out = new Map<string, string[]>()
  for (const o of all("quest")) {
    if (o.joined === undefined) continue
    const key = `${o.project}\0${o.joined}`
    const arr = out.get(key)
    if (arr) arr.push(o.id)
    else out.set(key, [o.id])
  }
  return (joinedByTarget = out)
}

const cleanWhy300 = (s: string) => hide(s.trim().slice(0, 600)).trim().slice(0, 300)

const hasDirectPrivateNote = (q: Quest) =>
  hasPrivateNoteIds(q.notes)
  || privateQuestTargets().has(q.id)
  || !!q.better?.some(b => hasPrivateNoteIds(b.notes))

function privateParentQuests(q: Quest): Quest[] {
  const out: Quest[] = []
  const push = (o: Quest | undefined) => { if (o) out.push(o) }
  if (q.part?.from) push(get("quest", q.part.from))
  for (const id of q.joinedFrom ?? []) push(get("quest", id))
  for (const b of q.better ?? []) if (b.from) push(get("quest", b.from))
  for (const id of joinedSourcesMap().get(`${q.project}\0${q.n}`) ?? []) push(get("quest", id))
  const rest = /^Rest of quest (\d+): /.exec(q.title)
  if (rest) {
    const parentN = Number(rest[1])
    if (q.after?.includes(parentN)) push(all("quest").find(o => o.project === q.project && o.n === parentN))
  }
  const restGoal = REST_WHOLE_GOAL.exec(q.wish ?? q.goal)
  if (restGoal) push(all("quest").find(o => o.project === q.project && o.n === Number(restGoal[2])))
  return out
}

function hasProvenancePrivateSource(q: Quest | undefined, visited = new Set<string>()): boolean {
  if (!q || visited.has(q.id)) return false
  visited.add(q.id)
  return hasDirectPrivateNote(q) || privateParentQuests(q).some(parent => hasProvenancePrivateSource(parent, visited))
}

function privateCopiedMap(): ReadonlyMap<string, { words: Set<string>; whys: Set<string> }> {
  if (copiedByProject) return copiedByProject
  const out = new Map<string, { words: Set<string>; whys: Set<string> }>()
  for (const src of all("quest")) {
    if (!hasProvenancePrivateSource(src)) continue
    let entry = out.get(src.project)
    if (!entry) out.set(src.project, entry = { words: new Set(), whys: new Set() })
    const words = src.words ?? []
    if (words.length) {
      const hasPublicStart = !!src.notes?.length && !hasPrivateNoteIds(src.notes) && !FOLLOW_UP_GOAL.test(src.wish ?? src.goal)
      const startK = hasPublicStart ? 2 : 1
      for (let k = startK; k <= words.length; k++) {
        const joined = hide(words.slice(0, k).join("\n\n")).trim().slice(0, 20_000)
        if (!joined) continue
        entry.words.add(joined)
        const why = cleanWhy300(joined)
        if (why) entry.whys.add(why)
      }
    } else if (src.goal.trim()) {
      const joined = hide(src.goal).trim().slice(0, 20_000)
      entry.words.add(joined)
      const why = cleanWhy300(joined)
      if (why) entry.whys.add(why)
    }
  }
  return (copiedByProject = out)
}

function hasCopiedFromPrivateQuest(q: Quest): boolean {
  const sigs = privateCopiedMap().get(q.project)
  if (!sigs) return false
  if (q.words?.some(w => sigs.words.has(hide(w).trim().slice(0, 20_000)))) return true
  if (q.events?.some(e => e.what === "added" && !!e.why && sigs.whys.has(e.why))) return true
  return false
}

/** True when any source provenance of `q` is an owner-only note (including closed to-do wakes or previously separated joins), so raw source words stay private. */
function hasPrivateSource(q: Quest | undefined, visited = new Set<string>()): boolean {
  if (!q || visited.has(q.id)) return false
  visited.add(q.id)
  return hasDirectPrivateNote(q) || hasCopiedFromPrivateQuest(q) || privateParentQuests(q).some(parent => hasPrivateSource(parent, visited))
}

listen(c => {
  if (c.kind === "message") {
    privateTargets = undefined
    copiedByProject = undefined
    if ("gone" in c || isPrivateNote(c.doc) || c.doc.quest || c.doc.became?.quest || c.doc.became?.also?.length) questMade = new WeakMap()
  } else if (c.kind === "quest") {
    joinedByTarget = undefined
    copiedByProject = undefined
    questMade = new WeakMap()
  }
})

/** The words of a message, for whoever may read it. What the owner is asked about settings stays a line without its buttons. */
const messageOf = (m: Message): Message => ({
  ...deep(pick(m, "id", "project", "from", "by", "text", "media", "at", "note", "became", "missed", "state", "quest", "asks", "to", "answers", "about", "habit", "wishes")),
  ...(m.re && { re: deep(pick(m.re, "message", "quest", "project", "from", "by", "text", "files")) }),
  ...(m.cites && { cites: m.cites.map(citeOf) }),
}) as Message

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
      const keptBetter = visibleBetter(q, hasPrivateSource(q))
      const base = once(s, q, () => questOf(q), questMade)
      const better = keptBetter && base.better && keptBetter.some(b => b.by && !writer(s, b.by))
        ? base.better.map((b, i) => {
            const rawBy = writer(s, keptBetter[i]?.by)
            const { by: _, ...rest } = b
            return rawBy ? { ...rest, by: rawBy } : rest
          })
        : undefined
      return { ...base, ...(better && { better }), ...(by && { by }), may: moves(q, s.me.id) } as Quest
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
      return !!m.project && s.gods.has(m.project) ? once(s, m, () => pick(m, "id", "name", "type", "size", "by", "at", "project", "kind", "odd", "macros") as Media) : undefined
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
      return m.by === s.me.id ? messageOf(m) : once(s, m, () => messageOf(m))
    }
    // Money, schedules, care runs, routines, to-dos, the God's folder and the models at their limit are the owner's.
    case "settings": case "room": case "schedule": case "routine": case "habit": case "todo": return
    default: return undecided(kind)
  }
}
const undecided = (_: never): undefined => undefined
