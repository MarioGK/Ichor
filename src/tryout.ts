/**
 * Tries a project's live page in a real headless browser on an own server, or with a guarded plain fetch
 * when no browser server is available, and compares what is broken now with what was broken before.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { goodAddress, guardedGet, resolvePublic } from "./going.ts"
import { hide } from "./secret.ts"
import { allowed, room, run } from "./servers.ts"
import { all } from "./store.ts"
import type { LiveLook, Project, Server, Tried, TryCheck } from "./types.ts"

export type { LiveLook, Tried, TryCheck } from "./types.ts"
const TOTAL_MS = 40_000
const RETRY_MS = 20_000
const RETRIES = 3
const LOOK_WAIT_MS = 15_000
const PLAIN_HTML_BYTES = 2 * 1024 * 1024
const PLAIN_ASSET_BYTES = 5 * 1024 * 1024
const MAX_PLAIN_ASSETS = 20
const CACHE_OK_MS = 15 * 60_000
const CACHE_NO_MS = 10 * 60_000

const serverCache = new Map<string, { ok: boolean; at: number }>()

/** Formats one plain sentence for `saw`, at most 200 characters, hiding secrets and any session cookie. */
function cleanSaw(raw: string, cookieValue?: string): string {
  let text = raw
  if (cookieValue && cookieValue.length >= 4) text = text.replaceAll(cookieValue, "(hidden)")
  const one = hide(text).replace(/\s+/g, " ").trim()
  if (!one) return "Something went wrong on the page."
  if (one.length <= 200) return one
  return `${one.slice(0, 199).trimEnd()}…`
}

function cookieSecret(raw?: string): string | undefined {
  if (!raw) return undefined
  const first = raw.split(";")[0]?.trim() ?? ""
  if (!first) return undefined
  const eq = first.indexOf("=")
  return (eq < 0 ? first : first.slice(eq + 1)).trim() || undefined
}

/** Resolves `look.path` against the live page's origin and refuses any other origin or credentials. */
export function resolveLookUrl(origin: string, path?: string): { url: string } | { why: string } {
  let base: URL
  try { base = new URL("/", origin) } catch { return { why: "The live address is not valid." } }
  const raw = path === undefined ? "" : path.trim()
  if (!raw) return { url: base.href }
  if (raw.length > 500) return { why: "The address to look at is too long." }
  if (/[\x00-\x1f\x7f\s\\]/.test(raw)) return { why: "The address to look at is not valid." }
  let next: URL
  try { next = new URL(raw, base) } catch { return { why: "The address to look at is not valid." } }
  if (next.username || next.password) return { why: "Do not put a user name in the address." }
  if (next.origin !== base.origin || next.protocol !== base.protocol) {
    return { why: "The address to look at must stay on the same origin." }
  }
  return { url: next.href }
}

/** True when `p.live` has the same origin as `ICHOR_ORIGIN` and `ICHOR_RELEASES` is set. */
export function isOwn(p: Project): boolean {
  const releases = process.env.ICHOR_RELEASES?.trim()
  const own = process.env.ICHOR_ORIGIN?.trim()
  const live = p.live?.trim()
  if (!releases || !own || !live) return false
  try {
    const a = new URL(live).origin
    const b = new URL(own).origin
    return a !== "null" && a === b
  } catch {
    return false
  }
}

function wasAlready(c: TryCheck, now: Tried, before?: Tried): boolean {
  if (!before) return false
  // `look` checks for what this quest added, so a `look` entry in `before` proves nothing.
  if (c.what === "look") return false
  const prev = before.checks.find(x => x.what === c.what)
  if (prev && !prev.ok) return true
  // A plain check before cannot know about browser-only page errors, so do not blame this quest.
  if (c.what === "page" && now.how === "browser" && before.how === "plain") return true
  return false
}

/** `saw` of what fails now and did not fail before. */
export function broken(now: Tried, before?: Tried): string[] {
  return now.checks.filter(c => !c.ok && !wasAlready(c, now, before)).map(c => c.saw)
}

/** `saw` of what fails now and failed before too. */
export function already(now: Tried, before?: Tried): string[] {
  return now.checks.filter(c => !c.ok && wasAlready(c, now, before)).map(c => c.saw)
}

// --- Plain fallback (guarded fetch of HTML and its own scripts and styles) ---

function mimeOf(contentType: string): string {
  return contentType.split(";")[0]?.trim().toLowerCase() ?? ""
}

function htmlHasContent(html: string): boolean {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "")
  if (!withoutComments.trim()) return false
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(withoutComments)
  const area = bodyMatch ? bodyMatch[1]! : withoutComments
  const text = area
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (text.length > 0) return true
  // An SPA shell like `<div id="app"></div><script src=...>` has an element/script even before JS runs.
  return /<(?:div|main|section|article|header|nav|h[1-6]|p|form|canvas|svg|img|script)\b/i.test(area)
}

function decodeAttr(val: string): string {
  return val.replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;/g, "'").trim()
}

function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(tag))) {
    const k = m[1]!.toLowerCase()
    const v = m[2] ?? m[3] ?? m[4] ?? ""
    out[k] = decodeAttr(v)
  }
  return out
}

function ownAssets(html: string, docUrl: string): { url: string; path: string; kind: "script" | "style" }[] {
  const base = new URL(docUrl)
  const clean = html.replace(/<!--[\s\S]*?-->/g, "")
  const seen = new Set<string>()
  const out: { url: string; path: string; kind: "script" | "style" }[] = []
  const add = (raw: string | undefined, kind: "script" | "style") => {
    if (!raw || out.length >= MAX_PLAIN_ASSETS) return
    let u: URL
    try { u = new URL(raw, base) } catch { return }
    if (u.origin !== base.origin || u.protocol !== "https:") return
    u.hash = ""
    if (seen.has(u.href)) return
    seen.add(u.href)
    out.push({ url: u.href, path: u.pathname || "/", kind })
  }
  for (const m of clean.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = parseAttrs(m[1] ?? "")
    add(attrs.src, "script")
  }
  for (const m of clean.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseAttrs(m[1] ?? "")
    const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/)
    if (rels.includes("stylesheet")) add(attrs.href, "style")
  }
  return out
}

