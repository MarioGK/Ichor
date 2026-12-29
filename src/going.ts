/** A safe look at which commit an address runs right now. */
import * as dns from "node:dns/promises"
import * as https from "node:https"
import { isIP } from "node:net"

const MAX_URL = 500
const MAX_REDIRECTS = 3
const MAX_BYTES = 64 * 1024
const TIMEOUT_MS = 10_000
const COMMIT = /^[0-9a-f]{7,64}$/i

export type Going = { commit: string } | { why: string }
export type PageResult = { status: number } | { status?: number; why: string }
type Addr = { address: string; family: 4 | 6 }

const whyOf = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300)

function parseV4(ip: string): [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split(".").map(Number)
  return parts.length === 4 ? parts as [number, number, number, number] : null
}

function publicV4(ip: string): boolean {
  const p = parseV4(ip)
  if (!p) return false
  const [a, b, c] = p
  if (a === 0) return false                                // 0.0.0.0/8 unspecified
  if (a === 10) return false                               // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return false       // 100.64.0.0/10 carrier NAT
  if (a === 127) return false                              // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false                 // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return false        // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return false        // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return false        // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false      // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return false                 // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return false    // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false     // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false      // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false                               // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return true
}

function parseV6(raw: string): number[] | null {
  if (!raw || raw.includes("%")) return null
  let text = raw.toLowerCase()
  const dot = text.lastIndexOf(".")
  if (dot >= 0) {
    const colon = text.lastIndexOf(":")
    if (colon < 0) return null
    const v4 = parseV4(text.slice(colon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    text = `${text.slice(0, colon + 1)}${hi}:${lo}`
  }
  const halves = text.split("::")
  if (halves.length > 2) return null
  let groups: string[]
  if (halves.length === 1) {
    groups = halves[0]!.split(":")
    if (groups.length !== 8) return null
  } else {
    const left = halves[0] ? halves[0].split(":") : []
    const right = halves[1] ? halves[1].split(":") : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    groups = [...left, ...Array<string>(missing).fill("0"), ...right]
  }
  const out: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    out.push(parseInt(g, 16))
  }
  return out
}

function publicV6(ip: string): boolean {
  const g = parseV6(ip)
  if (!g) return false
  // Only global unicast (2000::/3) is public; this excludes unspecified, loopback, mapped, NAT64, unique local, link-local, multicast and reserved space.
  if ((g[0]! & 0xe000) !== 0x2000) return false
  if (g[0] === 0x2002) return false                        // 2002::/16 6to4
  if (g[0] === 0x2001 && g[1]! < 0x0200) return false      // 2001::/23 IETF protocol (Teredo, benchmarking, ORCHID)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false     // 2001:db8::/32 documentation
  if (g[0] === 0x3fff && g[1]! < 0x1000) return false      // 3fff::/20 documentation
  return true
}

export function publicIp(ip: string): boolean {
  const kind = isIP(ip)
  if (kind === 4) return publicV4(ip)
  if (kind === 6) return publicV6(ip)
  return false
}

const stripBrackets = (host: string) => host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host

/** Returns the clean URL, or throws a plain sentence. */
export function goodAddress(text: string): string {
  const s = typeof text === "string" ? text.trim() : ""
  if (!s) throw new Error("Give an https address.")
  if (s.length > MAX_URL) throw new Error(`That address is too long (at most ${MAX_URL} characters).`)
  if (/[\x00-\x1f\x7f\s]/.test(s)) throw new Error("That is not a valid address.")
  let u: URL
  try { u = new URL(s) } catch { throw new Error("That is not a valid address.") }
  if (u.protocol !== "https:") throw new Error("Only https addresses are allowed.")
  if (u.username || u.password || /^https:\/\/[^/?#]*@/i.test(s)) throw new Error("Do not put a user name in the address.")
  if (u.port === "0") throw new Error("That port is not valid.")
  u.hash = ""
  if (u.href.length > MAX_URL) throw new Error(`That address is too long (at most ${MAX_URL} characters).`)
  const host = u.hostname.toLowerCase()
  const bare = host.replace(/\.+$/, "")
  if (!bare) throw new Error("That is not a valid address.")
  if (bare === "localhost" || bare.endsWith(".localhost")) throw new Error("Local addresses are not allowed.")
  if (bare.endsWith(".local") || bare.endsWith(".internal")) throw new Error("Local or internal addresses are not allowed.")
  const raw = stripBrackets(bare)
  if (bare.startsWith("[") || isIP(raw)) {
    if (!publicIp(raw)) throw new Error("Only public addresses are allowed.")
  }
  return u.href
}

export async function resolvePublic(host: string, deadline: number): Promise<Addr[] | { why: string }> {
  const raw = stripBrackets(host)
  const kind = isIP(raw)
  if (kind === 4 || kind === 6) {
    return publicIp(raw) ? [{ address: raw, family: kind }] : { why: `The address ${raw} is not public.` }
  }
  const rem = deadline - Date.now()
  if (rem <= 0) return { why: "It took too long." }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const found = await Promise.race([
      dns.lookup(raw, { all: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("It took too long.")), rem) }),
    ])
    if (!found.length) return { why: `The host ${raw} could not be resolved.` }
    const addrs: Addr[] = []
    for (const a of found) {
      if (!publicIp(a.address)) return { why: `The host ${raw} resolved to a non-public address (${a.address}).` }
      addrs.push({ address: a.address, family: a.family === 6 ? 6 : 4 })
    }
    return addrs
  } catch (e) {
    return { why: `The host ${raw} could not be resolved: ${whyOf(e)}` }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function parseCommit(body: string): Going {
  const raw = body.trim()
  if (!raw) return { why: "The answer was empty." }
  if (COMMIT.test(raw)) return { commit: raw.toLowerCase() }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return { why: `That is not a commit: "${raw.slice(0, 60)}".` } }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { why: `That is not a commit: "${raw.slice(0, 60)}".` }
  const obj = parsed as Record<string, unknown>
  let seen: string | undefined, commit: string | undefined
  for (const key of ["version", "commit", "sha", "revision"]) {
    const v = obj[key]
    if (typeof v !== "string") continue
    const s = v.trim()
    if (!s) continue
    if (!COMMIT.test(s)) { seen ??= s; continue }
    const id = s.toLowerCase()
    if (commit && !commit.startsWith(id) && !id.startsWith(commit)) return { why: "The address reported conflicting commits." }
    if (!commit || id.length > commit.length) commit = id
  }
  if (commit) return { commit }
  return { why: seen ? `That is not a commit: "${seen.slice(0, 60)}".` : "No commit was found in the JSON answer." }
}

type Readiness = { commit: string; node: string }
type Hop = { status: number; location?: string; type?: string; body?: string; readiness?: Readiness } | { why: string }

export type Guarded = { status: number; type: string; body: string; url: string; readiness?: Readiness } | { why: string }
export type GuardedOpts = { maxBytes?: number; timeoutMs?: number; accept?: string; version?: boolean }

function fetchOnce(u: URL, addrs: Addr[], deadline: number, opts: { maxBytes: number; accept: string; version?: boolean }): Promise<Hop> {
  const rem = deadline - Date.now()
  if (rem <= 0) return Promise.resolve({ why: "It took too long." })
  const rawHost = stripBrackets(u.hostname)
  const servername = isIP(rawHost) ? undefined : rawHost
  const tooBig = () => opts.maxBytes === MAX_BYTES
    ? "The answer is larger than 64 KB."
    : opts.maxBytes >= 1024 * 1024
      ? `The answer is larger than ${Math.round(opts.maxBytes / (1024 * 1024))} MB.`
      : `The answer is larger than ${Math.round(opts.maxBytes / 1024)} KB.`
  return new Promise<Hop>(resolve => {
    let settled = false
    const finish = (out: Hop) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(out)
    }
    const lookup: NonNullable<https.RequestOptions["lookup"]> = (_host, reqOpts, cb) => {
      const fn = (typeof reqOpts === "function" ? reqOpts : cb) as (...a: any[]) => void
      const o = typeof reqOpts === "object" && reqOpts ? reqOpts : {}
      const list = o.family === 4 || o.family === 6 ? addrs.filter(a => a.family === o.family) : addrs
      const use = list.length ? list : addrs
      if (o.all) fn(null, use.map(a => ({ address: a.address, family: a.family })))
      else fn(null, use[0]!.address, use[0]!.family)
    }
    const req = https.request(u, {
      method: "GET",
      agent: false,
      servername,
      rejectUnauthorized: true,
      lookup,
      headers: { accept: opts.accept, "accept-encoding": "identity", "user-agent": "ichor", ...(opts.version && { "cache-control": "no-cache" }) },
    }, res => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400) {
        const location = typeof res.headers.location === "string" ? res.headers.location : undefined
        finish({ status, location })
        res.resume()
        res.destroy()
        return
      }
      if (status < 200 || status >= 300) {
        finish({ why: `The address answered with HTTP ${status}.` })
        res.resume()
        res.destroy()
        return
      }
      const type = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : ""
      const len = Number(res.headers["content-length"] ?? 0)
      if (len > opts.maxBytes) {
        finish({ why: tooBig() })
        req.destroy()
        res.destroy()
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      res.on("data", (chunk: Buffer | string) => {
        if (settled) return
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
        total += buf.length
        if (total > opts.maxBytes) {
          finish({ why: tooBig() })
          req.destroy()
          res.destroy()
          return
        }
        chunks.push(buf)
      })
      // Accept standard x-commit/x-node or a matching x-<app>-commit/x-<app>-node pair.
      // No cookies or arbitrary response headers leave the transport.
      const commitKey = Object.keys(res.headers).find(h => h === "x-commit" || /^x-[a-z0-9-]+-commit$/.test(h))
      const nodeKey = commitKey ? commitKey.replace(/-commit$/, "-node") : Object.keys(res.headers).find(h => h === "x-node" || /^x-[a-z0-9-]+-node$/.test(h))
      const commit = commitKey ? res.headers[commitKey] : undefined
      const node = nodeKey ? res.headers[nodeKey] : undefined
      const readiness = opts.version && (commit !== undefined || node !== undefined)
        ? { commit: typeof commit === "string" ? commit : "", node: typeof node === "string" ? node : "" } : undefined
      res.on("end", () => finish({ status, type, body: Buffer.concat(chunks, total).toString("utf8"), ...(readiness && { readiness }) }))
      res.on("aborted", () => finish({ why: "The connection ended before the answer was complete." }))
      res.on("error", e => finish({ why: whyOf(e) }))
    })
    const timer = setTimeout(() => {
      finish({ why: "It took too long." })
      req.destroy()
    }, rem)
    req.on("error", e => finish({ why: whyOf(e) }))
    req.end()
  })
}

