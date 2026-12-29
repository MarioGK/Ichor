import { timingSafeEqual } from "node:crypto"
import { sha, token, tooMany } from "./auth.ts"
import { forget, NoToken, repoOf, tokenFor, type Given } from "./github.ts"
import { privateTable } from "./private-store.ts"
import { projectRepos } from "./repos.ts"
import { allowed, forGods } from "./servers.ts"
import { all, get, secret } from "./store.ts"
import type { Server } from "./types.ts"

const GITHUB = (process.env.ICHOR_GITHUB_URL ?? "https://github.com").replace(/\/+$/, "")
const MODEL_MOST = 64 * 1024 * 1024
export const MOST = 256 * 1024 * 1024
const AT_ONCE = 16
const QUIET_MS = 15 * 60_000
const LIFE_MS = 60 * 60_000

type Use = "machine" | "park" | "git"
type Token = { hash: string; instance: string; use: Use; made: number; until: number }

const tokensTable = privateTable<Token>("relay_tokens")

export function issue(instance: string, use: Use = "machine", ms = LIFE_MS) {
  const t = token(), now = Date.now(), hash = sha(t)
  tokensTable.delWhere(x => x.until < now || (x.instance === instance && x.use === use))
  tokensTable.set(hash, { hash, instance, use, made: now, until: now + ms })
  sweep()
  return t
}
export function revoke(instance: string, use?: Use) {
  tokensTable.delWhere(x => x.instance === instance && (use === undefined || x.use === use))
  sweep()
}
export function revokeAll() {
  tokensTable.delWhere(x => x.use === "machine")
  sweep()
}
export function keep(instance: string) {
  const now = Date.now()
  for (const [id, x] of tokensTable.entries()) {
    if (x.instance === instance && x.use === "machine" && x.until > now && x.until < now + LIFE_MS / 2) {
      tokensTable.set(id, { ...x, until: now + LIFE_MS })
    }
  }
}

export const homeKey = (s: Server) => `own:${s.id}`
export function same(instance: string, use: Use, hash: string, ms: number) {
  const now = Date.now()
  const x = tokensTable.get(hash)
  if (!x || x.instance !== instance || x.use !== use || x.until <= now) return false
  tokensTable.set(hash, { ...x, until: now + ms })
  return true
}

function machine(t: Token): Server | undefined {
  if (t.until <= Date.now()) return
  if (t.use === "git") return all("server").find(s => s.on && forGods(s) && homeKey(s) === t.instance)
  const s = all("server").find(s => s.rented?.instance === t.instance)
  if (s?.rented?.state !== "awake" && s?.rented?.state !== "making") return
  if (t.use === "machine") {
    const settings = get("settings", "main")
    if (!settings?.rent.on || settings.rent_state?.halted) return
  }
  return s
}

function find(given: string) {
  const hash = Buffer.from(sha(given))
  let found: Token | undefined
  for (const t of tokensTable.all()) {
    const th = Buffer.from(t.hash)
    if (th.length === hash.length && timingSafeEqual(th, hash)) found = t
  }
  return found
}

type Kind = "model" | "git"
type Call = { token: Token; kind: Kind; abort: AbortController; quiet?: ReturnType<typeof setTimeout> }
const calls = new Set<Call>()

function end(c: Call) {
  clearTimeout(c.quiet)
  calls.delete(c)
}
function cut(c: Call) {
  end(c)
  c.abort.abort()
}
function touch(c: Call) {
  clearTimeout(c.quiet)
  if (calls.has(c)) c.quiet = setTimeout(() => cut(c), QUIET_MS)
}
export async function drainRelay(ms = 5_000) {
  for (const end = Date.now() + ms; calls.size > 0 && Date.now() < end;) await Bun.sleep(25)
}

export function sweep() {
  for (const c of calls) {
    const t = tokensTable.get(c.token.hash)
    if (!t || !machine(t)) cut(c)
  }
}

function begin(r: Request, t: Token, kind: Kind): Call | undefined {
  if ([...calls].filter(c => c.token.instance === t.instance && c.kind === kind).length >= AT_ONCE) return
  const c: Call = { token: t, kind, abort: new AbortController() }
  calls.add(c)
  touch(c)
  r.signal.addEventListener("abort", () => cut(c))
  return c
}