async function plainOnce(pageUrl: string): Promise<TryCheck> {
  const res = await guardedGet(pageUrl, {
    maxBytes: PLAIN_HTML_BYTES,
    timeoutMs: 12_000,
    accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
  })
  if ("why" in res) return { what: "page", ok: false, saw: cleanSaw(res.why) }
  const mime = mimeOf(res.type)
  if (mime !== "text/html" && mime !== "application/xhtml+xml") {
    return { what: "page", ok: false, saw: cleanSaw(`The page answered with ${mime || "no content type"} instead of HTML.`) }
  }
  if (!htmlHasContent(res.body)) {
    return { what: "page", ok: false, saw: "The page answered with empty HTML." }
  }
  const assets = ownAssets(res.body, res.url)
  for (const a of assets) {
    const got = await guardedGet(a.url, {
      maxBytes: PLAIN_ASSET_BYTES,
      timeoutMs: 10_000,
      accept: a.kind === "style" ? "text/css,*/*;q=0.1" : "*/*",
    })
    if ("why" in got) {
      return { what: "page", ok: false, saw: cleanSaw(`A file of the page did not load (${a.path}): ${got.why}`) }
    }
    const am = mimeOf(got.type)
    if (am === "text/html" || am === "application/xhtml+xml") {
      return { what: "page", ok: false, saw: cleanSaw(`A file of the page answered with HTML instead of ${a.kind === "style" ? "a style" : "a script"} (${a.path}).`) }
    }
    if (a.kind === "script" && !got.body.trim()) {
      return { what: "page", ok: false, saw: cleanSaw(`A script of the page was empty (${a.path}).`) }
    }
  }
  return { what: "page", ok: true, saw: "The page answered with HTML and its files." }
}

async function tryPlain(pageUrl: string, opts: { retryMs?: number; retries?: number } = {}): Promise<Tried> {
  const retryMs = opts.retryMs ?? RETRY_MS
  const retries = opts.retries ?? RETRIES
  const retryEnd = Date.now() + retryMs
  let check = await plainOnce(pageUrl)
  for (let i = 0; i < retries && !check.ok && Date.now() < retryEnd; i++) {
    const gap = Math.min(Math.max(250, Math.floor(retryMs / (retries + 1))), Math.max(0, retryEnd - Date.now()))
    if (gap <= 0) break
    await Bun.sleep(gap)
    check = await plainOnce(pageUrl)
  }
  return { at: Date.now(), how: "plain", checks: [check] }
}

// --- Self-contained Bun program sent over stdin to drive headless Chromium via CDP ---

const FIND_CHROME_FN = `
function worksAsChrome(bin) {
  if (!bin || !existsSync(bin)) return false
  try {
    if (!statSync(bin).isFile()) return false
    return Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" }).exitCode === 0
  } catch { return false }
}
function findChrome() {
  const candidates = []
  const envChrome = process.env.ICHOR_CHROME?.trim()
  if (envChrome) {
    candidates.push(envChrome)
    const w = Bun.which(envChrome)
    if (w && w !== envChrome) candidates.push(w)
  }
  for (const name of ["chromium", "google-chrome", "google-chrome-stable", "chromium-browser"]) {
    const p = Bun.which(name)
    if (p) candidates.push(p)
  }
  const homes = new Set()
  if (process.env.HOME) homes.add(process.env.HOME)
  try { homes.add(userInfo().homedir) } catch {}
  homes.add(homedir())
  const subpaths = [
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-headless-shell-linux64/chrome-headless-shell",
    "chrome-linux/headless_shell",
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
  ]
  for (const h of homes) {
    const root = join(h, ".cache", "ms-playwright")
    if (!existsSync(root)) continue
    let entries = []
    try { entries = readdirSync(root) } catch { continue }
    const dirs = entries.filter(e => e.startsWith("chromium")).sort((a, b) => {
      const aShell = a.startsWith("chromium_headless_shell") ? 1 : 0
      const bShell = b.startsWith("chromium_headless_shell") ? 1 : 0
      if (aShell !== bShell) return aShell - bShell
      const aNum = Number(a.match(/(\\d+)$/)?.[1] ?? 0)
      const bNum = Number(b.match(/(\\d+)$/)?.[1] ?? 0)
      return bNum - aNum
    })
    for (const d of dirs) {
      for (const sub of subpaths) {
        const full = join(root, d, sub)
        if (existsSync(full)) candidates.push(full)
      }
    }
  }
  const seen = new Set()
  for (const c of candidates) {
    if (seen.has(c)) continue
    seen.add(c)
    if (worksAsChrome(c)) return c
  }
  return undefined
}
`

const PROBE_PROGRAM = `
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
${FIND_CHROME_FN}
console.log(findChrome() ? "\\n@ready" : "\\n@nochrome")
`

