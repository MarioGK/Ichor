/** The server: the page, signing in, the live socket with what the page may ask for, files, and the API for agents and the CLI. */
import { fileURLToPath } from "node:url"
import type { Server as Listener } from "bun"
import { invitePerson, movePeople, godsOf, removePerson, uninvitePerson } from "./access.ts"
import { allow } from "./allow.ts"
import * as add from "./add.ts"
import { bearer, callback, caller, checkOwner, https, live, login, logout, openKey, origin, session, sorry, tooMany, type Me } from "./auth.ts"
import { care, careNow, undo } from "./care.ts"
import { behind } from "./behind.ts"
import { refreshModels, setStar, watchCatalog } from "./catalog.ts"
import { MAX_CITES } from "./cite.ts"
import { defaults, elastic, go, stopAll } from "./elastic.ts"
import { TYPES } from "./rent-sizes.ts"
import { godModelChanged, startFresh, wish } from "./god.ts"
import { goodAddress } from "./going.ts"
import * as githubApp from "./github-app.ts"
import { habits, removeHabit, setHabit } from "./habits.ts"
import { history } from "./history.ts"
import * as homeFolder from "./home.ts"
import { speak } from "./leaders.ts"
import { AVATARS } from "./level.ts"
import { chooseLogo, logos, LogoTooBig, serveLogo, uploadOwn } from "./logo.ts"
import { MOST, read, serve, speech, TooBig, transcribe, upload } from "./media.ts"
import { MODEL_KEY_RE } from "./model-list.ts"
import { BALANCED } from "./model-sets.ts"
import { modelsFor } from "./model-view.ts"
import { servePdfjs } from "./pdfjs.ts"
import * as push from "./push.ts"
import * as quota from "./quota.ts"
import { hearQuota, quotas } from "./quota-live.ts"
import { act, archiveProject, byHand, engine, setQuestModel } from "./quests.ts"
import { MOST as RELAY_MOST, relay } from "./relay.ts"
import { lookKey } from "./reply.ts"
import { inside, isMember, roleOf, seen } from "./member.ts"
import type { OrderName } from "./rights.ts"
import * as rooms from "./rooms.ts"
import { search } from "./search.ts"
import { hide } from "./secret.ts"
import { hearing } from "./hear.ts"
import { hearGods, listenToGods } from "./saying.ts"
import { running, watchServers } from "./servers.ts"
import { say } from "./status.ts"
import { all, get, listen, openStore, remove, save, settled, state, newId } from "./store.ts"
import { answer as answerSuggestion } from "./suggest.ts"
import type { Change, Project, Quest, Server, Settings, Task, Tier } from "./types.ts"
import { view as viewMedia } from "./view.ts"
import html from "./web/index.html"

const version = process.env.ICHOR_VERSION ?? "dev"
const dev = !!process.env.ICHOR_DEV
const DEFAULT_HOME = "git@github.com:MarioGK/ichor-home.git"
let ready = false, stopping = false

// --- The page, and the headers of every answer ---

