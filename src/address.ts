/** Workspace names and stable quest numbers, such as /lantern/83. Inside, Ichor names a place by ids ("w/ID/quest/ID", see `web/routes.ts`);
 *  only here does one turn into the other. Pure, for the server and the page, and always with what the one who looks may see. */
import type { Project, Quest } from "./types.ts"

export type Space = Pick<Project, "id" | "name" | "names" | "named" | "was">
export type Numbered = Pick<Quest, "id" | "n" | "project">

/** What the server answers itself, by the first part of the path. A page never lies there. */
export const ANSWERED = ["about", "add", "agent", "agents", "api", "auth", "changes", "diff-worker", "eta", "github", "health", "join", "live", "logo", "media", "models", "open", "pdfjs", "push", "quota", "relay", "release-goal", "report", "share", "voice"]
/** Pages of Ichor itself: how each route begins that does not lie in a workspace. */
const PAGES = ["menu", "servers", "quota", "inbox", "skills", "folder", "schedules", "settings"]
/** Pages that share their name with an answer: opened in the browser it is the page, what the page asks for there is the answer. */
const BOTH = ["quota"]
/** No workspace is called so in an address. "w" and "r" are how addresses began before. */
const RESERVED = new Set([...ANSWERED, ...PAGES, "w", "r"])

const LETTERS: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" }
const MOST = 60

/** Words as they stand in an address: small plain letters and digits, cut at a word. */
export function plain(text: string): string {
  const all = text.toLowerCase().replace(/[ßæœøłđðþı]/g, c => LETTERS[c]!).normalize("NFKD").replace(/\p{M}+/gu, "").replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  if (all.length <= MOST) return all
  const cut = all.lastIndexOf("-", MOST)
  return all.slice(0, cut > MOST / 3 ? cut : MOST)
}

/** Since when a workspace has its name: ids begin with the time at which they were made. */
const since = (p: Space) => p.named ?? (/^[0-9a-f]{24}$/.test(p.id) ? parseInt(p.id.slice(0, 12), 16) : 0)

/** The name of each workspace in an address. Two with the same name get a number, the later one, and a former name of another one stays taken. */
export function spaces(projects: readonly Space[]): Map<string, string> {
  const before = new Map<string, string>(), out = new Map<string, string>(), taken = new Set<string>()
  for (const p of projects) for (const n of p.names ?? []) before.set(n, p.id)
  const free = (s: string, id: string) => !RESERVED.has(s) && !taken.has(s) && (before.get(s) ?? id) === id
  for (const p of [...projects].sort((a, b) => since(a) - since(b) || (a.id < b.id ? -1 : 1))) {
    const base = plain(p.name) || "workspace"
    let name = base
    for (let i = 2; !free(name, p.id); i++) name = `${base}-${i}`
    taken.add(name)
    out.set(p.id, name)
  }
  return out
}

/** What a workspace keeps when it gets a new name, so that its old address still leads to it. */
export function renamed(old: Space, name: string, projects: readonly Space[], now = Date.now()): Pick<Project, "names" | "named"> {
  if (plain(old.name) === plain(name)) return {}
  const was = spaces(projects).get(old.id)
  return { named: now, names: [...new Set([...(old.names ?? []), ...(was ? [was] : [])])].slice(-20) }
}
/** Former names for somebody who does not see every workspace: a number at the end would tell that there is another one. */
export const formerly = (names: readonly string[] | undefined) => names && [...new Set(names.map(n => n.replace(/-\d+$/, "") || n))]

const decode = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }
// ":" and "@" may stand in a path as they are.
const encode = (s: string) => encodeURIComponent(s).replaceAll("%3A", ":").replaceAll("%40", "@")
/** A path of a file: its slashes are slashes of the address. */
const spread = (parts: readonly string[]) => parts.map(decode).join("/").split("/").filter(Boolean).map(encode)
const gather = (parts: readonly string[]) => encodeURIComponent(parts.map(decode).join("/"))
const split = (s: string) => {
  const at = s.indexOf("?"), path = at < 0 ? s : s.slice(0, at)
  return { parts: path.split("/").filter(Boolean), query: at < 0 ? "" : s.slice(at) }
}

