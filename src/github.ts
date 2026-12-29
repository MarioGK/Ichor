import { createPrivateKey, createSign, randomBytes, type KeyObject } from "node:crypto"
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { all, home, secret } from "./store.ts"
import { projectRepos } from "./repos.ts"
import type { Project } from "./types.ts"

const api = () => (process.env.ICHOR_GITHUB_API ?? "https://api.github.com").replace(/\/+$/, "")
export const web = () => (process.env.ICHOR_GITHUB_URL ?? "https://github.com").replace(/\/+$/, "")
const WAIT_MS = 10_000
const SPARE_MS = 10 * 60_000
const NO_MS = 30_000

export type App = { id: number; client: string; slug: string; name: string; owner: string; made: number; pem: string; hook: string }

const file = `${home}/github-app.json`
let app: App | undefined = (() => {
  if (!existsSync(file)) return
  try { return JSON.parse(readFileSync(file, "utf8")) as App } catch { console.error("GitHub: the file of the app cannot be read.") }
})()
let signer: KeyObject | undefined

export const known = () => app && { slug: app.slug, name: app.name, owner: app.owner, made: app.made }
export const hookSecret = () => app?.hook

export function keepApp(next: App) {
  createPrivateKey(next.pem)
  const part = `${file}.${randomBytes(6).toString("hex")}`
  writeFileSync(part, JSON.stringify(next), { mode: 0o600, flag: "wx" })
  renameSync(part, file)
  app = next
  signer = undefined
  forgetAll()
}
export function dropApp() {
  rmSync(file, { force: true })
  app = signer = undefined
  forgetAll()
}

export type Lack = "no-app" | "gone" | "not-installed" | "not-chosen" | "waits" | "off" | "rights" | "moved" | "quiet" | "foreign"
export class NoToken extends Error {
  constructor(readonly lack: Lack, message: string,  readonly at?: Installation) { super(message) }
}
const quiet = () => new NoToken("quiet", "GitHub does not answer right now.")
const gone = () => new NoToken("gone", "GitHub does not know the Ichor app any more.")

export async function ask(path: string, by: { token?: string; app?: boolean; method?: string; body?: unknown } = {}): Promise<{ status: number; data: any }> {
  const bearer = by.app ? jwt() : by.token
  try {
    const r = await fetch(`${api()}${path}`, {
      method: by.method ?? "GET", redirect: "manual", signal: AbortSignal.timeout(WAIT_MS),
      headers: { accept: "application/vnd.github+json", "user-agent": "ichor", "x-github-api-version": "2022-11-28", ...(bearer && { authorization: `Bearer ${bearer}` }), ...(by.body !== undefined && { "content-type": "application/json" }) },
      ...(by.body !== undefined && { body: JSON.stringify(by.body) }),
    })
    const data = await r.json().catch(() => undefined)
    if (r.status >= 500 || r.status === 429 || (r.status === 403 && (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.has("retry-after")))) throw quiet()
    return { status: r.status, data }
  } catch (e) {
    throw e instanceof NoToken ? e : quiet()
  }
}

