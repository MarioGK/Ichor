/** The server: the page, signing in, the live socket with what the page may ask for, files, and the API for agents and the CLI. */
import { openAdmin } from "./admin/transport.ts"
import { policyLoop, stopPolicies } from "./policies/scheduler.ts"
import { startAdminRecovery } from "./admin/journal.ts"
import { reconcileWatches } from "./quest-watch.ts"
import { allOrders } from "./orders.ts"
import { readFileSync } from "node:fs"
import type { Server as Listener, ServerWebSocket } from "bun"
import * as access from "./access.ts"
import { verifyEtaRelease } from "./eta-release.ts"
import { about as aboutIchor, noteVersion } from "./about.ts"
import { allow } from "./allow.ts"
import { defaultAngelModels } from "./angel-model.ts"
import * as add from "./add.ts"
import { openAdminSocket, closeAdminSocket } from "./admin/origin.ts"
import { runWithOwnerApi, runWithOwnerSocket, type OwnerActionKind, type OwnerTarget } from "./owner-action.ts"
import { forOwnerApi } from "./owner-view.ts"
import { answerQuestion } from "./ask.ts"
import { isPage, wayBack } from "./address.ts"
import * as agents from "./agents.ts"
import { maintainMachineAgents } from "./agents/machine-auto.ts"
import { agentsLoop, agentsRoute, startAgents, stopAgents } from "./agents.ts"
import { releaseGoalRoute } from "./release-goal-route.ts"
import { bearer, callback, caller, checkOwner, https, live, login, logout, openKey, origin, session, sorry, tooMany, type Me } from "./auth.ts"
import { serviceWorkerSource } from "./recovery-style.ts"
import { repairAnswerFrame, repairAnswerHeartbeat } from "./repair-presence.ts"
import { type BundledFile, bundleWeb } from "./bundle.ts"
import { flushFeedLog, setFeedHydrating } from "./feed.ts"
import { compressResponse, precompress, servePrecompressed } from "./http-compress.ts"
import { care } from "./care.ts"
import { behind } from "./behind.ts"
import { refreshModels, watchCatalog } from "./catalog.ts"
import { changesRoute } from "./changes.ts"
import { defaults, runElastic } from "./elastic.ts"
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
import { MediaUnavailable, mediaUnavailable } from "./media-read.ts"
import { lookupMediaRoute, mediaRouteResponse } from "./media-route.ts"
import { modelsFor } from "./model-view.ts"
import { parts } from "./parts.ts"
import { servePdfjs } from "./pdfjs.ts"
import * as push from "./push.ts"
import * as quota from "./quota.ts"
import { hearQuota, quotas } from "./quota-live.ts"
import { resolveQuest } from "./quest-ref.ts"
import { act, byHand, drainEngine, engine, haltEngine } from "./quests.ts"
import { drainRelay, MOST as RELAY_MOST, relay } from "./relay.ts"
import { hiddenDoc, inTrash, shownProjects } from "./project-trash.ts"
import { partyOrderApi } from "./party-order-api.ts"
import { PartyInputError } from "./party-input.ts"
import { etaSeen } from "./eta-seen.ts"
import { readReport } from "./report-read.ts"
import { inside, isMember, roleOf, seen } from "./member.ts"
import type { OrderName } from "./rights.ts"
import { drainSchedules, ensureDefaults, schedules } from "./schedules.ts"
import * as shared from "./shared.ts"
import { hearing } from "./hear.ts"
import { hearGods, listenToGods } from "./saying.ts"
import { watchDeadlineAlerts } from "./deadline-alerts.ts"
import { reconcileQuestSnoozes } from "./inbox-snooze-store.ts"
import { agentsFit, restoreLoads, running, watchServers } from "./servers.ts"
import { shopList } from "./shop.ts"
import * as skills from "./skills.ts"
import { speech } from "./speech.ts"
import { eta, say, usual, type Usual } from "./status.ts"
import * as voice from "./voice.ts"
import { hearLeave } from "./leave.ts"
import { storeStatus } from "./store-status.ts"
import { all, automationPaused, get, listen, manualOnly, openStore, save, settled, state, storageDiagnostics, writesPending } from "./store.ts"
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
const devHtml = dev ? (await import("./web/index.html")).default : undefined
const DEFAULT_HOME = "git@github.com:MarioGK/ichor-home.git"
const pausedNotice = "Ichor is paused. You can look at existing work, but new changes cannot be saved."
const pageSignals = new Set(["look", "push.look", "typing", "news", "feast", "watch.servers"])
let ready = false, stopping = false
const background = new AbortController()

// --- The page, and the headers of every answer ---

