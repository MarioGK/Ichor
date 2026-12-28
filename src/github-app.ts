/**
 * Making the Ichor app at GitHub with one tap, installing it, what each workspace still needs, and what GitHub tells by
 * itself. Everything here is under /github/. The keys stay in `github.ts`.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { godsOf } from "./access.ts"
import { https, origin, session, sha, sorry, token, tooMany, type Me } from "./auth.ts"
import { appToken, ask, forgetAll, hookSecret, keepApp, known, nameOf, NoToken, repoOf, web, workspacesOf, type Installation, type Lack } from "./github.ts"
import { ensurePrivate, privateTable } from "./private-store.ts"
import { isMultiRepo, projectRepos, type WorkspaceRepo } from "./repos.ts"
import { all, secret } from "./store.ts"
import type { Project } from "./types.ts"

const PAGE = "/#settings/github"
const HOUR = 3_600_000
/** GitHub sends its events only over https. The tests have a GitHub of their own. */
const blocked = https || (origin && process.env.ICHOR_TEST) ? undefined : "GitHub needs an https address of Ichor for this (ICHOR_ORIGIN)."
/** GitHub sends no event larger than this. */
const HOOK_MOST = 25 * 1024 * 1024

// Private store: which way back is awaited, and which events were taken. Both survive a restart.
const statesTable = privateTable<{ hash: string; until: number }>("github_states")
const eventsTable = privateTable<{ id: string; at: number }>("github_events")

// --- What the page shows ---

export type Fix = { label: string; url?: string; workspace?: string }
export type Row = { id: string; name: string; repo?: string; works: boolean; /** What is wrong, in one sentence. */ why?: string }
export type Account = { account: string; works: boolean; fix?: Fix; hint?: string; rows: Row[] }
export type State =
  | { role: "member"; rows: { id: string; name: string; works: boolean }[] }
  | { role: "owner"; app?: { name: string; owner: string; page: string }; gone?: boolean; quiet?: boolean; blocked?: string; accounts: Account[]; others: Row[] }

type Found = { p: Project; label: string; repo?: string; lack?: Lack; why?: string; at?: Installation }

const rowLabel = (p: Project, r: WorkspaceRepo) => isMultiRepo(p) ? `${p.name} · ${r.name}` : p.name

/** Whether the app can really write to each repository of a workspace: it asks for the token that the work needs. */
async function lookRepo(p: Project, r: WorkspaceRepo): Promise<Found> {
  const label = rowLabel(p, r)
  const repo = nameOf(r.url)
  if (!repo) return { p, label, lack: "foreign", why: "This repository is not at GitHub." }
  try {
    await appToken(repo, "write")
    return { p, label, repo }
  } catch (e) {
    const no = e instanceof NoToken ? e : new NoToken("quiet", "GitHub does not answer right now.")
    return { p, label, repo, lack: no.lack, why: no.message, at: no.at }
  }
}

async function lookProject(p: Project): Promise<Found[]> {
  return Promise.all(projectRepos(p).map(r => lookRepo(p, r)))
}

/** Numbers of GitHub for accounts and repositories never change, and the install page needs them to choose for the owner. */
const numbers = new Map<string, number>()
async function number(path: string) {
  const have = numbers.get(path)
  if (have) return have
  const key = path.startsWith("/repos/") ? secret("GITHUB_TOKEN") : undefined
  let r = await ask(path, { token: key }).catch(() => undefined)
  // A key that has ended hides even what everybody may see.
  if (key && r?.status !== 200) r = await ask(path).catch(() => undefined)
  if (r?.status !== 200 || !Number.isSafeInteger(r.data?.id)) return
  numbers.set(path, r.data.id)
  return r.data.id as number
}

/** The page of GitHub that installs the app, with the account and, when they can be known, the repositories chosen already. */
async function installPage(slug: string, account: string, repos: string[]) {
  const base = `${web()}/apps/${slug}/installations/new`, [target, ...ids] = await Promise.all([number(`/users/${account}`), ...repos.map(r => number(`/repos/${r}`))])
  if (!target) return { url: base, chosen: false }
  const q = new URLSearchParams({ suggested_target_id: `${target}` })
  const chosen = ids.every(id => id !== undefined)
  if (chosen) for (const id of ids) q.append("repository_ids[]", `${id}`)
  return { url: `${base}/permissions?${q}`, chosen }
}
const short = (repo = "") => repo.split("/")[1] ?? repo
const list = (names: string[]) => new Intl.ListFormat("en").format(names)

