/** Who somebody is: signing in with TerraScale, sessions, the owner's key and rate limits.
 *  Whoever gets in as owner can run agents with full rights on the owner's machines, so everything here says no in doubt. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { all, get, home, save, secret } from "./store.ts"
import type { User } from "./types.ts"

export type Me = { id: string; owner: boolean; session: string; trying?: true }

/** The address people open. Cookies, the sign-in's way back and the origin check all go by it. */
export const origin = process.env.ICHOR_ORIGIN ? new URL(process.env.ICHOR_ORIGIN).origin : ""
export const https = origin.startsWith("https://")

// Only ASCII letters change: some other letters have an ASCII one as their small form and would make two addresses equal.
const lower = (s: string) => s.trim().replace(/[A-Z]/g, c => c.toLowerCase())
const ownerEmail = lower(process.env.ICHOR_OWNER ?? "")
export const isOwnerEmail = (email: string) => ownerEmail.includes("@") && lower(email) === ownerEmail

export const sha = (s: string) => createHash("sha256").update(s).digest("hex")
export const token = () => randomBytes(32).toString("base64url")
const equal = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y) }

// --- The key: the owner's emergency link, and the bearer of agents and the CLI ---

const keyFile = `${home}/key`
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(24).toString("hex"), { mode: 0o600 })
const key = readFileSync(keyFile, "utf8").trim()
if (key.length < 24) throw new Error(`The key in ${keyFile} is too short. Delete the file and Ichor makes a new one.`)
/** A session that the link opened ends with the key that opened it. */
const byKey = `key:${sha(key).slice(0, 16)}`
const byTry = `try:${sha(key).slice(0, 16)}`
export const isKey = (a: string) => equal(a, key)
export const bearer = (r: Request) => { const h = r.headers.get("authorization") ?? ""; return h.startsWith("Bearer ") && isKey(h.slice(7)) }

// --- Sessions: a file of their own, never in the shared documents, and only the hash of each token ---

export const db = new Database(`${home}/auth.db`, { create: true })
chmodSync(`${home}/auth.db`, 0o600)
db.run("PRAGMA journal_mode = WAL")
db.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
type Row = { user: string; email: string; via: string; until: number }
const find = db.query<Row, [string]>("SELECT user, email, via, until FROM sessions WHERE hash = ?")

/** Who is signed in with this address. Only a checked address is kept with a session, so nobody gets in by claiming one. */
const byEmail = db.query<{ user: string }, [string, number]>("SELECT user FROM sessions WHERE email = ? AND via = 'ts' AND until > ? ORDER BY until DESC LIMIT 1")
export const signedInAs = (email: string) => (email ? byEmail.get(email, Date.now())?.user : undefined)

const DAYS = 30, TRY_MS = 2 * 60_000
const cookieName = (name: string) => https ? `__Host-${name}` : name
const cookie = (name: string, value: string, seconds: number) => `${cookieName(name)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${https ? "; Secure" : ""}`
const read = (r: Request, name: string) => new Bun.CookieMap(r.headers.get("cookie") ?? "").get(cookieName(name)) ?? ""

/** The session with this hash, if it still holds. Ownership is decided anew each time, by what `ICHOR_OWNER` says now. */
export function live(hash: string): Me | undefined {
  const s = find.get(hash)
  if (!s || s.until < Date.now() || (s.via !== "ts" && s.via !== byKey && s.via !== byTry)) return
  if (s.via === byTry) return { id: s.user, owner: true, session: hash, trying: true }
  return { id: s.user, owner: s.via === byKey || isOwnerEmail(s.email), session: hash }
}
export const session = (r: Request) => { const t = read(r, "ichor"); return t ? live(sha(t)) : undefined }

/** Returns the cookie of a new session. `email` is only what TerraScale has verified. */
function openSession(user: string, email: string, via: string) {
  const t = token()
  db.run("DELETE FROM sessions WHERE until < ?", [Date.now()])
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [sha(t), user, email, via, Date.now() + DAYS * 86_400_000])
  return cookie("ichor", t, DAYS * 86_400)
}
const endSession = (hash: string) => db.run("DELETE FROM sessions WHERE hash = ?", [hash])

/** Ends the session of this browser. Returns who it was, and the cookie that forgets it. */
export function logout(r: Request) {
  const me = session(r)
  if (me) endSession(me.session)
  return { me, cookie: cookie("ichor", "", 0) }
}

function keep(id: string, x: { name: string; email: string }, owner: boolean) {
  const old = get("user", id)
  const user: User = {
    id, name: x.name, email: x.email, role: owner ? "owner" : "guest", at: old?.at ?? Date.now(), seen: Date.now(),
    ...(old?.feast !== undefined && { feast: old.feast }),
    ...(old?.looked !== undefined && { looked: old.looked }),
  }
  save("user", user)
}

