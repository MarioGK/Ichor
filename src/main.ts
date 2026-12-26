/** The server: the page, signing in, the live socket with what the page may ask for, files, and the API for agents and the CLI. */
import type { Server as Listener } from "bun"
import * as access from "./access.ts"
import { allow } from "./allow.ts"
import * as add from "./add.ts"
import { agentsLoop, agentsRoute, startAgents, stopAgents } from "./agents.ts"
import { bearer, callback, caller, checkOwner, https, live, login, logout, openKey, origin, session, sorry, tooMany, type Me } from "./auth.ts"
import { bundleWeb } from "./bundle.ts"
import { care, careNow, undo } from "./care.ts"
import { behind } from "./behind.ts"
import { refreshModels, setStar, watchCatalog } from "./catalog.ts"
import { changesRoute } from "./changes.ts"
import { defaults, elastic, forgetMachine, go, stopAll } from "./elastic.ts"
import { handleFilm } from "./film.ts"
import { dropRentKey, setRent, setRentKey, setRentOf } from "./rent-orders.ts"
import { godModelChanged, startFresh, wish } from "./god.ts"
import { goodAddress } from "./going.ts"
import * as githubApp from "./github-app.ts"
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
import * as shared from "./shared.ts"
import { search } from "./search.ts"
import { hide, looksSecret } from "./secret.ts"
import { hearing } from "./hear.ts"
import { hearGods, listenToGods } from "./saying.ts"
import { running, watchServers } from "./servers.ts"
import { makeRight, speech, transcribe, transcribePiece, vocabulary, VOICE_PIECE_MAX, VoiceBadError, VoiceRetryError, VoiceTooBigError } from "./speech.ts"
import { say } from "./status.ts"
import { all, get, listen, openStore, remove, save, settled, state, newId } from "./store.ts"
import { answer as answerSuggestion } from "./suggest.ts"
import type { Change, Project, Quest, Server, Settings, Task, Tier } from "./types.ts"
import { view as viewMedia } from "./view.ts"
import { fold, type Part, type Word } from "./words.ts"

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
files.set("/sw.js", { body: Bun.file(new URL("./web/sw.js", import.meta.url)), cache: "no-cache" })
for (const [p, f] of heifFiles) files.set(p, f)
files.set("/voice-worklet.js", { body: Bun.file(new URL("./web/voice/worklet.js", import.meta.url)), cache: "no-cache" })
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
  // Only the named ones change, so that two people who each change another one keep both.
  if (x.allowed !== undefined) change.allowed = { ...old?.allowed, ...tiers(x.allowed, v => list(v, 20, model)) }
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

function cleanWordEntry(v: unknown): Word {
  if (!v || typeof v !== "object" || Array.isArray(v)) no("Each word needs a word and a heard list.")
  const o = v as Record<string, unknown>
  const word = line(o.word, 80)
  if (looksSecret(word)) no("Do not put secrets in the word list.")
  const heardRaw = o.heard === undefined ? [] : list(o.heard, 20, h => line(h, 80))
  const key = fold(word)
  const seen = new Set<string>()
  const heard: string[] = []
  for (const h of heardRaw) {
    if (looksSecret(h)) no("Do not put secrets in the word list.")
    const hk = fold(h)
    if (!hk || hk === key || seen.has(hk)) continue
    seen.add(hk)
    heard.push(h)
  }
  return { word, heard }
}

function mergeWords(entries: Word[]): Word[] {
  const byKey = new Map<string, Word>()
  const out: Word[] = []
  for (const e of entries) {
    const k = fold(e.word)
    if (!k) continue
    const prev = byKey.get(k)
    if (prev) {
      const seen = new Set(prev.heard.map(fold))
      for (const h of e.heard) {
        const hk = fold(h)
        if (hk && hk !== k && !seen.has(hk) && prev.heard.length < 20) { seen.add(hk); prev.heard.push(h) }
      }
      continue
    }
    if (out.length >= 200) break
    const copy: Word = { word: e.word, heard: [...e.heard] }
    byKey.set(k, copy)
    out.push(copy)
  }
  return out
}

function setWords(x: Record<string, unknown>) {
  const words = mergeWords(list(x.words, 200, cleanWordEntry))
  const cur = get("settings", "main") ?? { id: "main" as const, rent: { ...defaults } }
  save("settings", { ...cur, id: "main", words })
}

function addWord(x: Record<string, unknown>) {
  const word = line(x.word, 80)
  const heard = x.heard === undefined ? [] : typeof x.heard === "string" ? [line(x.heard, 80)] : list(x.heard, 20, h => line(h, 80))
  const entry = cleanWordEntry({ word, heard })
  const cur = get("settings", "main") ?? { id: "main" as const, rent: { ...defaults } }
  const words = mergeWords([...(cur.words ?? []), entry])
  save("settings", { ...cur, id: "main", words })
}

