/**
 * Small headless-Chromium page-test helper over CDP (no extra dependencies).
 *
 * Exports:
 * - `findChromium` (re-exported from `./logo-shots.ts`)
 * - `ichorCsp()`: reads Ichor's `content-security-policy` straight out of `src/main.ts` so it cannot drift.
 * - `launchPage(opts)` / `withPage(opts, fn)`: starts headless Chromium with a throwaway profile and closes
 *   everything cleanly (`withPage` always closes in `finally`).
 * - `serveModule({ entry, extraFiles, fetch, ... })`: bundles a `.ts`/`.tsx` module with `Bun.build`
 *   (`target: "browser"`), serves a minimal CSP-compliant page (with Range support on extra files) under
 *   Ichor's exact CSP, and closes via `.close()`.
 * - `startIchor({ docs, media, env, beforeStart })`: seeds a throwaway `$ICHOR_HOME/ichor.db`, spawns
 *   `src/main.ts` via `process.execPath` with `ICHOR_EMPTY=1`, reads `$ICHOR_HOME/key`, and provides
 *   `signIn(page, hash?)` through `/open/<key>` plus `.close()`.
 * - `Page` helpers: `setViewport("phone" | "desktop" | custom)` (`phone` = 390x844, touch, scale 3),
 *   `setTheme("dark" | "light")`, `goto`, `reload`, `eval`, `waitFor`, `tap`, `drag` (one-finger touch),
 *   `pinch` (two-finger pinch/move), `dragWithSecondFinger` (second finger lands mid-drag), `mouseDrag`,
 *   `penDrag` / `penTap` (`pointerType: "pen"`), `keys`, `press`, `chooseFiles` (`DOM.setFileInputFiles`),
 *   `setNetwork("offline" | "slow" | "online" | custom)` (`Network.emulateNetworkConditions`), `shot`, `cdp`.
 */
import { Database } from "bun:sqlite"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { findChromium } from "./logo-shots.ts"

export { findChromium }

const REPO = resolve(import.meta.dir, "..")

export type Point = readonly [number, number] | { readonly x: number; readonly y: number }
export type Theme = "dark" | "light"
export type Viewport =
  | "phone"
  | "desktop"
  | { width: number; height: number; scale?: number; mobile?: boolean; touch?: boolean }

export type NetworkState =
  | "online"
  | "offline"
  | "slow"
  | { offline?: boolean; latency?: number; download?: number; upload?: number }

export type ExtraFile =
  | string
  | Uint8Array
  | Blob
  | { body: string | Uint8Array | Blob; type?: string }
  | { file: string; type?: string }

export interface ModuleServer {
  url: string
  port: number
  csp: string
  close(): void
}

export interface IchorServer {
  url: string
  port: number
  home: string
  key: string
  signIn(page: Page, hash?: string): Promise<void>
  close(): Promise<void>
}

export interface KeyMods {
  ctrl?: boolean
  meta?: boolean
  alt?: boolean
  shift?: boolean
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
}

const SPECIAL_KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9 },
  Delete: { code: "Delete", vk: 46 },
  Space: { code: "Space", vk: 32, text: " " },
  " ": { code: "Space", vk: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
}

const xy = (p: Point): { x: number; y: number } =>
  Array.isArray(p) ? { x: p[0], y: p[1] } : { x: (p as { x: number; y: number }).x, y: (p as { x: number; y: number }).y }

const lerp = (a: { x: number; y: number }, b: { x: number; y: number }, t: number) => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
})

function interpolate(points: Point[], stepsPerSeg: number): { x: number; y: number }[] {
  const pts = points.map(xy)
  if (pts.length <= 1 || stepsPerSeg <= 1) return pts
  const out: { x: number; y: number }[] = [pts[0]!]
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!
    for (let s = 1; s <= stepsPerSeg; s++) out.push(lerp(a, b, s / stepsPerSeg))
  }
  return out
}

function mimeOf(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream"
}

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

