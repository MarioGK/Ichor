/** What a member of a God gets of each document. Every field is named, so a new one stays unseen until somebody decides.
 *  What they may do is in `rights.ts`; who is a member is in `access.ts`. */
import { createHash } from "node:crypto"
import { answerEligible } from "./answer-blockers.ts"
import { godsOf } from "./access.ts"
import { secretQuestion } from "./ask-risk.ts"
import { scrubEngineText } from "./owner-view.ts"
import { formerly } from "./address.ts"
import { canCopyQuest, clearPrivacyCache, copiedTitles, knownNote, memberBrief, memberCite, memberText, ownerOnlyMessage, safeQuestTitle } from "./member-privacy.ts"
import { questAttribution } from "./quest-attribution.ts"
import { normalizeOptions } from "./question-options.ts"
import { awaitingLink } from "./pending-link.ts"
import { godChoices } from "./quick-answer.ts"
import { moves } from "./rights.ts"
import { hide } from "./secret.ts"
import { seraphRuns } from "./seraphim.ts"
import { running } from "./servers.ts"
import { conversationAnswerOf } from "./conversation-answer.ts"
import { localOutcomes, localReference } from "./conversation-target.ts"
import { all, get, listen } from "./store.ts"
import type { VoiceMedia } from "./voice-intent.ts"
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
let questMade = new WeakMap<object, Map<string, unknown>>()
export { canCopyQuest, memberCite, ownerOnlyMessage, safeQuestTitle }
const COPIED_TITLE = "Follow-up quest"
type TextMask = (text: string) => string
const maskWith = (pattern: RegExp | undefined, replacement: string): TextMask | undefined =>
  pattern ? text => text.replace(pattern, replacement) : undefined

function patch<T extends object>(x: T, changes: Partial<T>): T {
  let out: T | undefined
  for (const k in changes) {
    const next = changes[k]
    if (next !== x[k]) (out ??= { ...x })[k] = next as T[typeof k]
  }
  return out ?? x
}
function maskList<T>(list: T[] | undefined, fn: (item: T) => T): T[] | undefined {
  if (!list) return undefined
  let out: T[] | undefined
  for (let i = 0; i < list.length; i++) {
    const next = fn(list[i]!)
    if (next !== list[i]) (out ??= list.slice())[i] = next
  }
  return out ?? list
}
function maskFields<T extends object, const K extends keyof T>(x: T, m: TextMask, ...keys: K[]): T {
  let out: T | undefined
  for (const k of keys) {
    const v = x[k]
    if (typeof v === "string") {
      const next = m(v)
      if (next !== v) (out ??= { ...x })[k] = next as T[K]
    } else if (Array.isArray(v)) {
      const next = maskList(v, item => typeof item === "string" ? m(item) : item)
      if (next !== v) (out ??= { ...x })[k] = next as T[K]
    }
  }
  return out ?? x
}

const maskRun = (r: Run | undefined, m: TextMask): Run | undefined =>
  r && patch(r, { went: maskList(r.went, w => maskFields(w, m, "why")) })