const BROWSER_PROGRAM = `
import * as dns from "node:dns/promises"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs"
import { isIP } from "node:net"
import { homedir, tmpdir, userInfo } from "node:os"
import { basename, join, resolve } from "node:path"

${FIND_CHROME_FN}

const cfg = JSON.parse(readFileSync(3, "utf8"))
const chromeBin = findChrome()
if (!chromeBin) {
  console.log("\\n@nochrome")
  process.exit(0)
}

const pageUrlObj = new URL(cfg.url)
const pageOrigin = pageUrlObj.origin
const isHttps = pageUrlObj.protocol === "https:"
const totalMs = Math.max(4_000, Number(cfg.totalMs) || 40_000)
const retryMs = Math.max(200, Number(cfg.retryMs) || 20_000)
const retries = Math.max(0, Number(cfg.retries ?? 3))
const lookWaitMs = Math.max(200, Number(cfg.lookWaitMs) || 15_000)
const visWaitMs = Math.min(2_500, Math.max(250, Math.floor(retryMs / 2)))
const signinWaitMs = Math.min(6_000, Math.max(400, retryMs))
const uiWaitMs = Math.min(3_500, Math.max(400, Math.floor(retryMs / 2)))
const deadline = Date.now() + totalMs
const left = () => Math.max(0, deadline - Date.now() - 1_500)

function parseV4(ip) {
  if (isIP(ip) !== 4) return null
  const p = ip.split(".").map(Number)
  return p.length === 4 ? p : null
}
function publicV4(ip) {
  const p = parseV4(ip)
  if (!p) return false
  const [a, b, c] = p
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
  if (a === 192 && b === 88 && c === 99) return false
  if (a === 192 && b === 168) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}
function parseV6(raw) {
  if (!raw || raw.includes("%")) return null
  let text = raw.toLowerCase()
  const dot = text.lastIndexOf(".")
  if (dot >= 0) {
    const colon = text.lastIndexOf(":")
    if (colon < 0) return null
    const v4 = parseV4(text.slice(colon + 1))
    if (!v4) return null
    text = text.slice(0, colon + 1) + ((v4[0] << 8) | v4[1]).toString(16) + ":" + ((v4[2] << 8) | v4[3]).toString(16)
  }
  const halves = text.split("::")
  if (halves.length > 2) return null
  let groups
  if (halves.length === 1) {
    groups = halves[0].split(":")
    if (groups.length !== 8) return null
  } else {
    const l = halves[0] ? halves[0].split(":") : []
    const r = halves[1] ? halves[1].split(":") : []
    const m = 8 - l.length - r.length
    if (m < 1) return null
    groups = [...l, ...Array(m).fill("0"), ...r]
  }
  const out = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    out.push(parseInt(g, 16))
  }
  return out
}
function publicV6(ip) {
  const g = parseV6(ip)
  if (!g) return false
  if ((g[0] & 0xe000) !== 0x2000) return false
  if (g[0] === 0x2002) return false
  if (g[0] === 0x2001 && g[1] < 0x0200) return false
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false
  if (g[0] === 0x3fff && g[1] < 0x1000) return false
  return true
}
function publicIp(ip) {
  const k = isIP(ip)
  return k === 4 ? publicV4(ip) : k === 6 ? publicV6(ip) : false
}
const dnsCache = new Map()
async function hostIsPublic(hostname) {
  const bare = hostname.toLowerCase().replace(/\\.+$/, "")
  const raw = bare.startsWith("[") && bare.endsWith("]") ? bare.slice(1, -1) : bare
  if (!raw || raw === "localhost" || raw.endsWith(".localhost") || raw.endsWith(".local") || raw.endsWith(".internal")) return false
  if (bare.startsWith("[") || isIP(raw)) return publicIp(raw)
  if (dnsCache.has(raw)) return dnsCache.get(raw)
  try {
    const addrs = await dns.lookup(raw, { all: true })
    const ok = addrs.length > 0 && addrs.every(a => publicIp(a.address))
    dnsCache.set(raw, ok)
    return ok
  } catch {
    dnsCache.set(raw, false)
    return false
  }
}

function parseCookie(raw) {
  const first = String(raw || "").split(";")[0]?.trim() || ""
  if (!first) return null
  const eq = first.indexOf("=")
  if (eq < 0) return { name: isHttps ? "__Host-ichor" : "ichor", value: first }
  const name = first.slice(0, eq).trim()
  const value = first.slice(eq + 1).trim()
  return name && value ? { name, value } : null
}

function shortException(d) {
  const raw = String(d?.exception?.description || d?.exception?.value || d?.text || "script error")
  const first = raw.split("\\n")[0]?.trim() || raw
  const stripped = first.replace(/^Uncaught\\s+/i, "").replace(/^(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError):\\s*/i, "").trim()
  return (stripped || first).slice(0, 140)
}

function plainNetError(errText) {
  const e = String(errText || "").replace(/^net::/, "")
  if (e === "ERR_CONNECTION_REFUSED") return "connection refused"
  if (e === "ERR_NAME_NOT_RESOLVED") return "host could not be found"
  if (e === "ERR_CONNECTION_TIMED_OUT" || e === "ERR_TIMED_OUT") return "it took too long"
  if (e === "ERR_CONNECTION_CLOSED" || e === "ERR_EMPTY_RESPONSE") return "connection closed early"
  if (e === "ERR_CERT_AUTHORITY_INVALID" || e.startsWith("ERR_CERT_") || e.startsWith("ERR_SSL_")) return "certificate error"
  if (e === "ERR_TOO_MANY_REDIRECTS") return "too many redirects"
  return e || "connection failed"
}

const norm = s => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase()

function startupDirectory() {
  try {
    const profileDir = mkdtempSync(join(tmpdir(), "ichor-tryout-"))
    return profileDir
  } catch {
    console.log("\\n@tryout " + JSON.stringify({ error: "Browser startup failed (profile-create)." }))
    process.exit(0)
  }
}
const profileDir = startupDirectory()
let aliasDir
function removeAlias() {
  if (aliasDir) {
    try { rmSync(aliasDir, { recursive: true, force: true }); aliasDir = undefined } catch {}
  }
}
let chromeProc = null
let ws = null
let cleaned = false
let cleaning

function raceTimeout(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise(res => { timer = setTimeout(res, Math.max(0, ms)) }),
  ]).finally(() => clearTimeout(timer))
}

function cleanup() {
  if (cleaned) return cleaning
  cleaned = true
  return cleaning = stopBrowser()
}

async function stopBrowser() {
  try { ws?.close() } catch {}
  ws = null
  const p = chromeProc
  chromeProc = null
  if (p) {
    try { if (p.pid) process.kill(-p.pid, "SIGTERM") } catch {}
    try { p.kill("SIGTERM") } catch {}
    try { await raceTimeout(p.exited, 1_500) } catch {}
    // A launcher may exit before a TERM-resistant member of its detached group.
    try { if (p.pid) process.kill(-p.pid, "SIGKILL") } catch {}
    if (p.exitCode === null) {
      try { p.kill("SIGKILL") } catch {}
      try { await raceTimeout(p.exited, 500) } catch {}
    }
  }
  removeAlias()
  try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
}

function syncCleanup() {
  if (chromeProc) {
    try { if (chromeProc.pid) process.kill(-chromeProc.pid, "SIGKILL") } catch {}
    try { chromeProc.kill("SIGKILL") } catch {}
  }
  removeAlias()
  try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch {}
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { void cleanup().finally(() => process.exit(130)) })
}
process.on("exit", syncCleanup)

try {
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const args = [
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--mute-audio",
    \`--user-data-dir=\${profileDir}\`,
  ]
  // Full Chromium binds its singleton socket under TMPDIR. Keep the actual
  // data in the worker sandbox and shorten only the browser's spelling of it.
  const temp = tmpdir()
  const socket = join(temp, ".org.chromium.Chromium.scoped_dir.XXXXXX", "SingletonSocket")
  if (!isHeadlessShell && Buffer.byteLength(socket) >= (process.platform === "darwin" ? 104 : 108)) {
    try {
      aliasDir = mkdtempSync("/var/tmp/ichor-cdp-")
      const alias = join(aliasDir, "t")
      symlinkSync(resolve(temp), alias)
      process.env.TMPDIR = alias
      if (process.env.XDG_RUNTIME_DIR === temp) process.env.XDG_RUNTIME_DIR = alias
    } catch { throw new Error("Browser startup failed (profile-create).") }
  }
  // Pass the updated TMPDIR explicitly. The inherited environment can still
  // contain the worker's original long path after the version probe.
  try { chromeProc = Bun.spawn(args, { env: { ...process.env }, stdout: "pipe", stderr: "pipe", detached: true }) }
  catch { throw new Error("Browser startup failed (spawn).") }
  // Drain stdout in background so the pipe buffer never blocks Chromium.
  ;(async () => {
    try { const r = chromeProc.stdout.getReader(); while (!(await r.read()).done) {} } catch {}
  })()

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => reject(new Error("The browser did not start in time.")), Math.min(12_000, Math.max(3_000, left())))
    ;(async () => {
      const reader = chromeProc.stderr.getReader()
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value)
          const m = buf.match(/DevTools listening on (ws:\\/\\/[^\\s]+)/)
          if (m) {
            clearTimeout(timer)
            resolve(m[1])
            while (!(await reader.read()).done) {}
            return
          }
          buf = buf.slice(-2048)
        }
        clearTimeout(timer)
        reject(new Error("The browser stopped before it was ready."))
      } catch (e) {
        clearTimeout(timer)
        reject(e)
      }
    })()
  })

  ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map()
  const listeners = new Map()
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Could not connect to the browser.")), 5_000)
    ws.onopen = () => { clearTimeout(t); resolve() }
    ws.onerror = () => { clearTimeout(t); reject(new Error("Could not connect to the browser.")) }
  })
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data))
    if (typeof msg.id === "number") {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
      else p.resolve(msg.result)
      return
    }
    const set = listeners.get(\`\${msg.sessionId ?? ""}:\${msg.method}\`)
    if (set) for (const fn of set) try { fn(msg.params) } catch {}
  }
  ws.onclose = () => {
    for (const [, p] of pending) p.reject(new Error("The browser connection closed."))
    pending.clear()
  }

  const send = (method, params = {}, sessionId) => {
    const id = nextId++
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error("The browser took too long to answer.")) }, Math.min(10_000, Math.max(2_000, left() + 500)))
      pending.set(id, {
        resolve: v => { clearTimeout(t); resolve(v) },
        reject: e => { clearTimeout(t); reject(e) },
      })
      ws.send(JSON.stringify(payload))
    })
  }
  const on = (sessionId, method, fn) => {
    const key = \`\${sessionId ?? ""}:\${method}\`
    let set = listeners.get(key)
    if (!set) listeners.set(key, set = new Set())
    set.add(fn)
    return () => { set.delete(fn) }
  }

  const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true })
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId })
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true })
  const ps = (m, p = {}) => send(m, p, sessionId)

  await Promise.all([
    ps("Page.enable"),
    ps("Runtime.enable"),
    ps("Network.enable"),
    ps("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }),
    ps("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] }),
  ])

  const { frameTree } = await ps("Page.getFrameTree")
  const mainFrameId = frameTree.frame.id

  let nav = { mainReqId: "", mainStatus: null, mainFailed: null, blockedNav: null, ownAssetErrors: [], jsErrors: [], reqs: new Map() }
  const resetNav = () => {
    nav = { mainReqId: "", mainStatus: null, mainFailed: null, blockedNav: null, ownAssetErrors: [], jsErrors: [], reqs: new Map() }
  }

  if (cfg.publicOnly) {
    await ps("Fetch.enable", { patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }] })
    on(sessionId, "Fetch.requestPaused", async params => {
      const reqId = params.requestId
      const reqUrl = params.request?.url || ""
      const isMainDoc = params.resourceType === "Document" && params.frameId === mainFrameId
      let allow = false
      let blockWhy = "Redirects to non-public addresses are not allowed."
      try {
        const u = new URL(reqUrl)
        if (u.protocol !== "https:") {
          blockWhy = "Only https addresses are allowed."
        } else if (isMainDoc && u.origin !== pageOrigin) {
          blockWhy = "Redirects to another origin are not allowed."
        } else if (await hostIsPublic(u.hostname)) {
          allow = true
        } else {
          blockWhy = "Only public addresses are allowed."
        }
      } catch {
        blockWhy = "The redirect address is not valid."
      }
      if (!allow && isMainDoc && !nav.blockedNav) nav.blockedNav = blockWhy
      try {
        if (allow) await ps("Fetch.continueRequest", { requestId: reqId })
        else await ps("Fetch.failRequest", { requestId: reqId, errorReason: "AccessDenied" })
      } catch {}
    })
  }

  on(sessionId, "Network.requestWillBeSent", params => {
    nav.reqs.set(params.requestId, { url: params.request?.url || "", type: params.type || "" })
    if (params.frameId === mainFrameId && params.type === "Document") nav.mainReqId = params.requestId
  })
  on(sessionId, "Network.responseReceived", params => {
    if (params.requestId === nav.mainReqId || (params.frameId === mainFrameId && params.type === "Document")) {
      nav.mainStatus = params.response?.status ?? null
      return
    }
    if (params.type === "Script" || params.type === "Stylesheet") {
      try {
        const u = new URL(params.response?.url || "")
        if (u.origin === pageOrigin && (params.response?.status ?? 0) >= 400) {
          nav.ownAssetErrors.push({ path: u.pathname || "/", why: \`HTTP \${params.response.status}\` })
        }
      } catch {}
    }
  })
  on(sessionId, "Network.loadingFailed", params => {
    if (params.canceled) return
    if (params.requestId === nav.mainReqId) {
      nav.mainFailed = params.errorText || "connection failed"
      return
    }
    const req = nav.reqs.get(params.requestId)
    if (req && (req.type === "Script" || req.type === "Stylesheet")) {
      try {
        const u = new URL(req.url)
        if (u.origin === pageOrigin) {
          nav.ownAssetErrors.push({ path: u.pathname || "/", why: plainNetError(params.errorText) })
        }
      } catch {}
    }
  })
  on(sessionId, "Runtime.exceptionThrown", params => {
    nav.jsErrors.push(shortException(params.exceptionDetails))
  })

  const evalPage = async expr => {
    const r = await ps("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(shortException(r.exceptionDetails))
    return r.result?.value
  }
  const runInPage = (fn, ...fnArgs) =>
    evalPage("(" + fn.toString() + ")(" + fnArgs.map(a => JSON.stringify(a)).join(",") + ")")

  async function goto(url, waitMs = 8_000) {
    resetNav()
    let off = () => {}
    const loaded = new Promise(res => {
      off = on(sessionId, "Page.loadEventFired", () => { off(); res() })
    })
    const navRes = await ps("Page.navigate", { url })
    if (navRes?.errorText && !nav.mainFailed) nav.mainFailed = navRes.errorText
    await raceTimeout(loaded, Math.min(waitMs, Math.max(200, left())))
    off()
  }

  const hasVisibleContent = () => runInPage(() => {
    if (!document.body) return false
    const text = (document.body.innerText || "").replace(/\\s+/g, " ").trim()
    if (text.length > 0) return true
    for (const el of document.body.querySelectorAll("img, svg, canvas, video, input, textarea, button")) {
      const cs = getComputedStyle(el)
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue
      const r = el.getBoundingClientRect()
      if (r.width >= 8 && r.height >= 8) {
        if (el.tagName === "IMG" && !(el.complete && el.naturalWidth > 0)) continue
        return true
      }
    }
    return false
  }).catch(() => false)

  async function withRetries(fn, budgetMs = retryMs) {
    const retryEnd = Math.min(deadline - 1_500, Date.now() + budgetMs)
    let res = await fn(0)
    for (let i = 1; i <= retries && !res.ok && !res.stop && Date.now() < retryEnd; i++) {
      const gap = Math.min(Math.max(150, Math.floor(budgetMs / (retries + 1))), Math.max(0, retryEnd - Date.now()))
      if (gap <= 0) break
      await Bun.sleep(gap)
      if (Date.now() >= deadline - 1_500) break
      res = await fn(i)
    }
    return { what: res.what, ok: res.ok, saw: res.saw }
  }

  // Set session cookie before opening the page, only on the target origin.
  let cookieBad = null
  if (cfg.cookie) {
    const parsed = parseCookie(cfg.cookie)
    if (!parsed) {
      cookieBad = "The session cookie could not be read."
    } else {
      const setRes = await ps("Network.setCookie", {
        name: parsed.name,
        value: parsed.value,
        url: pageOrigin + "/",
        path: "/",
        secure: isHttps,
        httpOnly: true,
        sameSite: "Lax",
      })
      if (!setRes?.success) cookieBad = "The browser refused the session cookie."
    }
  }

  const checks = []

  // 1. page check
  const pageCheck = await withRetries(async () => {
    await goto(cfg.url, 8_000)
    if (nav.blockedNav) return { what: "page", ok: false, stop: true, saw: nav.blockedNav }
    if (nav.mainFailed) return { what: "page", ok: false, saw: \`The page did not load (\${plainNetError(nav.mainFailed)}).\` }
    if (nav.mainStatus === null) return { what: "page", ok: false, saw: "The page did not answer." }
    if (nav.mainStatus >= 400) return { what: "page", ok: false, saw: \`The page answered with HTTP \${nav.mainStatus}.\` }

    // Wait briefly for client apps to mount and render something visible.
    const visEnd = Math.min(deadline - 1_500, Date.now() + visWaitMs)
    let visible = await hasVisibleContent()
    while (!visible && Date.now() < visEnd && nav.jsErrors.length === 0) {
      await Bun.sleep(80)
      visible = await hasVisibleContent()
    }
    // Brief settle so mount-time script errors surface.
    await Bun.sleep(Math.min(150, Math.max(0, left())))
    if (!visible) visible = await hasVisibleContent()

    if (!visible) {
      if (nav.jsErrors.length) return { what: "page", ok: false, saw: \`The page stays empty: '\${nav.jsErrors[0]}'.\` }
      if (nav.ownAssetErrors.length) return { what: "page", ok: false, saw: \`The page stays empty: \${nav.ownAssetErrors[0].path} did not load (\${nav.ownAssetErrors[0].why}).\` }
      return { what: "page", ok: false, saw: "The page stayed empty." }
    }
    if (nav.jsErrors.length) return { what: "page", ok: false, saw: \`The page had an error: '\${nav.jsErrors[0]}'.\` }
    if (nav.ownAssetErrors.length) return { what: "page", ok: false, saw: \`A file of the page did not load: \${nav.ownAssetErrors[0].path} (\${nav.ownAssetErrors[0].why}).\` }
    return { what: "page", ok: true, saw: "The page opened without errors." }
  })
  checks.push(pageCheck)

  // 2, 3, 4. signin, chat, board — only when a session cookie was given (Ichor itself).
  const canInspectApp = pageCheck.ok || (nav.mainStatus !== null && nav.mainStatus < 400 && !nav.mainFailed && !nav.blockedNav)
  if (cfg.cookie && canInspectApp && left() > 500) {
    const signinCheck = cookieBad
      ? { what: "signin", ok: false, saw: cookieBad }
      : await withRetries(async attempt => {
          if (attempt > 0) await goto(cfg.url, 6_000)
          const waitEnd = Math.min(deadline - 1_500, Date.now() + signinWaitMs)
          while (Date.now() < waitEnd) {
            const st = await runInPage(() => {
              const lockedNotice = !!document.querySelector(".notices a[href='/auth/login']")
              const gateLogin = !!document.querySelector("a[href='/auth/login']")
              const app = !!document.querySelector(".app")
              const gate = document.querySelector(".gate")
              const noRoom = !!(gate && gate.querySelector(".hello"))
              return { app, gateLogin, lockedNotice, noRoom }
            }).catch(() => ({ app: false, gateLogin: false, lockedNotice: false, noRoom: false }))
            if (st.app && !st.lockedNotice) return { what: "signin", ok: true, saw: "Signing in worked." }
            if (st.gateLogin || st.lockedNotice) return { what: "signin", ok: false, saw: "The page asked to sign in instead of opening." }
            if (st.noRoom) return { what: "signin", ok: false, saw: "Signed in, but the page showed no workspace or room." }
            await Bun.sleep(100)
          }
          if (nav.jsErrors.length) return { what: "signin", ok: false, saw: \`The signed-in page failed: '\${nav.jsErrors[0]}'.\` }
          return { what: "signin", ok: false, saw: "The signed-in page did not open in time." }
        })
    checks.push(signinCheck)

    // Ichor names the God whose pages it wants to see.
    const toPlace = async view => { if (cfg.space) await evalPage("location.hash = " + JSON.stringify("w/" + cfg.space + "/" + view)).catch(() => {}) }
    if (signinCheck.ok && left() > 500) {
      const chatCheck = await withRetries(async attempt => {
        if (attempt > 0) await goto(cfg.url, 6_000)
        await toPlace("chat")
        const errBefore = nav.jsErrors.length
        const waitEnd = Math.min(deadline - 1_500, Date.now() + uiWaitMs)
        while (Date.now() < waitEnd) {
          const st = await runInPage(() => {
            const vis = el => {
              if (!el) return false
              const cs = getComputedStyle(el)
              if (cs.display === "none" || cs.visibility === "hidden") return false
              const r = el.getBoundingClientRect()
              return r.width > 0 && r.height > 0
            }
            const pane = document.querySelector("main.chatpane")
            if (!pane || !vis(pane)) {
              const row = document.querySelector(".rail .row-chat")
              if (row && vis(row)) { row.click(); return { clicked: true } }
              const noWs = !!document.querySelector("main.center .hello")
              return { pane: false, noWs }
            }
            const log = pane.querySelector("[role='log']")
            const field = pane.querySelector("form.say textarea[aria-label='Message'], form.say textarea")
            const archived = !!pane.querySelector(".archived-bar")
            return { pane: true, log: vis(log), field: vis(field), archived }
          }).catch(() => ({ pane: false }))
          if (nav.jsErrors.length > errBefore) {
            return { what: "chat", ok: false, saw: \`Opening the chat hit an error: '\${nav.jsErrors[errBefore]}'.\` }
          }
          if (st.pane && st.log && st.field) return { what: "chat", ok: true, saw: "The workspace chat and message field opened." }
          if (st.noWs) return { what: "chat", ok: false, saw: "There is no open workspace to check the chat." }
          if (st.pane && st.archived) return { what: "chat", ok: false, saw: "The open workspace is archived and has no message field." }
          await Bun.sleep(100)
        }
        return { what: "chat", ok: false, saw: "The workspace chat or its message field did not appear." }
      })
      checks.push(chatCheck)

      if (left() > 500) {
        const boardCheck = await withRetries(async attempt => {
          if (attempt > 0) await goto(cfg.url, 6_000)
          await toPlace("board")
          const errBefore = nav.jsErrors.length
          const waitEnd = Math.min(deadline - 1_500, Date.now() + uiWaitMs)
          let clicked = false
          while (Date.now() < waitEnd) {
            if (!clicked) {
              clicked = await runInPage(() => {
                const vis = el => {
                  if (!el) return false
                  const cs = getComputedStyle(el)
                  if (cs.display === "none" || cs.visibility === "hidden") return false
                  const r = el.getBoundingClientRect()
                  return r.width > 0 && r.height > 0
                }
                const tabBtns = [...document.querySelectorAll(".tabbar button")]
                const tab = tabBtns.find(b => !b.disabled && (b.textContent || "").trim().toLowerCase().startsWith("quests"))
                if (tab && vis(tab)) { tab.click(); return true }
                const toBoard = document.querySelector("button.to-board")
                if (toBoard && vis(toBoard)) { toBoard.click(); return true }
                return !!document.querySelector("aside[aria-label='Quest board']")
              }).catch(() => false)
            }
            const st = await runInPage(() => {
              const vis = el => {
                if (!el) return false
                const cs = getComputedStyle(el)
                if (cs.display === "none" || cs.visibility === "hidden") return false
                const r = el.getBoundingClientRect()
                return r.width > 0 && r.height > 0
              }
              const aside = document.querySelector("aside[aria-label='Quest board']")
              if (!vis(aside)) return { open: false }
              const hasQuests = vis(aside.querySelector(".board-quests, .gb-panel"))
              const hasEmpty = vis(aside.querySelector(".nothing"))
              return { open: true, hasQuests, hasEmpty }
            }).catch(() => ({ open: false }))
            if (nav.jsErrors.length > errBefore) {
              return { what: "board", ok: false, saw: \`Opening the quest board hit an error: '\${nav.jsErrors[errBefore]}'.\` }
            }
            if (st.open && (st.hasQuests || st.hasEmpty)) return { what: "board", ok: true, saw: "The quest board opened." }
            await Bun.sleep(100)
          }
          if (!clicked) return { what: "board", ok: false, saw: "Could not find the Quests button to open the board." }
          return { what: "board", ok: false, saw: "The quest board did not show quests or its empty state." }
        })
        checks.push(boardCheck)
      }
    }
  }

  // 5. look — only when lookWords is given.
  if (cfg.lookWords && norm(cfg.lookWords)) {
    const want = norm(cfg.lookWords)
    const shortWords = cfg.lookWords.replace(/\\s+/g, " ").trim().slice(0, 80)
    const targetUrl = cfg.lookUrl || cfg.url
    const targetObj = new URL(targetUrl)
    const targetLabel = (targetObj.pathname || "/") + (targetObj.hash || "")

    const checkWords = () => runInPage(needle => {
      const text = (document.body?.innerText || "").replace(/\\s+/g, " ").trim().toLowerCase()
      return text.includes(needle)
    }, want).catch(() => false)

    const lookStart = Date.now()
    const lookBudgetEnd = Math.min(deadline - 1_500, lookStart + Math.max(lookWaitMs, retryMs))
    let lookResult = { what: "look", ok: false, saw: \`Did not find "\${shortWords}" on the page.\` }

    for (let attempt = 0; attempt <= retries && Date.now() < lookBudgetEnd; attempt++) {
      const curHref = await evalPage("location.href").catch(() => "")
      let sameDoc = false
      try {
        const cur = new URL(curHref)
        sameDoc = cur.origin === targetObj.origin && cur.pathname === targetObj.pathname && cur.search === targetObj.search
      } catch {}

      if (attempt === 0 && sameDoc) {
        if (curHref !== targetUrl) {
          await runInPage(h => { location.hash = h }, targetObj.hash).catch(() => {})
        }
      } else {
        await goto(targetUrl, 8_000)
        if (nav.blockedNav) {
          lookResult = { what: "look", ok: false, saw: nav.blockedNav }
          break
        }
        if (nav.mainFailed) {
          lookResult = { what: "look", ok: false, saw: \`Could not open \${targetLabel} (\${plainNetError(nav.mainFailed)}).\` }
          if (Date.now() >= lookBudgetEnd) break
          await Bun.sleep(Math.min(500, Math.max(0, lookBudgetEnd - Date.now())))
          continue
        }
        if (nav.mainStatus !== null && nav.mainStatus >= 400) {
          lookResult = { what: "look", ok: false, saw: \`The page at \${targetLabel} answered with HTTP \${nav.mainStatus}.\` }
          if (Date.now() >= lookBudgetEnd) break
          await Bun.sleep(Math.min(500, Math.max(0, lookBudgetEnd - Date.now())))
          continue
        }
      }

      const sliceMs = attempt === 0
        ? Math.min(lookWaitMs, Math.max(200, lookBudgetEnd - Date.now()))
        : Math.max(200, Math.floor((lookBudgetEnd - Date.now()) / Math.max(1, retries - attempt + 1)))
      const pollEnd = Math.min(lookBudgetEnd, Date.now() + sliceMs)
      let found = await checkWords()
      while (!found && Date.now() < pollEnd) {
        await Bun.sleep(120)
        found = await checkWords()
      }
      if (found) {
        lookResult = { what: "look", ok: true, saw: \`Found "\${shortWords}" on the page.\` }
        break
      }
      lookResult = { what: "look", ok: false, saw: \`Did not find "\${shortWords}" on the page.\` }
    }
    checks.push(lookResult)
  }

  try { await send("Browser.close") } catch {}
  await cleanup()
  console.log("\\n@tryout " + JSON.stringify({ checks }))
  process.exit(0)
} catch (e) {
  await cleanup()
  console.log("\\n@tryout " + JSON.stringify({ error: e instanceof Error ? e.message : String(e) }))
  process.exit(0)
}
`