let cachedCsp: string | undefined
/** Reads Ichor's Content-Security-Policy directly from `src/main.ts` so test pages match it exactly. */
export function ichorCsp(): string {
  if (cachedCsp) return cachedCsp
  const src = readFileSync(join(REPO, "src/main.ts"), "utf8")
  const m = src.match(/"content-security-policy"\s*:\s*"([^"]+)"/)
  if (!m?.[1]) throw new Error("Could not read content-security-policy from src/main.ts")
  return (cachedCsp = m[1])
}

function serveDiskFile(filePath: string, rangeHeader: string | null, type?: string): Response {
  const f = Bun.file(filePath)
  const size = f.size
  const contentType = type ?? mimeOf(filePath)
  const part = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/)
  if (part && (part[1] || part[2])) {
    const start = part[1] ? Number(part[1]) : Math.max(0, size - Number(part[2]))
    const end = part[1] && part[2] ? Math.min(Number(part[2]), size - 1) : size - 1
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } })
    }
    return new Response(f.slice(start, end + 1), {
      status: 206,
      headers: {
        "content-type": contentType,
        "accept-ranges": "bytes",
        "content-range": `bytes ${start}-${end}/${size}`,
        "cache-control": "no-store",
      },
    })
  }
  return new Response(f, {
    headers: { "content-type": contentType, "accept-ranges": "bytes", "cache-control": "no-store" },
  })
}