const files = new Map<string, { body: Blob; cache: string }>()
const brand = { "/icon.svg": "icon.svg", "/touch.png": "apple-touch-180.png", "/app-192.png": "app-192.png", "/app-512.png": "app-512.png", "/app-maskable-512.png": "app-maskable-512.png", "/badge.png": "badge-96.png" }
for (const [path, name] of Object.entries(brand)) files.set(path, { body: Bun.file(new URL(`./web/brand/${name}`, import.meta.url)), cache: "public, max-age=86400" })
files.set("/sw.js", { body: Bun.file(new URL("./web/sw.js", import.meta.url)), cache: "no-cache" })
// Bun's own route for a page takes no headers, so outside of development Ichor bundles the page at its start and sends it itself.
if (!dev) {
  const built = await Bun.build({ entrypoints: [fileURLToPath(new URL("./web/index.html", import.meta.url))], splitting: true, minify: true, publicPath: "/", define: { "process.env.NODE_ENV": '"production"' } })
  for (const o of built.outputs) {
    const path = o.path.replace(/^\./, "")
    if (path.endsWith(".html")) files.set("/", { body: o, cache: "no-cache" })
    else files.set(path, { body: o, cache: "public, max-age=31536000, immutable" })
  }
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
function replyTarget(v: unknown): rooms.ReplyInput {
  if (!v || typeof v !== "object" || Array.isArray(v)) no(rooms.BAD_REPLY)
  const r = v as Record<string, unknown>
  if ((r.message !== undefined) === (r.quest !== undefined)) no(rooms.BAD_REPLY)
  if (r.message !== undefined) return { message: match(r.message, /^[\w.-]{1,120}$/, rooms.BAD_REPLY) }
  return { quest: match(r.quest, /^[\w.-]{1,120}$/, rooms.BAD_REPLY) }
}
function citeChange(v: unknown): NonNullable<rooms.CiteInput["change"]> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no(rooms.BAD_CITE)
  const c = v as Record<string, unknown>
  const view = match(c.view, /^[\w.-]{1,60}$/, rooms.BAD_CITE)
  const path = typeof c.path === "string" && c.path.length >= 1 && c.path.length <= 400 ? c.path : no(rooms.BAD_CITE)
  const line = typeof c.line === "number" && Number.isInteger(c.line) && c.line >= 1 && c.line <= 10_000_000 ? c.line : no(rooms.BAD_CITE)
  const to = c.to === undefined ? undefined
    : typeof c.to === "number" && Number.isInteger(c.to) && c.to >= line && c.to <= 10_000_000 ? c.to : no(rooms.BAD_CITE)
  const side = c.side === "new" || c.side === "old" ? c.side : no(rooms.BAD_CITE)
  return { view, path, line, ...(to !== undefined && { to }), side }
}
function citeTargets(v: unknown): rooms.CiteInput[] {
  if (!Array.isArray(v)) return no(rooms.BAD_CITE)
  if (v.length > MAX_CITES) return no("At most 10 passages can be cited in one message.")
  return v.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return no(rooms.BAD_CITE)
    const r = item as Record<string, unknown>
    const passage = typeof r.text === "string" && r.text.length <= 100_000 && r.text.trim().length > 0 ? r.text : no(rooms.BAD_CITE)
    const note = r.note === undefined ? undefined
      : typeof r.note === "string" && r.note.length <= 5_000 ? r.note : no("A citation comment is too long.")
    const message = r.message === undefined ? undefined : match(r.message, /^[\w.-]{1,120}$/, rooms.BAD_CITE)
    const quest = r.quest === undefined ? undefined : match(r.quest, /^[\w.-]{1,120}$/, rooms.BAD_CITE)
    const part = r.part === undefined ? undefined : match(r.part, /^[a-z][a-z0-9:_-]{0,40}$/, rooms.BAD_CITE)
    const task = r.task === undefined ? undefined : match(r.task, /^[\w.-]{1,120}$/, rooms.BAD_CITE)
    const agent = r.agent === undefined ? undefined : match(r.agent, /^[\w.:-]{1,120}$/, rooms.BAD_CITE)
    const turn = r.turn === undefined ? undefined
      : typeof r.turn === "number" && Number.isInteger(r.turn) && r.turn >= 0 ? r.turn : no(rooms.BAD_CITE)
    const change = r.change === undefined ? undefined : citeChange(r.change)
    const of = typeof r.of === "number" && Number.isInteger(r.of) && r.of > 0 && r.of <= 1_000_000 ? r.of : undefined
    return {
      ...(message !== undefined && { message }),
      ...(quest !== undefined && { quest }),
      ...(part !== undefined && { part }),
      ...(task !== undefined && { task }),
      ...(agent !== undefined && { agent }),
      ...(turn !== undefined && { turn }),
      ...(change !== undefined && { change }),
      text: passage,
      ...(of !== undefined && { of }),
      ...(note !== undefined && { note }),
    }
  })
}
const WHAT = ["go", "push", "stop", "pause", "resume", "again", "anyway", "change", "say", "model", "later", "make", "join"] as const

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
  if (x.allowed !== undefined) change.allowed = tiers(x.allowed, v => list(v, 20, model))
  if (x.routing !== undefined) change.routing = hide(text(x.routing, 2_000)).slice(0, 2_000)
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