async function account(slug: string, name: string, found: Found[]): Promise<Account> {
  const rows = found.map(({ p, label, repo, lack, why }): Row => ({ id: p.id, name: label, repo, works: !lack, why }))
  const bad = found.find(f => f.lack && f.lack !== "quiet"), wanted = found.map(f => f.repo!)
  const out: Account = { account: bad?.at?.account ?? name, works: !found.some(f => f.lack), rows }
  if (!bad) return out
  const repos = [...new Set(wanted)], names = list(repos.map(short))
  switch (bad.lack) {
    case "not-installed": case "waits": {
      const to = await installPage(slug, name, repos)
      out.hint = bad.lack === "waits" ? "As soon as they did, it shows here by itself."
        : to.chosen ? `GitHub has ${names} chosen already. Tap Install there.` : `At GitHub choose “Only select repositories”, then ${names}, and tap Install.`
      out.fix = { label: bad.lack === "waits" ? "Look at GitHub" : `Install on ${out.account}`, url: to.url }
      break
    }
    case "not-chosen": {
      const missing = list([...new Set(found.filter(f => f.lack === "not-chosen").map(f => short(f.repo)))])
      out.fix = { label: `Choose ${missing}`, url: bad.at?.page ?? `${web()}/apps/${slug}/installations/new` }
      out.hint = `At GitHub choose ${missing} under “Repository access”, and tap Save.`
      break
    }
    case "off": out.fix = { label: `Switch on at ${out.account}`, url: bad.at?.page }; out.hint = "At GitHub tap Unsuspend."; break
    case "rights": out.fix = { label: "Allow it at GitHub", url: bad.at?.page }; out.hint = "GitHub asks there for the rights that Ichor needs."; break
    case "moved": out.fix = { label: "Correct the address", workspace: bad.p.id }; break
  }
  return out
}

async function state(me: Me): Promise<State> {
  const gods = (me.owner ? all("project") : godsOf(me)).filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))
  const app = known()
  if (!me.owner) {
    const found = app ? await Promise.all(gods.map(lookProject)) : []
    return { role: "member", rows: gods.map((p, i) => ({ id: p.id, name: p.name, works: !!app && found[i]!.every(f => !f.lack) })) }
  }
  const out: Extract<State, { role: "owner" }> = {
    role: "owner", accounts: [], others: [],
    ...(blocked && { blocked }),
    ...(app && { app: { name: app.name, owner: app.owner, page: `${web()}/settings/apps/${app.slug}` } }),
  }
  const found: Found[] = app
    ? (await Promise.all(gods.map(lookProject))).flat()
    : gods.flatMap(p => projectRepos(p).map(r => ({ p, label: rowLabel(p, r), repo: nameOf(r.url), lack: "no-app" as const })))
  out.others = found.filter(f => !f.repo).map(({ p, label, why }) => ({ id: p.id, name: label, works: false, why: why ?? "This repository is not at GitHub." }))
  const at = found.filter(f => f.repo)
  if (!app) return out
  if (at.some(f => f.lack === "gone")) return { ...out, gone: true }
  if (at.some(f => f.lack === "quiet")) out.quiet = true
  const by = Map.groupBy(at, f => f.repo!.split("/")[0]!.toLowerCase())
  out.accounts = await Promise.all([...by].map(([, f]) => account(app.slug, f[0]!.repo!.split("/")[0]!, f)))
  // What works needs nobody, so it comes last.
  out.accounts.sort((a, b) => Number(a.works) - Number(b.works) || a.account.localeCompare(b.account))
  return out
}

// --- Making the app ---

/** Names are taken once for all of GitHub, by apps and by accounts. The owner can write another one there. */
async function freeName() {
  const names = ["Ichor Gods", "Ichor Quests", "My Ichor Gods"]
  for (const name of names) {
    const slug = name.toLowerCase().replaceAll(" ", "-")
    const taken = await Promise.all([ask(`/apps/${slug}`), ask(`/users/${slug}`)]).then(x => x.some(r => r.status !== 404), () => undefined)
    if (taken === false) return name
    if (taken === undefined) break
  }
  return `Ichor Gods ${randomBytes(2).toString("hex")}`
}
const manifest = (name: string) => ({
  name, url: origin, description: "Lets Ichor read and write the code of the repositories you choose, and tells it when something new is there.",
  // GitHub calls an app that can be installed on more than one account public.
  public: true,
  hook_attributes: { url: `${origin}/github/hook`, active: true },
  redirect_url: `${origin}/github/made`,
  setup_url: `${origin}/github/installed`, setup_on_update: true,
  default_permissions: { contents: "write", metadata: "read" },
  default_events: ["push"],
})