/** Bundles a `.ts`/`.tsx` entrypoint for the browser and serves it under Ichor's exact CSP. */
export async function serveModule(opts: {
  entry: string
  title?: string
  bodyHtml?: string
  extraFiles?: Record<string, ExtraFile>
  fetch?: (req: Request, url: URL) => Response | void | Promise<Response | void>
}): Promise<ModuleServer> {
  const csp = ichorCsp()
  const built = await Bun.build({
    entrypoints: [resolve(opts.entry)],
    target: "browser",
    publicPath: "/",
    plugins: [
      {
        name: "repo-node-modules",
        setup(build) {
          // Allow temporary test harnesses under /tmp to import repo dependencies (e.g. react, react-dom).
          build.onResolve({ filter: /^[^./]/ }, args => {
            try { return { path: Bun.resolveSync(args.path, REPO) } } catch { return undefined }
          })
        },
      },
    ],
  })
  if (!built.success) {
    const why = built.logs.map(l => l.message).join("\n")
    throw new Error(`Bun.build failed for ${opts.entry}:\n${why}`)
  }

  const assets = new Map<string, { body: Blob; type: string }>()
  let entryJs = ""
  const cssPaths: string[] = []
  for (const out of built.outputs) {
    const p = "/" + out.path.replace(/^\.\/?/, "")
    assets.set(p, { body: out, type: out.type || mimeOf(p) })
    if (out.kind === "entry-point" && p.endsWith(".js")) entryJs = p
    else if (!entryJs && p.endsWith(".js")) entryJs = p
    if (p.endsWith(".css")) cssPaths.push(p)
  }
  if (!entryJs) throw new Error(`Bun.build produced no JS entry for ${opts.entry}`)

  const links = cssPaths.map(p => `<link rel="stylesheet" href="${p}">`).join("")
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${opts.title ?? "Test"}</title>${links}<body>${opts.bodyHtml ?? '<div id="app"></div>'}<script type="module" src="${entryJs}"></script></body>`

  const extras = opts.extraFiles ?? {}
  const guard = (r: Response) => {
    if (!r.headers.has("content-security-policy")) r.headers.set("content-security-policy", csp)
    if (!r.headers.has("x-content-type-options")) r.headers.set("x-content-type-options", "nosniff")
    return r
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (opts.fetch) {
        const custom = await opts.fetch(req, url)
        if (custom) return guard(custom)
      }
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return guard(new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }))
      }
      const asset = assets.get(url.pathname)
      if (asset) {
        return guard(new Response(asset.body, { headers: { "content-type": asset.type, "cache-control": "no-store" } }))
      }
      const direct = extras[url.pathname]
      if (direct !== undefined) {
        if (typeof direct === "string") return guard(serveDiskFile(resolve(direct), req.headers.get("range")))
        if (direct instanceof Uint8Array || direct instanceof Blob) {
          const body = direct instanceof Uint8Array ? (direct as unknown as BodyInit) : direct
          return guard(new Response(body, { headers: { "content-type": mimeOf(url.pathname), "cache-control": "no-store" } }))
        }
        if ("file" in direct) return guard(serveDiskFile(resolve(direct.file), req.headers.get("range"), direct.type))
        const body = direct.body instanceof Uint8Array ? (direct.body as unknown as BodyInit) : direct.body
        return guard(new Response(body, { headers: { "content-type": direct.type ?? mimeOf(url.pathname), "cache-control": "no-store" } }))
      }
      for (const [prefix, target] of Object.entries(extras)) {
        if (prefix.endsWith("/") && typeof target === "string" && url.pathname.startsWith(prefix)) {
          const rel = decodeURIComponent(url.pathname.slice(prefix.length))
          if (rel.includes("..") || rel.includes("\0")) return guard(new Response("Bad path", { status: 400 }))
          const full = resolve(target, rel)
          if (existsSync(full) && statSync(full).isFile()) {
            return guard(serveDiskFile(full, req.headers.get("range")))
          }
        }
      }
      return guard(new Response("Not found", { status: 404 }))
    },
  })

  const port = server.port!
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    csp,
    close() { server.stop(true) },
  }
}

/** Starts real Ichor (`src/main.ts`) with a throwaway `ICHOR_HOME` and seeded `ichor.db` documents. */
export async function startIchor(opts: {
  cwd?: string
  docs?: Array<{ kind: string; id: string; doc: Record<string, unknown> }>
  media?: Record<string, Uint8Array | string>
  env?: Record<string, string>
  beforeStart?: (ichorHome: string) => void | Promise<void>
} = {}): Promise<IchorServer> {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-server-"))
  const ichorHome = join(tmp, "ichor")
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })

  let proc: ReturnType<typeof Bun.spawn> | undefined
  try {
    if (opts.docs?.length) {
      const db = new Database(join(ichorHome, "ichor.db"), { create: true })
      db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
      db.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
      const put = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
      for (const d of opts.docs) put.run(d.kind, d.id, JSON.stringify(d.doc))
      db.close()
    }
    if (opts.media && Object.keys(opts.media).length) {
      const mdir = join(ichorHome, "media")
      mkdirSync(mdir, { recursive: true, mode: 0o700 })
      for (const [id, src] of Object.entries(opts.media)) {
        const dest = join(mdir, id)
        if (typeof src === "string") copyFileSync(resolve(src), dest)
        else writeFileSync(dest, src)
      }
    }
    if (opts.beforeStart) await opts.beforeStart(ichorHome)

    const port = Number(opts.env?.ICHOR_PORT) || await freePort()
    const url = `http://127.0.0.1:${port}`
    proc = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: opts.cwd ? resolve(opts.cwd) : REPO,
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: ichorHome,
        T3CODE_HOME: join(tmp, "t3"),
        ICHOR_EMPTY: "1",
        ICHOR_PORT: String(port),
        ICHOR_HOST: "127.0.0.1",
        ...opts.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    })

    let errLog = ""
    if (proc.stderr && typeof proc.stderr !== "number") {
      const reader = proc.stderr.getReader()
      const dec = new TextDecoder()
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            if (errLog.length < 4000) errLog += dec.decode(value)
          }
        } catch {}
      })()
    }

    let healthy = false
    for (let i = 0; i < 150; i++) {
      if (proc.exitCode !== null) break
      try {
        const r = await fetch(`${url}/health`)
        if (r.ok) { healthy = true; break }
      } catch {}
      await Bun.sleep(100)
    }
    if (!healthy) {
      throw new Error(`Ichor failed to start on ${url} (exit=${proc.exitCode}): ${errLog.trim()}`)
    }
    const key = readFileSync(join(ichorHome, "key"), "utf8").trim()
    const running = proc

    return {
      url,
      port,
      home: ichorHome,
      key,
      async signIn(page: Page, hash?: string) {
        await page.goto(`${url}/open/${key}`)
        await page.waitFor(`location.pathname === "/"`, { label: "signed in redirect" })
        if (hash !== undefined) {
          const target = hash.startsWith("#") ? hash : `#${hash}`
          await page.goto(`${url}/${target}`)
        }
      },
      async close() {
        try {
          running.kill()
          await Promise.race([running.exited, Bun.sleep(2000)])
          if (running.exitCode === null) { running.kill(9); await running.exited }
        } catch {}
        rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      },
    }
  } catch (e) {
    try { proc?.kill(9) } catch {}
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    throw e
  }
}

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  private listeners = new Map<string, Set<(params: any) => void>>()

  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      } else if (msg.method) {
        const set = this.listeners.get(msg.method)
        if (set) for (const fn of [...set]) fn(msg.params)
      }
    }
    this.ws.onclose = () => {
      for (const p of this.pending.values()) p.fail(new Error("CDP socket closed"))
      this.pending.clear()
    }
  }

  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP WebSocket error"))
    })
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  waitEvent(event: string, timeoutMs = 15_000): { promise: Promise<any>; cancel: () => void } {
    let cancel = () => {}
    const promise = new Promise((ok, fail) => {
      const timer = setTimeout(() => { off(); fail(new Error(`Timed out waiting for CDP event ${event}`)) }, timeoutMs)
      const fn = (params: any) => { clearTimeout(timer); off(); ok(params) }
      const set = this.listeners.get(event) ?? new Set()
      set.add(fn)
      this.listeners.set(event, set)
      const off = () => set.delete(fn)
      cancel = () => { clearTimeout(timer); off() }
    })
    return { promise, cancel }
  }

  close() {
    try { this.ws.close() } catch {}
  }
}