function shellFor(program: string): string {
  return `BUN=""
[ -n "\${ICHOR_BUN:-}" ] && [ -x "$ICHOR_BUN" ] && BUN="$ICHOR_BUN"
[ -n "$BUN" ] || BUN=$(command -v bun || true)
[ -n "$BUN" ] || [ ! -x "$HOME/.bun/bin/bun" ] || BUN="$HOME/.bun/bin/bun"
[ -n "$BUN" ] || [ ! -x "$HOME/.local/share/mise/shims/bun" ] || BUN="$HOME/.local/share/mise/shims/bun"
[ -n "$BUN" ] || { printf '\\n@nobun\\n'; exit 0; }
exec 3<&0
exec "$BUN" run - <<'__ICHOR_TRYOUT_PROGRAM__'
${program}
__ICHOR_TRYOUT_PROGRAM__`
}

const PROBE_SHELL = shellFor(PROBE_PROGRAM)
const BROWSER_SHELL = shellFor(BROWSER_PROGRAM)

type BrowserCfg = {
  url: string
  lookUrl?: string
  lookWords?: string
  cookie?: string
  space?: string
  publicOnly: boolean
  totalMs: number
  retryMs: number
  retries: number
  lookWaitMs: number
}

function parseBrowserOutput(
  out: string,
  cookieVal?: string,
): { kind: "ok"; checks: TryCheck[] } | { kind: "missing" } | { kind: "error"; why: string } {
  if (/^@(?:nobun|nochrome)$/m.test(out)) return { kind: "missing" }
  const m = /^@tryout (.*)$/m.exec(out)
  if (!m) return { kind: "error", why: "The browser check gave no answer." }
  try {
    const data = JSON.parse(m[1]!) as { checks?: unknown; error?: unknown }
    if (typeof data.error === "string") return { kind: "error", why: cleanSaw(data.error, cookieVal) }
    if (!Array.isArray(data.checks)) return { kind: "error", why: "The browser check gave an unreadable answer." }
    const valid = new Set<TryCheck["what"]>(["page", "signin", "chat", "board", "look"])
    const checks: TryCheck[] = []
    for (const item of data.checks) {
      if (!item || typeof item !== "object") continue
      const c = item as Record<string, unknown>
      if (typeof c.what !== "string" || !valid.has(c.what as TryCheck["what"]) || typeof c.ok !== "boolean") continue
      checks.push({ what: c.what as TryCheck["what"], ok: c.ok, saw: cleanSaw(String(c.saw ?? ""), cookieVal) })
    }
    if (!checks.length) return { kind: "error", why: "The browser check gave no results." }
    return { kind: "ok", checks }
  } catch {
    return { kind: "error", why: "The browser check gave an unreadable answer." }
  }
}

