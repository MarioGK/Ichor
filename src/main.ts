/** The server: the page, signing in, the live socket with what the page may ask for, files, and the API for agents and the CLI. */
import { allOrders } from "./orders.ts"
import { readFileSync } from "node:fs"
import type { Server as Listener, ServerWebSocket } from "bun"
import * as access from "./access.ts"
import { about as aboutIchor, noteVersion } from "./about.ts"
import { allow } from "./allow.ts"
import * as add from "./add.ts"
import { answerQuestion } from "./ask.ts"
import { runWithOwnerApi, runWithOwnerSocket, type OwnerActionKind, type OwnerTarget } from "./owner-action.ts"
import { forOwnerApi } from "./owner-view.ts"
import { isPage, wayBack } from "./address.ts"
import * as agents from "./agents.ts"
import { agentsLoop, agentsRoute, startAgents, stopAgents } from "./agents.ts"
import { bearer, callback, caller, checkOwner, https, live, login, logout, openKey, origin, session, sorry, tooMany, type Me } from "./auth.ts"
import { serviceWorkerSource } from "./recovery-style.ts"
import { bundleWeb } from "./bundle.ts"
import { care } from "./care.ts"
import { behind } from "./behind.ts"
import { refreshModels, watchCatalog } from "./catalog.ts"
import { changesRoute } from "./changes.ts"
import { defaults, elastic } from "./elastic.ts"
import { handleFilm } from "./film.ts"
import { wish } from "./god.ts"
import * as githubApp from "./github-app.ts"
import { hearMain } from "./moved.ts"
import { habits } from "./habits.ts"
import { heifFiles } from "./heif.ts"
import { history } from "./history.ts"
import { homeKeeper } from "./gods-home.ts"
import * as homeFolder from "./home.ts"
import { logos, LogoTooBig, serveLogo, uploadOwn } from "./logo.ts"
import { moveRooms } from "./move.ts"
import { moveProofs } from "./move-proofs.ts"
import { MOST, parseAudioQuery, read, serve, TooBig, upload } from "./media.ts"
import { modelsFor } from "./model-view.ts"
import { parts } from "./parts.ts"
import { servePdfjs } from "./pdfjs.ts"
import * as push from "./push.ts"
import * as quota from "./quota.ts"
import { hearOwn } from "./own.ts"
import { hearQuota, quotas } from "./quota-live.ts"
import { act, byHand, engine } from "./quests.ts"
import { MOST as RELAY_MOST, relay } from "./relay.ts"
import { readReport } from "./report-read.ts"
import { inside, isMember, roleOf, seen } from "./member.ts"
import type { OrderName } from "./rights.ts"
import { ensureDefaults, schedules } from "./schedules.ts"
import * as shared from "./shared.ts"
import { hearing } from "./hear.ts"
import { hearGods, listenToGods } from "./saying.ts"
import { running, watchServers } from "./servers.ts"
import { shopList } from "./shop.ts"
import * as skills from "./skills.ts"
import { speech } from "./speech.ts"
import { eta, say, usual, type Usual } from "./status.ts"
import * as voice from "./voice.ts"
import { all, get, listen, openStore, save, settled, state } from "./store.ts"
import type { Change, Project, Quest, Task } from "./types.ts"
import { view as viewMedia } from "./view.ts"
import { Retry, no, again, text, id, msgId, one, opt, SERVER, SSH, replyTarget, citeTargets, WHAT } from "./asked.ts"
import { setProject } from "./orders/project.ts"

const version = process.env.ICHOR_VERSION ?? "dev"
/** The version that is live. It is newer than what was started when only tests or texts changed: then `deploy/follow.ts` does not start Ichor again. */
const liveNow = () => {
  if (!process.env.ICHOR_RELEASES) return version
  try { const [from, to] = readFileSync(`${process.env.ICHOR_RELEASES}/same`, "utf8").trim().split(" "); return from === version && to ? to : version } catch { return version }
}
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
files.set("/realm-v1.webp", { body: Bun.file(new URL("./web/atlas/realm.webp", import.meta.url)), cache: "public, max-age=31536000, immutable" })
files.set("/voice-worklet.js", { body: Bun.file(new URL("./web/voice/worklet.js", import.meta.url)), cache: "no-cache" })
files.set("/sw.js", { body: new Blob([serviceWorkerSource()], { type: "text/javascript;charset=utf-8" }), cache: "no-cache" })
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

/** What the page can ask for. Each name is one message over the socket. What an order returns goes back to that socket. */
const orders = await allOrders()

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
    ...forOwnerApi("quest", q),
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
      ...forOwnerApi("quest", q),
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
    version: liveNow(),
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
        const shown = "doc" in change ? { kind: change.kind, doc: forOwnerApi(change.kind, change.doc) } : change
        put(`data: ${JSON.stringify(shown)}\n\n`)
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