function no(kind: Kind, status: number, why: string, headers: Record<string, string> = {}) {
  if (kind === "git") return new Response(`Ichor: ${why}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } })
  const type = status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : status === 404 ? "not_found_error" : "api_error"
  return Response.json({ type: "error", error: { type, message: `Ichor: ${why}` } }, { status, headers })
}
const tooMuch = (kind: Kind) => no(kind, 413, "That is too much at once.")

function counted(body: ReadableStream<Uint8Array>, most: number, c: Call, over: () => void) {
  let size = 0
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(x, out) {
      touch(c)
      if ((size += x.byteLength) <= most) return out.enqueue(x)
      over()
      out.error(new Error("Too much."))
    },
  }))
}

const HIDDEN = Buffer.from("[hidden]")
function scrub(data: Buffer, key: Buffer): [out: Buffer, rest: Buffer] {
  const parts: Buffer[] = []
  let from = 0
  for (let at = data.indexOf(key); at >= 0; at = data.indexOf(key, from)) {
    parts.push(data.subarray(from, at), HIDDEN)
    from = at + key.length
  }
  const left = data.subarray(from)
  let n = Math.min(left.length, key.length - 1)
  while (n && !left.subarray(left.length - n).equals(key.subarray(0, n))) n--
  parts.push(left.subarray(0, left.length - n))
  return [Buffer.concat(parts), Buffer.from(left.subarray(left.length - n))]
}

function passOn(c: Call, from: Response, headers: Headers, key?: string): Response {
  if (!from.body) {
    end(c)
    return new Response(null, { status: from.status, headers })
  }
  const reader = from.body.getReader(), hide = key ? Buffer.from(key) : undefined
  let held: Buffer = Buffer.alloc(0)
  return new Response(new ReadableStream<Uint8Array>({
    start(out) { c.abort.signal.addEventListener("abort", () => { try { out.error() } catch {} }) },
    async pull(out) {
      try {
        for (;;) {
          const x = await reader.read()
          if (x.done) {
            if (held.length) out.enqueue(held)
            end(c)
            return out.close()
          }
          touch(c)
          if (!hide) return out.enqueue(x.value)
          const [now, rest] = scrub(held.length ? Buffer.concat([held, x.value]) : Buffer.from(x.value), hide)
          held = rest
          if (now.length) return out.enqueue(now)
        }
      } catch {
        cut(c)
        try { out.error() } catch {}
      }
    },
    cancel: () => cut(c),
  }), { status: from.status, headers })
}

function chosen(from: Headers, names: RegExp) {
  const to = new Headers()
  from.forEach((value, name) => { if (names.test(name)) to.set(name, value) })
  return to
}

function send(url: string, method: string, headers: Headers, body: ReadableStream<Uint8Array> | null, c: Call) {
  return fetch(url, { method, headers, body, signal: c.abort.signal, redirect: "manual", timeout: false, duplex: "half" } as RequestInit)
}
const fault = (what: string, e: unknown) => console.error(`Relay: ${what} did not answer (${(e as { code?: string }).code ?? (e as Error).name}).`)

const PATHS: Record<string, string> = { "/v1/messages": "POST", "/v1/messages/count_tokens": "POST", "/v1/models": "GET", "/v1/responses": "POST", "/v1/chat/completions": "POST" }
const ASKS = /^(content-type|content-encoding|accept|user-agent|x-app|session_id|session-id|conversation_id|thread-id|originator)$|^(anthropic|openai|x-stainless|x-claude|x-codex)-/
const TELLS = /^(content-type|retry-after|request-id|x-request-id|x-should-retry)$|^(anthropic|openai|x-ratelimit)-/

async function model(r: Request, url: URL, t: Token): Promise<Response> {
  const path = url.pathname.slice("/relay/model".length)
  if (!Object.hasOwn(PATHS, path) || PATHS[path] !== r.method) return no("model", 404, "Rented machines cannot use this.")
  const base = secret("MODEL_URL")?.replace(/\/+$/, "").replace(/\/v1$/, ""), key = secret("MODEL_KEY")
  if (!base || !key) return no("model", 503, "The model proxy is not set up (MODEL_URL, MODEL_KEY).")
  if (Number(r.headers.get("content-length") ?? 0) > MODEL_MOST) return tooMuch("model")
  const c = begin(r, t, "model")
  if (!c) return no("model", 429, `This machine has ${AT_ONCE} requests at work already.`, { "retry-after": "2", "x-ichor-limit": "machine" })

  const headers = chosen(r.headers, ASKS)
  if (r.headers.has("x-api-key")) headers.set("x-api-key", key)
  else headers.set("authorization", `Bearer ${key}`)
  headers.set("accept-encoding", "identity")
  const query = new URLSearchParams(url.search)
  query.delete("key")
  query.delete("auth_token")

  let over = false
  let from: Response
  try {
    from = await send(`${base}${path}${query.size ? `?${query}` : ""}`, r.method, headers, r.body && counted(r.body, MODEL_MOST, c, () => { over = true }), c)
  } catch (e) {
    cut(c)
    if (over) return tooMuch("model")
    if (!r.signal.aborted) fault("the model proxy", e)
    return no("model", 502, "The model proxy did not answer.")
  }
  if (from.status === 401 || from.status === 403 || (from.status >= 300 && from.status < 400)) {
    cut(c)
    return no("model", 502, `The model proxy refused Ichor (${from.status}). Look at MODEL_URL and MODEL_KEY.`)
  }
  const back = chosen(from.headers, TELLS)
  for (const [name, value] of [...back]) if (value.includes(key)) back.delete(name)
  return passOn(c, from, back, key)
}

const RESULT = { "content-type": "application/x-git-receive-pack-result" }
const RULE = "A rented machine may push only to branches that begin with ichor/."
const OWN_REF = /^refs\/(heads\/ichor|ichor\/parked)\/[\x21-\x7e]+$/
const BAD_REF = /\.\.|\/\/|@\{|[~^:?*[\\]|\/\.|\.lock(\/|$)|[/.]$/
const mine = (ref: string, use: Use) => OWN_REF.test(ref) && !BAD_REF.test(ref) && (use !== "park" || ref.startsWith("refs/ichor/parked/"))

async function commands(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let data: Buffer = Buffer.alloc(0), at = 0
  const refs: string[] = [], can: string[] = []
  const have = async (end: number) => {
    while (data.length < end) {
      const x = await reader.read()
      if (x.done) return false
      data = Buffer.concat([data, x.value])
    }
    return true
  }
  for (;;) {
    if (!(await have(at + 4))) return
    const head = data.toString("latin1", at, at + 4)
    if (!/^[0-9a-f]{4}$/i.test(head)) return
    const n = parseInt(head, 16)
    if (n === 0) return { data, refs, can }
    if (n < 5 || n > 65_520 || at + n > 1024 * 1024 || !(await have(at + n))) return
    const line = data.toString("latin1", at + 4, at + n)
    at += n
    const nul = line.indexOf("\0")
    const text = nul < 0 ? line.replace(/\n$/, "") : line.slice(0, nul)
    if (!refs.length && /^shallow ([0-9a-f]{40}|[0-9a-f]{64})$/.test(text)) continue
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([^ ]{1,1000})$/.exec(text)
    if (!m || m[1]!.length !== m[2]!.length) return
    if (nul >= 0) can.push(...line.slice(nul + 1).trim().split(" "))
    refs.push(m[3]!)
  }
}

const FLUSH = Buffer.from("0000")
function pkt(x: string | Buffer) {
  const b = Buffer.from(x)
  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b])
}

function rejected(refs: string[], can: string[], use: Use) {
  if (!can.includes("report-status") && !can.includes("report-status-v2")) return no("git", 403, RULE)
  const why = (ref: string) => mine(ref, use) ? "Ichor: refused together with the others" : `Ichor: ${RULE}`
  const report = Buffer.concat([pkt("unpack ok\n"), ...refs.map(ref => pkt(`ng ${ref.replace(/[^\x21-\x7e]/g, "?")} ${why(ref)}\n`)), FLUSH])
  if (!can.includes("side-band-64k")) return new Response(report, { headers: RESULT })
  const parts = [pkt(`\x02Ichor: ${RULE}\n`)]
  for (let i = 0; i < report.length; i += 60_000) parts.push(pkt(Buffer.concat([Buffer.from([1]), report.subarray(i, i + 60_000)])))
  return new Response(Buffer.concat([...parts, FLUSH]), { headers: RESULT })
}

async function checked(r: Request, c: Call, headers: Headers): Promise<Response | ReadableStream<Uint8Array>> {
  const packed = r.headers.get("content-encoding")?.toLowerCase() ?? "identity"
  if (!["identity", "gzip", "x-gzip"].includes(packed)) return no("git", 415, "A push is sent plain or with gzip.")
  let over = false
  let body = counted(r.body!, MOST, c, () => { over = true })
  if (packed !== "identity") {
    body = counted(body.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>), MOST, c, () => { over = true })
    headers.delete("content-encoding")
  }
  const reader = body.getReader()
  c.abort.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}))
  try {
    const x = await commands(reader)
    if (!x) return over ? tooMuch("git") : no("git", 400, "This push cannot be read, so it is not passed on.")
    const { data, refs, can } = x
    if (!refs.length) {
      return data.length === 4 && (await reader.read()).done ? new Response(null, { headers: RESULT }) : no("git", 400, "This push names no ref.")
    }
    if (!refs.every(ref => mine(ref, c.token.use))) {
      while (!(await reader.read()).done);
      return rejected(refs, can, c.token.use)
    }
    return new ReadableStream<Uint8Array>({
      start(out) { out.enqueue(data) },
      async pull(out) {
        const x = await reader.read()
        if (x.done) out.close()
        else out.enqueue(x.value)
      },
      cancel: () => void reader.cancel().catch(() => {}),
    })
  } catch {
    return over ? tooMuch("git") : no("git", 400, "This push cannot be read, so it is not passed on.")
  }
}

async function git(r: Request, url: URL, t: Token, s: Server): Promise<Response> {
  const m = /^\/relay\/git\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname)
  const service = m?.[3] === "info/refs" ? url.searchParams.get("service") : m?.[3]
  if (!m || r.method !== (m[3] === "info/refs" ? "GET" : "POST") || (service !== "git-upload-pack" && service !== "git-receive-pack"))
    return no("git", 404, "Rented machines cannot use this.")
  const [, owner, repo, what] = m, name = `${owner}/${repo}`, lower = name.toLowerCase()
  if (!all("project").some(p => projectRepos(p).some(r => repoOf(r.url) === lower) && (allowed(p, s) || (forGods(s) && !p.archived))))
    return no("git", 403, `This machine may not use ${name}. It is the repository of no workspace that the machine works for.`)
  if (t.use === "park" && service !== "git-receive-pack") return no("git", 403, "This token only saves work.")
  const use = service === "git-receive-pack" ? "write" : "read"
  let way: Given
  try {
    way = await tokenFor(name, use)
  } catch (e) {
    return no("git", 503, e instanceof NoToken ? e.message : "GitHub is not set up.")
  }
  if (!tokensTable.get(t.hash) || !machine(t)) return no("git", 403, "This token is not good here now.")
  const c = begin(r, t, "git")
  if (!c) return no("git", 429, `This machine has ${AT_ONCE} requests at work already.`, { "retry-after": "2" })

  const headers = chosen(r.headers, /^(content-type|content-encoding|accept|user-agent|git-protocol)$/)
  const sign = () => headers.set("authorization", `Basic ${Buffer.from(`x-access-token:${way.token}`).toString("base64")}`)
  sign()
  headers.set("accept-encoding", "identity")
  let body: ReadableStream<Uint8Array> | null = r.body
  if (what === "git-receive-pack") {
    if (!body) {
      end(c)
      return no("git", 400, "This push is empty.")
    }
    const x = await checked(r, c, headers)
    if (x instanceof Response) {
      end(c)
      return x
    }
    body = x
  } else if (body) body = counted(body, MOST, c, () => {})

  let from: Response
  const go = () => send(`${GITHUB}/${name}.git/${what}${what === "info/refs" ? `?service=${service}` : ""}`, r.method, headers, body, c)
  try {
    from = await go()
    if (from.status === 401 && way.by === "app") {
      forget(name)
      if (!body) {
        void from.body?.cancel().catch(() => {})
        way = await tokenFor(name, use)
        sign()
        from = await go()
      }
    }
  } catch (e) {
    cut(c)
    if (e instanceof NoToken) return no("git", 503, e.message)
    if (!r.signal.aborted) fault("GitHub", e)
    return no("git", 502, "GitHub did not answer.")
  }
  if (from.status !== 200) {
    cut(c)
    const why = from.status === 401 && way.by === "key" ? `GitHub does not know Ichor's key any more (401). ${way.why ?? ""}` : `GitHub refused ${name} (${from.status}). ${way.why ?? "Try again, or look at GitHub in the settings of Ichor."}`
    return no("git", from.status === 404 ? 404 : from.status === 401 || from.status === 403 ? 403 : 502, why)
  }
  return passOn(c, from, chosen(from.headers, /^content-type$/))
}

