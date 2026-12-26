/** The server: the page, signing in, the live socket with what the page may ask for, files, and the API for agents and the CLI. */
import type { Server as Listener, ServerWebSocket } from "bun"
import * as access from "./access.ts"
import { about as aboutIchor, noteVersion } from "./about.ts"
import { allow } from "./allow.ts"
import * as add from "./add.ts"
import * as agents from "./agents.ts"
import { agentsLoop, agentsRoute, startAgents, stopAgents } from "./agents.ts"
import { bearer, callback, caller, checkOwner, https, live, login, logout, openKey, origin, session, sorry, tooMany, type Me } from "./auth.ts"
import { bundleWeb } from "./bundle.ts"
import { care } from "./care.ts"
import { behind } from "./behind.ts"
import { refreshModels, setStar, watchCatalog } from "./catalog.ts"
import { changesRoute } from "./changes.ts"
import { mergePlaces } from "./city-places.ts"
import { defaults, elastic, endAll, forgetMachine, go, stopAll } from "./elastic.ts"
import { handleFilm } from "./film.ts"
import { dropRentKey, setRent, setRentKey, setRentOf } from "./rent-orders.ts"
import { godModelChanged, startFresh, wish } from "./god.ts"
import { goodAddress } from "./going.ts"
import * as githubApp from "./github-app.ts"
import { hearMain } from "./moved.ts"
import { habits, removeHabit, setHabit } from "./habits.ts"
import { heifFiles } from "./heif.ts"
import { history } from "./history.ts"
import * as homeFolder from "./home.ts"
import { speak } from "./leaders.ts"
import { AVATARS } from "./level.ts"
import { chooseLogo, logos, LogoTooBig, serveLogo, uploadOwn } from "./logo.ts"
import { moveRooms } from "./move.ts"
import { MOST, read, serve, TooBig, upload } from "./media.ts"
import { MODEL_KEY_RE } from "./model-list.ts"
import { BALANCED } from "./model-sets.ts"
import { modelsFor } from "./model-view.ts"
import { parts } from "./parts.ts"
import { servePdfjs } from "./pdfjs.ts"
import * as push from "./push.ts"
import { sayToAgent } from "./agent-say.ts"
import * as quota from "./quota.ts"
import { hearOwn, ownName } from "./own.ts"
import { hearQuota, quotas } from "./quota-live.ts"
import { act, archiveProject, byHand, engine, setQuestModel } from "./quests.ts"
import { MOST as RELAY_MOST, relay } from "./relay.ts"
import { lookKey, NEWS_KEY } from "./reply.ts"
import { inside, isMember, roleOf, seen } from "./member.ts"
import type { OrderName } from "./rights.ts"
import { ensureDefaults, runNow, SCHEDULE_IDS, schedules, setSchedule, takeBack } from "./schedules.ts"
import * as shared from "./shared.ts"
import { search } from "./search.ts"
import { hide } from "./secret.ts"
import { hearing } from "./hear.ts"
import { hearGods, listenToGods } from "./saying.ts"
import { running, watchServers } from "./servers.ts"
import { shopList } from "./shop.ts"
import * as skills from "./skills.ts"
import { speech } from "./speech.ts"
import { eta, say, usual, type Usual } from "./status.ts"
import * as voice from "./voice.ts"
import { all, get, listen, openStore, remove, save, settled, state, newId } from "./store.ts"
import { answer as answerSuggestion } from "./suggest.ts"
import { setOwnerTodo } from "./todos.ts"
import type { Change, Project, Quest, Server, Settings, Task, Tier } from "./types.ts"
import { view as viewMedia } from "./view.ts"

const version = process.env.ICHOR_VERSION ?? "dev"
const dev = !!process.env.ICHOR_DEV
const devHtmlPath = "./web/index.html"
const devHtml = dev ? (await import(devHtmlPath)).default : undefined
const DEFAULT_HOME = "git@github.com:MarioGK/ichor-home.git"
let ready = false, stopping = false

// --- The page, and the headers of every answer ---

const files = new Map<string, { body: Blob; cache: string; type?: string }>()
const lazyChunks = new Map<string, string>()
const brand = { "/icon.svg": "icon.svg", "/touch.png": "apple-touch-180.png", "/app-192.png": "app-192.png", "/app-512.png": "app-512.png", "/app-maskable-512.png": "app-maskable-512.png", "/badge.png": "badge-96.png" }
for (const [path, name] of Object.entries(brand)) files.set(path, { body: Bun.file(new URL(`./web/brand/${name}`, import.meta.url)), cache: "public, max-age=86400" })
files.set("/voice-worklet.js", { body: Bun.file(new URL("./web/voice/worklet.js", import.meta.url)), cache: "no-cache" })
files.set("/sw.js", { body: Bun.file(new URL("./web/sw.js", import.meta.url)), cache: "no-cache" })
for (const [p, f] of heifFiles) files.set(p, f)
// Bun's own route for a page takes no headers, so outside of development Ichor bundles the page at its start and sends it itself.
// The @pierre/diffs syntax worker is bundled through src/bundle.ts in both production and development.
for (const [path, file] of await bundleWeb({ dev })) {
  files.set(path, file)
  if (file.lazyChunk !== undefined) lazyChunks.set(path, file.lazyChunk)
}

const safety = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // Invitations and the owner's link must not travel on to other sites.
  "referrer-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(self), microphone=(self), geolocation=()",
  "cache-control": "no-store",
  ...(https && { "strict-transport-security": "max-age=31536000" }),
}
/** Only the page of the owner may show another page in a frame, and only the one of the quota. */
const ownerRules = `${safety["content-security-policy"]}; frame-src ${quota.quotaPage}`
function guard(r: Response) {
  for (const [name, value] of Object.entries(safety)) if (!r.headers.has(name)) r.headers.set(name, value)
  return r
}

/** A browser says where a page came from. Ours is the only one that may change anything or listen. */
function ours(r: Request) {
  const from = r.headers.get("origin")
  if (!from) return false
  if (origin) return from === origin
  try { return new URL(from).host === r.headers.get("host") } catch { return false }
}

// --- What an order may hold: every field is checked, and nothing unknown gets into a document ---

/** A temporary refusal of "say", so the page knows to try again. */
class Retry extends Error {}
const no = (why: string): never => { throw new Error(why) }
const again = (why: string): never => { throw new Retry(why) }
const text = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v : no("That text is missing or too long.")
const match = (v: unknown, form: RegExp, why: string) => typeof v === "string" && form.test(v) ? v : no(why)
const id = (v: unknown) => match(v, /^[\w.-]{1,80}$/, "That is not there.")
const msgId = (v: unknown) => match(v, /^[0-9a-f]{24}$/, "That is no message id.")
const line = (v: unknown, max: number) => { const s = text(v, max).trim(); return s && !/[\x00-\x1f\x7f]/.test(s) ? s : no("That needs to be one line of text.") }
const one = <const T extends string>(v: unknown, list: readonly T[]) => list.includes(v as T) ? v as T : no("That is none of the choices.")
const list = <T>(v: unknown, max: number, each: (x: unknown) => T) => Array.isArray(v) && v.length <= max ? v.map(each) : no("That is no list, or too long a one.")
const flag = (v: unknown) => typeof v === "boolean" ? v : no("That is a yes or a no.")
const num = (v: unknown, least: number, most: number) => typeof v === "number" && v >= least && v <= most ? v : no(`That has to be a number from ${least} to ${most}.`)
const opt = <T>(v: unknown, f: (v: unknown) => T) => v === undefined ? undefined : f(v)