function setRent(x: Record<string, unknown>) {
  const old = get("settings", "main")?.rent ?? defaults
  const whole = (v: unknown, least: number, most: number) => Math.round(num(v, least, most))
  const rent: Settings["rent"] = {
    on: opt(x.on, flag) ?? old.on,
    most: opt(x.most, v => whole(v, 0, 20)) ?? old.most,
    day_usd: opt(x.day_usd, v => num(v, 0, 1_000)) ?? old.day_usd,
    month_usd: opt(x.month_usd, v => num(v, 0, 10_000)) ?? old.month_usd,
    type: opt(x.type, v => one(v, TYPES)) ?? old.type,
    cpu: opt(x.cpu, v => whole(v, 1, 64)) ?? old.cpu,
    memory_gb: opt(x.memory_gb, v => whole(v, 1, 256)) ?? old.memory_gb,
    disk_gb: opt(x.disk_gb, v => whole(v, 1, 2_000)) ?? old.disk_gb,
    idle_min: opt(x.idle_min, v => whole(v, 1, 10_080)) ?? old.idle_min,
    delete_days: opt(x.delete_days, v => whole(v, 0, 365)) ?? old.delete_days,
  }
  save("settings", { ...get("settings", "main"), id: "main", rent })
}

const GIT_URL = /^(?=.{1,500}$)(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/
const HOME_SHA = /^[0-9a-f]{7,64}$/i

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
    const words = x.text === undefined ? "" : text(x.text, 20_000).trim()
    const media = opt(x.media, v => list(v, 10, id)) ?? []
    const re = opt(x.re, replyTarget)
    const rawCites = opt(x.cites, citeTargets)
    if (!words && !media.length && !rawCites?.length) {
      if (mid) no("Say something.")
      return
    }
    // Every word to a God starts agents, so a guest has a limit.
    if (!me.owner && tooMany(`say ${me.id}`, 20)) again("That was too much at once. Wait a moment.")
    if (x.room !== undefined) {
      rooms.say(me, { id: mid, room: id(x.room), project: opt(x.project, id), text: words, media, re, cites: rawCites })
      return mid ? { got: mid } : undefined
    }
    if (!me.owner) {
      // Until each God has one chat for all, a member talks to it in their room.
      const own = isMember(me) && seen(me).gods.has(id(x.project)) ? rooms.roomsOf(me.id).find(r => r.gods.length === 1 && r.gods[0] === x.project) : undefined
      rooms.say(me, { id: mid, room: own?.id ?? no("Write in one of your rooms."), text: words, media, re, cites: rawCites })
      return mid ? { got: mid } : undefined
    }
    const p = workspace(x.project)
    if (mid && get("message", mid)) return { got: mid }
    if (media.some(m => !get("media", m))) no("That file is not there.")
    const reply = rooms.resolveReply(re, { project: p.id })
    const cites = rooms.resolveCites(rawCites, { project: p.id })
    wish(p, { id: mid, text: words, by: me.id, media: media.length ? media : undefined, re: reply, cites })
    return mid ? { got: mid } : undefined
  },
  older: (x, me) => ({ older: rooms.older(me, me.owner && x.room === undefined ? { project: workspace(x.project).id } : { room: id(x.room) }, num(x.before, 0, Number.MAX_SAFE_INTEGER), opt(x.to, id), opt(x.since, v => num(v, 0, Number.MAX_SAFE_INTEGER))) }),
  search(x, me) {
    if (tooMany(`search ${me.id}`, me.owner ? 300 : 120)) no("Searching too fast. Wait a moment.")
    const ask = Math.floor(num(x.ask, 0, Number.MAX_SAFE_INTEGER))
    const q = text(x.text, 200)
    const project = opt(x.project, id)
    const room = opt(x.room, id)
    return { found: { ask, hits: search(me, { project, room, text: q }) } }
  },
  quest(x) { act(quest(x.id), one(x.what, WHAT), opt(x.text, v => text(v, 20_000)) ?? "") },
  "quest.model"(x) { setQuestModel(quest(x.id), one(x.tier, ["leader", "party", "judge", "helper"] as const), x.model === null ? null : model(x.model)) },
  project(x) { setProject(x) },
  logo(x) {
    const p = workspace(x.project)
    const pick = one(x.pick, ["auto", "file", "own", "none"])
    const file = opt(x.file, v => match(v, /^[0-9a-f]{64}$/, "That is no logo file."))
    save("project", { ...p, logo: chooseLogo(p.logo, pick, file) })
  },
  server(x) {
    const name = match(x.id, SERVER, "A server needs a short name: small letters, digits and -.")
    const old = get("server", name)
    if (old?.rented && x.ssh !== undefined) no("Ichor looks after a rented server itself.")
    const ssh = x.ssh === undefined ? (old ? old.ssh : name) : x.ssh === null || x.ssh === "" ? null : match(x.ssh, SSH, "That is no SSH name.")
    const on = opt(x.on, flag) ?? old?.on ?? true
    save("server", old ? { ...old, ssh, on } : { id: name, ssh, on })
  },
  "server.gone"(x) {
    const name = id(x.id)
    // Without its document nobody would end the machine, and it would go on costing money.
    if (get("server", name)?.rented) no("This server is rented. Stop renting, and Ichor ends it itself.")
    remove("server", name)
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
    memory.push({ id: newId(), text: note, from: "the owner", at: Date.now() })
    save("project", { ...p, memory: memory.slice(-60) })
  },
  "memory.forget"(x) {
    const p = workspace(x.project)
    const memory = id(x.memory)
    const next = (p.memory ?? []).filter(m => m.id !== memory)
    if (next.length !== (p.memory ?? []).length) save("project", { ...p, memory: next })
  },
  fresh(x, me) {
    const hasProj = x.project !== undefined
    const hasRoom = x.room !== undefined
    if (hasProj === hasRoom) no("Choose a workspace or a room.")
    const after = x.after === "" ? "" : id(x.after)
    const drop = opt(x.drop, v => list(v, 500, id))
    const forget = opt(x.forget, flag)
    if (hasRoom) {
      const room = rooms.mine(me, id(x.room))
      startFresh({ room: room.id, after, drop, forget })
      return
    }
    const p = workspace(x.project)
    startFresh({ project: p.id, after, drop, forget })
  },
  tavern(x, me) {
    const p = workspace(x.project)
    if (p.archived) no("This workspace is archived. Bring it back first.")
    speak(p.id, { from: me.id, kind: "you", text: text(x.text, 2_000) })
  },
  room(x, me) { rooms.setRoom(me, { id: opt(x.id, id), name: opt(x.name, v => line(v, 80)), gods: opt(x.gods, v => list(v, 10, id)), archived: opt(x.archived, flag) }) },
  "room.leave"(x, me) { rooms.remove(rooms.mine(me, id(x.id)).id, me.id) },
  "room.invite"(x, me) {
    const room = rooms.mine(me, id(x.id))
    if (opt(x.revoke, flag)) return rooms.revoke(room.id)
    return { invite: { room: room.id, url: `${origin || local}/join/${rooms.invite(room.id)}` } }
  },
  "room.add"(x, me) { rooms.expect(me, id(x.id), email(x.email)) },
  "room.unadd"(x, me) { rooms.unexpect(me, id(x.id), String(x.email ?? "").trim().toLowerCase()) },
  "room.kick"(x, me) { rooms.kick(me, id(x.id), id(x.user)) },
  "people.add"(x) { invitePerson(workspace(x.project).id, email(x.email)) },
  "people.unadd"(x) { uninvitePerson(workspace(x.project).id, email(x.email)) },
  "people.remove"(x) {
    const p = workspace(x.project), user = id(x.user)
    // Until rooms are gone, a room of this God would still show them its chat.
    for (const r of all("room")) if (r.gods.includes(p.id)) rooms.kick(OWNER, r.id, user)
    removePerson(p.id, user)
  },
  typing(x, me) { rooms.typing(me, id(x.room)) },
  feast(x, me) {
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), Date.now())
    const old = get("user", me.id)
    const feast = Math.max(old?.feast ?? 0, at)
    if (old && old.feast === feast) return
    save("user", old ? { ...old, feast } : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: Date.now(), feast })
  },
  look(x, me) {
    if ((x.project !== undefined) === (x.room !== undefined)) no("Name one workspace or room.")
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), Date.now())
    let key: string
    if (x.room !== undefined) {
      const room = rooms.mine(me, id(x.room))
      if (room.archived) return
      key = lookKey({ room: room.id })
    } else {
      const p = workspace(x.project)
      if (!me.owner && !seen(me).gods.has(p.id)) no("There is no such workspace.")
      if (p.archived) return
      key = lookKey({ project: p.id })
    }
    const old = get("user", me.id)
    const prev = old?.looked?.[key] ?? 0
    const next = Math.max(prev, at)
    if (next <= prev) return
    const looked: Record<string, number> = {}
    for (const [k, v] of Object.entries(old?.looked ?? {})) {
      if (typeof v !== "number") continue
      if (k.startsWith("w:") && get("project", k.slice(2))) looked[k] = v
      else if (k.startsWith("r:") && get("room", k.slice(2))) looked[k] = v
    }
    looked[key] = next
    save("user", old ? { ...old, looked } : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: Date.now(), looked })
  },
  "push.look"(x, me, ws) { push.look(me, text(x.endpoint, 2_000), flag(x.visible), ws) },
  care: async x => { await careNow(workspace(x.project), one(x.kind, ["tidy", "improve"])) },
  "routine.undo": async x => { await undo(id(x.id)) },
  suggestion(x) { answerSuggestion(id(x.id), one(x.what, ["do", "no"])) },
  habit(x, me) {
    const h = setHabit(x, me.id)
    // The God trusts a routine as much as whoever wrote it, so words of a member never go out as the owner's.
    if (!me.owner && h.by !== me.id) save("habit", { ...h, by: me.id })
  },
  "habit.gone"(x) { removeHabit(id(x.id)) },
  rent: setRent,
  "rent.stop": async () => { await stopAll() },
  "rent.go": () => { go() },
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
  const tasks = all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  const proj = get("project", q.project)
  const peers = all("quest").filter(o => o.project === q.project)
  const title = (n: number) => peers.find(o => o.n === n)?.title
  return {
    ...q,
    tasks,
    say: say(q, tasks, { ask: proj?.push === "ask", live: !!proj?.live, archived: !!proj?.archived, title }),
  }
}