export class Page {
  private cdpClient: CDP
  private chromeProc: ReturnType<typeof Bun.spawn>
  private profileDir: string
  private closed = false
  private touchEmulated = false

  constructor(cdp: CDP, chromeProc: ReturnType<typeof Bun.spawn>, profileDir: string) {
    this.cdpClient = cdp
    this.chromeProc = chromeProc
    this.profileDir = profileDir
  }

  cdp(method: string, params: Record<string, unknown> = {}): Promise<any> {
    return this.cdpClient.send(method, params)
  }

  async setViewport(v: Viewport) {
    const cfg = v === "phone"
      ? { width: 390, height: 844, scale: 3, mobile: true, touch: true }
      : v === "desktop"
        ? { width: 1280, height: 800, scale: 2, mobile: false, touch: false }
        : { width: v.width, height: v.height, scale: v.scale ?? 1, mobile: v.mobile ?? false, touch: v.touch ?? (v.mobile ?? false) }
    await this.cdp("Emulation.setDeviceMetricsOverride", {
      width: cfg.width,
      height: cfg.height,
      deviceScaleFactor: cfg.scale,
      mobile: cfg.mobile,
    })
    if (cfg.touch || this.touchEmulated) {
      this.touchEmulated = cfg.touch
      await this.cdp("Emulation.setTouchEmulationEnabled", {
        enabled: cfg.touch,
        maxTouchPoints: cfg.touch ? 5 : 1,
      })
    }
  }