function eligibleServers(p: Project): Server[] {
  const now = Date.now()
  return all("server")
    .filter(s => !s.rented && s.on && !!s.load?.online && allowed(p, s))
    .filter(s => {
      const c = serverCache.get(s.id)
      return !c || c.ok || now - c.at > CACHE_NO_MS
    })
    .sort((a, b) => {
      const ca = serverCache.get(a.id)
      const cb = serverCache.get(b.id)
      const aOk = ca && ca.ok && now - ca.at <= CACHE_OK_MS ? 1 : 0
      const bOk = cb && cb.ok && now - cb.at <= CACHE_OK_MS ? 1 : 0
      if (aOk !== bOk) return bOk - aOk
      return room(b) - room(a)
    })
}

/** Right after a new version of Ichor started, its servers are not measured yet, and that is just when it looks. */
export async function measured(p: Project, ms = 45_000): Promise<void> {
  const unknown = () => all("server").some(s => !s.rented && s.on && !s.load && allowed(p, s))
  for (const end = Date.now() + ms; Date.now() < end && !eligibleServers(p).length && unknown(); await Bun.sleep(100));
}

async function hasBrowser(s: Server): Promise<boolean> {
  const now = Date.now()
  const cached = serverCache.get(s.id)
  if (cached && now - cached.at <= (cached.ok ? CACHE_OK_MS : CACHE_NO_MS)) return cached.ok
  const r = await run(s, PROBE_SHELL, {}, "{}", 12_000).catch(() => ({ ok: false, out: "", err: "" }))
  const ok = /^@ready$/m.test(r.out)
  if (ok || /^@(?:nobun|nochrome)$/m.test(r.out)) serverCache.set(s.id, { ok, at: Date.now() })
  return ok
}