/** Whether a document belongs to a workspace. */
function about(c: Extract<Change, { doc: unknown }>, project: string) {
  if (c.kind === "project") return c.doc.id === project
  if (c.kind === "task") return get("quest", c.doc.quest)?.project === project
  if (c.kind === "room") return c.doc.gods.includes(project)
  return (c.doc as { project?: string }).project === project
}
/** What the CLI and agents look at: the workspaces, their quests and the servers. */
const stateOf = (p?: Project) => {
  const projects = p ? [p] : all("project")
  const projById = new Map(projects.map(x => [x.id, x]))
  const rawQuests = all("quest").filter(q => !p || q.project === p.id)
  const tasksByQuest = new Map<string, Task[]>()
  for (const t of all("task")) {
    const list = tasksByQuest.get(t.quest)
    if (list) list.push(t)
    else tasksByQuest.set(t.quest, [t])
  }
  const titlesByProj = new Map<string, Map<number, string>>()
  for (const q of rawQuests) {
    let m = titlesByProj.get(q.project)
    if (!m) { m = new Map(); titlesByProj.set(q.project, m) }
    m.set(q.n, q.title)
  }
  const quests = rawQuests.map(q => {
    const proj = projById.get(q.project) ?? get("project", q.project)
    const titles = titlesByProj.get(q.project)
    return {
      ...q,
      say: say(q, tasksByQuest.get(q.id) ?? [], {
        ask: proj?.push === "ask",
        live: !!proj?.live,
        archived: !!proj?.archived,
        title: n => titles?.get(n),
      }),
    }
  })
  return {
    version,
    projects,
    quests,
    servers: all("server").map(s => ({ ...s, working: running(s.id).length })),
  }
}
/** What of a workspace is there now, as the events name it. */
const present = (p: Project) => Object.entries(rooms.docsFor(OWNER)).flatMap(([kind, docs]) =>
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
      const words = x.text === undefined ? "" : text(x.text, 20_000).trim()
      const re = rooms.resolveReply(opt(x.re, replyTarget), { project: to.id })
      const cites = rooms.resolveCites(opt(x.cites, citeTargets), { project: to.id })
      if (!words && !cites?.length) no("Say something.")
      return Response.json(wish(to, { id: mid, text: words, re, cites }))
    }
    if (what === "quest") {
      const q = find(ref, p)
      if (!q) return missing()
      const x = await body(r)
      // Only the owner's key gets here: work that somebody put on the main branch by hand ends its quest.
      if (x.what === "landed") { await byHand(q, text(x.commit, 64), opt(x.text, v => text(v, 600))); return Response.json(withTasks(get("quest", q.id)!)) }
      act(q, one(x.what, WHAT), opt(x.text, v => text(v, 20_000)) ?? "")
      return Response.json(withTasks(get("quest", q.id)!))
    }
  }
  return missing()
}