function given(r: Request, kind: Kind) {
  const [how = "", what = ""] = (r.headers.get("authorization") ?? "").split(" ")
  if (kind === "model") return how.toLowerCase() === "bearer" ? what : r.headers.get("x-api-key") ?? ""
  return how.toLowerCase() === "basic" ? Buffer.from(what, "base64").toString().split(":").slice(1).join(":") : ""
}

export async function relay(r: Request, url: URL, ip: string, patient: () => void): Promise<Response> {
  const kind: Kind = url.pathname.startsWith("/relay/git/") ? "git" : "model"
  const word = given(r, kind)
  if (!word) return no(kind, 401, "Send the token of your machine.", kind === "git" ? { "www-authenticate": 'Basic realm="Ichor"' } : {})
  const t = find(word), s = t && machine(t)
  if (!t || !s || (kind === "model" && t.use !== "machine")) {
    if (tooMany(`relay ${ip}`, 20)) return no(kind, 429, "Too many tries. Wait a minute.", { "retry-after": "60" })
    return no(kind, kind === "git" ? 403 : 401, "This token is not good here now.")
  }
  patient()
  if (kind === "git") return git(r, url, t, s)
  return url.pathname.startsWith("/relay/model/") ? model(r, url, t) : no("model", 404, "Nothing here.")
}