/** No partial IDs, fallback workspace names or extra fields on private plan links. */
export function planLinkId(path?: string) {
  return /^w\/[^/?#]+\/chat\?plan=([a-f0-9]{24})$/.exec(path ?? "")?.[1]
}
function withoutPlan(query: string) {
  if (!query || !new URLSearchParams(query).has("plan")) return query
  const rest = query.slice(1).split("&").filter(part => !new URLSearchParams(part).has("plan"))
  return rest.length ? "?" + rest.join("&") : ""
}

function policyQuery(parts: string[], query: string) {
  if (parts.join("/") !== "routines/policies") return ""
  const id = new URLSearchParams(query).get("policy")
  return id && /^[\w.-]{1,128}$/.test(id) ? "?policy=" + id : ""
}

/** Old workspace entries become chat links, bare /quests opens the board, and city bookmarks keep an accessible quest id. */
export function workspaceDestination(path: string, projects: readonly Space[], quests: readonly Numbered[]): string | undefined {
  if (!path.startsWith("w/")) return
  const segs = path.split("?", 1)[0]!.replace(/\/+$/, "").split("/")
  const [, ref, rawView = "", key, rawTarget, extra] = segs
  const view = decode(rawView)
  if (!ref) return
  const id = decode(ref)
  if (!projects.some(p => p.id === id)) return
  const base = "w/" + encodeURIComponent(id)
  if (view.toLowerCase() === "quests" && segs.length === 3) return base + "/board"
  if (view && !["atlas", "map", "citadel", "city"].includes(view)) return
  const target = view === "city" && key && rawTarget && extra === undefined ? decode(rawTarget) : undefined
  if (target && quests.some(q => q.project === id && q.id === target)) return base + "/quest/" + encodeURIComponent(target)
  return base + "/chat"
}

/** An inner address in words, or undefined for a place that has none, such as a workspace that is not there. */
export function words(inner: string, projects: readonly Space[], quests: readonly Numbered[]): string | undefined {
  const path = inner.replace(/^#/, "")
  const { parts: [at = "", ref = "", view = "", ...rest], query } = split(workspaceDestination(path, projects, quests) ?? path)
  const say = (...parts: string[]) => `/${parts.filter(Boolean).join("/")}`
  if (!at) return "/"
  if (at === "folder") return say(at, ...spread([ref, view, ...rest]))
  if (PAGES.includes(at)) return say(at, ...[ref, view, ...rest].filter(Boolean).map(p => encode(decode(p))))
  // Rooms are a part of their workspace now.
  const id = decode(ref), p = at === "w" ? projects.find(p => p.id === id) : at === "r" ? projects.find(p => p.was?.includes(id)) : undefined
  if (!p) return
  const name = spaces(projects).get(p.id)!, tail = rest.map(x => encode(decode(x)))
  if (at === "r" && !view) return say(name, "chat")
  if (planLinkId(path)) return say(name, "chat") + query
  if (view === "setup") return say(name, "settings", ...tail) + policyQuery(tail, query)
  if (view !== "quest" || !rest[0]) return say(name, encode(decode(view)), ...tail)
  const q = quests.find(q => q.id === decode(rest[0]!) && q.project === p.id), [, sub = "", ...more] = rest
  const quest = q ? [String(q.n)] : ["quest", encode(decode(rest[0]))]
  if (sub === "changes" && more[0]) return say(name, ...quest, sub, encode(decode(more[0])), ...spread(more.slice(1))) + withoutPlan(query)
  return say(name, ...quest, ...tail.slice(1)) + withoutPlan(query)
}

function find(name: string, projects: readonly Space[], allowSuffix = true): Space | undefined {
  const said = plain(name), now = spaces(projects)
  const called = (s: string) => projects.find(p => now.get(p.id) === s) ?? projects.find(p => p.names?.includes(s))
  // A number may be missing for somebody who sees only one of two workspaces with the same name.
  return called(said) ?? projects.find(p => p.id === name) ?? (allowSuffix ? called(said.replace(/-\d+$/, "")) : undefined)
}

/** The inner address of words. `found` is false as long as something in them is not known: it may come later, or never. */
export function inner(address: string, projects: readonly Space[], quests: readonly Numbered[]): { to: string; found: boolean } {
  const { parts: said, query } = split(address), parts = said.map(x => encodeURIComponent(decode(x))), [first = "", second = "", ...rest] = parts
  const here = (found: boolean, ...to: string[]) => ({ to: to.filter(Boolean).join("/"), found })
  if (!first) return here(true)
  if (first === "folder") return here(true, first, parts.length > 1 ? gather(parts.slice(1)) : "")
  if (first === "w") return fromHash(parts.join("/") + (planLinkId(address.replace(/^\//, "")) ? query : withoutPlan(query)), projects, quests)
  if (PAGES.includes(first) || first === "r") return here(true, ...parts)
  // An omitted duplicate-name suffix is safe for chat, never for picking a quest.
  const plan = /^\/?[^/?#]+\/chat\?plan=[a-f0-9]{24}$/.test(address)
  const scopedQuest = second === "city" || second === "quest" || /^\d+(?=-|$)/.test(second)
  const p = find(decode(first), projects, !scopedQuest && !plan), id = encodeURIComponent(p?.id ?? decode(first)), found = !!p
  if (p) {
    if (plan) return here(true, "w", id, "chat" + query)
    const destination = workspaceDestination(["w", id, second, ...rest].join("/"), projects, quests)
    if (destination) return here(true, destination)
  }
  if (second === "settings") {
    const setup = here(found, "w", id, "setup", ...rest)
    return { ...setup, to: setup.to + policyQuery(rest, query) }
  }
  const n = /^\d+(?=-|$)/.exec(second)?.[0], numbered = second === "quest" && !!rest[0]
  if (!n && !numbered) return here(found, "w", id, second, ...rest)
  // Older links may include a title after the number. Ignore it, even after a rename.
  const q = n && p ? quests.find(q => q.n === Number(n) && q.project === p.id) : undefined
  const [sub = "", ...more] = n ? rest : rest.slice(1)
  const tail = sub === "changes" && more.length > 1 ? [sub, more[0]!, gather(more.slice(1))] : [sub, ...more]
  const to = here(found && (!!q || numbered), "w", id, "quest", q ? encodeURIComponent(q.id) : n ?? rest[0]!, ...tail)
  return { ...to, to: to.to + withoutPlan(query) }
}

function fromHash(path: string, projects: readonly Space[], quests: readonly Numbered[]) {
  const to = workspaceDestination(path, projects, quests) ?? path
  const ref = /^w\/([^/?]+)/.exec(path)?.[1]
  const found = !ref || projects.some(p => p.id === decode(ref))
  const at = to.indexOf("?")
  if (at >= 0 && !(found && planLinkId(to))) {
    const path = to.slice(0, at)
    return { to: path + (/^w\/[^/]+\/chat$/.test(path) ? "" : withoutPlan(to.slice(at))), found }
  }
  return { to, found }
}

/** Any address of Ichor, new or old, as an inner one: "/lantern/chat", "/#w/ID/chat", "#menu". */
export function within(address: string, projects: readonly Space[], quests: readonly Numbered[]): { to: string; found: boolean } {
  const at = address.indexOf("#")
  return at < 0 ? inner(address, projects, quests) : fromHash(address.slice(at + 1), projects, quests)
}

/** Any address of Ichor in words. What has none stays as it is. */
export function spoken(address: string, projects: readonly Space[], quests: readonly Numbered[]): string {
  const { to, found } = within(address, projects, quests)
  return found ? words(to, projects, quests) ?? address : address
}

/** Whether the app answers at this path. A missing file, such as an old part of the page, is no page. */
export function isPage(path: string): boolean {
  const [, first = "", second] = path.split("/")
  return path.startsWith("/") && !path.startsWith("//") && (!ANSWERED.includes(first.toLowerCase()) || (BOTH.includes(first) && !second)) && !first.includes(".")
}

/** Where signing in leads back to. Only a page of Ichor itself: nobody is sent to another site by a link. */
export function wayBack(to: string | null | undefined): string {
  if (!to || to.length > 1_500 || !to.startsWith("/") || /^\/[/\\]|[\x00-\x20\x7f\\]/.test(to)) return "/"
  try {
    const u = new URL(to, "https://ichor.invalid")
    return u.origin === "https://ichor.invalid" && isPage(u.pathname) ? u.pathname + u.search + u.hash : "/"
  } catch { return "/" }
}