const escape = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const back = (status: number, text: string, way: [string, string] = [PAGE, "Back to Ichor"]) => sorry(status, text, [], way)
const toPage = () => new Response(null, { status: 303, headers: { location: PAGE } })

/** Whether GitHub still knows the app that Ichor has. Undefined when it does not answer. */
const alive = () => ask("/app", { app: true }).then(r => r.status === 200 ? true : r.status === 401 || r.status === 404 ? false : undefined, () => undefined)

/** GitHub takes the app only as a form that the owner's browser sends. This page sends it by itself. */
async function start() {
  if (blocked) return back(400, blocked)
  if (known()) {
    const there = await alive()
    if (there !== false) return back(409, there ? "Ichor has its app already." : "GitHub does not answer right now. Try again in a minute.")
  }
  const t = token(), now = Date.now(), nonce = randomBytes(16).toString("base64"), hash = sha(t)
  statesTable.delWhere(s => s.until < now)
  statesTable.set(hash, { hash, until: now + HOUR })
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="dark"><title>Ichor</title>
<style>:root{color-scheme:dark;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}body{margin:0;min-height:100dvh;display:grid;place-content:center;justify-items:center;gap:16px;padding:24px;box-sizing:border-box;text-align:center;background:#000;color:#eceef3}p{margin:0}button{min-height:48px;padding:10px 24px;border:0;border-radius:10px;background:#d41328;color:#fff;font:inherit;font-weight:550}</style></head>
<body><p>To GitHub…</p><form method="post" action="${escape(web())}/settings/apps/new?state=${t}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest(await freeName())))}"><button>Go on to GitHub</button></form>
<script nonce="${nonce}">addEventListener("pageshow",e=>{const n=performance.getEntriesByType("navigation")[0];if(e.persisted||n&&n.type==="back_forward")location.replace(${JSON.stringify(PAGE)});else document.forms[0].submit()})</script></body></html>`
  return new Response(body, { headers: {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action ${web()}; base-uri 'none'; frame-ancestors 'none'`,
    // GitHub should see that the form comes from Ichor. The address that it is on says nothing more.
    "referrer-policy": "strict-origin",
  } })
}

/** The ways back that are being answered right now: a browser may ask twice. */
const busy = new Set<string>()

/** GitHub sends the owner back here with a code, for which it gives the keys of the new app once. */
async function made(q: URLSearchParams, self: string) {
  const given = q.get("state") ?? "", code = q.get("code") ?? "", hash = sha(given), now = Date.now()
  // It belongs to the owner and not to one sign-in: a phone may come back in another window, where one signs in again.
  const wait = statesTable.get(hash)
  if (!wait || wait.until <= now) return known() ? toPage() : back(400, "This way back from GitHub is not valid any more. Begin again in Ichor.")
  if (!/^[\w-]{10,200}$/.test(code)) return back(400, "GitHub did not make the app. Begin again in Ichor.")
  if (busy.has(hash)) return back(409, "Ichor is taking the app over. Wait a moment.")
  busy.add(hash)
  const end = () => statesTable.del(hash)
  const again = () => back(502, "The app is made, but GitHub did not give Ichor its key yet. Try again, it works for an hour.", [self, "Try again"])
  try {
    if (known() && (await alive()) !== false) { end(); return back(409, "Ichor has its app already. Delete the second one at GitHub.") }
    const r = await ask(`/app-manifests/${code}/conversions`, { method: "POST" }).catch(() => undefined)
    if (!r) return again()
    end()
    const x = r.data
    if (r.status !== 201) return back(400, "GitHub does not know this answer any more. Begin again in Ichor.")
    if (!Number.isSafeInteger(x?.id) || typeof x.pem !== "string" || typeof x.slug !== "string" || !/^[\w-]+$/.test(x.slug) || typeof x.webhook_secret !== "string" || x.webhook_secret.length < 8)
      return back(502, "GitHub gave an app without its keys. Delete it at GitHub, and begin again in Ichor.")
    // The client secret would sign people in. Ichor does not do that, so it is not kept.
    keepApp({ id: x.id, client: typeof x.client_id === "string" ? x.client_id : "", slug: x.slug, name: String(x.name ?? x.slug), owner: String(x.owner?.login ?? ""), made: Date.now(), pem: x.pem, hook: x.webhook_secret })
    console.log("GitHub: the Ichor app is made.")
    return toPage()
  } finally { busy.delete(hash) }
}

// --- What GitHub tells ---

export type Moved = { project: Project; commit: string; /** The first line of what the newest commit says. */ subject: string; /** Repository id when a multi-repo workspace repository moved. */ repo?: string }
const listeners = new Set<(m: Moved) => void>()
/** Tells as soon as the main branch of a workspace has moved at GitHub. When nothing is told, looking goes on as before. */
export function onMoved(f: (m: Moved) => void) { listeners.add(f); return () => { listeners.delete(f) } }