// --- HTTP ---

type Socket = { me: Me; since?: string | null; mark?: () => string; off?: () => void }

async function handle(r: Request, s: Listener<Socket>): Promise<Response | undefined> {
  const url = new URL(r.url), path = url.pathname, reads = r.method === "GET" || r.method === "HEAD"
  const [, first = "", rest = "", more, extra] = path.split("/")
  if (path === "/health") return ready && !stopping ? Response.json({ version, store: { kind: state.kind, ok: state.ok } }) : new Response("Ichor is not ready.", { status: 503 })
  const file = reads ? files.get(path) : undefined
  if (file) return new Response(file.body, { headers: { "content-type": file.body.type, "cache-control": file.cache } })
  const pdf = reads ? servePdfjs(path) : undefined
  if (pdf) return pdf
  if (path === "/share" && r.method === "POST") return new Response(null, { status: 303, headers: { location: "/" } })
  if (!ready) return new Response("Ichor is starting.", { status: 503 })
  const ip = caller(r, s.requestIP(r)?.address ?? "")
  // Rented machines, with tokens of their own and no session.
  if (first === "relay") {
    if (stopping) return new Response("Ichor is restarting.", { status: 503, headers: { "retry-after": "2" } })
    return relay(r, url, ip, () => s.timeout(r, 0))
  }
  if (first === "api") return api(r, url, s)

  const hurried = (what: string) => tooMany(`${what} ${ip}`, 20)
  const slow = () => new Response("Too many tries. Wait a minute.", { status: 429, headers: { "retry-after": "60" } })
  const toPage = (cookie?: string) => new Response(null, { status: 303, headers: { location: "/", ...(cookie && { "set-cookie": cookie }) } })

  if (path === "/live") {
    const me = session(r)
    if (!me) return new Response("Sign in first.", { status: 401 })
    if (!me.owner && !rooms.roomsOf(me.id).length && !godsOf(me).length) return new Response("You are in no room of this Ichor.", { status: 403 })
    if (r.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("This is for the page.", { status: 400 })
    if (!ours(r)) return new Response("Wrong origin.", { status: 403 })
    return s.upgrade(r, { data: { me, since: url.searchParams.get("since")?.slice(0, 80) } }) ? undefined : new Response("This is for the page.", { status: 400 })
  }
  if (path === "/auth/logout" && r.method === "POST") {
    if (!ours(r)) return new Response("Wrong origin.", { status: 403 })
    const out = logout(r)
    if (out.me) {
      push.forgetSession(out.me.session)
      for (const socket of rooms.sockets()) if (socket.me.id === out.me.id) socket.close()
    }
    return toPage(out.cookie)
  }
  if (path === "/auth/login" && reads) return hurried("login") ? slow() : login()
  if (path === "/auth/callback" && reads) {
    if (hurried("callback")) return slow()
    s.timeout(r, 30)
    return callback(r, rooms)
  }
  if (first === "open" && rest && more === undefined && reads) {
    if (hurried("open")) return slow()
    const cookie = openKey(rest)
    return cookie ? toPage(cookie) : new Response("This link is not valid.", { status: 403 })
  }
  if (first === "join" && rest && more === undefined && reads) {
    if (hurried("join")) return slow()
    if (!rooms.invited(rest)) return sorry(404, "This invitation is not valid any more. Ask the owner for a new one.")
    const me = session(r)
    if (!me) return login(rest)
    if (!me.owner) rooms.join(me.id, rest)
    return toPage()
  }
  if (first === "push" && rest && more === undefined) return push.route(r, rest, ours(r), stopping)
  if (first === "add" && rest && more === undefined) { s.timeout(r, 90); return add.route(r, rest, ours(r), stopping, setProject) }
  if (first === "github" && rest && more === undefined) { s.timeout(r, 60); return githubApp.route(r, url, rest, ours(r), stopping, ip) }
  if (first === "quota" && more === undefined) return quota.route(r, rest, ours(r), stopping)
  if (path === "/media" && r.method === "POST") {
    if (!ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (tooMany(`media ${me.id}`, me.owner ? 120 : 10)) return wrong(429, "That was too much at once. Wait a moment.")
    const q = url.searchParams, room = q.get("room") ?? undefined, project = q.get("project") ?? undefined
    if (room !== undefined) rooms.mine(me, room)
    else if (!me.owner) return wrong(403, "Send files in one of your rooms.")
    if (project !== undefined && (!me.owner || !get("project", project))) return wrong(403, "There is no such workspace.")
    // A large file over a phone connection takes a while.
    s.timeout(r, 255)
    const file = await upload(r, { name: q.get("name") ?? "file", by: me.id, room, project })
    if (!speech() || !file.type.startsWith("audio/")) return Response.json(file)
    // The recording is kept, whether or not the speech service can read it.
    const heard = await transcribe(file.id).catch((e: unknown) => { console.error("Voice:", e instanceof Error ? e.message : e); return undefined })
    return Response.json({ ...file, text: heard })
  }
  if (first === "media" && rest && more === undefined && reads) {
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    const m = rooms.mayRead(me, rest)
    if (m && !me.owner && !m.room && !m.type.startsWith("image/")) {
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
    const m = rooms.mayRead(me, rest)
    if (!m) return missing()
    s.timeout(r, 30)
    const seenFile = await viewMedia(m)
    return Response.json(me.owner || m.room ? seenFile : inside(me, seenFile), { headers: { "cache-control": "no-store" } })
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
    const f = rooms.maySeeLogo(me, rest, more)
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
  return new Response("Nothing here.", { status: 404 })
}

const server = Bun.serve<Socket>({
  hostname: process.env.ICHOR_HOST ?? "127.0.0.1",
  port: Number(process.env.ICHOR_PORT ?? 4100),
  development: dev ? { hmr: true, console: true } : false,
  // The largest is a push of a rented machine. Uploads and orders have their own, smaller limits.
  maxRequestBodySize: Math.max(MOST + 1024 * 1024, RELAY_MOST),
  // In development Bun serves the page itself, with hot reload.
  routes: dev ? { "/": html } : {},
  async fetch(r, s) {
    try {
      const answer = await handle(r, s)
      return answer && guard(answer)
    } catch (e) {
      if (e instanceof TooBig || e instanceof LogoTooBig) return guard(wrong(413, e.message))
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
      const { me } = ws.data
      // Very small ones only grow when they are packed.
      const send = (t: string) => { ws.send(t, t.length > 300) }
      const joined = rooms.connect(me, send, () => ws.close(4001, "Sign in again."), ws.data.since)
      ws.data.off = joined.off
      ws.data.mark = joined.mark
      const user = get("user", me.id) ?? { id: me.id, name: "", email: "", at: 0 }
      const store = { kind: state.kind, ok: state.ok, why: me.owner ? state.why : undefined }
      const home = me.owner ? homeFolder.status() : undefined
      ws.send(JSON.stringify({ hello: version, me: { ...user, role: roleOf(me) }, ...joined.start, mark: joined.mark(), store, ...(home && { home }), speech: speech() }), true)
      joined.greet()
      const deaf = hearGods(me, send)
      const blind = hearQuota(me, send)
      ws.data.off = () => { deaf(); blind(); joined.off() }
    },
    async message(ws, data) {
      // Signed out or expired meanwhile: nothing more is taken.
      const me = live(ws.data.me.session)
      if (!me) return ws.close(4001, "Sign in again.")
      // Asks whether the connection still lives, which a phone that slept does not know.
      if (data === "?") return void ws.send(JSON.stringify({ mark: ws.data.mark?.() }))
      let sayId: string | undefined
      try {
        const x = JSON.parse(String(data))
        const { order, ...rest } = x ?? {}
        if (order === "say" && typeof rest.id === "string" && rest.id.length <= 80) sayId = rest.id
        if (stopping) again("Ichor is restarting. Send it again in a moment.")
        if (typeof order !== "string" || !Object.hasOwn(orders, order)) no("Ichor does not know that.")
        if (!me.owner) allow(me, order as OrderName, rest)
        // Typing and search have their own brakes.
        if (order !== "typing" && order !== "search" && tooMany(`order ${me.id}`, me.owner ? 600 : 60)) again("That was too much at once. Wait a moment.")
        const answer = await orders[order as OrderName](rest, me, ws)
        if (answer) ws.send(JSON.stringify(answer))
      } catch (e) {
        const retry = e instanceof Retry
        const plain = retry || (e instanceof Error && e.constructor === Error)
        if (!plain) console.error(e)
        ws.send(JSON.stringify({ wrong: plain ? e.message : "That did not work.", ...(sayId && { id: sayId, ...(retry && { again: true }) }) }))
      }
    },
    close(ws) { ws.data.off?.(); push.unlook(ws) },
  },
})
const local = `http://127.0.0.1:${server.port}`

// A session that has run out also ends the socket that it opened.
setInterval(() => { for (const socket of rooms.sockets()) if (!live(socket.me.session)) socket.close() }, 60_000)

// The page shows whether TerraScale and the God's folder are in sync.
let told = JSON.stringify(state)
let toldHome = JSON.stringify(homeFolder.status())
function broadcastHome() {
  const status = homeFolder.status()
  const nowHome = JSON.stringify(status)
  if (nowHome !== toldHome) {
    toldHome = nowHome
    const msg = JSON.stringify({ home: status })
    for (const socket of rooms.sockets()) if (socket.me.owner) socket.send(msg)
  }
}
homeFolder.listenHome(broadcastHome)
setInterval(() => {
  const now = JSON.stringify(state)
  if (now !== told) {
    told = now
    for (const socket of rooms.sockets()) socket.send(JSON.stringify({ store: { kind: state.kind, ok: state.ok, why: socket.me.owner ? state.why : undefined } }))
  }
  broadcastHome()
}, 3_000)

async function stop() {
  if (stopping) return
  stopping = true
  push.stop()
  setTimeout(() => process.exit(0), 4_500)
  await settled(4_000)
  server.stop(true)
  process.exit(0)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)

await openStore()
checkOwner()
movePeople()
await push.start()
const curSettings = get("settings", "main")
if (!curSettings) save("settings", { id: "main", rent: { ...defaults }, ...(!process.env.ICHOR_EMPTY && { home: DEFAULT_HOME }) })
else if (!process.env.ICHOR_EMPTY && curSettings.home === undefined) save("settings", { ...curSettings, home: DEFAULT_HOME })
if (!all("server").length) {
  // Such as "gamma=user@10.0.0.1,delta=user@10.0.0.2". A name without "=" is this machine.
  for (const part of (process.env.ICHOR_SERVERS ?? (process.env.ICHOR_EMPTY ? "" : "gamma,delta=delta")).split(",")) {
    const [name = "", ssh = ""] = part.trim().split("=")
    if (SERVER.test(name) && (!ssh || SSH.test(ssh))) save("server", { id: name, ssh: ssh || null, on: true })
    else if (part.trim()) console.error(`ICHOR_SERVERS: "${part}" is no server.`)
  }
}
ready = true
console.log(`Ichor ${version.slice(0, 9)} listens on ${origin || server.url}`)
listenToGods()
// Tests hear a made-up T3 Code, without an engine that would work with it.
if (process.env.ICHOR_EMPTY && process.env.ICHOR_HEAR) void hearing()
if (!process.env.ICHOR_EMPTY) {
  // Without one of these Ichor stands still, so its end is the end of the process, and the service starts it again.
  for (const loop of [watchServers, hearing, quotas, engine, behind, care, elastic, habits, logos, watchCatalog]) void loop().catch((e: unknown) => { console.error(e); process.exit(1) })
}