/** Fetches one public https address with DNS pinning, redirect checks and a byte limit. Never throws. */
export async function guardedGet(url: string, opts: GuardedOpts = {}): Promise<Guarded> {
  let clean: string
  try { clean = goodAddress(url) } catch (e) { return { why: whyOf(e) } }
  const maxBytes = opts.maxBytes ?? MAX_BYTES
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS
  const accept = opts.accept ?? "application/json, text/plain;q=0.9"
  const deadline = Date.now() + timeoutMs
  let current = new URL(clean)
  const origin = current.origin
  const addrs = await resolvePublic(current.hostname, deadline)
  if ("why" in addrs) return addrs
  for (let hops = 0; ; hops++) {
    const r = await fetchOnce(current, addrs, deadline, { maxBytes, accept, version: opts.version })
    if ("why" in r) return r
    if (r.status >= 300 && r.status < 400) {
      if (hops >= MAX_REDIRECTS) return { why: "Too many redirects." }
      if (!r.location) return { why: `Redirect (${r.status}) without a location.` }
      let next: URL
      try { next = new URL(r.location, current) } catch { return { why: "The redirect address is not valid." } }
      try { goodAddress(next.href) } catch (e) { return { why: whyOf(e) } }
      if (next.origin !== origin) return { why: "Redirects to another origin are not allowed." }
      current = next
      continue
    }
    return { status: r.status, type: r.type ?? "", body: r.body ?? "", url: current.href, ...(r.readiness && { readiness: r.readiness }) }
  }
}