const maskMemory = (list: Project["memory"], m: TextMask) => maskList(list, x => maskFields(x, m, "text", "from"))
const maskProve = (list: Task["prove"], m: TextMask) => maskList(list, x => maskFields(x, m, "run", "picture", "page", "why"))
const maskProofs = (list: Quest["proofs"], m: TextMask) => maskList(list, x => patch(maskFields(x, m, "why"), {
  what: maskFields(x.what, m, "run", "picture", "page", "why"),
  now: x.now && maskFields(x.now, m, "error", "last", "out"),
  before: x.before && maskFields(x.before, m, "error", "last", "out"),
}))
const maskSuggests = (list: Task["suggests"], m: TextMask) => maskList(list, x => maskFields(x, m, "title", "goal"))
const maskProject = (p: Project, m: TextMask): Project => patch(p, {
  memory: maskMemory(p.memory, m),
  god: maskRun(p.god, m),
  memberGod: maskRun(p.memberGod, m),
})
const maskQuest = (q: Quest, m: TextMask): Quest => patch(
  maskFields(q, m, "title", "goal", "wish", "words", "why", "replanned", "built", "look", "evidence", "helped", "found"),
  {
    campaign: q.campaign && maskFields(q.campaign, m, "name"),
    large: q.large && maskFields(q.large, m, "why"),
    shots: maskList(q.shots, x => maskFields(x, m, "what")),
    plan: q.plan && maskFields(q.plan, m, "summary", "gets", "tests", "risks", "assumed", "judge"),
    proofs: maskProofs(q.proofs, m),
    asked: maskList(q.asked, x => maskFields(x, m, "what", "saw")),
    learned: q.learned && patch(q.learned, {
      memory: maskList(q.learned.memory, m),
      skills: maskList(q.learned.skills, x => maskFields(x, m, "name", "text")),
    }),
    findings: maskList(q.findings, x => maskFields(x, m, "text", "plain")),
    report: q.report && patch(maskFields(q.report, m, "short", "text"), {
      suggests: maskSuggests(q.report.suggests, m),
      parts: maskList(q.report.parts, x => maskFields(x, m, "title", "text")),
    }),
    better: maskList(q.better, x => maskFields(x, m, "text", "words")),
    events: maskList(q.events, x => {
      const event = maskFields(x, m, "why")
      if (!event.decision) return event
      const actor = maskFields(event.decision.actor, m, "name")
      return actor === event.decision.actor ? event : { ...event, decision: { ...event.decision, actor } }
    }),
    leader: maskRun(q.leader, m),
    judge: maskRun(q.judge, m),
    short: q.short && patch(q.short, { by: maskRun(q.short.by, m) }),
  },
)
const maskTask = (t: Task, m: TextMask): Task => patch(
  maskFields(t, m, "title", "plain", "brief", "done_means", "tried", "result", "summary", "why", "notes"),
  {
    prove: maskProve(t.prove, m),
    proofs: maskProofs(t.proofs, m),
    suggests: maskSuggests(t.suggests, m),
    run: maskRun(t.run, m),
    check: maskRun(t.check, m),
  },
)
const maskLeader = (l: Docs["leader"], m: TextMask): Docs["leader"] => patch(maskFields(l, m, "name", "field"), {
  memory: maskMemory(l.memory, m),
  skills: maskList(l.skills, x => maskFields(x, m, "name", "text", "from")),
})
const maskTavern = (t: Docs["tavern"], m: TextMask): Docs["tavern"] => maskFields(t, m, "text")
const maskMedia = (x: Media, m: TextMask): Media => maskFields(x, m, "name", "odd", "words")
function maskMessage(x: Message, m: TextMask): Message {
  const out = patch(maskFields(x, m, "text", "wishes"), {
    became: x.became && maskFields(x.became, m, "why"),
    re: x.re && maskFields(x.re, m, "text"),
    went: maskList(x.went, w => maskFields(w, m, "why")),
    cites: maskList(x.cites, c => maskFields(c, m, "where", "text", "note")),
  })
  if (!x.answers) return out
  const answers = x.answers.filter(a => m(a) === a)
  if (answers.length === x.answers.length && !x.options) return out
  const copy = out === x ? { ...out } : out
  if (answers.length) copy.answers = answers
  else {
    delete copy.answers
    delete copy.multi
  }
  if (x.options) {
    const options = visibleOptions(x.options, answers, m, x.project)
    if (options) copy.options = options
    else delete copy.options
  }
  return copy
}
function maskDoc(kind: Kind, doc: { id: string }, mask: TextMask): { id: string } {
  switch (kind) {
    case "project": return maskProject(doc as Project, mask)
    case "quest": return maskQuest(doc as Quest, mask)
    case "task": return maskTask(doc as Task, mask)
    case "leader": return maskLeader(doc as Docs["leader"], mask)
    case "tavern": return maskTavern(doc as Docs["tavern"], mask)
    case "media": return maskMedia(doc as Media, mask)
    case "message": return maskMessage(doc as Message, mask)
    case "server": case "user":
    case "settings": case "room": case "schedule": case "routine": case "habit": case "todo":
      return doc
    default: return undecided(kind) ?? doc
  }
}

function once<T extends { id: string }>(s: Seen, kind: Kind, doc: T, make: () => T, cache = made): T {
  let all = cache.get(doc)
  if (!all) cache.set(doc, all = new Map())
  let v = all.get(s.unnamed?.source ?? "") as T | undefined
  if (!v) {
    const mask = maskWith(s.unnamed, "another God")
    const built = make()
    all.set(s.unnamed?.source ?? "", v = mask ? maskDoc(kind, built, mask) as T : built)
  }
  return v
}
const OPAQUE_KEYS = new Set([
  "id", "key", "n", "provider", "maker", "levels", "server", "model", "branch", "repo",
  "state", "before", "role", "kind", "type", "project", "quest", "message",
  "by", "who", "part", "task", "agent", "cause", "step", "pair", "side",
  "view", "path", "commit", "base", "requested", "tree", "cache", "cacheFrom",
  "ref", "summaryRef", "pick", "way", "weight", "rule", "push", "fallback",
  "only", "named", "media", "files", "members", "reading", "was", "done",
  "afterId", "hero", "to", "about", "habit", "thread", "link",
])
/** Takes the names of Gods that are not theirs out of every text. */
export function unname<T>(s: Seen, v: T): T {
  return replaceText(v, s.unnamed, "another God", OPAQUE_KEYS)
}