const files = new Map<string, BundledFile>()
const lazyChunks = new Map<string, string>()
async function addStatic(path: string, body: Blob, cache: string, type = body.type) {
  const rawBytes = new Uint8Array(await body.arrayBuffer())
  const packed = dev ? {} : precompress(rawBytes, type)
  files.set(path, { body, cache, type, rawBytes, ...packed })
}
const brand = { "/icon.svg": "icon.svg", "/touch.png": "apple-touch-180.png", "/app-192.png": "app-192.png", "/app-512.png": "app-512.png", "/app-maskable-512.png": "app-maskable-512.png", "/badge.png": "badge-96.png" }
for (const [path, name] of Object.entries(brand)) await addStatic(path, Bun.file(new URL(`./web/brand/${name}`, import.meta.url)), "public, max-age=86400")
await addStatic("/voice-worklet.js", Bun.file(new URL("./web/voice/worklet.js", import.meta.url)), "no-cache", "text/javascript;charset=utf-8")
await addStatic("/sw.js", new Blob([serviceWorkerSource()], { type: "text/javascript;charset=utf-8" }), "no-cache", "text/javascript;charset=utf-8")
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
const guard = (r: Response) => {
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
const byName = (ref: unknown) => {
  if (typeof ref !== "string") return
  const projects = shownProjects()
  return projects.find(p => p.id === ref) ?? projects.find(p => p.name === ref && !p.archived) ?? projects.find(p => p.name === ref)
}
const withTasks = (q: Quest) => {
  const allTasks = all("task"), tasks = allTasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  const proj = get("project", q.project), peers = all("quest").filter(o => o.project === q.project)
  const u = usual(peers, allTasks, q.project, { live: !!proj?.live, freeSlots: proj && agentsFit(proj) }), est = eta(q, tasks, u, { live: !!proj?.live, archived: !!proj?.archived })
  return { ...forOwnerApi("quest", q), tasks, say: say(q, tasks, { ask: proj?.push === "ask", live: proj?.live, archived: !!proj?.archived, title: n => peers.find(o => o.n === n)?.title }), ...(est && { eta: est }) }
}
/** Whether a document belongs to a workspace. */
function about(c: Extract<Change, { doc: unknown }>, project: string) {
  if (c.kind === "project") return c.doc.id === project
  if (c.kind === "task") return get("quest", c.doc.quest)?.project === project
  return (c.doc as { project?: string }).project === project
}
/** What the CLI and agents look at: the workspaces, their quests and the servers. */
const stateOf = (p?: Project) => {
  const projects = p ? [p] : shownProjects(), projById = new Map(projects.map(x => [x.id, x]))
  const rawQuests = all("quest").filter(q => p ? q.project === p.id : !inTrash(q.project)), allTasks = all("task")
  const tasksByQuest = new Map<string, Task[]>(), titlesByProj = new Map<string, Map<number, string>>(), questsByProj = new Map<string, Quest[]>()
  for (const t of allTasks) { const l = tasksByQuest.get(t.quest); if (l) l.push(t); else tasksByQuest.set(t.quest, [t]) }
  for (const q of rawQuests) {
    let m = titlesByProj.get(q.project); if (!m) titlesByProj.set(q.project, m = new Map()); m.set(q.n, q.title)
    let pq = questsByProj.get(q.project); if (!pq) questsByProj.set(q.project, pq = []); pq.push(q)
  }
  const usualByProj = new Map<string, Usual>()
  for (const [pid, pq] of questsByProj) {
    const proj = projById.get(pid) ?? get("project", pid)
    usualByProj.set(pid, usual(pq, allTasks, pid, { live: !!proj?.live, freeSlots: proj && agentsFit(proj) }))
  }
  const quests = rawQuests.map(q => {
    const proj = projById.get(q.project) ?? get("project", q.project), titles = titlesByProj.get(q.project), qTasks = tasksByQuest.get(q.id) ?? []
    const est = eta(q, qTasks, usualByProj.get(q.project), { live: !!proj?.live, archived: !!proj?.archived })
    return { ...forOwnerApi("quest", q), say: say(q, qTasks, { ask: proj?.push === "ask", live: proj?.live, archived: !!proj?.archived, title: n => titles?.get(n) }), ...(est && { eta: est }) }
  })
  return { version: liveNow(), projects, quests, servers: all("server").map(s => ({ ...s, working: running(s.id).length })), shops: shopList() }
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
      const put = (s: string) => { c.enqueue(s); if ((c.desiredSize ?? 0) < -1_000) { end(); c.close() } }
      const off = listen(change => {
        if (change.kind === "message" && (("doc" in change && change.doc.wake) || ("gone" in change && change.gone.startsWith("wake-")))) return
        if ("doc" in change && hiddenDoc(change.kind, change.doc)) return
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
const notFound = () => new Response("Nothing here.", { status: 404 })
const slow = () => new Response("Too many tries. Wait a minute.", { status: 429, headers: { "retry-after": "60" } })
const toPage = (cookie?: string) => new Response(null, { status: 303, headers: { location: "/", ...(cookie && { "set-cookie": cookie }) } })
const starting = () => new Response("Ichor is starting.", { status: 503 })
const restarting = () => Response.json({ wrong: "Ichor is restarting." }, { status: 503, headers: { "retry-after": "2", "cache-control": "no-store" } })

function ownerSocketTarget(order: OwnerActionKind, rest: Record<string, unknown>): OwnerTarget {
  if (order === "answer") {
    const q = typeof rest.quest === "string" ? get("quest", rest.quest) : undefined
    if (rest.project !== undefined && rest.project !== q?.project) no("There is no such quest in this workspace.")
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

// --- HTTP middleware and routes ---

type PageSocket = { kind: "page"; admin?: ReturnType<typeof openAdmin>; me: Me; since?: string | null; mark?: () => string; off?: () => void }
type Socket = PageSocket | agents.AgentSocketData
type ParamReq<K extends string = never> = Request & { params?: Record<K, string> }
type Ctx<K extends string = never> = { r: ParamReq<K>; url: URL; s: Listener<Socket>; peer: string; ip: string; reads: boolean; params: Record<K, string> }
type Handler<K extends string = never> = (ctx: Ctx<K>) => Response | undefined | Promise<Response | undefined>

function fail(e: unknown): Response {
  if (e instanceof TooBig || e instanceof LogoTooBig) return wrong(413, e.message)
  if (e instanceof MediaUnavailable) return mediaUnavailable()
  const spoken = voice.failed(e)
  if (spoken) return spoken
  // Our own sentences are plain errors. Anything else is a fault, whose words stay in the log.
  const isOurs = e instanceof Error && e.constructor === Error
  if (!isOurs) console.error(e)
  return wrong(isOurs ? 400 : 500, isOurs ? e.message : "That did not work.")
}
const route = <K extends string = never>(fn: Handler<K>) => async (r: ParamReq<K>, s: Listener<Socket>): Promise<Response | undefined> => {
  try {
    const reads = r.method === "GET" || r.method === "HEAD"
    const url = new URL(r.url)
    // Even a GET can change a login, start a worker or open a socket. Only
    // existing bearer-protected snapshots and readiness may serve a drain.
    if (stopping && !(reads && (url.pathname === "/health" || url.pathname === "/api/storage" ||
      url.pathname === "/api/state" || /^\/api\/quest\/[^/]+$/.test(url.pathname)))) return guard(restarting())
    // The session with which Ichor tries its own page can only look, whatever is asked for.
    if (!reads && session(r)?.trying) return guard(wrong(403, "This session can only look."))
    if (automationPaused && !reads && url.pathname !== "/auth/logout") return guard(wrong(503, pausedNotice))
    const peer = s.requestIP(r)?.address ?? ""
    const answer = await fn({ r, url, s, peer, ip: caller(r, peer), reads, params: (r.params ?? {}) as Record<K, string> })
    return answer && guard(await compressResponse(r, answer))
  } catch (e) { return guard(fail(e)) }
}
const readRoute = <K extends string = never>(fn: Handler<K>) => ({ GET: route(fn), HEAD: route(fn) })
const readyOnly = <K extends string = never>(fn: Handler<K>): Handler<K> => ctx => ready ? fn(ctx) : starting()
// Some GET requests open worker sockets, issue credentials, contact providers or modify checkouts.
const activeOnly = <K extends string = never>(fn: Handler<K>): Handler<K> => ctx =>
  automationPaused ? wrong(503, pausedNotice) : ready ? fn(ctx) : starting()
const withOrigin = <K extends string = never>(fn: Handler<K>): Handler<K> => ctx => ours(ctx.r) ? fn(ctx) : wrong(403, "Wrong origin.")
const withOptOrigin = <K extends string = never>(fn: Handler<K>): Handler<K> => ctx => ctx.r.headers.has("origin") && !ours(ctx.r) ? wrong(403, "Wrong origin.") : fn(ctx)
const withSession = <K extends string = never>(fn: (ctx: Ctx<K>, me: Me) => Response | undefined | Promise<Response | undefined>): Handler<K> => ctx => {
  const me = session(ctx.r)
  return me ? fn(ctx, me) : wrong(401, "Sign in first.")
}
const withOwner = <K extends string = never>(fn: (ctx: Ctx<K>, me: Me) => Response | undefined | Promise<Response | undefined>): Handler<K> =>
  withSession((ctx, me) => me.owner ? fn(ctx, me) : wrong(403, "Only the owner can do that."))
const notStopping = <K extends string = never>(fn: (ctx: Ctx<K>, me: Me) => Response | undefined | Promise<Response | undefined>) =>
  (ctx: Ctx<K>, me: Me) => stopping ? restarting() : fn(ctx, me)
const hurried = (what: string, ip: string) => tooMany(`${what} ${ip}`, 20)
const withBearer = <K extends string>(fn: Handler<K>): Handler<K> =>
  ctx => {
    if (!ready) return starting()
    if (!bearer(ctx.r)) return wrong(401, "Send the key of this Ichor as bearer.")
    if (ctx.r.headers.has("origin") && !ours(ctx.r)) return wrong(403, "Wrong origin.")
    return fn(ctx)
  }
const apiRoute = <K extends string = never>(fn: (ctx: Ctx<K>, p?: Project) => Response | Promise<Response>): Handler<K> =>
  withBearer<K>(ctx => {
    const asked = ctx.url.searchParams.get("project"), p = byName(asked)
    return asked && !p ? wrong(404, "There is no such workspace.") : fn(ctx, p)
  })
const questRoute = (fn: (ctx: Ctx<"ref">, q: Quest) => Response | Promise<Response>) =>
  route(withBearer<"ref">(ctx => {
    if (stopping && !ctx.reads) return restarting()
    const q = resolveQuest(ctx.params.ref, ctx.url.searchParams)
    if (!q) return missing()
    return "status" in q ? wrong(q.status, q.why) : fn(ctx, q)
  }))
const apiPost = <K extends string = never>(fn: (ctx: Ctx<K>, p?: Project) => Response | Promise<Response>) =>
  ({ POST: route(apiRoute<K>((ctx, p) => stopping ? restarting() : fn(ctx, p))) })

/** The app, the same at every address of a page. In development Bun makes it. */
function page(r: Request): Response | Promise<Response> {
  const app = files.get("/")
  if (!app) return fetch(new URL("/", server.url))
  const extraHeaders: Record<string, string> = {
    vary: "accept",
    ...(session(r)?.owner ? { "content-security-policy": ownerRules } : {}),
  }
  return servePrecompressed(r, {
    raw: app.rawBytes ?? app.body,
    type: app.type ?? app.body.type,
    cache: app.cache,
    etag: app.etag,
    br: app.br,
    gz: app.gz,
    extraHeaders,
  })
}
function staticOrPage(ctx: Ctx): Response | Promise<Response> {
  const path = ctx.url.pathname
  // Every place in Ichor has an address of its own, and the app itself finds what is there.
  if (ctx.reads && (path === "/" || (isPage(path) && ctx.r.headers.get("accept")?.includes("text/html")))) return page(ctx.r)
  const file = ctx.reads ? files.get(path) : undefined
  if (file) {
    const retry = ctx.url.searchParams.get("retry")
    const lazyJs = retry && /^\d{1,6}$/.test(retry) ? lazyChunks.get(path) : undefined
    if (lazyJs !== undefined) {
      // Propagate ?retry=N to lazy sub-chunks only (never the entry chunk) so browsers bypass stuck or poisoned module-map entries.
      const patched = lazyJs.replace(/((?:from|import)\s*["'])(\/chunk-[\w-]+\.js)(["'])/g, (m, pre, target, post) =>
        lazyChunks.has(target) ? `${pre}${target}?retry=${retry}${post}` : m)
      return new Response(patched, { headers: { "content-type": file.type ?? "text/javascript;charset=utf-8", "cache-control": "no-store" } })
    }
    return servePrecompressed(ctx.r, {
      raw: file.rawBytes ?? file.body,
      type: file.type ?? file.body.type,
      cache: file.cache,
      etag: file.etag,
      br: file.br,
      gz: file.gz,
    })
  }
  return (ctx.reads && servePdfjs(path)) || (ready ? notFound() : starting())
}

// A resumed transfer uses its own URL for status, bytes, finalization and cancellation.
const uploadParts = route(activeOnly(ctx => {
  if ((!ctx.reads || ctx.r.headers.has("origin")) && !ours(ctx.r)) return wrong(403, "Wrong origin.")
  const me = session(ctx.r)
  return me ? parts(ctx.r, me, { stopping, timeout: sec => ctx.s.timeout(ctx.r, sec) }) : wrong(401, "Sign in first.")
}))

const server = Bun.serve<Socket>({
  hostname: process.env.ICHOR_HOST ?? "127.0.0.1",
  port: Number(process.env.ICHOR_PORT ?? 4100),
  development: dev ? { hmr: true, console: true } : false,
  // The largest is a push of a rented machine. Uploads and orders have their own, smaller limits.
  maxRequestBodySize: Math.max(MOST + 1024 * 1024, RELAY_MOST),
  routes: {
    // In development Bun serves the page itself, with hot reload.
    ...(devHtml && { "/": devHtml }),
    "/health": route(() => ready && !stopping ? Response.json({ version: liveNow(), ...(automationPaused && { automationPaused }), ...(manualOnly && { manualOnly }), store: { kind: state.kind, ok: state.ok } }) : new Response("Ichor is not ready.", { status: 503 })),
    "/share": { POST: route(() => new Response(null, { status: 303, headers: { location: "/?share_err=worker" } })) },
    "/live": route(readyOnly(({ r, url, s }) => {
      const me = session(r)
      if (!me) return new Response("Sign in first.", { status: 401 })
      if (!me.owner && !access.godsOf(me).length) return new Response("You belong to no God of this Ichor.", { status: 403 })
      if (r.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("This is for the page.", { status: 400 })
      if (!ours(r)) return new Response("Wrong origin.", { status: 403 })
      return s.upgrade(r, { data: { kind: "page", me, since: url.searchParams.get("since")?.slice(0, 80) } }) ? undefined : new Response("This is for the page.", { status: 400 })
    })),
    "/auth/login": readRoute(readyOnly(({ url, ip }) => hurried("login", ip) ? slow() : login(wayBack(url.searchParams.get("to"))))),
    "/auth/callback": readRoute(readyOnly(({ r, s, ip }) => hurried("callback", ip) ? slow() : (s.timeout(r, 30), callback(r, access)))),
    "/auth/logout": { POST: route(readyOnly(withOrigin(({ r }) => {
      const out = logout(r)
      if (out.me) { push.forgetSession(out.me.session); for (const socket of shared.sockets()) if (socket.me.id === out.me.id) socket.close() }
      return toPage(out.cookie)
    }))) },
    "/open/:key": readRoute(readyOnly<"key">(({ params, ip }) => {
      if (hurried("open", ip)) return slow()
      const cookie = openKey(params.key)
      return cookie ? toPage(cookie) : new Response("This link is not valid.", { status: 403 })
    })),
    // Links that let in whoever had them are gone. People come in by their address.
    "/join/:code": readRoute(readyOnly(({ ip }) => hurried("join", ip) ? slow() : sorry(404, "Invitation links are not used any more. Ask the owner to add your email address."))),
    "/push/:rest": route(activeOnly<"rest">(({ r, params }) => push.route(r, params.rest, ours(r), stopping))),
    "/add/:rest": route(activeOnly<"rest">(({ r, s, params }) => (s.timeout(r, 90), add.route(r, params.rest, ours(r), stopping, setProject)))),
    "/github/:rest": route(activeOnly<"rest">(({ r, url, s, ip, params }) => (s.timeout(r, 60), githubApp.route(r, url, params.rest, ours(r), stopping, ip)))),
    "/about": route(readyOnly(({ r }) => aboutIchor(r, "") ?? notFound())),
    "/about/:rest": route(readyOnly<"rest">(({ r, params }) => aboutIchor(r, params.rest) ?? notFound())),
    "/quota": route(ctx => ctx.reads && ctx.r.headers.get("accept")?.includes("text/html") ? page(ctx.r) : automationPaused ? wrong(503, pausedNotice) : ready ? quota.route(ctx.r, "", ours(ctx.r), stopping, origin || ctx.url.origin) : starting()),
    "/quota/:rest": route(activeOnly<"rest">(({ r, url, params }) => quota.route(r, params.rest, ours(r), stopping, origin || url.origin))),
    "/voice": route(readyOnly(async ({ r, url, s }) => await voice.route(r, url, ours(r), sec => s.timeout(r, sec)) ?? missing())),
    "/voice/:rest": route(readyOnly(async ({ r, url, s }) => await voice.route(r, url, ours(r), sec => s.timeout(r, sec)) ?? missing())),
    "/media": { POST: route(readyOnly(withOrigin(withSession(notStopping(async ({ r, url, s }, me) => {
      if (tooMany(`media ${me.id}`, me.owner ? 120 : 10)) return wrong(429, "That was too much at once. Wait a moment.")
      const q = url.searchParams, project = q.get("project") ?? undefined
      if (project !== undefined ? !access.belongs(me, project) : !me.owner) return wrong(403, access.NOT_HERE)
      // A large file over a phone connection takes a while.
      s.timeout(r, 255)
      const voiceMode = q.get("voice")
      const file = await upload(r, { name: q.get("name") ?? "file", by: me.id, project, ...parseAudioQuery(q), voiceMode, voiceDone: voiceMode === "done", take: q.get("take") ?? undefined })
      return Response.json(!speech() || !file.type.startsWith("audio/") ? file : await voice.recorded(file, me, project, voiceMode))
    }))))) },
    "/media/up": uploadParts,
    "/media/up/:key": uploadParts,
    "/media/:id": readRoute(readyOnly(withSession<"id">(async ({ r, url, params }, me) => {
      const found = await lookupMediaRoute(me, params.id)
      if (found.status !== "found") return mediaRouteResponse(found)
      const m = found.doc
      // What somebody sent into the chat goes to all who share it, as it is. What Ichor made, such as the output of a proof, is cleaned first.
      if (!me.owner && !get("user", m.by) && !m.type.startsWith("image/")) {
        const file = m.type === "text/plain" ? await read(m.id) : undefined
        if (!file) return missing()
        return new Response(inside(me, new TextDecoder().decode(file.bytes)), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store", ...(url.searchParams.get("download") === "1" && { "content-disposition": "attachment" }) } })
      }
      return serve(m, r.headers.get("range"), url.searchParams.get("download") === "1")
    }))),
    "/media/:id/words": { POST: route(readyOnly<"id">(({ r, url, s, params }) => voice.mediaWordsPiece(r, url, params.id, ours(r), sec => s.timeout(r, sec)))) },
    "/media/:id/film": { POST: route(readyOnly(withOrigin(withSession(notStopping<"id">(({ r, s, params }, me) => {
      if (tooMany(`film ${me.id}`, me.owner ? 600 : 60)) return wrong(429, "That was too much at once. Wait a moment.")
      s.timeout(r, 255)
      const rawTimeout = Number(process.env.ICHOR_SPEECH_TIMEOUT_MS)
      return handleFilm(r, me, params.id, { transcribeTimeoutMs: Number.isFinite(rawTimeout) && rawTimeout >= 500 ? rawTimeout : 25_000 })
    }))))) },
    "/media/:id/view": readRoute(readyOnly(withSession<"id">(async ({ r, s, params }, me) => {
      if (tooMany(`view ${me.id}`, me.owner ? 120 : 30)) return wrong(429, "That was too much at once. Wait a moment.")
      const found = await lookupMediaRoute(me, params.id)
      if (found.status !== "found") return mediaRouteResponse(found)
      const m = found.doc
      s.timeout(r, 30)
      const seenFile = await viewMedia(m)
      return Response.json(me.owner || get("user", m.by) ? seenFile : inside(me, seenFile), { headers: { "cache-control": "no-store" } })
    }))),
    "/logo/:project": { POST: route(readyOnly(withOrigin(withSession<"project">(async ({ r, params }, me) => {
      if (!me.owner && !seen(me).gods.has(params.project)) return isMember(me) ? wrong(404, "There is no such workspace.") : wrong(403, "Only the owner can do that.")
      if (stopping) return restarting()
      if (tooMany(`logo ${me.id}`, me.owner ? 60 : 10)) return wrong(429, "That was too much at once. Wait a moment.")
      if (!get("project", params.project)) return wrong(404, "There is no such workspace.")
      return Response.json(await uploadOwn(r, params.project))
    })))) },
    "/logo/:project/:id": readRoute(readyOnly(withSession<"project" | "id">(({ params, r }, me) => {
      const f = shared.maySeeLogo(me, params.project, params.id)
      return f ? serveLogo(f, r.method === "HEAD") : missing()
    }))),
    "/release-goal/:id": {
      GET: route(readyOnly(withOptOrigin(withSession(notStopping<"id">(({ r, params }, me) => releaseGoalRoute(r, params.id, me, () => stopping)))))),
      POST: route(readyOnly(withOrigin(withSession(notStopping<"id">(({ r, params }, me) => releaseGoalRoute(r, params.id, me, () => stopping)))))),
    },
    "/models": readRoute(readyOnly(withOptOrigin(withSession((_, me) => {
      const models = modelsFor(me)
      return models ? Response.json(models) : wrong(403, "Only the owner can do that.")
    })))),
    "/models/refresh": { POST: route(readyOnly(withOrigin(withOwner(notStopping(async ({ r, s }, me) => {
      if (tooMany(`models ${me.id}`, 30)) return wrong(429, "That was too much at once. Wait a moment.")
      // Reading models from all servers can take longer than Bun's 10 s default idle limit.
      s.timeout(r, 120)
      await refreshModels()
      return Response.json(modelsFor(me))
    }))))) },
    "/eta/seen": { POST: route(readyOnly(withOrigin(withOwner(notStopping(({ r }) => etaSeen(r, "page")))))) },
    "/report": { POST: route(readyOnly(({ r }) => readReport(r, ours(r)))) },
    // Rented machines, with tokens of their own and no session.
    "/relay": route(activeOnly(({ r, url, ip, s }) => relay(r, url, ip, () => s.timeout(r, 0)))),
    "/relay/*": route(activeOnly(({ r, url, ip, s }) => relay(r, url, ip, () => s.timeout(r, 0)))),
    "/agent/*": route(activeOnly(({ r, url, peer, ip, s }) => agents.route(r, url, peer, ip, data => s.upgrade(r, { data }), stopping))),
    "/agents": { GET: route(readyOnly(withSession(({ r, url }, me) => agentsRoute(r, url, me)))) },
    "/agents/*": { GET: route(readyOnly(withSession(({ r, url }, me) => agentsRoute(r, url, me)))) },
    "/changes": route(activeOnly(withSession(({ r, url }, me) => changesRoute(r, url, me)))),
    "/changes/*": route(activeOnly(withSession(({ r, url }, me) => changesRoute(r, url, me)))),
    "/api/state": { GET: route(apiRoute((_, p) => Response.json(stateOf(p)))) },
    "/api/storage": { GET: route(withBearer(({ url }) => Response.json(storageDiagnostics(url.searchParams.get("history") === "1"), { headers: { "cache-control": "no-store" } }))) },
    "/api/party-order": {
      GET: route(apiRoute(({ r }, p) => partyOrderApi(r, p))),
      ...apiPost(async ({ r }, p) => {
        const patch = await body(r)
        return stopping ? restarting() : partyOrderApi(r, p, patch)
      }),
    },
    "/api/history": { GET: route(apiRoute((_, p) => {
      const qs = all("quest"), ts = all("task")
      return Response.json(p ? { project: p, history: history(qs, ts, p.id) } : shownProjects().map(proj => ({ project: proj, history: history(qs, ts, proj.id) })))
    })) },
    "/api/events": { GET: route(apiRoute(({ r, s }, p) => (s.timeout(r, 0), events(p)))) },
    "/api/eta/seen": apiPost(({ r }, p) => etaSeen(r, r.headers.get("X-Ichor-CLI") === "1" ? "cli" : "api", p?.id)),
    "/api/say": apiPost(async ({ r }) => {
      const x = await body(r), to = byName(x.project) ?? no("There is no such workspace.")
      const mid = opt(x.id, msgId), existing = mid ? get("message", mid) : undefined
      if (existing) return existing.project === to.id && !existing.wake && !inTrash(existing.project) ? Response.json(forOwnerApi("message", existing)) : missing()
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
    }),
    "/api/message/:ref": { GET: route(apiRoute<"ref">(({ params }) => { const m = get("message", params.ref); return m && !m.wake && !inTrash(m.project) ? Response.json(forOwnerApi("message", m)) : missing() })) },
    "/api/media/:ref": { GET: route(apiRoute<"ref">(async ({ r, url, params }) => {
      const found = await lookupMediaRoute(undefined, params.ref)
      return found.status === "found" ? serve(found.doc, r.headers.get("range"), url.searchParams.get("download") === "1") : mediaRouteResponse(found)
    })) },
    "/api/quest/:ref": {
      GET: questRoute((_, q) => Response.json(withTasks(q))),
      POST: questRoute(async ({ r }, q) => {
        const x = await body(r)
        if (x.what === "answer") {
          if (x.project !== undefined) {
            if (typeof x.project !== "string") return missing()
            const target = resolveQuest(q.id, new URLSearchParams({ project: x.project }))
            if (!target || "status" in target || target.id !== q.id) return missing()
          }
          const qId = id(x.question)
          const ansText = text(x.text, 20_000)
          const res = runWithOwnerApi(
            r,
            "answer",
            { project: q.project, quest: q.id, question: qId, text: ansText },
            () => answerQuestion(q.id, qId, ansText, "owner"),
          )
          if (!res.ok) no(res.why ?? "That could not be answered.")
          const current = get("quest", q.id)
          return Response.json(current ? withTasks(current) : { deleted: q.n })
        }
        // Only the owner's key gets here: work that somebody put on the main branch by hand ends its quest.
        if (x.what === "landed") { await byHand(q, text(x.commit, 64), opt(x.text, v => text(v, 600))); return Response.json(withTasks(get("quest", q.id)!)) }
        const what = one(x.what, WHAT)
        const words = opt(x.text, v => text(v, 20_000)) ?? ""
        const res = await act(q, what, words, what === "again" && q.state === "working" ? "owner" : undefined)
        const out = withTasks(get("quest", q.id)!)
        return Response.json(res?.note ? { ...out, note: res.note } : out)
      }),
    },
    "/api": route(apiRoute(() => missing())),
    "/api/*": route(apiRoute(() => missing())),
  },
  fetch: route(staticOrPage),
  websocket: {
    maxPayloadLength: 256 * 1024,
    // A page that takes nothing any more is closed, and gets what it missed when it comes back.
    backpressureLimit: 8 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    perMessageDeflate: true,
    open(ws) {
      if (ws.data.kind === "agent") return agents.onOpen(ws as ServerWebSocket<agents.AgentSocketData>)
      const { me } = ws.data
      openAdminSocket(ws, me)
      // Very small ones only grow when they are packed.
      const send = (t: string) => { ws.send(t, t.length > 128) }
      const joined = shared.connect(me, send, () => ws.close(4001, "Sign in again."), ws.data.since, ws)
      ws.data.off = joined.off
      ws.data.mark = joined.mark
      const user = joined.user ?? { id: me.id, name: "", email: "", at: 0 }
      const store = storeStatus.read(me.owner)
      const home = me.owner ? homeFolder.status() : undefined
      const skillsWaiting = me.owner ? skills.waiting() : undefined
      const readOnlySession = automationPaused || me.trying
      ws.send(JSON.stringify({ hello: version, ...(readOnlySession && { readOnlySession }), me: { ...user, role: roleOf(me) }, ...joined.start, mark: joined.mark(), store, ...(home && { home }), ...(skillsWaiting !== undefined && { skillsWaiting }), speech: speech() }), true)
      joined.greet()
      if (automationPaused) return
      const admin = ws.data.admin = openAdmin(ws, me, () => ready && !stopping && ws.readyState === 1)
      const deaf = hearGods(me, send), blind = hearQuota(me, send)
      ws.data.off = () => { admin.close(); deaf(); blind(); joined.off() }
    },
    async message(ws, data) {
      if (ws.data.kind === "agent") return agents.onMessage(ws as ServerWebSocket<agents.AgentSocketData>, data)
      // Signed out or expired meanwhile: nothing more is taken.
      const me = live(ws.data.me.session)
      if (!me) return ws.close(4001, "Sign in again.")
      // Asks whether the connection still lives, which a phone that slept does not know.
      if (data === "?") {
        repairAnswerHeartbeat(ws)
        return void ws.send(JSON.stringify({ mark: ws.data.mark?.() }))
      }
      let sayId: string | undefined, ack: string | undefined, olderAsk: string | undefined
      try {
        const x = JSON.parse(String(data))
        if (x && Object.hasOwn(x, "admin")) {
          if (typeof data === "string" && Object.keys(x).length === 1)
            await ws.data.admin?.receive(x.admin, Buffer.byteLength(data))
          return
        }
        if (x?.type === "repair-answer") return repairAnswerFrame(ws, me.session, x.key)
        const { order, ack: asked, ...rest } = x ?? {}
        // Who sends an order with an `ack` hears whether it was done. A change in the settings says "Saved" only then.
        if (typeof asked === "string" && /^[\w-]{1,40}$/.test(asked)) ack = asked
        if (order === "say" && typeof rest.id === "string" && rest.id.length <= 80) sayId = rest.id
        if (order === "older" && typeof rest.ask === "string" && /^[\w-]{1,40}$/.test(rest.ask)) olderAsk = rest.ask
        if (stopping) again("Ichor is restarting. Send it again in a moment.")
        if (typeof order !== "string" || !Object.hasOwn(orders, order)) no("Ichor does not know that.")
        // The session with which Ichor tries its own page can only look.
        if (me.trying && order !== "older" && order !== "quests.older" && order !== "search") no("This session can only look.")
        if (!me.owner) allow(me, order as OrderName, rest)
        if (automationPaused && order !== "older" && order !== "quests.older" && order !== "search") {
          // Devices send these automatically when a page opens. Never acknowledge an unsaved change.
          if (!ack && pageSignals.has(order)) return
          no(pausedNotice)
        }
        // Typing and search have their own brakes.
        if (order !== "typing" && order !== "search" && tooMany(`order ${me.id}`, me.owner ? 600 : 60)) again("That was too much at once. Wait a moment.")
        const ownerActions = new Set<OwnerActionKind>(["answer", "say", "memory.add", "memory.forget", "home.save", "home.takeBack"])
        const runOrder = () => orders[order as OrderName](rest, me, ws)
        const answer = (me.owner || order === "answer") && !me.trying && ownerActions.has(order as OwnerActionKind)
          ? await runWithOwnerSocket(me, order as OwnerActionKind, ownerSocketTarget(order as OwnerActionKind, rest), runOrder)
          : await runOrder()
        if (order === "quest.watch" && ack) {
          ws.send(JSON.stringify({ ack, watch: answer }))
          return
        }
        if (answer) { const payload = JSON.stringify(answer); ws.send(payload, payload.length > 128) }
        if (ack) ws.send(JSON.stringify({ ack }))
      } catch (e) {
        const retry = e instanceof Retry
        const plain = retry || (e instanceof Error && (e.constructor === Error || e.constructor === PartyInputError))
        if (!plain && !(e instanceof SyntaxError)) console.error(e)
        ws.send(JSON.stringify({ ...(ack && { ack, again: retry }), wrong: plain ? e.message : "That did not work.", ...(sayId && { id: sayId, ...(retry && { again: true }) }), ...(olderAsk && { ask: olderAsk }) }))
      }
    },
    close(ws) {
      if (ws.data.kind === "agent") return agents.onClose(ws as ServerWebSocket<agents.AgentSocketData>)
      closeAdminSocket(ws)
      shared.unwatchServers(ws)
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
storeStatus.listen(ownerOnly => {
  const owner = JSON.stringify({ store: storeStatus.read(true) })
  const member = JSON.stringify({ store: storeStatus.read(false) })
  for (const socket of shared.sockets()) {
    if (ownerOnly && !socket.me.owner) continue
    try { socket.send(socket.me.owner ? owner : member) } catch { socket.close() }
  }
})
let toldHome = JSON.stringify(homeFolder.status())
function broadcastHome() {
  const status = homeFolder.status(), nowHome = JSON.stringify(status)
  if (nowHome !== toldHome) {
    toldHome = nowHome
    const msg = JSON.stringify({ home: status })
    for (const socket of shared.sockets()) if (socket.me.owner) socket.send(msg)
  }
}
homeFolder.listenHome(broadcastHome)

let skillsRev = 0, skillsLastSent = 0, skillsTimer: ReturnType<typeof setTimeout> | undefined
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
  else { skillsTimer = setTimeout(sendSkillsRev, wait); skillsTimer.unref?.() }
}
skills.listenSkills(broadcastSkills)
setInterval(broadcastHome, 3_000)

/** Asked to leave by the follower, Ichor waits until its writes are saved. A signal makes that wait short again. */
let patient = false
async function stop(asked = false) {
  patient = asked
  if (!patient) setTimeout(() => process.exit(0), 10_500).unref?.()
  if (stopping) return
  stopping = true
  background.abort()
  haltEngine()
  if (skillsTimer) clearTimeout(skillsTimer)
  // Keep diagnostics reachable until storage acknowledges the final write.
  // Admitted streams get a bounded chance to finish without another model call.
  await Promise.all([stopPolicies(), drainEngine(5_000), drainRelay(asked ? 15_000 : 5_000), drainSchedules(5_000)])
  agents.stop()
  push.stop()
  stopAgents()
  await settled(4_000)
  while (patient && writesPending()) await Bun.sleep(100)
  void server.stop(false).catch(() => {})
  const writes = storageDiagnostics()
  if (writes.public.pending || writes.private.pending) console.error("TerraScale shutdown with unconfirmed writes", writes)
  flushFeedLog()
  process.exit(0)
}
process.on("SIGTERM", () => void stop())
process.on("SIGINT", () => void stop())
process.on("disconnect", () => { if (patient) void stop() })
hearLeave(storageDiagnostics, () => void stop(true))

setFeedHydrating(true)
try {
  await openStore()
} finally {
  setFeedHydrating(false)
}
if (!automationPaused) restoreLoads()
agents.onStart()
checkOwner()
reconcileQuestSnoozes()
reconcileWatches()
if (!automationPaused) {
  if (!process.env.ICHOR_EMPTY) defaultAngelModels()
  moveRooms()
  moveProofs()
  // Clear only the workshop display. The worker attempt still needs reconciliation when automation resumes.
  if (manualOnly) for (const p of all("project")) {
    if (p.after?.state === "waits" && p.after.on) save("project", { ...p, after: { ...p.after, on: undefined } })
  }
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
  await startAdminRecovery()
}
ready = true
if (process.env.ICHOR_RELEASES && !process.env.ICHOR_EMPTY)
  void verifyEtaRelease(origin, version, () => fetch(local + "/health", { signal: AbortSignal.timeout(3000) }))
    .catch(e => console.error("ETA activation:", e))
console.log(`Ichor ${version.slice(0, 9)} listens on ${origin || server.url}`)
if (automationPaused) {
  console.log("Ichor automation paused. Background work is disabled.")
} else {
  void noteVersion(version).catch(e => console.error("Version:", e))
  watchDeadlineAlerts(() => stopping)
  listenToGods()
  hearMain()
  if (!process.env.ICHOR_EMPTY) void homeKeeper(background.signal).catch((e: unknown) => { console.error(e); if (!stopping) process.exit(1) })
  voice.start(() => stopping)
  // Tests hear a made-up T3 Code, without an engine that would work with it.
  if (process.env.ICHOR_EMPTY && process.env.ICHOR_HEAR) void hearing(background.signal)
  if (!process.env.ICHOR_EMPTY) {
    care()
    // Without one of these Ichor stands still, so its end is the end of the process, and the service starts it again.
    const { signal } = background
    const automaticJobs = manualOnly ? [] : [() => habits(signal), schedules, policyLoop]
    const jobs = [
      () => watchServers(signal), () => maintainMachineAgents(() => stopping), () => hearing(signal),
      () => quotas(signal), engine, () => behind(signal), () => runElastic({ signal }), () => logos({ signal }),
      () => watchCatalog(signal), agentsLoop, () => skills.skillsLoop(signal), ...automaticJobs,
    ]
    for (const loop of jobs) void loop().catch((e: unknown) => { console.error(e); if (!stopping) process.exit(1) })
  }
}
