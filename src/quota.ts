/**
 * The client of the quota gateway (quota.mariogk.com). The owner sees that page itself, in a frame; Ichor reads there only how much is left,
 * for the members and for the one line above the frame. Its login and its session never leave the server.
 */
import { randomBytes } from "node:crypto"
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { session, tooMany } from "./auth.ts"
import { modelList } from "./catalog.ts"
import { isMember } from "./member.ts"
import { splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { allowedFor, limited } from "./models.ts"
import { memberQuota, PROVIDERS, runsOut, type Account, type OwnerLine, type OwnerQuota, type Room } from "./quota-member.ts"
import { accounts as listed, glm, json, readAccount, type Ask, type Listed } from "./quota-parse.ts"
import { all, home } from "./store.ts"
import type { Tier } from "./types.ts"

const LOGIN = `${home}/quota-login.json`, LAST = `${home}/quota-last.json`
const MOST = 4 * 1024 * 1024
/** Where the page of the quota is. Only the owner's page may show it in a frame, and only the owner is told. */
export const quotaPage = new URL(process.env.QUOTA_URL?.trim() || "https://quota.mariogk.com").origin

class Refused extends Error {}
class Away extends Error {}

// --- What is kept: the login, and the last numbers ---

type Login = { user: string; password: string }
type Kept = { at?: number; tried?: number; accounts: Account[] }

function keep(path: string, x: object) {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  writeFileSync(tmp, JSON.stringify(x), { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}
const kept = (path: string): Record<string, unknown> => { try { return json(readFileSync(path, "utf8")) } catch { return {} } }

function keptLogin(): Login | undefined {
  const { user, password } = kept(LOGIN)
  return typeof user === "string" && typeof password === "string" && user && password ? { user, password } : undefined
}
/** Numbers of an Ichor from before stand in another form. They are read anew. */
function keptNumbers(): Kept {
  const k = kept(LAST), fits = (r: unknown): r is Room => ["left", "reset", "hours"].every(f => Number.isFinite(json(r)[f]))
  const accounts = (Array.isArray(k.accounts) ? k.accounts as Account[] : []).filter(a => typeof a?.key === "string" && PROVIDERS.includes(a.provider) && (fits(a.now) || fits(a.week)))
    .map(a => ({ key: a.key, provider: a.provider, ...(a.off && { off: true }), ...(fits(a.now) && { now: a.now }), ...(fits(a.week) && { week: a.week }) }))
  return accounts.length ? { accounts, ...(Number.isFinite(k.at) && { at: k.at as number }), ...(Number.isFinite(k.tried) && { tried: k.tried as number }) } : { accounts: [] }
}

let login = keptLogin(), numbers = keptNumbers()
let cookie = "", refused = false, reading: Promise<void> | undefined, entering: Promise<string> | undefined
/** Counts the logins that the owner has given, so that nothing of an older one is kept. */
let turn = 0

/** Set by quota-live.ts: told on each change. */
export const live = { changed: () => {} }
export const quotaNow = () => ({ ...numbers, reads: !!login && !refused })
export const forMember = () => memberQuota(numbers.accounts, numbers.at)

const TIERS: Tier[] = ["god", "leader", "party", "judge", "helper"]
/** What Ichor knows and the page of the quota does not say: which of the models it works with have reached their limit, and what ends too early. */
export function forOwner(now = Date.now()): OwnerLine {
  const used = new Set(all("project").filter(p => !p.archived).flatMap(p => TIERS.flatMap(t => allowedFor(p, t))).map(m => splitModel(m).key))
  const spent = [...limited].filter(([m, until]) => until > now && used.has(splitModel(m).key)).map(([m, until]) => ({ name: label(m, modelList().models) || m, until })).sort((a, b) => a.until - b.until)
  // Counted from the reading itself, so that it is the same for every page. Old numbers say nothing about the pace.
  const out = numbers.at !== undefined && now - numbers.at < 30 * 60_000 ? runsOut(numbers.accounts, numbers.at) : undefined
  const { reads } = quotaNow()
  const last = reads ? undefined : forMember()
  return { reads, spent, ...(out && { out }), ...(last?.models.length && { last }) }
}

// --- Asking the gateway: no other host, a time and a size for every answer ---

async function ask(path: string, x: { body?: object; cookie?: string; ms?: number } = {}): Promise<{ status: number; body: string; headers: Headers }> {
  const most = Number(process.env.QUOTA_TIMEOUT_MS) || Infinity
  try {
    const r = await fetch(quotaPage + path, {
      method: x.body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(Math.min(x.ms ?? 18_000, most)),
      headers: { Accept: "application/json", ...(x.cookie && { Cookie: x.cookie }), ...(x.body && { "Content-Type": "application/json" }) }, ...(x.body && { body: JSON.stringify(x.body) }),
    })
    const parts: Uint8Array[] = []
    let size = 0
    const reader = r.body?.getReader()
    for (let p = await reader?.read(); p && !p.done; p = await reader?.read()) {
      if ((size += p.value.byteLength) > MOST) { void reader?.cancel(); throw new Away("too large") }
      parts.push(p.value)
    }
    // Who is not signed in is sent to the login. It never follows to anywhere.
    const out = r.status >= 300 && r.status < 400
    if (out && r.headers.get("location") !== "/login") throw new Away("sent away")
    return { status: out ? 401 : r.status, body: Buffer.concat(parts).toString(), headers: r.headers }
  } catch (e) { throw e instanceof Away ? e : new Away("no answer") }
}

async function enter({ user, password }: Login) {
  const r = await ask("/login", { body: { username: user, password }, ms: 12_000 })
  if (r.status === 401) throw new Refused("Wrong username or password.")
  if (r.status === 429) throw new Refused("Too many sign-in tries. Wait a few minutes and try again.")
  const c = r.headers.getSetCookie().map(l => l.split(";")[0]!.trim()).find(l => l.startsWith("quota_session=") && l.length > 14)
  if (r.status !== 200 || !c) throw new Away("no session")
  return c
}
/** A new session, once for all that ask at the same time: ten wrong tries close the door of the gateway. */
function inside(old = "") {
  if (!login || refused) throw new Refused("no login")
  if (cookie && cookie !== old) return cookie
  const mine = turn
  return entering ??= enter(login).then(c => { if (mine === turn) cookie = c; return c }).finally(() => { entering = undefined })
}
async function answer(path: string, body?: object): Promise<unknown> {
  const c = await inside()
  let r = await ask(path, { body, cookie: c })
  if (r.status === 401) r = await ask(path, { body, cookie: await inside(c) })
  if (r.status === 401) throw new Refused("no session")
  if (r.status !== 200) throw new Away(`${r.status}`)
  return json(r.body)
}
async function provider(x: Ask) {
  const a = json(await answer("/v0/management/api-call", x)), code = Number(a.status_code)
  if (!(code >= 200 && code < 300)) throw new Away(`${code}`)
  return a.body
}
const numbersOf = async (a: Listed) => a.provider === "zai" ? glm(await answer("/v0/zai/quota")) : readAccount(a, provider)

/** Reads every account now, or waits for the reading that runs already. An account that does not answer keeps its last numbers. */
export function readQuota(): Promise<void> {
  if (reading) return reading
  if (!login || refused) return Promise.resolve()
  const mine = turn, tried = Date.now()
  const work = (async () => {
    try {
      const list = listed(await answer("/v0/management/auth-files")), before = new Map(numbers.accounts.map(a => [a.key, a]))
      let good = true
      const accounts = await Promise.all(list.map(async (a): Promise<Account> => {
        const old = before.get(a.key), base = { key: a.key, provider: a.provider, ...(a.off && { off: true }) }
        const last = { ...base, ...(old?.now && { now: old.now }), ...(old?.week && { week: old.week }) }
        if (a.off) return last
        try { return { ...base, ...await numbersOf(a) } } catch (e) { if (e instanceof Refused) throw e; good = false; return last }
      }))
      if (mine !== turn) return
      numbers = { accounts, tried, ...(good ? { at: Date.now() } : numbers.at !== undefined && { at: numbers.at }) }
      keep(LAST, numbers)
    } catch (e) {
      if (mine !== turn) return
      numbers = { ...numbers, tried }
      if (e instanceof Refused) { refused = true; cookie = "" } else if (!(e instanceof Away)) throw e
    } finally {
      if (mine === turn) { reading = undefined; live.changed() }
    }
  })()
  return reading = work
}

// --- The page of the owner, and what a member may ask ---

/** Whether the rules that the quota page sends let Ichor's page show it in a frame. */
export function mayShow(headers: Headers, ichor: string): boolean {
  const rule = headers.get("content-security-policy")?.split(";").map(d => d.trim().split(/\s+/)).find(d => d[0]?.toLowerCase() === "frame-ancestors")
  return rule ? rule.includes(ichor) || rule.includes("*") : !headers.has("x-frame-options")
}

const no = (status: number, why: string) => Response.json({ wrong: why }, { status })

export async function route(r: Request, action: string, sameOrigin: boolean, stopping: boolean, ichor: string): Promise<Response> {
  const me = session(r)
  if (!me) return no(401, "Sign in first.")
  if (tooMany(`quota ${action} ${me.id}`, action ? 10 : 120)) return no(429, "That was too much at once. Wait a moment.")
  if (!me.owner) {
    // A member of a God sees how much is left, as Ichor read it last. They cause no reading, and get no account and no address.
    return action === "" && r.method === "GET" && isMember(me) ? Response.json(forMember()) : no(403, "Only the owner can do that.")
  }
  if (action === "" && r.method === "GET") {
    const page = await ask("/login", { ms: 8_000 }).catch(() => undefined)
    const why = page?.status !== 200 ? "away" : mayShow(page.headers, ichor) ? undefined : "refused"
    return Response.json({ url: `${quotaPage}/`, ...(why && { why }), line: forOwner() } satisfies OwnerQuota)
  }
  // The login with which Ichor itself reads the numbers. It is asked for only when the old one does not work any more.
  if (action !== "login" || r.method !== "POST") return no(404, "Nothing here.")
  if (!sameOrigin) return no(403, "Wrong origin.")
  if (stopping) return no(503, "Ichor is restarting.")
  if (Number(r.headers.get("content-length") ?? NaN) > 4096) return no(413, "That is too much.")
  const x = json((await r.text()).slice(0, 4096)), user = typeof x.user === "string" ? x.user.trim() : "", password = x.password
  if (!user || typeof password !== "string" || !password || user.length > 200 || password.length > 500) return no(400, "Enter username and password.")
  try {
    const c = await enter({ user, password })
    turn++
    login = { user, password }; cookie = c; refused = false; reading = entering = undefined
    keep(LOGIN, login)
    await readQuota()
    return Response.json(forOwner())
  } catch (e) { return e instanceof Refused ? no(400, e.message) : no(502, "Quota does not answer.") }
}