/** Runs the browser tryout program directly on this machine. Used by tests against local made-up pages. */
export type BrowserRunOpts = {
  url: string
  look?: LiveLook
  cookie?: string
  /** The God whose chat and quests are looked at. */
  space?: string
  publicOnly?: boolean
  totalMs?: number
  retryMs?: number
  retries?: number
  lookWaitMs?: number
}

export async function runBrowserLocally(
  opts: BrowserRunOpts,
): Promise<{ ok: true; tried: Tried } | { ok: false; noChrome?: boolean; why: string }> {
  const base = new URL("/", opts.url)
  let lookUrl: string | undefined
  if (opts.look?.path !== undefined) {
    const resolved = resolveLookUrl(base.origin, opts.look.path)
    if ("why" in resolved) return { ok: false, why: resolved.why }
    lookUrl = resolved.url
  }
  const cfg: BrowserCfg = {
    url: base.href,
    ...(lookUrl ? { lookUrl } : {}),
    ...(opts.look?.words?.trim() ? { lookWords: opts.look.words.trim() } : {}),
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...(opts.space ? { space: opts.space } : {}),
    publicOnly: opts.publicOnly ?? false,
    totalMs: opts.totalMs ?? TOTAL_MS,
    retryMs: opts.retryMs ?? RETRY_MS,
    retries: opts.retries ?? RETRIES,
    lookWaitMs: opts.lookWaitMs ?? LOOK_WAIT_MS,
  }
  const local: Server = { id: "local", ssh: null, on: true }
  const r = await run(local, BROWSER_SHELL, { ICHOR_BUN: process.execPath }, JSON.stringify(cfg), cfg.totalMs + 15_000)
    .catch(e => ({ ok: false, out: "", err: e instanceof Error ? e.message : String(e) }))
  const parsed = parseBrowserOutput(r.out, cookieSecret(opts.cookie))
  if (parsed.kind === "missing") return { ok: false, noChrome: true, why: "No Bun or Chromium found." }
  if (parsed.kind === "error") return { ok: false, why: parsed.why || r.err || "The browser check failed." }
  return { ok: true, tried: { at: Date.now(), how: "browser", checks: parsed.checks } }
}