function replaceText<T>(v: T, pattern: RegExp | undefined, replacement: string, skipKeys?: ReadonlySet<string>): T {
  if (!pattern) return v
  if (typeof v === "string") return v.replace(pattern, replacement) as T
  if (Array.isArray(v)) return v.map(x => replaceText(x, pattern, replacement, skipKeys)) as T
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [
      k,
      skipKeys?.has(k) ? x : replaceText(x, pattern, replacement, skipKeys),
    ])) as T
  }
  return v
}

const withoutCopiedTitles = <T>(project: string, v: T) => replaceText(v, copiedTitles(project), COPIED_TITLE, OPAQUE_KEYS)

function projectOf(p: Project): Project {
  const { logo } = p
  return {
    ...deep(pick(p, "id", "name", "branch", "rule", "servers", "push", "live", "models", "voiceDelivery", "allowed", "fallback", "archived")),
    ...pick(p, "members", "reading", "was", "named"),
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

function questOf(q: Quest): Quest {
  const { events, ...text } = memberText(q)
  return {
    ...deep(pick(q, "id", "n", "project", "campaign", "joined", "small", "wished", "large", "media", "state", "before", "why", "wants", "instead", "ready", "behind", "behindStuck",
      "after", "anyway", "pushed", "replanned", "shots", "hero", "plan", "built", "look", "round", "merges", "evidence", "proofs", "asked", "files", "learned",
      "helped", "found", "findings", "left", "laterQuest", "report", "tries", "starts", "closed", "cleaned", "at", "ended")),
    ...deep(text),
    // Asking and answering events repeat private question text.
    ...(events && { events: deep(events.filter(e => e.what !== "asks" && e.what !== "answered" && (e.what !== "decision" || e.decision))) }),
    ...pick(q, "commit"),
    ...(q.liveProof && { liveProof: pick(q.liveProof, "commit", "at", "target") }),
    // Of a quest that is taken back, only that it is out. What was found and asked is the owner's.
    ...((q.undo?.state === "taken" || q.undo?.state === "bringing") && { undo: pick(q.undo, "state", "at", "seen", "bad") }),
    ...(q.help && { help: helpOf(q.help) }),
    ...(q.leader && { leader: agent(q.leader) }), ...(q.judge && { judge: agent(q.judge) }),
    ...(q.short && { short: { ...pick(q.short, "judged", "tries", "checks", "commit", "files"), ...(q.short.by && { by: agent(q.short.by) }) } }),
  } as Quest
}

/** Member-safe quest projection without private owner/to-do source text (reused by member God prompts). */
export function publicQuest(q: Quest): Quest {
  const base = questOf(q)
  const mask = maskWith(copiedTitles(q.project), COPIED_TITLE)
  return mask ? maskQuest(base, mask) : base
}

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
  for (const q of all("quest")) if (gods.has(q.project)) { add(q.leader); add(q.judge); for (const r of seraphRuns(q)) add(r) }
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

/** What a God is called: its name, also written apart ("TerraScale" as "terra scale"), and its repositories. */
const namesOf = (p: Project) => [
  p.name.trim().replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").toLowerCase(),
  ...(p.url ? [p.url.toLowerCase().replace(/\/+$/, "").split(/[/:]/).at(-1)!.replace(/\.git$/, "")] : []),
  ...(p.repos ?? []).flatMap(r => [
    r.name.trim().toLowerCase(),
    r.url.toLowerCase().replace(/\/+$/, "").split(/[/:]/).at(-1)!.replace(/\.git$/, ""),
  ]),
].filter((n, i) => n.length > (i ? 3 : 1))

export type Seen = { me: Me; gods: ReadonlySet<string>; owned?: ReadonlySet<string>; people: ReadonlySet<string>; /** Finds the names of the Gods that are not theirs in a text. */ unnamed?: RegExp }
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
    owned: new Set(own.filter(p => p.owners?.includes(me.id)).map(p => p.id)),
    me, gods, people: new Set([...own.flatMap(p => p.members ?? []), ...owners]),
  }
}
/** What the God may be told, or show, in a turn with a member's words: nothing by which it could tell of another God, of machines or of keys. */
export function onlyOf<T>(p: Project, v: T): T {
  const unnamed = notNamed([p])
  return withoutCopiedTitles(p.id, replaceText(deep(v), unnamed, "another God", OPAQUE_KEYS))
}
/** What others and the God said, as a member may read it. One's own words stay as they are. */
export const heard = <T extends { by?: string }>(s: Seen, m: T): T => !s.gods.size || m.by === s.me.id ? m : unname(s, deep(m))
/** What is inside a file of a God, as a member may read it: the outputs of proofs name machines, paths and other Gods too. */
export function inside<T>(me: Me, v: T): T {
  const s = seen(me)
  let value = unname(s, deep(v))
  for (const id of s.gods) value = withoutCopiedTitles(id, value)
  return value
}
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