  async setTheme(theme: Theme) {
    await this.cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }],
    })
  }

  async goto(url: string, timeoutMs = 15_000) {
    const loaded = this.cdpClient.waitEvent("Page.loadEventFired", timeoutMs)
    const nav = await this.cdp("Page.navigate", { url })
    if (nav.errorText) {
      loaded.cancel()
      throw new Error(`Navigation to ${url} failed: ${nav.errorText}`)
    }
    // Same-document hash navigations (e.g. /#w/...) have no loaderId and never fire loadEventFired.
    if (!nav.loaderId) {
      loaded.cancel()
      return
    }
    await loaded.promise
  }

  async reload(timeoutMs = 15_000) {
    const loaded = this.cdpClient.waitEvent("Page.loadEventFired", timeoutMs)
    await this.cdp("Page.reload")
    await loaded.promise
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text
      throw new Error(`Page eval error: ${desc}`)
    }
    return res.result?.value as T
  }

  async waitFor<T = unknown>(expression: string, opts: { timeout?: number; interval?: number; label?: string } = {}): Promise<T> {
    const end = Date.now() + (opts.timeout ?? 10_000)
    const interval = opts.interval ?? 60
    while (Date.now() < end) {
      const val = await this.eval<T>(expression)
      if (val) return val
      await Bun.sleep(interval)
    }
    throw new Error(`Timed out waiting for: ${opts.label ?? expression}`)
  }

  async tap(p: Point) {
    const pt = xy(p)
    await this.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, id: 0, radiusX: 10, radiusY: 10, force: 1 }] })
    await Bun.sleep(15)
    await this.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  }

  async drag(points: Point[], opts: { steps?: number; delayMs?: number } = {}) {
    const path = interpolate(points, opts.steps ?? 4)
    if (!path.length) return
    const delay = opts.delayMs ?? 12
    await this.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: path[0]!.x, y: path[0]!.y, id: 0, radiusX: 10, radiusY: 10, force: 1 }] })
    for (let i = 1; i < path.length; i++) {
      if (delay) await Bun.sleep(delay)
      await this.cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: path[i]!.x, y: path[i]!.y, id: 0, radiusX: 10, radiusY: 10, force: 1 }] })
    }
    if (delay) await Bun.sleep(delay)
    await this.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  }

  async pinch(from: readonly [Point, Point], to: readonly [Point, Point], opts: { steps?: number; delayMs?: number } = {}) {
    const a0 = xy(from[0]), b0 = xy(from[1]), a1 = xy(to[0]), b1 = xy(to[1])
    const steps = Math.max(1, opts.steps ?? 8)
    const delay = opts.delayMs ?? 12
    await this.cdp("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: a0.x, y: a0.y, id: 0, radiusX: 10, radiusY: 10, force: 1 },
        { x: b0.x, y: b0.y, id: 1, radiusX: 10, radiusY: 10, force: 1 },
      ],
    })
    for (let i = 1; i <= steps; i++) {
      if (delay) await Bun.sleep(delay)
      const t = i / steps
      const pa = lerp(a0, a1, t), pb = lerp(b0, b1, t)
      await this.cdp("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          { x: pa.x, y: pa.y, id: 0, radiusX: 10, radiusY: 10, force: 1 },
          { x: pb.x, y: pb.y, id: 1, radiusX: 10, radiusY: 10, force: 1 },
        ],
      })
    }
    if (delay) await Bun.sleep(delay)
    await this.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  }

  /** Finger 0 drags along `firstBefore`, then finger 1 lands at `second[0]` while finger 0 moves to `firstEnd` and finger 1 moves to `second[1]`. */
  async dragWithSecondFinger(opts: {
    firstBefore: Point[]
    firstEnd?: Point
    second: readonly [Point, Point]
    steps?: number
    delayMs?: number
  }) {
    const before = interpolate(opts.firstBefore, opts.steps ?? 3)
    if (!before.length) return
    const delay = opts.delayMs ?? 12
    const steps = Math.max(1, opts.steps ?? 6)
    await this.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: before[0]!.x, y: before[0]!.y, id: 0, radiusX: 10, radiusY: 10, force: 1 }] })
    for (let i = 1; i < before.length; i++) {
      if (delay) await Bun.sleep(delay)
      await this.cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: before[i]!.x, y: before[i]!.y, id: 0, radiusX: 10, radiusY: 10, force: 1 }] })
    }
    const f0Start = before.at(-1)!
    const f0End = opts.firstEnd ? xy(opts.firstEnd) : f0Start
    const f1Start = xy(opts.second[0]), f1End = xy(opts.second[1])
    if (delay) await Bun.sleep(delay)
    await this.cdp("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: f0Start.x, y: f0Start.y, id: 0, radiusX: 10, radiusY: 10, force: 1 },
        { x: f1Start.x, y: f1Start.y, id: 1, radiusX: 10, radiusY: 10, force: 1 },
      ],
    })
    for (let i = 1; i <= steps; i++) {
      if (delay) await Bun.sleep(delay)
      const t = i / steps
      const p0 = lerp(f0Start, f0End, t), p1 = lerp(f1Start, f1End, t)
      await this.cdp("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          { x: p0.x, y: p0.y, id: 0, radiusX: 10, radiusY: 10, force: 1 },
          { x: p1.x, y: p1.y, id: 1, radiusX: 10, radiusY: 10, force: 1 },
        ],
      })
    }
    if (delay) await Bun.sleep(delay)
    await this.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  }

  async mouseDrag(points: Point[], opts: { steps?: number; delayMs?: number; button?: "left" | "right" | "middle" } = {}) {
    await this.pointerDrag("mouse", points, opts)
  }

  async penDrag(points: Point[], opts: { steps?: number; delayMs?: number; force?: number } = {}) {
    await this.pointerDrag("pen", points, opts)
  }

  async penTap(p: Point, force = 0.6) {
    const pt = xy(p)
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount: 1, pointerType: "pen", force })
    await Bun.sleep(15)
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", buttons: 0, clickCount: 1, pointerType: "pen" })
  }

  private async pointerDrag(
    pointerType: "mouse" | "pen",
    points: Point[],
    opts: { steps?: number; delayMs?: number; button?: "left" | "right" | "middle"; force?: number } = {},
  ) {
    const path = interpolate(points, opts.steps ?? 4)
    if (!path.length) return
    const button = opts.button ?? "left"
    const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1
    const delay = opts.delayMs ?? 12
    const penExtra = pointerType === "pen" ? { force: opts.force ?? 0.6, tangentialPressure: 0, tiltX: 0, tiltY: 0 } : {}
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: path[0]!.x, y: path[0]!.y, button: "none", buttons: 0, pointerType })
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: path[0]!.x, y: path[0]!.y, button, buttons, clickCount: 1, pointerType, ...penExtra })
    for (let i = 1; i < path.length; i++) {
      if (delay) await Bun.sleep(delay)
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: path[i]!.x, y: path[i]!.y, button: "none", buttons, pointerType, ...penExtra })
    }
    if (delay) await Bun.sleep(delay)
    const end = path.at(-1)!
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: end.x, y: end.y, button, buttons: 0, clickCount: 1, pointerType })
  }

  async press(key: string, mods: KeyMods = {}) {
    const modifiers = (mods.alt ? 1 : 0) | (mods.ctrl ? 2 : 0) | (mods.meta ? 4 : 0) | (mods.shift ? 8 : 0)
    const special = SPECIAL_KEYS[key]
    const printable = !special && key.length === 1 && !mods.ctrl && !mods.meta && !mods.alt
    const vk = special?.vk ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0)
    const code = special?.code ?? (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key)
    const text = special?.text ?? (printable ? key : undefined)
    await this.cdp("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      key: key === "Space" ? " " : key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
      ...(text && { text, unmodifiedText: text }),
    })
    await this.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: key === "Space" ? " " : key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
    })
  }

  async keys(text: string) {
    for (const ch of text) await this.press(ch)
  }

  async chooseFiles(selector: string, files: string[]) {
    const abs = files.map(f => resolve(f))
    const { root } = await this.cdp("DOM.getDocument", { depth: 1 })
    const { nodeId } = await this.cdp("DOM.querySelector", { nodeId: root.nodeId, selector })
    if (!nodeId) throw new Error(`chooseFiles: no element matches "${selector}"`)
    await this.cdp("DOM.setFileInputFiles", { nodeId, files: abs })
  }

  async setNetwork(state: NetworkState) {
    const cfg = state === "offline"
      ? { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }
      : state === "slow"
        ? { offline: false, latency: 300, downloadThroughput: 50 * 1024, uploadThroughput: 50 * 1024 }
        : state === "online"
          ? { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
          : {
              offline: state.offline ?? false,
              latency: state.latency ?? 0,
              downloadThroughput: state.download ?? -1,
              uploadThroughput: state.upload ?? -1,
            }
    await this.cdp("Network.emulateNetworkConditions", cfg)
  }

  async shot(file: string, opts: { fullPage?: boolean } = {}) {
    const out = resolve(file)
    mkdirSync(dirname(out), { recursive: true })
    const { data } = await this.cdp("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: opts.fullPage ?? false,
    })
    writeFileSync(out, Buffer.from(data, "base64"))
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.cdpClient.close()
    try {
      this.chromeProc.kill()
      await Promise.race([this.chromeProc.exited, Bun.sleep(2000)])
      if (this.chromeProc.exitCode === null) { this.chromeProc.kill(9); await this.chromeProc.exited }
    } catch {}
    rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }

  [Symbol.asyncDispose]() {
    return this.close()
  }
}