function setWord(x: Record<string, unknown>) {
  const word = line(x.word, 80)
  const heard = x.heard === undefined ? [] : typeof x.heard === "string" ? [line(x.heard, 80)] : list(x.heard, 20, h => line(h, 80))
  const entry = cleanWordEntry({ word, heard })
  const was = opt(x.was, v => line(v, 80))
  const replace = opt(x.replace, flag) ?? false
  const cur = get("settings", "main") ?? { id: "main" as const, rent: { ...defaults } }
  const existing = [...(cur.words ?? [])]
  if (was !== undefined || replace) {
    const oldKey = fold(was ?? word)
    const newKey = fold(entry.word)
    const idx = existing.findIndex(e => fold(e.word) === oldKey)
    const filtered = existing.filter((e, i) => i === idx || fold(e.word) !== newKey)
    const pos = filtered.findIndex(e => fold(e.word) === oldKey)
    if (pos >= 0) filtered[pos] = entry
    else filtered.push(entry)
    save("settings", { ...cur, id: "main", words: mergeWords(filtered) })
    return
  }
  save("settings", { ...cur, id: "main", words: mergeWords([...existing, entry]) })
}

function removeWord(x: Record<string, unknown>) {
  const key = fold(line(x.word, 80))
  const cur = get("settings", "main")
  if (!cur?.words?.length) return
  const next = cur.words.filter(e => fold(e.word) !== key)
  if (next.length !== cur.words.length) save("settings", { ...cur, id: "main", words: next })
}

// Late background transcriptions for audio uploaded with voice=later, when transcription finishes before `say` arrives.
const lateVoice = new Map<string, { text: string; at: number }>()
const LATE_VOICE_TTL = 10 * 60_000

function combineLateText(existing: string, added: string): string {
  const a = existing.trim(), b = added.trim()
  if (!b) return existing
  if (!a) return b.slice(0, 20_000)
  if (fold(a).includes(fold(b))) return existing
  return `${a}\n\n${b}`.slice(0, 20_000)
}

function pruneLateVoice() {
  if (lateVoice.size <= 50) return
  const now = Date.now()
  for (const [k, v] of lateVoice) if (now - v.at > LATE_VOICE_TTL) lateVoice.delete(k)
}

function scheduleLateVoice(mediaId: string, opts: { me: Me; project?: string }) {
  const delays = [0, 2_000, 6_000, 15_000]
  void (async () => {
    for (let i = 0; i < delays.length; i++) {
      if (stopping) return
      if (delays[i]! > 0) await Bun.sleep(delays[i]!)
      if (stopping) return
      try {
        const raw = await transcribe(mediaId, opts)
        const trimmed = raw.trim()
        if (!trimmed) return
        const tidied = await makeRight([{ text: trimmed }], opts).then(r => r.text, () => trimmed)
        const text = hide(tidied || trimmed).trim().slice(0, 20_000)
        if (!text) return
        const msg = all("message").find(m => m.media?.includes(mediaId))
        if (msg) {
          const next = combineLateText(msg.text, text)
          if (next !== msg.text) save("message", { ...msg, text: next })
        } else {
          pruneLateVoice()
          lateVoice.set(mediaId, { text, at: Date.now() })
        }
        return
      } catch (e) {
        if (i === delays.length - 1) console.error("Voice later:", e instanceof Error ? e.message : e)
      }
    }
  })()
}