/** Tries a project's live page, with a real browser on an own server or a guarded plain fetch. Never throws. */
export async function tryPage(p: Project, x: { look?: LiveLook; cookie?: string } = {}): Promise<Tried> {
  const secretVal = cookieSecret(x.cookie)
  try {
    let clean: string
    try { clean = goodAddress(p.live ?? "") } catch (e) {
      return { at: Date.now(), how: "plain", checks: [{ what: "page", ok: false, saw: cleanSaw(e instanceof Error ? e.message : String(e), secretVal) }] }
    }
    const base = new URL("/", clean)
    let lookUrl: string | undefined
    if (x.look?.path !== undefined) {
      const resolved = resolveLookUrl(base.origin, x.look.path)
      if ("why" in resolved) {
        return { at: Date.now(), how: "plain", checks: [{ what: "look", ok: false, saw: cleanSaw(resolved.why, secretVal) }] }
      }
      lookUrl = resolved.url
    }

    const addrs = await resolvePublic(base.hostname, Date.now() + 10_000)
    if ("why" in addrs) {
      return { at: Date.now(), how: "plain", checks: [{ what: "page", ok: false, saw: cleanSaw(addrs.why, secretVal) }] }
    }

    const cfg: BrowserCfg = {
      url: base.href,
      ...(lookUrl ? { lookUrl } : {}),
      ...(x.look?.words?.trim() ? { lookWords: x.look.words.trim() } : {}),
      ...(x.cookie ? { cookie: x.cookie, space: p.id } : {}),
      publicOnly: true,
      totalMs: TOTAL_MS,
      retryMs: RETRY_MS,
      retries: RETRIES,
      lookWaitMs: LOOK_WAIT_MS,
    }
    const input = JSON.stringify(cfg)

    await measured(p)
    for (const s of eligibleServers(p)) {
      if (!(await hasBrowser(s))) continue
      const r = await run(s, BROWSER_SHELL, {}, input, TOTAL_MS + 15_000)
        .catch(() => ({ ok: false, out: "", err: "" }))
      const parsed = parseBrowserOutput(r.out, secretVal)
      if (parsed.kind === "missing") {
        serverCache.set(s.id, { ok: false, at: Date.now() })
        continue
      }
      if (parsed.kind === "ok") {
        serverCache.set(s.id, { ok: true, at: Date.now() })
        return { at: Date.now(), how: "browser", checks: parsed.checks }
      }
    }

    return await tryPlain(base.href)
  } catch (e) {
    return {
      at: Date.now(),
      how: "plain",
      checks: [{ what: "page", ok: false, saw: cleanSaw(e instanceof Error ? e.message : String(e), secretVal) }],
    }
  }
}

/** Why the follower could not even start this version of Ichor, once it has tried it twice. */
function failedStart(p: Project, commit: string): string | undefined {
  if (!isOwn(p)) return
  try {
    const f = JSON.parse(readFileSync(join(process.env.ICHOR_RELEASES!, "failed.json"), "utf8")) as { commit?: unknown; times?: unknown }
    return f.commit === commit && typeof f.times === "number" && f.times >= 2 ? "The new version did not start, so the one before runs on." : undefined
  } catch { return }
}

/** Replaceable in trials, like `probe` in going.ts. */
export const trying = { page: tryPage, own: isOwn, failed: failedStart }