/** After a start: who was the owner and is not named any more is written down as a guest, because others go by that. */
export function checkOwner() {
  for (const u of all("user")) if (u.role === "owner" && u.id !== "owner" && !isOwnerEmail(u.email)) save("user", { ...u, role: "guest" })
}

/** The emergency link: whoever has the key is the owner. */
export function openKey(given: string) {
  if (!isKey(given)) return
  keep("owner", { name: "Owner", email: ownerEmail }, true)
  return openSession("owner", "", byKey)
}

/** A short-lived read-only owner session for trying a running Ichor. Writes no user document and ends with the key. */
export function openTry(): { cookie: string; until: number } {
  const t = token(), until = Date.now() + TRY_MS
  db.run("DELETE FROM sessions WHERE until < ?", [Date.now()])
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [sha(t), "ichor-try", "", byTry, until])
  return { cookie: `${cookieName("ichor")}=${t}`, until }
}

/** Ends a try session by its plain `name=value` cookie pair. */
export function endTry(pair: string): void {
  const t = new Bun.CookieMap(pair).get(cookieName("ichor")) ?? ""
  if (t) db.run("DELETE FROM sessions WHERE hash = ? AND via = ?", [sha(t), byTry])
}

// --- Rate limits ---

const hits = new Map<string, { n: number; until: number }>()
/** True when `what` was tried more than `most` times within a minute. */
export function tooMany(what: string, most: number) {
  const now = Date.now()
  if (hits.size > 10_000) for (const [k, v] of hits) if (v.until < now || hits.size > 10_000) hits.delete(k)
  const h = hits.get(what)
  if (!h || h.until < now) { hits.set(what, { n: 1, until: now + 60_000 }); return false }
  return ++h.n > most
}
/** A proxy of our own sits on this machine or in the private network. Only its word for the caller's address counts. */
const near = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd])/i
export function caller(r: Request, peer: string) {
  const forwarded = r.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
  return forwarded && near.test(peer.replace(/^::ffff:/, "")) ? forwarded : peer
}

// --- Signing in with TerraScale: authorization code with PKCE, state and nonce ---

export const base = (process.env.TS_URL ?? "https://terrascale.tech").replace(/\/+$/, "")
function client(): { client_id: string; client_secret: string } | undefined {
  try {
    const x = JSON.parse(secret("TS_OAUTH") ?? "")
    if (origin && typeof x.client_id === "string" && x.client_id && typeof x.client_secret === "string" && x.client_secret) return x
  } catch {}
}

/** A sign-in that has started is kept by the browser itself, signed, and worth nothing after ten minutes. */
type Pending = { state: string; nonce: string; verifier: string; until: number; /** The page that one wanted, checked by `wayBack`. */ to: string }
const signing = randomBytes(32)
const sign = (text: string) => createHmac("sha256", signing).update(text).digest("base64url")
function pending(r: Request): Pending | undefined {
  const [body = "", mac = ""] = read(r, "ichor-login").split(".")
  if (!body || !equal(mac, sign(body))) return
  const p = JSON.parse(Buffer.from(body, "base64url").toString()) as Pending
  return p.until > Date.now() ? p : undefined
}