const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url")
function jwt() {
  if (!app) throw new NoToken("no-app", "The Ichor app is not made yet: open Settings, then GitHub.")
  signer ??= createPrivateKey(app.pem)
  const now = Math.floor(Date.now() / 1000)
  const text = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: app.client || String(app.id) })}`
  return `${text}.${createSign("RSA-SHA256").update(text).sign(signer, "base64url")}`
}
async function asApp(path: string, method?: string, body?: unknown) {
  const r = await ask(path, { app: true, method, body })
  if (r.status === 401) throw gone()
  return r
}

export type Installation = { id: number; account: string; accountId: number; all: boolean; off: boolean;  page?: string }
function installation(x: any): Installation {
  return { id: x.id, account: String(x.account?.login ?? x.account?.slug ?? ""), accountId: x.account?.id ?? 0, all: x.repository_selection === "all", off: !!x.suspended_at, page: typeof x.html_url === "string" && x.html_url.startsWith(`${web()}/`) ? x.html_url : undefined }
}
async function pages(path: string, get: (at: string) => Promise<{ status: number; data: any }>, inside?: string): Promise<any[]> {
  const out: any[] = []
  for (let page = 1; page <= 10; page++) {
    const r = await get(`${path}?per_page=100&page=${page}`)
    if (r.status === 404) throw gone()
    const list = inside ? r.data?.[inside] : r.data
    if (r.status !== 200 || !Array.isArray(list)) throw quiet()
    out.push(...list)
    if (list.length < 100) break
  }
  return out
}
export const installations = async () => (await pages("/app/installations", asApp)).map(installation)
export const waiting = async () => (await pages("/app/installation-requests", asApp)).map(x => String(x.account?.login ?? "").toLowerCase())

export async function reposOf(i: Installation): Promise<any[]> {
  const r = await asApp(`/app/installations/${i.id}/access_tokens`, "POST", { permissions: { metadata: "read" } })
  if (r.status !== 201 || typeof r.data?.token !== "string") throw quiet()
  return pages("/installation/repositories", path => ask(path, { token: r.data.token }), "repositories")
}

export const nameOf = (url: string) => /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1]
export const repoOf = (url: string) => nameOf(url)?.toLowerCase()
export const workspacesOf = (repo: string): Project[] => {
  const want = repo.toLowerCase()
  return all("project").filter(p => !p.archived && projectRepos(p).some(r => repoOf(r.url) === want))
}

export async function installationOf(repo: string): Promise<Installation> {
  const r = await asApp(`/repos/${repo}/installation`)
  if (r.status === 200) {
    const i = installation(r.data)
    if (i.off) throw new NoToken("off", `The Ichor app is switched off at ${i.account}.`, i)
    return i
  }
  if (r.status === 301) throw new NoToken("moved", `${repo} has another name at GitHub now.`)
  if (r.status !== 404) throw quiet()
  const account = repo.split("/")[0]!.toLowerCase()
  const there = (await installations()).find(i => i.account.toLowerCase() === account)
  if (there?.off) throw new NoToken("off", `The Ichor app is switched off at ${there.account}.`, there)
  if (there) throw new NoToken("not-chosen", `The Ichor app is installed on ${there.account}, but ${repo} is not among its repositories.`, there)
  if ((await waiting().catch((): string[] => [])).includes(account)) throw new NoToken("waits", `An owner of ${account} still has to approve the Ichor app.`)
  throw new NoToken("not-installed", `The Ichor app is not installed on ${account}.`)
}

export type Use = "read" | "write"
export type Given = { token: string; by: "app" | "key"; why?: string }

type Kept = { token: string; until: number } | { no: NoToken; until: number }
const kept = new Map<string, Kept>()
const making = new Map<string, Promise<string>>()
let turn = 0

export const appChange = () => turn
export function forgetAll() {
  turn++
  kept.clear()
  making.clear()
}
export function forget(repo: string) {
  for (const use of ["read", "write"]) kept.delete(`${repo.toLowerCase()} ${use}`)
}

async function make(repo: string, use: Use): Promise<{ token: string; until: number }> {
  const i = await installationOf(repo)
  const r = await asApp(`/app/installations/${i.id}/access_tokens`, "POST", { repositories: [repo.split("/")[1]], permissions: { contents: use, metadata: "read" } })
  if (r.status === 422 || r.status === 403) throw new NoToken("rights", `The Ichor app may not ${use} ${repo}.`, i)
  if (r.status === 404) throw new NoToken("not-installed", `The Ichor app is not installed on ${i.account} any more.`)
  const until = Date.parse(r.data?.expires_at)
  if (r.status !== 201 || typeof r.data?.token !== "string" || !until) throw quiet()
  return { token: r.data.token, until }
}

export function appToken(repo: string, use: Use): Promise<string> {
  const name = repo.toLowerCase(), key = `${name} ${use}`
  if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split("/").some(x => /^\.+$/.test(x))) return Promise.reject(new NoToken("foreign", "That is no repository at GitHub."))
  if (use === "write" && !workspacesOf(name).length) return Promise.reject(new NoToken("foreign", `${repo} is the repository of no workspace.`))
  const have = kept.get(key)
  if (have && "no" in have && have.until > Date.now()) return Promise.reject(have.no)
  if (have && "token" in have && have.until - SPARE_MS > Date.now()) return Promise.resolve(have.token)
  const under = making.get(key)
  if (under) return under
  const began = turn
  const next = make(repo, use).then(x => {
    if (began === turn) kept.set(key, x)
    return x.token
  }, (e: unknown) => {
    const no = e instanceof NoToken ? e : quiet()
    if (began === turn) kept.set(key, { no, until: Date.now() + (no.lack === "quiet" ? 3_000 : NO_MS) })
    throw no
  }).finally(() => { if (making.get(key) === next) making.delete(key) })
  making.set(key, next)
  return next
}

export async function tokenFor(repo: string, use: Use): Promise<Given> {
  try {
    return { token: await appToken(repo, use), by: "app" }
  } catch (e) {
    const no = e instanceof NoToken ? e : quiet()
    const key = no.lack === "foreign" ? undefined : secret("GITHUB_TOKEN")
    if (!key) throw no
    return { token: key, by: "key", why: no.message }
  }
}
export const appThere = () => !!app
export const ready = () => !!app || !!secret("GITHUB_TOKEN")