listen(c => {
  if (c.kind === "message" || c.kind === "quest") {
    clearPrivacyCache(c.kind)
    questMade = new WeakMap()
  }
})

/** True for owner-only media and any derived media whose source (`of`) is owner-only. */
export function ownerOnlyMedia(m: Media): boolean {
  const visited = new Set<string>()
  let cur: Media | undefined = m
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id)
    if (cur.ownerOnly) return true
    cur = cur.of ? get("media", cur.of) : undefined
  }
  return false
}

export function replyTitle(id: string, text: string) {
  const q = get("quest", id)
  return q ? withoutCopiedTitles(q.project, canCopyQuest(q) ? text : safeQuestTitle(q)) : "Quest"
}

function visibleMessage(s: Seen, m: Message) {
  return s.gods.has(m.project) && !m.wake && !ownerOnlyMessage(m)
    && ![m.other, m.by].some(x => x && get("project", x) && !s.gods.has(x))
}

function visibleConversationEntry(s: Seen, m: Message) {
  if (!visibleMessage(s, m) || !localOutcomes(m)) return false
  for (const ref of [...(m.re ? [m.re] : []), ...(m.cites ?? [])]) {
    if (!localReference(m.project, ref) || (ref.message && !visibleMessage(s, get("message", ref.message)!))) return false
  }
  return true
}

function visibleOptions(raw: Message["options"], labels: string[], safe: (value: string) => string, project?: string) {
  if (!raw) return
  const options = normalizeOptions(raw, labels)
  for (const option of options) {
    if (option.image) {
      const media = get("media", option.image)
      if (!media || (project && media.project !== project) || media.ownerOnly) delete option.image
    }
    for (const key of ["detail", "sample", "pros", "cons"] as const) {
      const value = option[key]
      if (value && (safe(value) !== value || /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(value))) delete option[key]
    }
  }
  return options.some(o => o.detail || o.preview || o.sample || o.image || o.pros || o.cons) ? options : undefined
}

/** The words of a message, for whoever may read it. What the owner is asked about settings stays a line without its buttons. */
function messageOf(s: Seen, m: Message): Message {
  // A reply must survive both privacy filters unchanged, even when an earlier choice disappears.
  const offered = godChoices(m.text, m, m.from === "god" && !!m.asks && !m.question && !m.notice)
  const safe = (a: string) => unname(s, clean(a))
  const answers = (offered.answers ?? []).filter(a => m.answers?.includes(a) && safe(a) === a)
  const options = visibleOptions(offered.options, answers, a => safe(scrubEngineText(a)), m.project)
  return {
    ...(m.by === s.me.id && awaitingLink(m) && { awaitingLink: true }),
    ...(answers.length && { answers, ...(offered.multi && { multi: true }), ...(options && { options }) }),
    ...deep(pick(m, "id", "project", "from", "by", "text", "media", "at", "note", "became", "missed", "state", "quest", "asks", "to", "about", "habit", "wishes")),
    ...(m.re && { re: deep({
      ...pick(m.re, "message", "quest", "project", "from", "by", "text", "files"),
      ...(m.re.quest && { text: replyTitle(m.re.quest, m.re.text) }),
    }) }),
    ...(m.went && { went: wentOf(m.went) }),
    ...(m.cites && { cites: m.cites.map(memberCite).map(citeOf) }),
  } as Message
}