const escape = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
/** A small page for what goes wrong on the way in. */
export const sorry = (status: number, text: string, cookies: string[] = [], [way, word] = ["/auth/login", "Sign in again"]) => {
  const r = new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="dark"><title>Ichor</title><style>:root{color-scheme:dark;--ground:#000;--text:#eceef3;--dim:#969cab;--blood:#d41328;--bright:#ff5565;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}*{box-sizing:border-box;margin:0;padding:0}body{min-height:100dvh;display:grid;align-content:center;justify-items:center;gap:14px;padding:24px;text-align:center;background:var(--ground);color:var(--text)}h1{font-size:26px;font-weight:600;letter-spacing:.34em;margin-right:-.34em;text-transform:uppercase}p{color:var(--dim);max-width:36ch;overflow-wrap:anywhere}a{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 20px;border-radius:10px;background:var(--blood);color:#fff;text-decoration:none;font-size:15px;font-weight:550}a:focus-visible{outline:2px solid var(--bright);outline-offset:2px}</style></head><body><h1>Ichor</h1><p>${escape(text)}</p><p><a href="${escape(way)}">${escape(word)}</a></p></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } })
  for (const c of cookies) r.headers.append("set-cookie", c)
  return r
}
function redirect(location: string, cookies: string[]) {
  const r = new Response(null, { status: 303, headers: { location } })
  for (const c of cookies) r.headers.append("set-cookie", c)
  return r
}

/** Sends the browser to TerraScale, and from there back to the page `to`. */
export function login(to = "/") {
  const c = client()
  if (!c) return sorry(503, "Signing in with TerraScale is not set up here. It needs TS_OAUTH and ICHOR_ORIGIN.")
  const p: Pending = { state: token(), nonce: token(), verifier: token(), until: Date.now() + 600_000, to }
  const body = Buffer.from(JSON.stringify(p)).toString("base64url")
  const url = new URL(`${base}/oauth/authorize`)
  url.search = new URLSearchParams({
    response_type: "code", client_id: c.client_id, redirect_uri: `${origin}/auth/callback`, scope: "openid profile email",
    state: p.state, nonce: p.nonce, code_challenge: createHash("sha256").update(p.verifier).digest("base64url"), code_challenge_method: "S256",
  }).toString()
  return redirect(url.href, [cookie("ichor-login", `${body}.${sign(body)}`, 600)])
}

/** Who else may come in. `access.ts` knows that. */
export type Door = { admits(user: string, email?: string): boolean; arrive(user: string, email: string): void }

/** TerraScale sends the browser back here. Nothing of its answers is ever logged: all of them can carry credentials. */
export async function callback(r: Request, door: Door) {
  const forget = cookie("ichor-login", "", 0)
  const c = client(), p = pending(r), q = new URL(r.url).searchParams
  const no = (text: string, status = 400) => sorry(status, text, [forget], [p && p.to !== "/" ? `/auth/login?to=${encodeURIComponent(p.to)}` : "/auth/login", "Sign in again"])
  if (!c) return no("Signing in with TerraScale is not set up here.", 503)
  if (!p) return no("The sign-in took too long, or it did not start in this browser. Try again.")
  if (!equal(q.get("state") ?? "", p.state) || (q.has("iss") && q.get("iss") !== base)) return no("This answer does not belong to your sign-in. Try again.")
  const code = q.get("code")
  if (!code) return no("TerraScale did not sign you in.")
  const failed = "TerraScale did not confirm the sign-in. Try again."
  let claims: any, info: any
  try {
    const answer = await fetch(`${base}/oauth/token`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: `${origin}/auth/callback`, code_verifier: p.verifier, client_id: c.client_id, client_secret: c.client_secret }),
    })
    if (!answer.ok) { console.error("Sign-in: the token was refused with status", answer.status); return no(failed, 502) }
    const tokens = await answer.json() as { access_token?: unknown; id_token?: unknown }
    if (typeof tokens.access_token !== "string" || typeof tokens.id_token !== "string") return no(failed, 502)
    // The token came straight from TerraScale over our own connection, so its claims count without the signature (OIDC 3.1.3.7).
    claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1] ?? "", "base64url").toString())
    const me = await fetch(`${base}/oauth/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}` }, redirect: "error", signal: AbortSignal.timeout(10_000) })
    if (!me.ok) { console.error("Sign-in: userinfo was refused with status", me.status); return no(failed, 502) }
    info = await me.json()
  } catch { console.error("Sign-in: TerraScale did not answer in a readable way."); return no(failed, 502) }

  if (claims?.iss !== base || ![claims.aud].flat().includes(c.client_id) || !(claims.exp * 1000 > Date.now()) || claims.nonce !== p.nonce
    || typeof claims.sub !== "string" || !claims.sub || info?.sub !== claims.sub) return no("This answer does not belong to your sign-in. Try again.")
  const email = typeof info.email === "string" && info.email.length <= 254 && info.email.includes("@") ? lower(info.email) : ""
  if (!email) return no("TerraScale did not send an email address.", 403)
  // The owner's address counts only when TerraScale says it is verified. Silence is enough for somebody else, "no" is not.
  const verified = info.email_verified === true
  if (info.email_verified === false || (isOwnerEmail(email) && !verified)) return no("Confirm the email address of your TerraScale account first, then sign in again.", 403)
  const owner = verified && isOwnerEmail(email)
  const id = /^[\w-]{1,64}$/.test(claims.sub) && claims.sub !== "owner" && claims.sub !== "ichor-try" ? claims.sub : `u${sha(claims.sub).slice(0, 40)}`
  if (!owner && !door.admits(id, verified ? email : "")) return no(`${email} is not invited to this Ichor. Ask the owner to add this address.`, 403)

  const name = (typeof info.name === "string" ? info.name.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 80) : "") || email.split("@")[0]!.slice(0, 80)
  keep(id, { name, email }, owner)
  // An address opens a door only when TerraScale says that it belongs to this person.
  if (verified) door.arrive(id, email)
  logout(r)
  return redirect(p.to, [forget, openSession(id, verified ? email : "", "ts")])
}