export interface LaunchOpts {
  viewport?: Viewport
  theme?: Theme
  chromeBin?: string
}

/** Starts headless Chromium with a throwaway profile and returns a `Page`. Always call `page.close()` in `finally` (or use `withPage`). */
export async function launchPage(opts: LaunchOpts = {}): Promise<Page> {
  const chromeBin = opts.chromeBin ?? findChromium()
  if (!chromeBin) throw new Error("Headless Chromium not found (checked ICHOR_CHROME and ~/.cache/ms-playwright)")

  const profileDir = mkdtempSync(join(tmpdir(), "ichor-chrome-"))
  const cdpPort = await freePort()
  const isShell = chromeBin.includes("headless-shell") || chromeBin.endsWith("headless_shell")
  const proc = Bun.spawn([
    chromeBin,
    ...(isShell ? [] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--mute-audio",
    "--autoplay-policy=no-user-gesture-required",
    "--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ], { stdout: "ignore", stderr: "pipe" })

  let errLog = ""
  if (proc.stderr && typeof proc.stderr !== "number") {
    const reader = proc.stderr.getReader()
    const dec = new TextDecoder()
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (errLog.length < 4000) errLog += dec.decode(value)
        }
      } catch {}
    })()
  }

  try {
    let pageWs = ""
    for (let i = 0; i < 120; i++) {
      if (proc.exitCode !== null) break
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
        const target = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (target?.webSocketDebuggerUrl) { pageWs = target.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    if (!pageWs) throw new Error(`Could not connect to Chromium CDP (${chromeBin}): ${errLog.trim()}`)

    const cdp = new CDP(pageWs)
    await cdp.ready()
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("DOM.enable")
    await cdp.send("Network.enable")

    const page = new Page(cdp, proc, profileDir)
    await page.setViewport(opts.viewport ?? "desktop")
    if (opts.theme) await page.setTheme(opts.theme)
    return page
  } catch (e) {
    try { proc.kill(9) } catch {}
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    throw e
  }
}

/** Runs `fn` with a fresh headless Chromium `Page` and guarantees cleanup in `finally`. */
export async function withPage<T>(fn: (page: Page) => Promise<T>): Promise<T>
export async function withPage<T>(opts: LaunchOpts, fn: (page: Page) => Promise<T>): Promise<T>
export async function withPage<T>(optsOrFn: LaunchOpts | ((page: Page) => Promise<T>), maybeFn?: (page: Page) => Promise<T>): Promise<T> {
  const opts = typeof optsOrFn === "function" ? {} : optsOrFn
  const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn!
  const page = await launchPage(opts)
  try {
    return await fn(page)
  } finally {
    await page.close()
  }
}