/** Only open prompts cross this boundary. Never copy agent delivery or answer metadata. */
function openPrompt(s: Seen, project: string, item: Question): Question {
  const safe = (text: string) => withoutCopiedTitles(project, unname(s, clean(scrubEngineText(text))))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "(hidden)")
  const secret = secretQuestion(item)
  const parts = item.parts.map(part => {
    const choices = secret ? [] : part.choices.filter(choice => safe(choice) === choice)
    const options = !secret && item.kind === "asked" && item.about === "other" && visibleOptions(part.options, choices, safe, project)
    return {
      text: safe(part.text), choices, ...(options && { options }),
      ...(part.multi && { multi: true }),
      ...(part.recommended && choices.includes(part.recommended) && { recommended: part.recommended }),
    }
  })
  return {
    ...pick(item, "id", "n", "who", "task", "at", "kind", "about", "state"),
    thread: "", server: "", parts, ...(secret && { secret: true }),
  }
}

/** A document as a member may see it, or undefined for nothing. */
export function member(s: Seen, kind: Kind, doc: Docs[Kind]): { id: string } | undefined {
  const shown = memberDoc(s, kind, doc)
  const project = kind === "project" ? doc.id : kind === "task" ? get("quest", (doc as Task).quest)?.project
    : "project" in doc ? doc.project : undefined
  const mask = project ? maskWith(copiedTitles(project), COPIED_TITLE) : undefined
  return shown && mask ? maskDoc(kind, shown, mask) : shown
}