/** What the page can ask for. Each name is one message over the socket. What an order returns goes back to that socket. */
const orders: Record<OrderName, (x: Record<string, unknown>, me: Me, ws?: unknown) => unknown> = {
  say(x, me) {
    const mid = opt(x.id, msgId)
    let words = text(x.text, 20_000).trim()
    const media = opt(x.media, v => list(v, 10, id)) ?? []
    for (const m of media) {
      const ready = lateVoice.get(m)
      if (ready) {
        lateVoice.delete(m)
        words = combineLateText(words, ready.text)
      }
    }
    const re = opt(x.re, replyTarget)
    if (!words && !media.length) {
      if (mid) no("Say something.")
      return
    }
    // Every word to a God starts agents, so a guest has a limit.
    if (!me.owner && tooMany(`say ${me.id}`, 20)) again("That was too much at once. Wait a moment.")
    // The same words for a God that is not theirs and for one that is not there.
    shared.say(me, { id: mid, project: id(x.project), text: words, media, re })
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
  quest(x) { act(quest(x.id), one(x.what, WHAT), opt(x.text, v => text(v, 20_000)) ?? "") },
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
    if (old?.rented) return forgetMachine(name)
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
  "rent.of": setRentOf,
  "rent.key": x => setRentKey(x),
  "rent.key.gone": x => dropRentKey(x),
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
  words: setWords,
  "word.add": addWord,
  word: setWord,
  "word.gone": removeWord,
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

async function body(r: Request, max = 100_000): Promise<Record<string, unknown>> {
  if (Number(r.headers.get("content-length") ?? 0) > max) no("That is too much.")
  const raw = await r.text()
  if (raw.length > max) no("That is too much.")
  let x: unknown
  try { x = JSON.parse(raw) } catch { no("Send JSON.") }
  return x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : no("Send a JSON object.")
}

async function readBytes(r: Request, max: number): Promise<Uint8Array> {
  if (Number(r.headers.get("content-length") ?? 0) > max) throw new VoiceTooBigError("A speech piece may be at most 700 KB.")
  if (!r.body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > max) throw new VoiceTooBigError("A speech piece may be at most 700 KB.")
    chunks.push(chunk)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.byteLength }
  return out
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
  if (file) {
    const retry = url.searchParams.get("retry")
    const lazyJs = retry && /^\d{1,6}$/.test(retry) ? lazyChunks.get(path) : undefined
    if (lazyJs !== undefined) {
      // Propagate ?retry=N to lazy sub-chunks only (never the entry chunk) so browsers bypass stuck or poisoned module-map entries.
      const patched = lazyJs.replace(/((?:from|import)\s*["'])(\/chunk-[\w-]+\.js)(["'])/g, (m, pre, target, post) =>
        lazyChunks.has(target) ? `${pre}${target}?retry=${retry}${post}` : m)
      return new Response(patched, { headers: { "content-type": file.type ?? "text/javascript;charset=utf-8", "cache-control": "no-store" } })
    }
    return new Response(file.body, { headers: { "content-type": file.type ?? file.body.type, "cache-control": file.cache } })
  }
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
    if (!me.owner && !access.godsOf(me).length) return new Response("You belong to no God of this Ichor.", { status: 403 })
    if (r.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("This is for the page.", { status: 400 })
    if (!ours(r)) return new Response("Wrong origin.", { status: 403 })
    return s.upgrade(r, { data: { me, since: url.searchParams.get("since")?.slice(0, 80) } }) ? undefined : new Response("This is for the page.", { status: 400 })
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
  if (first === "quota" && more === undefined) return quota.route(r, rest, ours(r), stopping)
  if (path === "/voice/words" && reads) {
    const sfs = r.headers.get("sec-fetch-site")
    if ((r.headers.has("origin") && !ours(r)) || (sfs && sfs !== "same-origin" && sfs !== "none")) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (tooMany(`voice-words ${me.id}`, me.owner ? 120 : 60)) return wrong(429, "That was too much at once. Wait a moment.")
    const q = url.searchParams, project = q.get("project") ?? undefined
    if (project !== undefined ? !access.belongs(me, project) : !me.owner) return wrong(403, access.NOT_HERE)
    return Response.json({ words: vocabulary(me, { project }) })
  }
  if (path === "/voice" && r.method === "POST") {
    if (!ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (stopping) return Response.json({ wrong: "Ichor is restarting.", retry: 2 }, { status: 503, headers: { "retry-after": "2" } })
    if (tooMany(`voice ${me.id}`, me.owner ? 120 : 40)) return Response.json({ wrong: "That was too much at once. Wait a moment.", retry: 5 }, { status: 429, headers: { "retry-after": "5" } })
    const q = url.searchParams, project = q.get("project") ?? undefined
    if (project !== undefined ? !access.belongs(me, project) : !me.owner) return wrong(403, access.NOT_HERE)
    const take = q.get("take") ?? ""
    if (!/^[0-9a-f]{24}$/.test(take)) return wrong(400, "Bad take id.")
    const nRaw = q.get("n") ?? ""
    if (!/^\d{1,3}$/.test(nRaw)) return wrong(400, "Bad piece number.")
    const n = Number(nRaw)
    const earlyRaw = q.get("early") ?? "0"
    if (earlyRaw !== "0" && earlyRaw !== "1") return wrong(400, "Bad early flag.")
    const langRaw = q.get("lang") ?? ""
    if (langRaw && !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(langRaw)) return wrong(400, "Bad language hint.")
    const ct = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase()
    if (ct && !["audio/wav", "audio/wave", "audio/x-wav", "application/octet-stream"].includes(ct)) return wrong(400, "Send audio/wav.")
    s.timeout(r, 15)
    const bytes = await readBytes(r, VOICE_PIECE_MAX)
    return Response.json(await transcribePiece(bytes, { me, take, n, early: earlyRaw === "1", lang: langRaw || undefined, project, signal: r.signal }))
  }
  if (path === "/voice/right" && r.method === "POST") {
    if (!ours(r)) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (stopping) return wrong(503, "Ichor is restarting.")
    if (tooMany(`voice-right ${me.id}`, me.owner ? 60 : 20)) return wrong(429, "That was too much at once. Wait a moment.")
    const x = await body(r, 150_000)
    const project = opt(x.project, id)
    if (project !== undefined ? !access.belongs(me, project) : !me.owner) return wrong(403, access.NOT_HERE)
    if (!Array.isArray(x.parts) || x.parts.length > 1_000) return wrong(400, "Send at most 1000 parts.")
    let chars = 0
    const parts: Part[] = []
    for (const item of x.parts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return wrong(400, "Each part must be an object.")
      const p = item as Record<string, unknown>
      if (typeof p.text !== "string") return wrong(400, "Each part needs text.")
      if (p.lang !== undefined && (typeof p.lang !== "string" || p.lang.length > 24)) return wrong(400, "Bad part language.")
      chars += p.text.length
      if (chars > 20_000) return wrong(400, "Dictated text may be at most 20,000 characters.")
      parts.push(p.lang !== undefined ? { text: p.text, lang: p.lang } : { text: p.text })
    }
    s.timeout(r, 15)
    return Response.json(await makeRight(parts, { me, project, signal: r.signal }))
  }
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
    const voiceMode = q.get("voice")
    if (!speech() || !file.type.startsWith("audio/") || voiceMode === "done") return Response.json(file)
    if (voiceMode === "later") {
      scheduleLateVoice(file.id, { me, project })
      return Response.json(file)
    }
    // The recording is kept, whether or not the speech service can read it.
    const heard = await transcribe(file.id, { me, project }).catch((e: unknown) => { console.error("Voice:", e instanceof Error ? e.message : e); return undefined })
    return Response.json({ ...file, text: heard })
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
      if (e instanceof TooBig || e instanceof LogoTooBig || e instanceof VoiceTooBigError) return guard(wrong(413, e.message))
      if (e instanceof VoiceRetryError) return guard(Response.json({ wrong: e.message, retry: e.retry }, { status: e.status, headers: { "retry-after": String(e.retry) } }))
      if (e instanceof VoiceBadError) return guard(wrong(400, e.message))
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
      const joined = shared.connect(me, send, () => ws.close(4001, "Sign in again."), ws.data.since)
      ws.data.off = joined.off
      ws.data.mark = joined.mark
      const user = get("user", me.id) ?? { id: me.id, name: "", email: "", at: 0 }
      const store = { kind: state.kind, ok: state.ok, why: me.owner ? state.why : undefined }
      const home = me.owner ? homeFolder.status() : undefined
      ws.send(JSON.stringify({ hello: version, me: { ...user, role: roleOf(me) }, ...joined.start, mark: joined.mark(), store, ...(home && { home }), speech: speech() }), true)
      joined.greet()
      const deaf = hearGods(me, send)
      const blind = hearQuota(me, send)
      const own = hearOwn(me, send)
      ws.data.off = () => { deaf(); blind(); own(); joined.off() }
    },
    async message(ws, data) {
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
        if (!me.owner) allow(me, order as OrderName, rest)
        // Typing and search have their own brakes.
        if (order !== "typing" && order !== "search" && tooMany(`order ${me.id}`, me.owner ? 600 : 60)) again("That was too much at once. Wait a moment.")
        const answer = await orders[order as OrderName](rest, me, ws)
        if (answer) ws.send(JSON.stringify(answer))
        if (ack) ws.send(JSON.stringify({ ack }))
      } catch (e) {
        const retry = e instanceof Retry
        const plain = retry || (e instanceof Error && e.constructor === Error)
        if (!plain) console.error(e)
        ws.send(JSON.stringify({ ...(ack && { ack, again: retry }), wrong: plain ? e.message : "That did not work.", ...(sayId && { id: sayId, ...(retry && { again: true }) }) }))
      }
    },
    close(ws) { ws.data.off?.(); push.unlook(ws) },
  },
})
const local = `http://127.0.0.1:${server.port}`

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
checkOwner()
moveRooms()
await push.start()
startAgents()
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
  for (const loop of [watchServers, hearing, quotas, engine, behind, care, elastic, habits, logos, watchCatalog, agentsLoop]) void loop().catch((e: unknown) => { console.error(e); process.exit(1) })
}