/** Asks the address which commit runs there. Never throws. */
export async function running(url: string, read = guardedGet): Promise<Going> {
  let target: string
  try { target = goodAddress(url) } catch (e) { return { why: whyOf(e) } }
  const deadline = Date.now() + TIMEOUT_MS
  let commit = "", rounds = 0
  const nodes = new Set<string>()
  for (let i = 0; i < 16; i++) {
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0) return { why: "It took too long." }
    const r = await read(target, { version: true, timeoutMs })
    if ("why" in r) return r
    if (r.status < 200 || r.status >= 300) return { why: `The address answered with HTTP ${r.status}.` }
    if (!i && !r.readiness) return parseCommit(r.body)
    // Replicated services can identify their version in readiness headers. Require two healthy
    // replicas twice on the exact configured endpoint, within one probe budget.
    const ready = r.readiness
    if (new URL(target).pathname !== "/health/ready" || r.url !== target || r.status !== 200 ||
      r.body !== "Healthy" || !ready || !/^[a-f0-9]{40}$/.test(ready.commit) || !/^[a-z0-9._-]{1,128}$/i.test(ready.node))
      return { why: "The readiness address must return Healthy, a full commit and a serving replica." }
    if (commit && commit !== ready.commit) return { why: "The serving replicas report different commits." }
    commit = ready.commit
    nodes.add(ready.node.toLowerCase())
    if (nodes.size < 2) continue
    if (++rounds === 2) return { commit }
    nodes.clear()
  }
  return { why: "Two healthy replicas have not yet confirmed the same commit twice." }
}