const SERVER = /^[a-z0-9][a-z0-9-]{0,39}$/
// A name that begins with "-" would be an option of ssh.
const SSH = /^[A-Za-z0-9_][\w.@-]{0,200}$/
const model = (v: unknown) => match(v, /^(?=.{3,120}$)[\w.-]+\/[\w./[\]-]+(:[\w-]+)?$/, "A model is written as provider/model:effort.")
const TIERS = ["god", "leader", "party", "judge", "helper"] as const
function tiers<T>(v: unknown, each: (x: unknown) => T): Partial<Record<Tier, T>> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("That is no list of tiers.")
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [one(k, TIERS), each(x)]))
}
const email = (v: unknown) => match(String(v ?? "").trim().toLowerCase(), /^(?=.{3,254}$)[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/, "That is no email address.")
const workspace = (v: unknown) => get("project", id(v)) ?? no("There is no such workspace.")
const quest = (v: unknown) => get("quest", id(v)) ?? no("There is no such quest.")
const hero = (v: unknown) => get("leader", id(v)) ?? no("There is no such Leader.")
function replyTarget(v: unknown): shared.ReplyInput {
  if (!v || typeof v !== "object" || Array.isArray(v)) no(shared.BAD_REPLY)
  const r = v as Record<string, unknown>
  if ((r.message !== undefined) === (r.quest !== undefined)) no(shared.BAD_REPLY)
  if (r.message !== undefined) return { message: match(r.message, /^[\w.-]{1,120}$/, shared.BAD_REPLY) }
  return { quest: match(r.quest, /^[\w.-]{1,120}$/, shared.BAD_REPLY) }
}
const WHAT = ["go", "push", "stop", "pause", "resume", "again", "anyway", "change", "say", "model", "later", "make", "join", "back"] as const

function setProject(x: Record<string, unknown>) {
  const old = x.id === undefined ? undefined : workspace(x.id)
  const change: Partial<Project> = {}
  if (x.url !== undefined) change.url = match(x.url, /^(?=.{1,500}$)(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/, "Give the address of a Git repository.")
  if (x.name !== undefined) change.name = line(x.name, 80)
  if (x.branch !== undefined) change.branch = match(x.branch, /^(?!-)(?!.*\.\.)[\w./-]{1,200}$/, "That is no branch name.")
  if (x.rule !== undefined) change.rule = one(x.rule, ["any", "only", "but"])
  if (x.servers !== undefined) change.servers = list(x.servers, 100, s => match(s, SERVER, "That is no server."))
  if (x.push !== undefined) change.push = one(x.push, ["alone", "ask"])
  if (x.live !== undefined) { const s = text(x.live, 2_000).trim(); change.live = s ? goodAddress(s) : undefined }
  // Only the named ones change, so that two people who each change another one keep both.
  if (x.allowed !== undefined) change.allowed = { ...old?.allowed, ...tiers(x.allowed, v => list(v, 20, model)) }
  if (x.routing !== undefined) change.routing = hide(text(x.routing, 2_000)).slice(0, 2_000)
  if (x.care !== undefined) change.care = flag(x.care)
  if (x.fallback !== undefined) change.fallback = one(x.fallback, ["auto", "ask"])
  const archived = opt(x.archived, flag)
  const chosen = opt(x.models, v => tiers(v, model))
  if (old) {
    const next: Project = { ...old, ...change, models: { ...old.models, ...chosen }, archived: archived === undefined ? old.archived : archived ? (old.archived ?? Date.now()) : undefined }
    if (archived === true) { archiveProject(next); return next }
    const saved = save("project", next)
    godModelChanged(saved, old.models.god, saved.models.god)
    return saved
  }
  const url = change.url ?? no("Give the address of a Git repository.")
  const name = change.name ?? (url.replace(/\/+$/, "").split(/[/:]/).at(-1)!.replace(/\.git$/, "").slice(0, 80) || "Workspace")
  return save("project", { branch: "main", rule: "any", servers: [], push: "ask", ...change, id: newId(), name, url, models: { ...BALANCED, ...chosen }, ...(archived ? { archived: Date.now() } : {}) })
}

const GIT_URL = /^(?=.{1,500}$)(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/
const HOME_SHA = /^[0-9a-f]{7,64}$/i
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const SKILL_ANY_NAME = /^[\w.-]{1,80}$/
const SKILL_HASH = /^[0-9a-f]{64}$/
const SKILL_TO = ["own", "rented"] as const
const SKILL_TEXT_MAX = 200 * 1024

/** Keeps a `skills.text` answer safely under the socket payload limit while preserving `name`, `hash`, and all file names. */
function fitSkillText(t: NonNullable<ReturnType<typeof skills.text>>) {
  const fits = (x: typeof t) => Buffer.byteLength(JSON.stringify({ skillText: x, name: x.name }), "utf8") <= SKILL_TEXT_MAX
  if (fits(t)) return t
  const note = "\n… (truncated to fit)"
  const omitted = "(omitted: skill is too large for one message)"
  const order = t.files.map((_, i) => i).sort((a, b) => (t.files[a]!.path === "SKILL.md" ? -1 : t.files[b]!.path === "SKILL.md" ? 1 : a - b))
  let cap = 160 * 1024
  for (let attempt = 0; attempt < 5; attempt++) {
    let left = cap
    const files = new Array<typeof t.files[number]>(t.files.length)
    for (const i of order) {
      const f = t.files[i]!
      const takeStr = (s: string) => {
        if (left <= 0) return omitted
        if (s.length <= left) { left -= s.length; return s }
        const room = Math.max(0, left - note.length)
        left = 0
        return room > 0 ? s.slice(0, room) + note : omitted
      }
      const text = f.binary ? f.text : takeStr(f.text)
      const was = f.was !== undefined ? (f.binary ? f.was : takeStr(f.was)) : undefined
      files[i] = { path: f.path, text, ...(was !== undefined && { was }), ...(f.binary && { binary: true }) }
    }
    const candidate = { name: t.name, hash: t.hash, files }
    if (fits(candidate)) return candidate
    cap = Math.floor(cap / 2)
  }
  return { name: t.name, hash: t.hash, files: t.files.map(f => ({ path: f.path, text: omitted, ...(f.binary && { binary: true }) })) }
}

function setHome(x: Record<string, unknown>) {
  const raw = text(x.url, 500).trim()
  const url = raw ? match(raw, GIT_URL, "Give the address of a Git repository.") : ""
  const old = get("settings", "main")
  save("settings", { rent: { ...defaults }, ...old, id: "main", home: url })
  homeFolder.onAddressChange()
}

function parseHomeOp(v: unknown): homeFolder.ChangeOp {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("That is no change.")
  const x = v as Record<string, unknown>
  const op = one(x.op, ["write", "append", "replace", "remove"])
  const path = text(x.path, 200)
  const base = opt(x.base, b => b === "" ? "" : match(b, HOME_SHA, "That is no version."))
  if (op === "write") return { op, path, text: text(x.text, 102_400), ...(base !== undefined && { base }) }
  if (op === "append") return { op, path, text: text(x.text, 102_400), ...(base !== undefined && { base }) }
  if (op === "replace") return { op, path, old: text(x.old, 102_400), text: text(x.text, 102_400), ...(base !== undefined && { base }) }
  return { op, path, ...(base !== undefined && { base }) }
}

/** What the page can ask for. Each name is one message over the socket. What an order returns goes back to that socket. */
const orders: Record<OrderName, (x: Record<string, unknown>, me: Me, ws?: unknown) => unknown> = {
  say(x, me) {
    const mid = opt(x.id, msgId)
    const words = text(x.text, 20_000).trim()
    const media = opt(x.media, v => list(v, 10, id)) ?? []
    const re = opt(x.re, replyTarget)
    if (!words && !media.length) {
      if (mid) no("Say something.")
      return
    }
    // Every word to a God starts agents, so a guest has a limit.
    if (!me.owner && tooMany(`say ${me.id}`, 20)) again("That was too much at once. Wait a moment.")
    // The same words for a God that is not theirs and for one that is not there.
    shared.say(me, { id: mid, project: id(x.project), text: voice.withText(words, media, me), media, re })
    return mid ? { got: mid } : undefined
  },
  older: (x, me) => ({ older: shared.older(me, id(x.project), num(x.before, 0, Number.MAX_SAFE_INTEGER), opt(x.to, id), opt(x.since, v => num(v, 0, Number.MAX_SAFE_INTEGER))) }),
  search(x, me) {
    if (tooMany(`search ${me.id}`, me.owner ? 300 : 120)) no("Searching too fast. Wait a moment.")
    const ask = Math.floor(num(x.ask, 0, Number.MAX_SAFE_INTEGER))
    const q = text(x.text, 200)
    const project = opt(x.project, id)
    return { found: { ask, hits: search(me, { project, text: q }) } }
  },
  quest(x, me) { act(quest(x.id), one(x.what, WHAT), opt(x.text, v => text(v, 20_000)) ?? "", me.id) },
  "quest.model"(x) { setQuestModel(quest(x.id), one(x.tier, ["leader", "party", "judge", "helper"] as const), x.model === null ? null : model(x.model)) },
  async "agent.say"(x) {
    const q = quest(x.quest)
    const thread = match(x.thread, /^[\w.:-]{1,120}$/, "That is no agent.")
    const words = text(x.text, 20_000).trim()
    if (!words) no("Say something.")
    const mid = opt(x.id, id)
    await sayToAgent(q, thread, words, mid)
    return mid ? { got: mid } : undefined
  },
  project(x) { setProject(x) },
  places(x) {
    const p = workspace(x.project)
    if (p.archived) no("This workspace is archived. Bring it back first.")
    const places = mergePlaces(p, all("leader"), x.places)
    if (places !== p.places && Object.keys(places).length) save("project", { ...p, places })
  },
  logo(x) {
    const p = workspace(x.project)
    const pick = one(x.pick, ["auto", "file", "own", "none"])
    const file = opt(x.file, v => match(v, /^[0-9a-f]{64}$/, "That is no logo file."))
    save("project", { ...p, logo: chooseLogo(p.logo, pick, file) })
  },
  server(x) {
    const name = match(x.id, SERVER, "A server needs a short name: small letters, digits and -.")
    const old = get("server", name)
    if (!old && name === ownName()) no(`${name} runs Ichor itself. It takes no work and cannot be switched off.`)
    if (old?.rented && x.ssh !== undefined) no("Ichor looks after a rented server itself.")
    const ssh = x.ssh === undefined ? (old ? old.ssh : name) : x.ssh === null || x.ssh === "" ? null : match(x.ssh, SSH, "That is no SSH name.")
    const on = opt(x.on, flag) ?? old?.on ?? true
    save("server", old ? { ...old, ssh, on } : { id: name, ssh, on })
  },
  "server.gone"(x) {
    const name = id(x.id)
    const old = get("server", name)
    if (!old && name === ownName()) no(`${name} runs Ichor itself. It takes no work and cannot be switched off.`)
    // Without its document nobody would end the machine, and it would go on costing money.
    if (old?.rented) {
      forgetMachine(name)
      agents.revoke(name)
      return
    }
    agents.revoke(name)
    remove("server", name)
  },
  "server.quiet"(x) {
    const old = get("server", id(x.id)) ?? no("There is no such server.")
    if (old.rented) no("Only your own servers can settle your own threads.")
    const on = opt(x.on, flag) ?? false
    const days = x.days === undefined ? (old.quietThreads?.days ?? 7) : num(x.days, 1, 365)
    if (!Number.isInteger(days)) no("Days must be a whole number from 1 to 365.")
    save("server", { ...old, quietThreads: { on, days } })
  },
  "agent.code"(x) {
    const name = match(x.server, SERVER, "A server needs a short name: small letters, digits and -.")
    const c = agents.code(name, "owner")
    return { agentCode: { server: c.server, line: c.line, until: c.until } }
  },
  "agent.revoke"(x) {
    agents.revoke(match(x.server, SERVER, "That is no server."))
  },
  "agent.list"() {
    return { agents: agents.list() }
  },
  leader(x) {
    const l = hero(x.id)
    const archived = opt(x.archived, flag)
    const field = opt(x.field, v => line(v, 80))
    const named = field !== undefined && field !== l.field ? "owner" as const : l.named
    const avatar = opt(x.avatar, v => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= AVATARS ? v as number : no("There is no such face."))
    save("leader", { ...l, name: opt(x.name, v => line(v, 40)) ?? l.name, field: field ?? l.field, named, avatar: avatar ?? l.avatar, archived: archived === undefined ? l.archived : archived ? (l.archived ?? Date.now()) : undefined })
  },
  "leader.forget"(x) {
    const l = hero(x.id)
    const memory = opt(x.memory, id), skill = opt(x.skill, id)
    save("leader", { ...l, memory: l.memory.filter(m => m.id !== memory), skills: l.skills.filter(s => s.id !== skill) })
  },
  "memory.add"(x) {
    const p = workspace(x.project)
    const note = hide(text(x.text, 2_000)).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300).trim()
    if (!note) no("That needs to be one line of text.")
    const memory = [...(p.memory ?? [])]
    if (memory.some(m => m.text.toLowerCase() === note.toLowerCase())) return
    memory.push({ id: newId(), text: note, from: "the owner", at: Date.now(), said: true })
    save("project", { ...p, memory: memory.slice(-60) })
  },
  "memory.forget"(x) {
    const p = workspace(x.project)
    const memory = id(x.memory)
    const next = (p.memory ?? []).filter(m => m.id !== memory)
    if (next.length !== (p.memory ?? []).length) save("project", { ...p, memory: next })
  },
  fresh(x) {
    startFresh({ project: workspace(x.project).id, after: x.after === "" ? "" : id(x.after), drop: opt(x.drop, v => list(v, 500, id)), forget: opt(x.forget, flag) })
  },
  tavern(x, me) {
    const p = workspace(x.project)
    if (p.archived) no("This workspace is archived. Bring it back first.")
    speak(p.id, { from: me.id, kind: "you", text: text(x.text, 2_000) })
  },
  "people.add"(x) { access.invitePerson(workspace(x.project).id, email(x.email)) },
  "people.unadd"(x) { access.uninvitePerson(workspace(x.project).id, email(x.email)) },
  "people.remove"(x) { access.removePerson(workspace(x.project).id, id(x.user)) },
  typing(x, me) { shared.typing(me, id(x.project)) },
  feast(x, me) {
    const now = Date.now()
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), now)
    const old = get("user", me.id)
    const mine = all("user").filter(u => u.id === me.id || (me.owner && u.role === "owner"))
    let seedNews: number | undefined
    if (!mine.some(u => typeof u.looked?.[NEWS_KEY] === "number")) {
      let bestFeast: number | undefined
      for (const u of mine) {
        if (typeof u.feast === "number" && (bestFeast === undefined || u.feast > bestFeast)) bestFeast = u.feast
      }
      seedNews = bestFeast ?? (me.owner ? at : now)
    }
    const feast = Math.max(old?.feast ?? 0, at)
    if (seedNews === undefined && old && old.feast === feast) return
    const looked = seedNews !== undefined ? { ...old?.looked, [NEWS_KEY]: seedNews } : old?.looked
    save(
      "user",
      old
        ? { ...old, feast, ...(looked !== undefined && { looked }) }
        : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: now, feast, ...(looked !== undefined && { looked }) },
    )
  },
  news(x, me) {
    if (!me.owner && !isMember(me)) no("Only the owner can do that.")
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), Date.now())
    const old = get("user", me.id)
    let prev: number | undefined = typeof old?.looked?.[NEWS_KEY] === "number" ? old.looked[NEWS_KEY] : undefined
    if (me.owner) {
      for (const u of all("user")) {
        if (u.role !== "owner" && u.id !== me.id) continue
        const v = u.looked?.[NEWS_KEY]
        if (typeof v === "number" && (prev === undefined || v > prev)) prev = v
      }
    }
    if (prev !== undefined && at <= prev) return
    const looked = { ...old?.looked, [NEWS_KEY]: at }
    save(
      "user",
      old
        ? { ...old, looked }
        : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: Date.now(), looked },
    )
  },
  look(x, me) {
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), Date.now())
    const p = access.myGod(me, id(x.project))
    if (p.archived) return
    const key = lookKey(p.id)
    const old = get("user", me.id)
    const prev = old?.looked?.[key] ?? 0
    const next = Math.max(prev, at)
    if (next <= prev) return
    const looked = Object.fromEntries(Object.entries(old?.looked ?? {}).filter(([k, v]) => typeof v === "number" && (k === NEWS_KEY || (k.startsWith("w:") && get("project", k.slice(2))))))
    looked[key] = next
    save("user", old ? { ...old, looked } : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: Date.now(), looked })
  },
  "push.look"(x, me, ws) { push.look(me, text(x.endpoint, 2_000), flag(x.visible), ws) },
  schedule(x) {
    const sid = one(x.id, SCHEDULE_IDS)
    const on = opt(x.on, flag)
    const tz = opt(x.tz, v => text(v, 80))
    setSchedule({ id: sid, ...(on !== undefined && { on }), ...(tz !== undefined && { tz }), ...(x.when !== undefined && { when: x.when }) })
  },
  "schedule.run": async x => {
    const sid = typeof x.id === "string" && ((SCHEDULE_IDS as readonly string[]).includes(x.id) || /^habit:[\w.-]{1,80}$/.test(x.id))
      ? x.id
      : no("There is no such schedule.")
    const project = opt(x.project, v => workspace(v).id)
    await runNow(sid, project)
  },
  "routine.undo": async x => { await takeBack(id(x.id)) },
  suggestion: async x => { await answerSuggestion(id(x.id), one(x.what, ["do", "no"])) },
  habit(x, me) {
    const h = setHabit(x, me.id)
    // The God trusts a routine as much as whoever wrote it, so words of a member never go out as the owner's.
    if (!me.owner && h.by !== me.id) save("habit", { ...h, by: me.id })
  },
  "habit.gone"(x) { removeHabit(id(x.id)) },
  todo(x) { setOwnerTodo(x) },
  rent: setRent,
  "rent.of": setRentOf,
  "rent.key": async x => { const a = await setRentKey(x); if (!a.rentKey.ok) no(a.rentKey.why ?? "Nothing was saved."); return a },
  "rent.key.gone": x => dropRentKey(x),
  "rent.stop": async () => { await stopAll() },
  "rent.go": () => { go() },
  // Saving the work of each takes a while, so nobody is kept waiting for the answer.
  "rent.end": () => { void endAll().catch(e => console.error("Agent 37:", e instanceof Error ? e.message : "ending failed")) },
  words: voice.setWords, "word.add": voice.addWord, word: voice.setWord, "word.gone": voice.removeWord,
  "model.star"(x) { setStar(match(x.model, MODEL_KEY_RE, "A model is written as provider/model."), flag(x.on)) },
  home: setHome,
  "home.list": async x => {
    const ask = opt(x.ask, v => Math.floor(num(v, 0, Number.MAX_SAFE_INTEGER)))
    return { homeFiles: await homeFolder.list(), ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.read": async x => {
    const ask = opt(x.ask, v => Math.floor(num(v, 0, Number.MAX_SAFE_INTEGER)))
    const path = text(x.path, 240)
    const ver = opt(x.version, v => match(v, HOME_SHA, "That is no version."))
    const withPrev = opt(x.withPrev, flag)
    const file = await homeFolder.read(path, ver, withPrev ? { withPrev: true } : undefined)
    return { homeFile: file ?? null, homePath: path, ...(ver && { homeVersion: ver }), ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.save": async x => {
    const ask = opt(x.ask, v => Math.floor(num(v, 0, Number.MAX_SAFE_INTEGER)))
    const ops = list(x.ops, 20, parseHomeOp)
    const why = text(x.why, 300).trim() || no("Say why you are making this change.")
    const strict = opt(x.strict, flag)
    const res = await homeFolder.save(ops, why, "the owner", opt(x.id, id), strict ? { strict: true } : undefined)
    if (res.ok && res.pushed && ops.some(o => o.path.startsWith("skills/"))) skills.ownerSaved(ops)
    return { homeSaved: res, ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.history": async x => {
    const ask = opt(x.ask, v => Math.floor(num(v, 0, Number.MAX_SAFE_INTEGER)))
    const path = opt(x.path, v => text(v, 240))
    return { homeHistory: await homeFolder.history(path), ...(path !== undefined && { homePath: path }), ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.takeBack": async x => {
    const ask = opt(x.ask, v => Math.floor(num(v, 0, Number.MAX_SAFE_INTEGER)))
    return { homeTakeBack: await homeFolder.takeBack(match(x.version, HOME_SHA, "That is no version."), "the owner"), ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.refresh": async x => {
    const ask = opt(x.ask, v => Math.floor(num(v, 0, Number.MAX_SAFE_INTEGER)))
    return { ...(ask !== undefined && { ask }), home: await homeFolder.refresh() }
  },
  "skills.list"() {
    return { skills: skills.view() }
  },
  "skills.look": async () => {
    await skills.look()
    return { skills: skills.view() }
  },
  "skills.text"(x) {
    const name = match(x.name, SKILL_ANY_NAME, "That is no skill name.")
    const t = skills.text(name)
    return { skillText: t ? fitSkillText(t) : null, name }
  },
  "skills.accept"(x) {
    const name = match(x.name, SKILL_NAME, "That is no skill name.")
    const hash = match(x.hash, SKILL_HASH, "That is no skill hash.")
    const to = opt(x.to, v => one(v, SKILL_TO))
    const res = skills.accept(name, hash, to)
    if (!res.ok) no(res.error)
    return { skills: skills.view() }
  },
  "skills.where"(x) {
    const name = match(x.name, SKILL_NAME, "That is no skill name.")
    const to = one(x.to, SKILL_TO)
    const res = skills.where(name, to)
    if (!res.ok) no(res.error)
    return { skills: skills.view() }
  },
  "skills.take": async x => {
    const name = match(x.name, SKILL_ANY_NAME, "That is no skill name.")
    const server = match(x.server, SERVER, "That is no server.")
    const hash = match(x.hash, SKILL_HASH, "That is no skill hash.")
    const res = await skills.take(name, server, hash)
    return { skillTaken: res.ok ? { ok: true, name } : { ok: false, error: res.error, name }, skills: skills.view() }
  },
}

// --- The API for agents and the CLI, with the key as bearer ---

const OWNER: Me = { id: "owner", owner: true, session: "" }
const byName = (ref: unknown) => typeof ref === "string"
  ? get("project", ref) ?? all("project").find(p => p.name === ref && !p.archived) ?? all("project").find(p => p.name === ref)
  : undefined
function find(ref: string, p?: Project): Quest | undefined {
  return get("quest", ref) ?? (/^\d+$/.test(ref) ? all("quest").find(q => q.n === Number(ref) && (!p || q.project === p.id)) : undefined)
}
const withTasks = (q: Quest) => {
  const allTasks = all("task")
  const tasks = allTasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  const proj = get("project", q.project)
  const peers = all("quest").filter(o => o.project === q.project)
  const title = (n: number) => peers.find(o => o.n === n)?.title
  const u = usual(peers, allTasks, q.project, { live: !!proj?.live })
  const est = eta(q, tasks, u, { live: !!proj?.live, archived: !!proj?.archived })
  return {
    ...q,
    tasks,
    say: say(q, tasks, { ask: proj?.push === "ask", live: !!proj?.live, archived: !!proj?.archived, title }),
    ...(est && { eta: est }),
  }
}

/** Whether a document belongs to a workspace. */
function about(c: Extract<Change, { doc: unknown }>, project: string) {
  if (c.kind === "project") return c.doc.id === project
  if (c.kind === "task") return get("quest", c.doc.quest)?.project === project
  return (c.doc as { project?: string }).project === project
}
/** What the CLI and agents look at: the workspaces, their quests and the servers. */
const stateOf = (p?: Project) => {
  const projects = p ? [p] : all("project")
  const projById = new Map(projects.map(x => [x.id, x]))
  const rawQuests = all("quest").filter(q => !p || q.project === p.id)
  const allTasks = all("task")
  const tasksByQuest = new Map<string, Task[]>()
  for (const t of allTasks) {
    const list = tasksByQuest.get(t.quest)
    if (list) list.push(t)
    else tasksByQuest.set(t.quest, [t])
  }
  const titlesByProj = new Map<string, Map<number, string>>()
  const questsByProj = new Map<string, Quest[]>()
  for (const q of rawQuests) {
    let m = titlesByProj.get(q.project)
    if (!m) { m = new Map(); titlesByProj.set(q.project, m) }
    m.set(q.n, q.title)
    let pq = questsByProj.get(q.project)
    if (!pq) { pq = []; questsByProj.set(q.project, pq) }
    pq.push(q)
  }
  const usualByProj = new Map<string, Usual>()
  for (const [pid, pq] of questsByProj) {
    const proj = projById.get(pid) ?? get("project", pid)
    usualByProj.set(pid, usual(pq, allTasks, pid, { live: !!proj?.live }))
  }
  const quests = rawQuests.map(q => {
    const proj = projById.get(q.project) ?? get("project", q.project)
    const titles = titlesByProj.get(q.project)
    const qTasks = tasksByQuest.get(q.id) ?? []
    const est = eta(q, qTasks, usualByProj.get(q.project), { live: !!proj?.live, archived: !!proj?.archived })
    return {
      ...q,
      say: say(q, qTasks, {
        ask: proj?.push === "ask",
        live: !!proj?.live,
        archived: !!proj?.archived,
        title: n => titles?.get(n),
      }),
      ...(est && { eta: est }),
    }
  })
  return {
    version,
    projects,
    quests,
    servers: all("server").map(s => ({ ...s, working: running(s.id).length })),
    shops: shopList(),
  }
}
/** What of a workspace is there now, as the events name it. */
const present = (p: Project) => Object.entries(shared.docsFor(OWNER)).flatMap(([kind, docs]) =>
  (docs as { id: string }[]).filter(doc => about({ kind, doc } as never, p.id)).map(doc => `${kind} ${doc.id}`))

/** Changes as server-sent events, until the caller goes away. */
function events(p?: Project) {
  let end = () => {}
  const stream = new ReadableStream<string>({
    start(c) {
      // What is gone no longer says where it belonged, so what belongs here is remembered.
      const known = new Set(p ? present(p) : [])
      const put = (s: string) => {
        c.enqueue(s)
        // Somebody who does not read would fill the memory.
        if ((c.desiredSize ?? 0) < -1_000) { end(); c.close() }
      }
      const off = listen(change => {
        if (change.kind === "message" && (("doc" in change && change.doc.wake) || ("gone" in change && change.gone.startsWith("wake-")))) return
        if (p && "gone" in change && !known.delete(`${change.kind} ${change.gone}`)) return
        if (p && "doc" in change) { if (!about(change, p.id)) return; known.add(`${change.kind} ${change.doc.id}`) }
        put(`data: ${JSON.stringify(change)}\n\n`)
      })
      const beat = setInterval(() => put(": still here\n\n"), 15_000)
      end = () => { off(); clearInterval(beat) }
      put(": listening\n\n")
    },
    cancel: () => end(),
  })
  return new Response(stream.pipeThrough(new TextEncoderStream() as unknown as TransformStream<string, Uint8Array>), { headers: { "content-type": "text/event-stream" } })
}

async function body(r: Request): Promise<Record<string, unknown>> {
  if (Number(r.headers.get("content-length") ?? 0) > 100_000) no("That is too much.")
  const x = await r.json().catch(() => no("Send JSON."))
  return x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : no("Send a JSON object.")
}
const wrong = (status: number, why: string) => Response.json({ wrong: why }, { status })
const missing = () => wrong(404, "Nothing here.")

async function api(r: Request, url: URL, s: Listener<Socket>): Promise<Response> {
  if (!bearer(r)) return wrong(401, "Send the key of this Ichor as bearer.")
  if (r.headers.has("origin") && !ours(r)) return wrong(403, "Wrong origin.")
  const [, , what = "", ref = ""] = url.pathname.split("/")
  const asked = url.searchParams.get("project")
  const p = byName(asked)
  if (asked && !p) return wrong(404, "There is no such workspace.")
  if (r.method === "GET") {
    if (what === "state" && !ref) return Response.json(stateOf(p))
    if (what === "history" && !ref) {
      const qs = all("quest"), ts = all("task")
      if (p) return Response.json({ project: p, history: history(qs, ts, p.id) })
      return Response.json(all("project").map(proj => ({ project: proj, history: history(qs, ts, proj.id) })))
    }
    if (what === "events" && !ref) { s.timeout(r, 0); return events(p) }
    if (what === "message") { const m = get("message", ref); return m && !m.wake ? Response.json(m) : missing() }
    if (what === "quest") { const q = find(ref, p); return q ? Response.json(withTasks(q)) : missing() }
    if (what === "media") { const m = get("media", ref); return m ? serve(m, r.headers.get("range"), url.searchParams.get("download") === "1") : missing() }
  }
  if (r.method === "POST") {
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (what === "say" && !ref) {
      const x = await body(r)
      const to = byName(x.project) ?? no("There is no such workspace.")
      const mid = opt(x.id, msgId)
      const existing = mid ? get("message", mid) : undefined
      if (existing) return Response.json(existing)
      const re = shared.resolveReply(OWNER, opt(x.re, replyTarget), to.id)
      return Response.json(wish(to, { id: mid, text: text(x.text, 20_000).trim() || no("Say something."), re }))
    }
    if (what === "quest") {
      const q = find(ref, p)
      if (!q) return missing()
      const x = await body(r)
      // Only the owner's key gets here: work that somebody put on the main branch by hand ends its quest.
      if (x.what === "landed") { await byHand(q, text(x.commit, 64), opt(x.text, v => text(v, 600))); return Response.json(withTasks(get("quest", q.id)!)) }
      const res = act(q, one(x.what, WHAT), opt(x.text, v => text(v, 20_000)) ?? "")
      const out = withTasks(get("quest", q.id)!)
      return Response.json(res?.note ? { ...out, note: res.note } : out)
    }
  }
  return missing()
}

// --- HTTP ---

type PageSocket = { kind: "page"; me: Me; since?: string | null; mark?: () => string; off?: () => void }
type Socket = PageSocket | agents.AgentSocketData

async function handle(r: Request, s: Listener<Socket>): Promise<Response | undefined> {
  const url = new URL(r.url), path = url.pathname, reads = r.method === "GET" || r.method === "HEAD"
  // The session with which Ichor tries its own page can only look, whatever is asked for.
  if (!reads && session(r)?.trying) return wrong(403, "This session can only look.")
  const [, first = "", rest = "", more, extra] = path.split("/")
  if (path === "/health") return ready && !stopping ? Response.json({ version, store: { kind: state.kind, ok: state.ok } }) : new Response("Ichor is not ready.", { status: 503 })
  const file = reads ? files.get(path) : undefined
  if (file) {
    const retry = url.searchParams.get("retry")
    const lazyJs = retry && /^\d{1,6}$/.test(retry) ? lazyChunks.get(path) : undefined
    if (lazyJs !== undefined) {
      // Propagate ?retry=N to lazy sub-chunks only (never the entry chunk) so browsers bypass stuck or poisoned module-map entries.
      const patched = lazyJs.replace(/((?:from|import)\s*["'])(\/chunk-[\w-]+\.js)(["'])/g, (m, pre, target, post) =>
        lazyChunks.has(target) ? `${pre}${target}?retry=${retry}${post}` : m)
      return new Response(patched, { headers: { "content-type": file.type ?? "text/javascript;charset=utf-8", "cache-control": "no-store" } })
    }
    return new Response(file.body, { headers: { "content-type": file.type ?? file.body.type, "cache-control": file.cache, ...(path === "/" && session(r)?.owner && { "content-security-policy": ownerRules }) } })
  }
  const pdf = reads ? servePdfjs(path) : undefined
  if (pdf) return pdf
  if (path === "/share" && r.method === "POST") return new Response(null, { status: 303, headers: { location: "/" } })
  if (!ready) return new Response("Ichor is starting.", { status: 503 })
  const peer = s.requestIP(r)?.address ?? ""
  const ip = caller(r, peer)
  // Rented machines, with tokens of their own and no session.
  if (first === "relay") {
    if (stopping) return new Response("Ichor is restarting.", { status: 503, headers: { "retry-after": "2" } })
    return relay(r, url, ip, () => s.timeout(r, 0))
  }
  if (first === "agent") return agents.route(r, url, peer, ip, data => s.upgrade(r, { data }), stopping)
  if (first === "api") return api(r, url, s)

  const hurried = (what: string) => tooMany(`${what} ${ip}`, 20)
  const slow = () => new Response("Too many tries. Wait a minute.", { status: 429, headers: { "retry-after": "60" } })
  const toPage = (cookie?: string) => new Response(null, { status: 303, headers: { location: "/", ...(cookie && { "set-cookie": cookie }) } })

  if (path === "/live") {
    const me = session(r)
    if (!me) return new Response("Sign in first.", { status: 401 })
    if (!me.owner && !access.godsOf(me).length) return new Response("You belong to no God of this Ichor.", { status: 403 })
    if (r.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("This is for the page.", { status: 400 })
    if (!ours(r)) return new Response("Wrong origin.", { status: 403 })
    return s.upgrade(r, { data: { kind: "page", me, since: url.searchParams.get("since")?.slice(0, 80) } }) ? undefined : new Response("This is for the page.", { status: 400 })
  }
  if (path === "/auth/logout" && r.method === "POST") {
    if (!ours(r)) return new Response("Wrong origin.", { status: 403 })
    const out = logout(r)
    if (out.me) {
      push.forgetSession(out.me.session)
      for (const socket of shared.sockets()) if (socket.me.id === out.me.id) socket.close()
    }
    return toPage(out.cookie)
  }
  if (path === "/auth/login" && reads) return hurried("login") ? slow() : login()
  if (path === "/auth/callback" && reads) {
    if (hurried("callback")) return slow()
    s.timeout(r, 30)
    return callback(r, access)
  }
  if (first === "open" && rest && more === undefined && reads) {
    if (hurried("open")) return slow()
    const cookie = openKey(rest)
    return cookie ? toPage(cookie) : new Response("This link is not valid.", { status: 403 })
  }
  // Links that let in whoever had them are gone. People come in by their address.
  if (first === "join" && rest && more === undefined && reads) return hurried("join") ? slow() : sorry(404, "Invitation links are not used any more. Ask the owner to add your email address.")
  if (first === "push" && rest && more === undefined) return push.route(r, rest, ours(r), stopping)
  if (first === "add" && rest && more === undefined) { s.timeout(r, 90); return add.route(r, rest, ours(r), stopping, setProject) }
  if (first === "github" && rest && more === undefined) { s.timeout(r, 60); return githubApp.route(r, url, rest, ours(r), stopping, ip) }
  if (first === "about" && more === undefined) { const a = aboutIchor(r, rest); if (a) return a }
  if (first === "quota" && more === undefined) return await quota.route(r, rest, ours(r), stopping, origin || url.origin)
  if (first === "voice" && more === undefined) return await voice.route(r, url, ours(r), seconds => s.timeout(r, seconds)) ?? missing()
  if (path === "/media" && r.method === "POST") {
    if (!ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (tooMany(`media ${me.id}`, me.owner ? 120 : 10)) return wrong(429, "That was too much at once. Wait a moment.")
    const q = url.searchParams, project = q.get("project") ?? undefined
    if (project !== undefined ? !access.belongs(me, project) : !me.owner) return wrong(403, access.NOT_HERE)
    // A large file over a phone connection takes a while.
    s.timeout(r, 255)
    const file = await upload(r, { name: q.get("name") ?? "file", by: me.id, project })
    if (!speech() || !file.type.startsWith("audio/")) return Response.json(file)
    return voice.recorded(file, me, project, q.get("voice"))
  }
  if (first === "media" && rest === "up" && extra === undefined) {
    if (r.method !== "GET" && r.method !== "HEAD" ? !ours(r) : r.headers.has("origin") && !ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    return parts(r, me, { stopping, timeout: sec => s.timeout(r, sec) })
  }
  if (first === "media" && rest && more === "film" && extra === undefined && r.method === "POST") {
    if (!ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (tooMany(`film ${me.id}`, me.owner ? 600 : 60)) return wrong(429, "That was too much at once. Wait a moment.")
    s.timeout(r, 255)
    const rawTimeout = Number(process.env.ICHOR_SPEECH_TIMEOUT_MS)
    const transcribeTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 500 ? rawTimeout : 25_000
    return handleFilm(r, me, rest, { transcribeTimeoutMs })
  }
  if (first === "media" && rest && more === undefined && reads) {
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    const m = shared.mayRead(me, rest)
    // What somebody sent into the chat goes to all who share it, as it is. What Ichor made, such as the output of a proof, is cleaned first.
    if (m && !me.owner && !get("user", m.by) && !m.type.startsWith("image/")) {
      const file = m.type === "text/plain" ? await read(m.id) : undefined
      if (!file) return missing()
      return new Response(inside(me, new TextDecoder().decode(file.bytes)), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store", ...(url.searchParams.get("download") === "1" && { "content-disposition": "attachment" }) } })
    }
    return m ? serve(m, r.headers.get("range"), url.searchParams.get("download") === "1") : missing()
  }
  if (first === "media" && rest && more === "view" && extra === undefined && reads) {
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (tooMany(`view ${me.id}`, me.owner ? 120 : 30)) return wrong(429, "That was too much at once. Wait a moment.")
    const m = shared.mayRead(me, rest)
    if (!m) return missing()
    s.timeout(r, 30)
    const seenFile = await viewMedia(m)
    return Response.json(me.owner || get("user", m.by) ? seenFile : inside(me, seenFile), { headers: { "cache-control": "no-store" } })
  }
  if (first === "logo" && rest && more === undefined && r.method === "POST") {
    if (!ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (!me.owner && !seen(me).gods.has(rest)) return isMember(me) ? wrong(404, "There is no such workspace.") : wrong(403, "Only the owner can do that.")
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (tooMany(`logo ${me.id}`, me.owner ? 60 : 10)) return wrong(429, "That was too much at once. Wait a moment.")
    if (!get("project", rest)) return wrong(404, "There is no such workspace.")
    return Response.json(await uploadOwn(r, rest))
  }
  if (first === "logo" && rest && more && extra === undefined && reads) {
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    const f = shared.maySeeLogo(me, rest, more)
    return f ? serveLogo(f, r.method === "HEAD") : missing()
  }
  if (path === "/models" && reads) {
    if (r.headers.has("origin") && !ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    const models = modelsFor(me)
    return models ? Response.json(models) : wrong(403, "Only the owner can do that.")
  }
  if (path === "/models/refresh" && r.method === "POST") {
    if (!ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (!me.owner) return wrong(403, "Only the owner can do that.")
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (tooMany(`models ${me.id}`, 30)) return wrong(429, "That was too much at once. Wait a moment.")
    // Reading models from all servers can take longer than Bun's 10 s default idle limit.
    s.timeout(r, 120)
    return Response.json(await refreshModels())
  }
  if (first === "agents") {
    if (r.method !== "GET") return missing()
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    return agentsRoute(r, url, me)
  }
  if (first === "changes") {
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    return changesRoute(r, url, me)
  }
  if (first === "looks" && extra === undefined && reads) {
    const me = session(r)
    if (!me) return toPage()
    if (!me.owner) return wrong(403, "Only the owner can do that.")
    const { looksRoute } = await import("./looks/serve.ts")
    return await looksRoute(path) ?? missing()
  }
  return new Response("Nothing here.", { status: 404 })
}

const server = Bun.serve<Socket>({
  hostname: process.env.ICHOR_HOST ?? "127.0.0.1",
  port: Number(process.env.ICHOR_PORT ?? 4100),
  development: dev ? { hmr: true, console: true } : false,
  // The largest is a push of a rented machine. Uploads and orders have their own, smaller limits.
  maxRequestBodySize: Math.max(MOST + 1024 * 1024, RELAY_MOST),
  // In development Bun serves the page itself, with hot reload.
  routes: devHtml ? { "/": devHtml } : {},
  async fetch(r, s) {
    try {
      const answer = await handle(r, s)
      return answer && guard(answer)
    } catch (e) {
      if (e instanceof TooBig || e instanceof LogoTooBig) return guard(wrong(413, e.message))
      const spoken = voice.failed(e)
      if (spoken) return guard(spoken)
      // Our own sentences are plain errors. Anything else is a fault, whose words stay in the log.
      const ours = e instanceof Error && e.constructor === Error
      if (!ours) console.error(e)
      return guard(wrong(ours ? 400 : 500, ours ? e.message : "That did not work."))
    }
  },
  websocket: {
    maxPayloadLength: 256 * 1024,
    // A page that takes nothing any more is closed, and gets what it missed when it comes back.
    backpressureLimit: 8 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    perMessageDeflate: true,
    open(ws) {
      if (ws.data.kind === "agent") return agents.onOpen(ws as ServerWebSocket<agents.AgentSocketData>)
      const { me } = ws.data
      // Very small ones only grow when they are packed.
      const send = (t: string) => { ws.send(t, t.length > 300) }
      const joined = shared.connect(me, send, () => ws.close(4001, "Sign in again."), ws.data.since)
      ws.data.off = joined.off
      ws.data.mark = joined.mark
      const user = get("user", me.id) ?? { id: me.id, name: "", email: "", at: 0 }
      const store = { kind: state.kind, ok: state.ok, why: me.owner ? state.why : undefined }
      const home = me.owner ? homeFolder.status() : undefined
      const skillsWaiting = me.owner ? skills.waiting() : undefined
      ws.send(JSON.stringify({ hello: version, me: { ...user, role: roleOf(me) }, ...joined.start, mark: joined.mark(), store, ...(home && { home }), ...(skillsWaiting !== undefined && { skillsWaiting }), speech: speech() }), true)
      joined.greet()
      const deaf = hearGods(me, send)
      const blind = hearQuota(me, send)
      const own = hearOwn(me, send)
      ws.data.off = () => { deaf(); blind(); own(); joined.off() }
    },
    async message(ws, data) {
      if (ws.data.kind === "agent") return agents.onMessage(ws as ServerWebSocket<agents.AgentSocketData>, data)
      // Signed out or expired meanwhile: nothing more is taken.
      const me = live(ws.data.me.session)
      if (!me) return ws.close(4001, "Sign in again.")
      // Asks whether the connection still lives, which a phone that slept does not know.
      if (data === "?") return void ws.send(JSON.stringify({ mark: ws.data.mark?.() }))
      let sayId: string | undefined, ack: string | undefined
      try {
        const x = JSON.parse(String(data))
        const { order, ack: asked, ...rest } = x ?? {}
        // Who sends an order with an `ack` hears whether it was done. A change in the settings says "Saved" only then.
        if (typeof asked === "string" && /^[\w-]{1,40}$/.test(asked)) ack = asked
        if (order === "say" && typeof rest.id === "string" && rest.id.length <= 80) sayId = rest.id
        if (stopping) again("Ichor is restarting. Send it again in a moment.")
        if (typeof order !== "string" || !Object.hasOwn(orders, order)) no("Ichor does not know that.")
        // The session with which Ichor tries its own page can only look.
        if (me.trying && order !== "older" && order !== "search") no("This session can only look.")
        if (!me.owner) allow(me, order as OrderName, rest)
        // Typing and search have their own brakes.
        if (order !== "typing" && order !== "search" && tooMany(`order ${me.id}`, me.owner ? 600 : 60)) again("That was too much at once. Wait a moment.")
        const answer = await orders[order as OrderName](rest, me, ws)
        if (answer) {
          const payload = JSON.stringify(answer)
          ws.send(payload, payload.length > 300)
        }
        if (ack) ws.send(JSON.stringify({ ack }))
      } catch (e) {
        const retry = e instanceof Retry
        const plain = retry || (e instanceof Error && e.constructor === Error)
        if (!plain) console.error(e)
        ws.send(JSON.stringify({ ...(ack && { ack, again: retry }), wrong: plain ? e.message : "That did not work.", ...(sayId && { id: sayId, ...(retry && { again: true }) }) }))
      }
    },
    close(ws) {
      if (ws.data.kind === "agent") return agents.onClose(ws as ServerWebSocket<agents.AgentSocketData>)
      ws.data.off?.()
      push.unlook(ws)
    },
  },
})
const local = `http://127.0.0.1:${server.port}`
agents.setOrigin(origin || local)

// A session that has run out also ends the socket that it opened.
setInterval(() => { for (const socket of shared.sockets()) if (!live(socket.me.session)) socket.close() }, 60_000)

// The page shows whether TerraScale and the God's folder are in sync.
let told = JSON.stringify(state)
let toldHome = JSON.stringify(homeFolder.status())
function broadcastHome() {
  const status = homeFolder.status()
  const nowHome = JSON.stringify(status)
  if (nowHome !== toldHome) {
    toldHome = nowHome
    const msg = JSON.stringify({ home: status })
    for (const socket of shared.sockets()) if (socket.me.owner) socket.send(msg)
  }
}
homeFolder.listenHome(broadcastHome)

let skillsRev = 0
let skillsLastSent = 0
let skillsTimer: ReturnType<typeof setTimeout> | undefined
function sendSkillsRev() {
  skillsTimer = undefined
  if (stopping) return
  skillsLastSent = Date.now()
  skillsRev++
  const msg = JSON.stringify({ skillsRev, skillsWaiting: skills.waiting() })
  for (const socket of shared.sockets()) if (socket.me.owner) socket.send(msg)
}
function broadcastSkills() {
  if (stopping || skillsTimer) return
  const wait = 1_000 - (Date.now() - skillsLastSent)
  if (wait <= 0) sendSkillsRev()
  else {
    skillsTimer = setTimeout(sendSkillsRev, wait)
    skillsTimer.unref?.()
  }
}
skills.listenSkills(broadcastSkills)
setInterval(() => {
  const now = JSON.stringify(state)
  if (now !== told) {
    told = now
    for (const socket of shared.sockets()) socket.send(JSON.stringify({ store: { kind: state.kind, ok: state.ok, why: socket.me.owner ? state.why : undefined } }))
  }
  broadcastHome()
}, 3_000)

async function stop() {
  if (stopping) return
  stopping = true
  if (skillsTimer) clearTimeout(skillsTimer)
  agents.stop()
  push.stop()
  stopAgents()
  setTimeout(() => process.exit(0), 4_500)
  await settled(4_000)
  server.stop(true)
  process.exit(0)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)

await openStore()
agents.onStart()
checkOwner()
moveRooms()
await push.start()
startAgents()
const curSettings = get("settings", "main")
if (!curSettings) save("settings", { id: "main", rent: { ...defaults }, ...(!process.env.ICHOR_EMPTY && { home: DEFAULT_HOME }) })
else if (!process.env.ICHOR_EMPTY && curSettings.home === undefined) save("settings", { ...curSettings, home: DEFAULT_HOME })
ensureDefaults()
if (!all("server").length) {
  // Such as "gamma=user@10.0.0.1,delta=user@10.0.0.2". A name without "=" is this machine.
  for (const part of (process.env.ICHOR_SERVERS ?? (process.env.ICHOR_EMPTY ? "" : "gamma,delta=delta")).split(",")) {
    const [name = "", ssh = ""] = part.trim().split("=")
    if (SERVER.test(name) && (!ssh || SSH.test(ssh))) save("server", { id: name, ssh: ssh || null, on: true })
    else if (part.trim()) console.error(`ICHOR_SERVERS: "${part}" is no server.`)
  }
}
ready = true
void noteVersion(version).catch(e => console.error("Version:", e))
console.log(`Ichor ${version.slice(0, 9)} listens on ${origin || server.url}`)
listenToGods()
hearMain()
voice.start(() => stopping)
// Tests hear a made-up T3 Code, without an engine that would work with it.
if (process.env.ICHOR_EMPTY && process.env.ICHOR_HEAR) void hearing()
if (!process.env.ICHOR_EMPTY) {
  care()
  // Without one of these Ichor stands still, so its end is the end of the process, and the service starts it again.
  for (const loop of [watchServers, hearing, quotas, engine, behind, elastic, habits, logos, watchCatalog, agentsLoop, schedules, () => skills.skillsLoop()]) void loop().catch((e: unknown) => { console.error(e); process.exit(1) })
}