function memberDoc(s: Seen, kind: Kind, doc: Docs[Kind]): { id: string } | undefined {
  if (!s.gods.size) return
  switch (kind) {
    case "project": {
      if (!s.gods.has(doc.id)) return
      const p = once(s, "project", doc as Project, () => projectOf(doc as Project))
      // A note that is about another God is left out as a whole.
      const kept = new Set((doc as Project).memory?.filter(m => !names(s, m.text)).map(m => m.id))
      const base = p.memory && kept.size !== p.memory.length ? { ...p, memory: p.memory.filter(m => kept.has(m.id)) } : p
      if (!s.owned?.has(p.id)) return base
      const current = get("project", p.id)
      if (!current?.members?.includes(s.me.id) || !current.owners?.includes(s.me.id)) return base
      const expected = current.expected?.filter(email => !current.expectedOwners?.includes(email))
      return { ...base, projectOwner: true, owners: current.owners.filter(id => current.members?.includes(id)),
        ...(expected?.length && { expected }) } as Project
    }
    case "quest": {
      const q = doc as Quest
      if (!s.gods.has(q.project)) return
      const by = writer(s, q.by)
      const keptBetter = q.better
      const base = once(s, "quest", q, () => questOf(q), questMade)
      const better = keptBetter && base.better && keptBetter.some(b => b.by && !writer(s, b.by))
        ? base.better.map((b, i) => {
            const rawBy = writer(s, keptBetter[i]?.by)
            const { by: _, ...rest } = b
            return rawBy ? { ...rest, by: rawBy } : rest
          })
        : undefined
      const projectOwner = !!s.owned?.has(q.project)
      const questions = projectOwner ? q.questions?.filter(x => x.state === "open").map(x => openPrompt(s, q.project, x)) : undefined
      const impact = projectOwner && (questions?.length || q.behind?.length)
        && answerEligible(q, all("task").filter(t => t.quest === q.id))
      // The shared text cache has no viewer identity. Resolve each row after access checks.
      const project = get("project", q.project)
      const canRead = (m: Message) => m.project === q.project && !m.questChat && !m.habit && !m.notice
        && visibleConversationEntry(s, m) && knownNote(m.id, q.project)
      const attribution = !project?.archived && project?.members?.includes(s.me.id)
        ? questAttribution(q, canRead, id => s.people.has(id)
          && (get("user", id)?.role === "owner" || !!project.members?.includes(id)))
        : []
      const shown = { ...base, ...(attribution.length && { attribution }), ...(projectOwner && q.projectFirst && { projectFirst: true }), ...(better && { better }), ...(by && { by }),
        ...(impact && { answerEligible: true }), ...(questions?.length && { questions }), may: moves(q, s.me.id, projectOwner) } as Quest
      if (base.notes) shown.notes = base.notes.filter(id => {
        const m = get("message", id)
        return m && canRead(m)
      })
      if (q.wished !== undefined && q.notes?.length && !shown.notes?.some(id => get("message", id)?.at === q.wished)) delete shown.wished
      return shown
    }
    case "task": {
      const t = doc as Task
      const q = get("quest", t.quest)
      if (!q || !s.gods.has(q.project)) return
      return once(s, "task", t, () => taskOf({ ...t, brief: memberBrief(q, t.brief) }), questMade)
    }
    case "server": return seesServer(doc as Server, s.gods) ? serverOf(doc as Server, s.gods) : undefined
    case "leader": {
      const l = doc as Docs["leader"]
      if (!s.gods.has(l.project)) return
      return once(s, "leader", l, () => deep(pick(l, "id", "project", "name", "field", "named", "avatar", "xp", "level", "delivered", "memory", "skills", "at", "quest", "rested", "done", "archived")) as Docs["leader"])
    }
    case "tavern": {
      const t = doc as Docs["tavern"]
      return s.gods.has(t.project) ? once(s, "tavern", t, () => deep(pick(t, "id", "project", "quest", "from", "kind", "text", "at")) as Docs["tavern"]) : undefined
    }
    case "media": {
      const m = doc as VoiceMedia
      if (!m.project || !s.gods.has(m.project) || ownerOnlyMedia(m)) return
      const makeMedia = (): Media => ({
        ...pick(m, "id", "name", "type", "size", "by", "at", "project", "kind", "odd", "macros", "hearing", "seconds", "peaks", "skipVoiceSTT"),
        ...(m.voice === true && { voice: true }),
        ...(m.words !== undefined && { words: m.by === s.me.id ? m.words : clean(m.words) }),
      }) as Media
      return m.by === s.me.id ? makeMedia() : once(s, "media", m, makeMedia)
    }
    case "user": {
      const u = doc as Docs["user"]
      return s.people.has(u.id) && u.id !== s.me.id ? { ...pick(u, "id", "name", "role", "at", "seen"), email: "" } as Docs["user"] : undefined
    }
    case "message": {
      const m = doc as Message
      // What two Gods say to each other is only for who belongs to both. What Ichor tells the God about a stuck quest never leaves the server.
      // Rule and skill cards quote the owner's private instructions and folder skills, so neither they nor replies quoting them go to members.
      if (m.question && m.quest && m.from === "god" && s.owned?.has(m.project)) {
        // The stored card can quote a private quest title. Rebuild it only from the open prompt.
        const q = get("quest", m.quest)
        if (!q || q.project !== m.project || !visibleMessage(s, { ...m, question: undefined })) return
        const item = q.questions?.find(x => x.id === m.question && x.state === "open")
        if (!item) return
        const text = openPrompt(s, q.project, item).parts.map(part => part.text).join("\n")
        return { ...pick(m, "id", "project", "from", "quest", "question", "at"), asks: true, text } as Message
      }
      if (!visibleConversationEntry(s, m)) return
      // One's own words stay as one wrote them.
      const base = m.by === s.me.id ? messageOf(s, m) : once(s, "message", m, () => messageOf(s, m), m.re?.quest || m.cites?.length ? questMade : made)
      // Evidence and question visibility can change independently of this cached message.
      const answer = conversationAnswerOf(m)
      const ask = answer && m.re?.message && get("message", m.re.message)
      let shown = base
      // The attempt number belongs only to this sender. Never cache it on a shared projection.
      if (m.by === s.me.id && s.owned?.has(m.project) && m.from === "you" && m.note === "open" && m.state === "failed"
        && !m.habit && !m.todo && !m.wake && !m.hops && !m.back && !m.other && !m.ownerOnly && !m.questChat)
        shown = { ...shown, retrySeq: m.retrySeq ?? 0 }
      if (answer && ask && visibleConversationEntry(s, ask)) {
        const name = withoutCopiedTitles(m.project, unname(s, clean(answer.name)))
        shown = { ...shown, conversationAnswer: { name, role: answer.role } }
      }
      if (m.projectAnswerTo && s.owned?.has(m.project)) shown = { ...shown, projectAnswerTo: m.projectAnswerTo }
      // Check the target outside the shared projection cache, including after access changes.
      if (!shown.became?.replyId) return shown
      const reply = get("message", shown.became.replyId)
      if (reply?.from === "god" && reply.project === m.project && visibleMessage(s, reply)) return shown
      const { replyId, ...became } = shown.became
      return { ...shown, became } as Message
    }
    // Money, schedules, care runs, routines, to-dos, the God's folder and the models at their limit are the owner's.
    case "settings": case "room": case "schedule": case "routine": case "habit": case "todo": return
    default: return undecided(kind)
  }
}
const undecided = (_: never): undefined => undefined