const took = (status = 202) => new Response(null, { status })
async function hook(r: Request, ip: string) {
  const key = hookSecret(), sign = /^sha256=([0-9a-f]{64})$/.exec(r.headers.get("x-hub-signature-256") ?? "")?.[1], id = r.headers.get("x-github-delivery") ?? ""
  const no = () => tooMany(`hook ${ip}`, 60) ? new Response("Too many tries.", { status: 429, headers: { "retry-after": "60" } }) : new Response("This is not from GitHub.", { status: 401 })
  if (!key || !sign || !/^[\w-]{8,80}$/.test(id)) return no()
  if (Number(r.headers.get("content-length") ?? 0) > HOOK_MOST) return new Response("Too much.", { status: 413 })
  const body = Buffer.from(await r.arrayBuffer())
  if (body.length > HOOK_MOST) return new Response("Too much.", { status: 413 })
  if (!timingSafeEqual(createHmac("sha256", key).update(body).digest(), Buffer.from(sign, "hex"))) return no()
  const now = Date.now()
  eventsTable.delWhere(e => e.at < now - 7 * 24 * HOUR)
  if (eventsTable.has(id) || await ensurePrivate("github_events", id)) return took(200)
  eventsTable.set(id, { id, at: now })
  let x: any
  try {
    const text = body.toString()
    x = JSON.parse(r.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") ? new URLSearchParams(text).get("payload") ?? "" : text)
  } catch { return new Response("That cannot be read.", { status: 400 }) }
  const what = r.headers.get("x-github-event") ?? ""
  if (what.startsWith("installation")) forgetAll()
  if (what === "push" && !x?.deleted && typeof x?.repository?.full_name === "string" && typeof x.ref === "string" && /^[0-9a-f]{40,64}$/.test(x.after)) {
    const pushedRepo = x.repository.full_name.toLowerCase()
    const subject = String(x.head_commit?.message ?? "").split("\n")[0]!.slice(0, 200)
    for (const project of workspacesOf(x.repository.full_name)) {
      for (const r of projectRepos(project)) {
        if (repoOf(r.url) !== pushedRepo || x.ref !== `refs/heads/${r.branch}`) continue
        for (const f of listeners) try { f({ project, commit: x.after, subject, ...(r.primary ? {} : { repo: r.id }) }) } catch (e) { console.error("GitHub:", e instanceof Error ? e.message : e) }
      }
    }
  }
  return took()
}

// --- The door ---

const wrong = (status: number, why: string) => Response.json({ wrong: why }, { status })

export async function route(r: Request, url: URL, what: string, ours: boolean, stopping: boolean, ip: string): Promise<Response> {
  const post = r.method === "POST", reads = r.method === "GET"
  if (stopping) return new Response("Ichor is restarting.", { status: 503, headers: { "retry-after": "2" } })
  if (what === "hook" && post) return hook(r, ip)
  const me = session(r)
  if (what === "state" && reads) {
    if (!me) return wrong(401, "Sign in first.")
    if (tooMany(`github ${me.id}`, 60)) return wrong(429, "That was too much at once. Wait a moment.")
    // "Look again" of the owner asks GitHub anew.
    if (me.owner && url.searchParams.has("fresh") && !tooMany(`github fresh ${me.id}`, 12)) forgetAll()
    return Response.json(await state(me))
  }
  if (tooMany(`github way ${ip}`, 20)) return new Response("Too many tries. Wait a minute.", { status: 429, headers: { "retry-after": "60" } })
  if (what === "installed" && reads) {
    // Anybody can open this address, so nothing in it is believed. Somebody else than the owner may have installed it for them.
    if (!me?.owner) return back(200, "Thank you. The Ichor app is installed, and its owner sees it.", ["/", "Open Ichor"])
    forgetAll()
    return toPage()
  }
  if (what === "made" && reads) {
    if (!me) return back(401, "Sign in to Ichor in this browser first. Then go back to this page and load it again.", ["/auth/login", "Sign in"])
    if (!me.owner) return back(403, "Only the owner can do that.")
    return made(url.searchParams, `${url.pathname}${url.search}`)
  }
  if (what === "make" && post) {
    if (!ours) return new Response("Wrong origin.", { status: 403 })
    if (!me) return back(401, "Sign in first.", ["/auth/login", "Sign in"])
    if (!me.owner) return back(403, "Only the owner can do that.")
    return start()
  }
  return new Response("Nothing here.", { status: 404 })
}