function fetchStatus(u: URL, addrs: Addr[], deadline: number): Promise<Hop> {
  const rem = deadline - Date.now()
  if (rem <= 0) return Promise.resolve({ why: "It took too long." })
  const rawHost = stripBrackets(u.hostname)
  const servername = isIP(rawHost) ? undefined : rawHost
  return new Promise<Hop>(resolve => {
    let settled = false
    const finish = (out: Hop) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(out)
    }
    const lookup: NonNullable<https.RequestOptions["lookup"]> = (_host, opts, cb) => {
      const fn = (typeof opts === "function" ? opts : cb) as (...a: any[]) => void
      const o = typeof opts === "object" && opts ? opts : {}
      const list = o.family === 4 || o.family === 6 ? addrs.filter(a => a.family === o.family) : addrs
      const use = list.length ? list : addrs
      if (o.all) fn(null, use.map(a => ({ address: a.address, family: a.family })))
      else fn(null, use[0]!.address, use[0]!.family)
    }
    const req = https.request(u, {
      method: "GET",
      agent: false,
      servername,
      rejectUnauthorized: true,
      lookup,
      headers: { accept: "text/html, application/json;q=0.9, */*;q=0.8", "accept-encoding": "identity", "user-agent": "ichor" },
    }, res => {
      const status = res.statusCode ?? 0
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined
      finish({ status, location })
      res.resume()
      res.destroy()
    })
    const timer = setTimeout(() => {
      finish({ why: "It took too long." })
      req.destroy()
    }, rem)
    req.on("error", e => finish({ why: whyOf(e) }))
    req.end()
  })
}

/** Opens a page on the workspace's live host (https only, public IPs only, at most 10s). Never throws. */
export async function page(targetUrl: string, liveUrl: string): Promise<PageResult> {
  if (!liveUrl) return { why: "The workspace has no live address." }
  let live: URL
  try { live = new URL(goodAddress(liveUrl)) } catch (e) { return { why: whyOf(e) } }
  const raw = typeof targetUrl === "string" ? targetUrl.trim() : ""
  if (!raw) return { why: "No page address was given." }
  let resolved: URL
  try {
    resolved = raw.startsWith("/") && !raw.startsWith("//")
      ? new URL(raw, live.origin)
      : new URL(raw)
  } catch { return { why: "That is not a valid address." } }
  let clean: string
  try { clean = goodAddress(resolved.href) } catch (e) { return { why: whyOf(e) } }
  let current = new URL(clean)
  if (current.protocol !== "https:" || current.host.toLowerCase() !== live.host.toLowerCase()) {
    return { why: `Only https addresses on ${live.host} are allowed.` }
  }
  const deadline = Date.now() + TIMEOUT_MS
  const addrs = await resolvePublic(current.hostname, deadline)
  if ("why" in addrs) return addrs
  for (let hops = 0; ; hops++) {
    const r = await fetchStatus(current, addrs, deadline)
    if ("why" in r) return r
    if (r.status >= 300 && r.status < 400) {
      if (hops >= MAX_REDIRECTS) return { status: r.status, why: "Too many redirects." }
      if (!r.location) return { status: r.status, why: `Redirect (${r.status}) without a location.` }
      let next: URL
      try { next = new URL(r.location, current) } catch { return { status: r.status, why: "The redirect address is not valid." } }
      try { goodAddress(next.href) } catch (e) { return { status: r.status, why: whyOf(e) } }
      if (next.protocol !== "https:" || next.host.toLowerCase() !== live.host.toLowerCase()) {
        return { status: r.status, why: "Redirects to another host are not allowed." }
      }
      current = next
      continue
    }
    if (r.status >= 200 && r.status < 300) return { status: r.status }
    return { status: r.status, why: `The page answered with HTTP ${r.status}.` }
  }
}

/** Replaceable in trials without weakening production checks. */
export const probe = { running, page }