function ownerSocketTarget(order: OwnerActionKind, rest: Record<string, unknown>): OwnerTarget {
  if (order === "answer") {
    const q = typeof rest.quest === "string" ? get("quest", rest.quest) : undefined
    return {
      ...(q && { project: q.project, quest: q.id }),
      ...(typeof rest.question === "string" && { question: rest.question }),
      ...(typeof rest.text === "string" && { text: rest.text }),
    }
  }
  if (order === "say") {
    const re = rest.re && typeof rest.re === "object" && !Array.isArray(rest.re)
      ? (rest.re as { message?: unknown })
      : undefined
    return {
      ...(typeof rest.project === "string" && { project: rest.project }),
      ...(typeof rest.text === "string" ? { text: rest.text } : rest.text === undefined ? { text: "" } : {}),
      ...(typeof re?.message === "string" && { replyTo: re.message }),
    }
  }
  if (order === "memory.add") {
    return {
      ...(typeof rest.project === "string" && { project: rest.project }),
      ...(typeof rest.text === "string" && { text: rest.text }),
    }
  }
  if (order === "memory.forget") {
    return {
      ...(typeof rest.project === "string" && { project: rest.project }),
      ...(typeof rest.memory === "string" && { memoryId: rest.memory }),
    }
  }
  if (order === "home.save") {
    const paths = Array.isArray(rest.ops)
      ? rest.ops.map(o => o && typeof o === "object" && typeof (o as { path?: unknown }).path === "string" ? (o as { path: string }).path : "").filter(Boolean)
      : []
    return { paths }
  }
  return { ...(typeof rest.version === "string" && { version: rest.version }) }
}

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
    if (what === "message") { const m = get("message", ref); return m && !m.wake ? Response.json(forOwnerApi("message", m)) : missing() }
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
      if (existing) return Response.json(forOwnerApi("message", existing))
      const words = x.text === undefined ? "" : text(x.text, 20_000).trim()
      const re = shared.resolveReply(OWNER, opt(x.re, replyTarget), to.id)
      const cites = await shared.resolveCites(OWNER, opt(x.cites, citeTargets), to.id)
      if (!words && !cites?.length) no("Say something.")
      return Response.json(forOwnerApi("message", runWithOwnerApi(
        r,
        "say",
        { project: to.id, text: words, ...(re?.message && { replyTo: re.message }) },
        () => wish(to, { id: mid, text: words, by: "owner", re, cites }),
      )))
    }
    if (what === "quest") {
      const q = find(ref, p)
      if (!q) return missing()
      const x = await body(r)
      if (x.what === "answer") {
        const qId = id(x.question)
        const ansText = text(x.text, 20_000)
        const res = runWithOwnerApi(
          r,
          "answer",
          { project: q.project, quest: q.id, question: qId, text: ansText },
          () => answerQuestion(q.id, qId, ansText, "owner"),
        )
        if (!res.ok) no(res.why ?? "That could not be answered.")
        return Response.json(withTasks(get("quest", q.id)!))
      }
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

/** The app, the same at every address of a page. In development Bun makes it. */
function page(r: Request): Response | Promise<Response> {
  const app = files.get("/")
  if (!app) return fetch(new URL("/", server.url))
  return new Response(app.body, { headers: { "content-type": app.body.type, "cache-control": app.cache, vary: "accept", ...(session(r)?.owner && { "content-security-policy": ownerRules }) } })
}

async function handle(r: Request, s: Listener<Socket>): Promise<Response | undefined> {
  const url = new URL(r.url), path = url.pathname, reads = r.method === "GET" || r.method === "HEAD"
  // The session with which Ichor tries its own page can only look, whatever is asked for.
  if (!reads && session(r)?.trying) return wrong(403, "This session can only look.")
  const [, first = "", rest = "", more, extra] = path.split("/")
  if (path === "/health") return ready && !stopping ? Response.json({ version: liveNow(), store: { kind: state.kind, ok: state.ok } }) : new Response("Ichor is not ready.", { status: 503 })
  const file = reads ? files.get(path) : undefined
  // Every place in Ichor has an address of its own, and the app itself finds what is there.
  if (reads && (path === "/" || isPage(path) && r.headers.get("accept")?.includes("text/html"))) return page(r)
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
  if (path === "/share" && r.method === "POST") return new Response(null, { status: 303, headers: { location: "/?share_err=worker" } })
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
  if (path === "/auth/login" && reads) return hurried("login") ? slow() : login(wayBack(url.searchParams.get("to")))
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
    const audioMeta = parseAudioQuery(q)
    const voiceMode = q.get("voice")
    const file = await upload(r, { name: q.get("name") ?? "file", by: me.id, project, ...audioMeta, voiceDone: voiceMode === "done", take: q.get("take") ?? undefined })
    if (!speech() || !file.type.startsWith("audio/")) return Response.json(file)
    return Response.json(await voice.recorded(file, me, project, voiceMode))
  }
  if (first === "media" && rest && more === "words" && extra === undefined && r.method === "POST") {
    return voice.mediaWordsPiece(r, url, rest, ours(r), seconds => s.timeout(r, seconds))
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
    await refreshModels()
    return Response.json(modelsFor(me))
  }
  if (first === "agents") {
    if (r.method !== "GET") return missing()
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    return agentsRoute(r, url, me)
  }
  if (path === "/report" && r.method === "POST") return readReport(r, ours(r))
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
        const ownerActions = new Set<OwnerActionKind>(["answer", "say", "memory.add", "memory.forget", "home.save", "home.takeBack"])
        const runOrder = () => orders[order as OrderName](rest, me, ws)
        const answer = me.owner && !me.trying && ownerActions.has(order as OwnerActionKind)
          ? await runWithOwnerSocket(me, order as OwnerActionKind, ownerSocketTarget(order as OwnerActionKind, rest), runOrder)
          : await runOrder()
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
moveProofs()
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
if (!process.env.ICHOR_EMPTY) void homeKeeper().catch((e: unknown) => { console.error(e); process.exit(1) })
voice.start(() => stopping)
// Tests hear a made-up T3 Code, without an engine that would work with it.
if (process.env.ICHOR_EMPTY && process.env.ICHOR_HEAR) void hearing()
if (!process.env.ICHOR_EMPTY) {
  care()
  // Without one of these Ichor stands still, so its end is the end of the process, and the service starts it again.
  for (const loop of [watchServers, hearing, quotas, engine, behind, elastic, habits, logos, watchCatalog, agentsLoop, schedules, () => skills.skillsLoop()]) void loop().catch((e: unknown) => { console.error(e); process.exit(1) })
}
