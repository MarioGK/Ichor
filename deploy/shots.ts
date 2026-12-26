/**
 * Starts the 'before' commit and the working tree ('after') side by side with the made-up workspace,
 * runs mobile light/dark reduced-motion browser checks on 'after', and writes two before/after PNG sheets.
 * Usage: bun deploy/shots.ts [--before <commit>] [--out <folder>]
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { fakeTs, type FakeTs } from "./fake-ts.ts"
import { leaders, NOW, project, quests, tasks } from "./made-up.ts"

const DEFAULT_BEFORE = "37a54c2fd0881ed5fda619e7036f2a7bd4f0bafa"
const DEFAULT_OUT = join(process.env.HOME || homedir(), "ichor", "shots")
const REPO = resolve(import.meta.dir, "..")
const MAX_SHEET_BYTES = 5 * 1024 * 1024

// --- CLI args ---

let beforeCommit = DEFAULT_BEFORE
let outDir = DEFAULT_OUT

for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a === "--before") {
    const v = process.argv[++i]
    if (!v) { console.error("Missing value for --before"); process.exit(1) }
    beforeCommit = v
  } else if (a.startsWith("--before=")) {
    beforeCommit = a.slice("--before=".length)
  } else if (a === "--out") {
    const v = process.argv[++i]
    if (!v) { console.error("Missing value for --out"); process.exit(1) }
    outDir = v
  } else if (a.startsWith("--out=")) {
    outDir = a.slice("--out=".length)
  } else if (a === "-h" || a === "--help") {
    console.log("Usage: bun deploy/shots.ts [--before <commit>] [--out <folder>]")
    process.exit(0)
  } else {
    console.error(`Unknown option: ${a}`)
    process.exit(1)
  }
}

// --- Chromium discovery ---

function worksAsChrome(bin: string): boolean {
  if (!bin || !existsSync(bin)) return false
  try {
    const st = statSync(bin)
    if (!st.isFile()) return false
    const r = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
    return r.exitCode === 0
  } catch {
    return false
  }
}

function playwrightCandidates(): string[] {
  const home = process.env.HOME || homedir()
  const root = join(home, ".cache", "ms-playwright")
  if (!existsSync(root)) return []
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return []
  }
  const dirs = entries
    .filter(e => e.startsWith("chromium"))
    .sort((a, b) => {
      const aShell = a.startsWith("chromium_headless_shell") ? 1 : 0
      const bShell = b.startsWith("chromium_headless_shell") ? 1 : 0
      if (aShell !== bShell) return aShell - bShell
      const aNum = Number(a.match(/(\d+)$/)?.[1] ?? 0)
      const bNum = Number(b.match(/(\d+)$/)?.[1] ?? 0)
      return bNum - aNum
    })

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

  const out: string[] = []
  for (const d of dirs) {
    const base = join(root, d)
    for (const sub of subpaths) {
      const full = join(base, sub)
      if (existsSync(full)) out.push(full)
    }
  }
  return out
}

function findChrome(): string | undefined {
  const candidates: string[] = []
  const envChrome = process.env.ICHOR_CHROME?.trim()
  if (envChrome) {
    candidates.push(envChrome)
    const whichEnv = Bun.which(envChrome)
    if (whichEnv && whichEnv !== envChrome) candidates.push(whichEnv)
  }
  for (const name of ["chromium", "google-chrome", "google-chrome-stable", "chromium-browser"]) {
    const p = Bun.which(name)
    if (p) candidates.push(p)
  }
  candidates.push(...playwrightCandidates())

  const seen = new Set<string>()
  for (const c of candidates) {
    if (seen.has(c)) continue
    seen.add(c)
    if (worksAsChrome(c)) return c
  }
  return undefined
}

const chromeBin = findChrome()
if (!chromeBin) {
  console.log("No Chromium found (checked ICHOR_CHROME, PATH, and ~/.cache/ms-playwright).")
  process.exit(2)
}

// --- Free ports & timestamp shifting ---

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", rej)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(err => (err ? rej(err) : res(port)))
    })
  })
}

const TIME_KEYS = new Set(["at", "started", "ended", "pushed", "ready", "until", "rested", "archived", "used", "next"])
function shiftTimes<T>(v: T, shift: number): T {
  if (Array.isArray(v)) return v.map(x => shiftTimes(x, shift)) as T
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v)) {
      if (TIME_KEYS.has(k) && typeof val === "number" && val > 1_000_000_000_000) out[k] = val + shift
      else out[k] = shiftTimes(val, shift)
    }
    return out as T
  }
  return v
}

function seedDb(homeDir: string, shift: number) {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(homeDir, "ichor.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
  const writeAll = db.transaction(() => {
    put.run("project", project.id, JSON.stringify(shiftTimes(project, shift)))
    for (const l of leaders) put.run("leader", l.id, JSON.stringify(shiftTimes(l, shift)))
    for (const q of quests) put.run("quest", q.id, JSON.stringify(shiftTimes(q, shift)))
    for (const t of tasks) put.run("task", t.id, JSON.stringify(shiftTimes(t, shift)))
  })
  writeAll()
  db.close()
}

function seedTs(ts: FakeTs, shift: number) {
  ts.seed("project", shiftTimes(project, shift))
  for (const l of leaders) ts.seed("leader", shiftTimes(l, shift))
  for (const q of quests) ts.seed("quest", shiftTimes(q, shift))
  for (const t of tasks) ts.seed("task", shiftTimes(t, shift))
}

let afterTs: FakeTs | undefined

const tmpRoot = mkdtempSync(join(tmpdir(), "ichor-shots-"))
const procs: Bun.Subprocess[] = []
let cleanedUp = false

async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  for (const p of procs) {
    try { p.kill("SIGTERM") } catch {}
  }
  const deadline = Date.now() + 2_500
  for (const p of procs) {
    const left = Math.max(50, deadline - Date.now())
    try {
      await Promise.race([p.exited, Bun.sleep(left)])
      if (p.exitCode === null) p.kill("SIGKILL")
    } catch {}
  }
  try { afterTs?.close() } catch {}
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void cleanup().finally(() => process.exit(130))
  })
}

// --- Unpack 'before' and start both servers ---

async function unpackBefore(commit: string, dest: string) {
  mkdirSync(dest, { recursive: true })
  const git = Bun.spawn(["git", "archive", "--format=tar", commit], { cwd: REPO, stdout: "pipe", stderr: "pipe" })
  const tar = Bun.spawn(["tar", "-x", "-C", dest], { stdin: git.stdout, stdout: "pipe", stderr: "pipe" })
  const [gitCode, tarCode, gitErr, tarErr] = await Promise.all([
    git.exited,
    tar.exited,
    new Response(git.stderr).text(),
    new Response(tar.stderr).text(),
  ])
  if (gitCode !== 0) throw new Error(`git archive ${commit} failed: ${gitErr.trim()}`)
  if (tarCode !== 0) throw new Error(`tar extract failed: ${tarErr.trim()}`)
  symlinkSync(join(REPO, "node_modules"), join(dest, "node_modules"))
}

type RunningServer = {
  name: string
  url: string
  key: string
  proc: Bun.Subprocess
}

async function startIchor(name: string, cwd: string, homeDir: string, port: number, extraEnv: Record<string, string> = {}): Promise<RunningServer> {
  const url = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      ...extraEnv,
    },
  })
  procs.push(proc)

  const errChunks: string[] = []
  const drainStderr = (async () => {
    if (!proc.stderr) return
    const reader = proc.stderr.getReader()
    const dec = new TextDecoder()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      errChunks.push(dec.decode(value))
    }
  })()
  void drainStderr

  for (let i = 0; i < 400; i++) {
    if (proc.exitCode !== null) {
      await Bun.sleep(30)
      throw new Error(`Ichor (${name}) exited early (${proc.exitCode}): ${errChunks.join("").trim()}`)
    }
    const ok = await fetch(`${url}/health`).then(r => r.ok, () => false)
    if (ok) {
      const key = readFileSync(join(homeDir, "key"), "utf8").trim()
      return { name, url, key, proc }
    }
    await Bun.sleep(25)
  }
  throw new Error(`Ichor (${name}) did not become ready on ${url}: ${errChunks.join("").trim()}`)
}

// --- Minimal CDP client over Bun's WebSocket ---

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private listeners = new Map<string, Set<(params: any) => void>>()

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
        else p.resolve(msg.result)
        return
      }
      const key = `${msg.sessionId ?? ""}:${msg.method}`
      const set = this.listeners.get(key)
      if (set) for (const fn of set) fn(msg.params)
    }
    ws.onclose = () => {
      for (const [, p] of this.pending) p.reject(new Error("CDP WebSocket closed"))
      this.pending.clear()
    }
  }

  static async launch(bin: string, profileDir: string): Promise<CDP> {
    const isHeadlessShell = basename(bin).includes("headless")
    const args = [
      bin,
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
      `--user-data-dir=${profileDir}`,
    ]
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
    procs.push(proc)

    const wsUrl = await new Promise<string>((res, rej) => {
      let buf = ""
      const dec = new TextDecoder()
      const timer = setTimeout(() => rej(new Error(`Chromium did not open DevTools socket: ${buf.trim()}`)), 15_000)
      ;(async () => {
        const reader = proc.stderr.getReader()
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            buf += dec.decode(value)
            const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
            if (m) {
              clearTimeout(timer)
              res(m[1]!)
              // Keep draining stderr in background so Chromium never blocks on pipe buffer.
              while (!(await reader.read()).done) {}
              return
            }
          }
          clearTimeout(timer)
          rej(new Error(`Chromium exited before DevTools ready: ${buf.trim()}`))
        } catch (e) {
          clearTimeout(timer)
          rej(e)
        }
      })()
    })

    const ws = new WebSocket(wsUrl)
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res()
      ws.onerror = () => rej(new Error(`Failed to connect to ${wsUrl}`))
    })
    return new CDP(ws)
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify(payload))
    })
  }

  on(sessionId: string | undefined, method: string, fn: (params: any) => void): () => void {
    const key = `${sessionId ?? ""}:${method}`
    let set = this.listeners.get(key)
    if (!set) this.listeners.set(key, set = new Set())
    set.add(fn)
    return () => { set!.delete(fn) }
  }

  async createContext(): Promise<string> {
    const { browserContextId } = await this.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true })
    return browserContextId
  }

  async newPage(opts: {
    contextId?: string
    width: number
    height: number
    theme?: "dark" | "light"
    reducedMotion?: boolean
    mobile?: boolean
  }): Promise<Page> {
    const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      ...(opts.contextId ? { browserContextId: opts.contextId } : {}),
    })
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    await Promise.all([
      this.send("Page.enable", {}, sessionId),
      this.send("Runtime.enable", {}, sessionId),
      this.send("Emulation.setDeviceMetricsOverride", {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: 1,
        mobile: opts.mobile ?? opts.width <= 500,
      }, sessionId),
      this.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: opts.theme ?? "dark" },
          { name: "prefers-reduced-motion", value: opts.reducedMotion ? "reduce" : "no-preference" },
        ],
      }, sessionId),
    ])
    return new Page(this, targetId, sessionId, opts.width, opts.height, opts.mobile ?? opts.width <= 500)
  }

  close() {
    try { this.ws.close() } catch {}
  }
}

class Page {
  constructor(
    private cdp: CDP,
    readonly targetId: string,
    readonly sessionId: string,
    private width: number,
    private height: number,
    private mobile: boolean,
  ) {}

  send<T = any>(method: string, params: Record<string, unknown> = {}) {
    return this.cdp.send<T>(method, params, this.sessionId)
  }

  async setViewport(width: number, height: number) {
    this.width = width
    this.height = height
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: this.mobile,
    })
  }

  async goto(url: string) {
    const loaded = new Promise<void>(res => {
      const off = this.cdp.on(this.sessionId, "Page.loadEventFired", () => { off(); res() })
    })
    await this.send("Page.navigate", { url })
    await Promise.race([loaded, Bun.sleep(10_000)])
  }

  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
    )
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Runtime.evaluate failed")
    }
    return r.result.value
  }

  async waitFor(predicateExpr: string, label: string, timeoutMs = 10_000) {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (await this.eval<boolean>(`Boolean(${predicateExpr})`)) return
      await Bun.sleep(30)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }

  async settle() {
    await this.eval(`(async () => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`)
  }

  async pressKey(key: string, code: string, keyCode: number, text?: string) {
    await this.send("Input.dispatchKeyEvent", {
      type: text !== undefined ? "keyDown" : "rawKeyDown",
      key,
      code,
      ...(text !== undefined ? { text, unmodifiedText: text } : {}),
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    })
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    })
  }

  async screenshot(clip?: { x: number; y: number; width: number; height: number }): Promise<string> {
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
    })
    return data
  }

  async setHtml(html: string) {
    const { frameTree } = await this.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree")
    await this.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html })
    await this.waitFor(`Array.from(document.images).every(img => img.complete && img.naturalWidth > 0)`, "sheet images")
    await this.settle()
  }

  async close() {
    try { await this.cdp.send("Target.closeTarget", { targetId: this.targetId }) } catch {}
  }
}

// --- Browser check helpers (evaluated inside the page) ---

const PAGE_AUDIT_EXPR = (theme: "light" | "dark", label: string) => `(() => {
  const theme = ${JSON.stringify(theme)};
  const rootBg = [0, 0, 0, 1]; // Always dark, also on a phone that is set to light.

  // Parse CSS colors accurately, including color(srgb r g b [/ a]) whose components are 0..1.
  let canvasCtx = null;
  function parseColor(str) {
    if (!str || str === "transparent" || str === "none") return [0, 0, 0, 0];
    let m = str.match(/^color\\(\\s*srgb\\s+([^\\s/]+)\\s+([^\\s/]+)\\s+([^\\s/]+)(?:\\s*\\/\\s*([^\\s)]+))?\\s*\\)$/i);
    if (m) {
      const ch = v => v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v);
      return [ch(m[1]), ch(m[2]), ch(m[3]), m[4] !== undefined ? ch(m[4]) : 1];
    }
    m = str.match(/^rgba?\\(\\s*([^\\s,/]+)[,\\s]+([^\\s,/]+)[,\\s]+([^\\s,/]+)(?:[,/\\s]+([^\\s)]+))?\\s*\\)$/i);
    if (m) {
      const ch = v => v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v) / 255;
      const al = v => v === undefined ? 1 : (v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v));
      return [ch(m[1]), ch(m[2]), ch(m[3]), al(m[4])];
    }
    if (!canvasCtx) {
      const c = document.createElement("canvas");
      c.width = 1; c.height = 1;
      canvasCtx = c.getContext("2d", { willReadFrequently: true });
    }
    canvasCtx.clearRect(0, 0, 1, 1);
    canvasCtx.fillStyle = "rgba(0,0,0,0)";
    canvasCtx.fillStyle = str;
    canvasCtx.fillRect(0, 0, 1, 1);
    const d = canvasCtx.getImageData(0, 0, 1, 1).data;
    return [d[0] / 255, d[1] / 255, d[2] / 255, d[3] / 255];
  }

  function over(fg, bg) {
    const a = Math.max(0, Math.min(1, fg[3]));
    const outA = a + bg[3] * (1 - a);
    if (outA <= 0) return [0, 0, 0, 0];
    return [
      (fg[0] * a + bg[0] * bg[3] * (1 - a)) / outA,
      (fg[1] * a + bg[1] * bg[3] * (1 - a)) / outA,
      (fg[2] * a + bg[2] * bg[3] * (1 - a)) / outA,
      outA,
    ];
  }

  function lin(c) {
    const v = Math.max(0, Math.min(1, c));
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  function lum(rgb) {
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  }
  function ratio(a, b) {
    const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function effectiveBgAndOpacity(el) {
    const chain = [];
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) chain.push(cur);
    chain.reverse();
    let bg = rootBg;
    let op = 1;
    for (const node of chain) {
      const cs = getComputedStyle(node);
      const nodeOp = parseFloat(cs.opacity);
      const localOp = Number.isFinite(nodeOp) ? nodeOp : 1;
      const c = parseColor(cs.backgroundColor);
      if (c[3] > 0) {
        bg = over([c[0], c[1], c[2], c[3] * op * localOp], bg);
      }
      op *= localOp;
    }
    return { bg, op };
  }

  function inClosedDetails(el) {
    let cur = el;
    while (cur && cur.parentElement) {
      const parent = cur.parentElement;
      if (parent.tagName === "DETAILS" && !parent.open) {
        // Direct <summary> (or descendants of direct <summary>) stays visible.
        const directSummary = parent.querySelector(":scope > summary");
        if (!directSummary || !directSummary.contains(el)) return true;
      }
      cur = parent;
    }
    return false;
  }

  function describeEl(el) {
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return tag + cls;
  }

  // 1. Sideways scrolling check
  const overflowIssues = [];
  const checkBox = (name, el) => {
    if (!el) return;
    const sw = el.scrollWidth, cw = el.clientWidth;
    if (sw > cw + 1) overflowIssues.push(name + " (" + sw + " > " + cw + ")");
  };
  checkBox("documentElement", document.documentElement);
  checkBox("body", document.body);
  checkBox(".app", document.querySelector(".app"));
  checkBox("main.questpage", document.querySelector("main.questpage"));
  checkBox(".qp-scroll", document.querySelector(".qp-scroll"));
  checkBox(".qp-body", document.querySelector(".qp-body"));
  for (const sec of document.querySelectorAll("main.questpage .qp-section, main.questpage .qp-hero, main.questpage .task-row")) {
    const r = sec.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (sec.scrollWidth > sec.clientWidth + 1) {
      overflowIssues.push(describeEl(sec) + " (" + sec.scrollWidth + " > " + sec.clientWidth + ")");
    }
  }

  // 2. Text contrast check (>= 4.5:1)
  const contrastIssues = [];
  let minContrast = Infinity;
  let checkedTextCount = 0;
  const roots = [document.querySelector("main.questpage"), document.querySelector(".tabbar")].filter(Boolean);
  const seenEls = new Set();
  for (const root of (roots.length ? roots : [document.body])) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = (node.nodeValue || "").trim();
      if (!txt) continue;
      const el = node.parentElement;
      if (!el || seenEls.has(el)) continue;
      seenEls.add(el);
      if (inClosedDetails(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const { bg, op } = effectiveBgAndOpacity(el);
      if (op <= 0) continue;
      const rawFg = parseColor(cs.color);
      const fg = over([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * op], bg);
      const cr = ratio(fg, bg);
      checkedTextCount++;
      if (cr < minContrast) minContrast = cr;
      if (cr < 4.5) {
        contrastIssues.push({
          where: describeEl(el),
          text: txt.slice(0, 48),
          fg: cs.color,
          bg: "rgb(" + Math.round(bg[0]*255) + "," + Math.round(bg[1]*255) + "," + Math.round(bg[2]*255) + ")",
          ratio: Number(cr.toFixed(2)),
        });
      }
    }
  }

  // 3. Running animations check under reduced motion
  const runningAnims = [];
  for (const a of document.getAnimations({ subtree: true })) {
    if (a.playState === "running") {
      const target = a.effect && a.effect.target ? describeEl(a.effect.target) : "unknown";
      runningAnims.push(target + ":" + (a.animationName || a.id || "anim"));
    }
  }
  for (const el of document.querySelectorAll("main.questpage, main.questpage *, .tabbar, .tabbar *")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    for (const pseudo of [null, "::before", "::after"]) {
      const cs = getComputedStyle(el, pseudo);
      if (cs.animationName && cs.animationName !== "none" && cs.animationPlayState === "running" && cs.animationDuration !== "0s") {
        runningAnims.push(describeEl(el) + (pseudo || "") + ":" + cs.animationName);
      }
    }
  }

  return {
    label: ${JSON.stringify(label)},
    overflowIssues,
    contrastIssues,
    minContrast: Number.isFinite(minContrast) ? Number(minContrast.toFixed(2)) : 0,
    checkedTextCount,
    runningAnims,
  };
})()`

// --- Sheet HTML composer ---

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!))
}

function buildSheetHtml(opts: {
  title: string
  subtitle: string
  rows: { items: { caption: string; b64: string; width: number }[] }[]
}) {
  const rowsHtml = opts.rows.map(row => `
    <div class="row">
      ${row.items.map(it => `
        <figure class="card" style="width:${it.width}px">
          <figcaption>${escapeHtml(it.caption)}</figcaption>
          <div class="frame"><img src="data:image/png;base64,${it.b64}" width="${it.width}" alt=""></div>
        </figure>
      `).join("")}
    </div>
  `).join("")

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      background: #101217;
      color: #eceef3;
      font: 14px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
      overflow: hidden;
      width: max-content;
    }
    .sheet {
      display: grid;
      gap: 24px;
      padding: 24px;
      width: max-content;
    }
    .sheet-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 16px;
      border-bottom: 1px solid #2b303c;
      padding-bottom: 12px;
    }
    .sheet-head h1 { font-size: 18px; font-weight: 700; letter-spacing: -0.01em; }
    .sheet-head span { font-size: 13px; color: #a1a8b8; }
    .row {
      display: flex;
      align-items: flex-start;
      gap: 24px;
    }
    .card {
      display: grid;
      gap: 8px;
      flex: none;
    }
    figcaption {
      font-size: 13px;
      font-weight: 650;
      color: #d6dae4;
      letter-spacing: 0.01em;
    }
    .frame {
      border: 1px solid #2f3442;
      border-radius: 10px;
      overflow: hidden;
      background: #000;
    }
    .frame img {
      display: block;
      height: auto;
    }
  </style></head><body>
    <div class="sheet">
      <header class="sheet-head">
        <h1>${escapeHtml(opts.title)}</h1>
        <span>${escapeHtml(opts.subtitle)}</span>
      </header>
      ${rowsHtml}
    </div>
  </body></html>`
}

// --- Main execution ---

type CheckResult = { order: number; name: string; pass: boolean; detail: string }
const results: CheckResult[] = []
const record = (order: number, name: string, pass: boolean, detail: string) => {
  results.push({ order, name, pass, detail })
}

async function run(): Promise<number> {
  const beforeSrc = join(tmpRoot, "before-src")
  const beforeHome = join(tmpRoot, "before-home")
  const afterHome = join(tmpRoot, "after-home")
  const chromeProfile = join(tmpRoot, "chrome-profile")

  const shift = Date.now() - NOW
  const [beforePort, afterPort] = await Promise.all([freePort(), freePort()])
  seedDb(beforeHome, shift)
  mkdirSync(afterHome, { recursive: true, mode: 0o700 })
  afterTs = fakeTs()
  seedTs(afterTs, shift)

  // Unpack 'before', start 'after', and launch Chromium at the same time.
  const [, afterSrv, cdp] = await Promise.all([
    unpackBefore(beforeCommit, beforeSrc),
    startIchor("after", REPO, afterHome, afterPort, afterTs.env),
    CDP.launch(chromeBin!, chromeProfile),
  ])
  const beforeSrv = await startIchor("before", beforeSrc, beforeHome, beforePort)

  // Authenticate one isolated BrowserContext per version in parallel.
  const [afterCtx, beforeCtx] = await Promise.all([cdp.createContext(), cdp.createContext()])
  await Promise.all([
    (async () => {
      const p = await cdp.newPage({ contextId: afterCtx, width: 1280, height: 800, theme: "dark", reducedMotion: true })
      await p.goto(`${afterSrv.url}/open/${afterSrv.key}`)
      await p.waitFor(`document.querySelector(".app") && !document.querySelector(".gate")`, "after sign-in")
      await p.close()
    })(),
    (async () => {
      const p = await cdp.newPage({ contextId: beforeCtx, width: 1280, height: 800, theme: "dark", reducedMotion: true })
      await p.goto(`${beforeSrv.url}/open/${beforeSrv.key}`)
      await p.waitFor(`document.querySelector(".app") && !document.querySelector(".gate")`, "before sign-in")
      await p.close()
    })(),
  ])

  const questUrl = (srv: RunningServer, qid: string, extra = "") =>
    `${srv.url}/#w/${project.id}/quest/${qid}${extra ? `/${extra}` : ""}`

  // --- 1. Browser checks of 'after' (all in parallel) ---

  const auditQuests: [string, string][] = [
    ["asks", "q-asking"],
    ["works", "q-working"],
    ["stuck", "q-stuck-rounds"],
    ["delivered", "q-deliv-6"],
    ["long-title", "q-long-title"],
  ]

  const auditTasks: Promise<void>[] = []

  // 5 quests x 2 themes at 360px with reduced motion
  let checkSeq = 0
  for (const [kind, qid] of auditQuests) {
    for (const theme of ["light", "dark"] as const) {
      const baseOrder = (checkSeq++) * 10
      auditTasks.push((async () => {
        const p = await cdp.newPage({ contextId: afterCtx, width: 360, height: 800, theme, reducedMotion: true, mobile: true })
        try {
          await p.goto(questUrl(afterSrv, qid))
          await p.waitFor(`document.querySelector('main.questpage[data-quest="${qid}"]')`, `${qid} (${theme})`)
          await p.settle()

          // Close all Details first to check the closed state, then open all Details to check the opened state.
          await p.eval(`(() => {
            for (const d of document.querySelectorAll('main.questpage details')) d.open = false;
          })()`)
          await p.settle()
          const closed = await p.eval<any>(PAGE_AUDIT_EXPR(theme, `${kind}/${theme}/closed`))

          // Open all Details on the page and re-measure (also lets Way graph resize).
          await p.eval(`(() => {
            for (const d of document.querySelectorAll('main.questpage details')) {
              if (!d.open) d.open = true;
              d.dispatchEvent(new Event("toggle"));
            }
          })()`)
          await p.settle()
          await Bun.sleep(60)
          await p.settle()
          const opened = await p.eval<any>(PAGE_AUDIT_EXPR(theme, `${kind}/${theme}/opened`))

          const tag = `${kind} (${qid}) 360px ${theme} reduced-motion`
          const overflowAll = [...closed.overflowIssues.map((x: string) => `closed:${x}`), ...opened.overflowIssues.map((x: string) => `opened:${x}`)]
          record(baseOrder + 1, `${tag} no-overflow`, overflowAll.length === 0, overflowAll.length === 0 ? "0 sideways overflow (Details closed & opened)" : overflowAll.join("; "))

          const contrastAll = [...closed.contrastIssues, ...opened.contrastIssues]
          const minCr = Math.min(closed.minContrast || 99, opened.minContrast || 99)
          record(
            baseOrder + 2,
            `${tag} contrast>=4.5`,
            contrastAll.length === 0 && opened.checkedTextCount > 0,
            contrastAll.length === 0
              ? `min ${minCr.toFixed(2)}:1 across ${opened.checkedTextCount} text nodes`
              : contrastAll.slice(0, 5).map((c: any) => `${c.where} "${c.text}" ${c.ratio}:1 (${c.fg} on ${c.bg})`).join("; "),
          )

          const animsAll = [...new Set([...closed.runningAnims, ...opened.runningAnims])]
          record(baseOrder + 3, `${tag} no-animation`, animsAll.length === 0, animsAll.length === 0 ? "0 running animations" : animsAll.slice(0, 5).join("; "))
        } finally {
          await p.close()
        }
      })())
    }
  }

  // Interactive keyboard check on q-working (Tab reaches actions & each Details, focus visible, Enter opens Details & focus stays)
  auditTasks.push((async () => {
    const p = await cdp.newPage({ contextId: afterCtx, width: 360, height: 800, theme: "dark", reducedMotion: true, mobile: true })
    try {
      await p.goto(questUrl(afterSrv, "q-working"))
      await p.waitFor(`document.querySelector('main.questpage[data-quest="q-working"]')`, "q-working keyboard")
      await p.settle()

      // Identify expected action buttons and Details summaries on q-working.
      const expected = await p.eval<{ actions: string[]; details: string[] }>(`(() => {
        const actions = [];
        for (const b of document.querySelectorAll('main.questpage .qp-back, main.questpage .qp-hero .orders button, main.questpage .qp-hero .main-btn')) {
          const t = (b.textContent || "").trim();
          if (t) { b.setAttribute("data-shot-key", "act:" + t); actions.push("act:" + t); }
        }
        const details = [];
        let di = 0;
        for (const s of document.querySelectorAll('main.questpage details > summary')) {
          const key = "det:" + (di++) + ":" + (s.textContent || "").trim();
          s.setAttribute("data-shot-key", key);
          details.push(key);
        }
        return { actions, details };
      })()`)

      // Start from the top of the document, then Tab through every action and Details control.
      await p.eval(`(document.activeElement)?.blur?.()`)
      const reached = new Map<string, { focusVisible: boolean; indicator: string }>()
      let enterChecked = false
      let enterOk = false
      let enterDetail = "did not reach a closed Details summary"

      for (let step = 0; step < 60; step++) {
        await p.pressKey("Tab", "Tab", 9)
        const info = await p.eval<{ key: string | null; focusVisible: boolean; indicator: string; isDetailsSummary: boolean; detailsOpen: boolean }>(`(() => {
          const el = document.activeElement;
          if (!el || el === document.body) return { key: null, focusVisible: false, indicator: "none", isDetailsSummary: false, detailsOpen: false };
          const key = el.getAttribute("data-shot-key");
          const cs = getComputedStyle(el);
          const hasOutline = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
          const hasShadow = cs.boxShadow && cs.boxShadow !== "none";
          const focusVisible = el.matches(":focus-visible") && (hasOutline || hasShadow);
          const det = el.tagName === "SUMMARY" ? el.parentElement : null;
          return {
            key,
            focusVisible,
            indicator: hasOutline ? (cs.outlineWidth + " " + cs.outlineStyle + " " + cs.outlineColor) : (hasShadow ? cs.boxShadow : "none"),
            isDetailsSummary: !!(det && det.tagName === "DETAILS"),
            detailsOpen: !!(det && det.open),
          };
        })()`)

        if (info.key) {
          reached.set(info.key, { focusVisible: info.focusVisible, indicator: info.indicator })
        }

        if (!enterChecked && info.isDetailsSummary && !info.detailsOpen) {
          enterChecked = true
          const targetKey = info.key ?? "summary"
          await p.pressKey("Enter", "Enter", 13, "\r")
          await p.settle()
          const afterEnter = await p.eval<{ open: boolean; stayed: boolean }>(`(() => {
            const el = document.activeElement;
            const det = el && el.tagName === "SUMMARY" ? el.parentElement : null;
            return {
              open: !!(det && det.open),
              stayed: !!(el && el.getAttribute("data-shot-key") === ${JSON.stringify(targetKey)}),
            };
          })()`)
          enterOk = afterEnter.open && afterEnter.stayed
          enterDetail = `Enter on ${targetKey}: open=${afterEnter.open}, focusStayed=${afterEnter.stayed}`
          // Close it back so remaining Tabs walk closed Details cleanly.
          if (afterEnter.open) {
            await p.pressKey("Enter", "Enter", 13, "\r")
            await p.settle()
          }
        }

        const allKeys = [...expected.actions, ...expected.details]
        if (allKeys.every(k => reached.has(k)) && enterChecked) break
      }

      const missingActions = expected.actions.filter(k => !reached.has(k))
      const missingDetails = expected.details.filter(k => !reached.has(k))
      const invisibleFocus = [...reached.entries()].filter(([, v]) => !v.focusVisible).map(([k, v]) => `${k} (${v.indicator})`)

      record(
        1000,
        "q-working keyboard Tab + focus + Enter",
        expected.actions.length > 0 && expected.details.length > 0 && missingActions.length === 0 && missingDetails.length === 0 && invisibleFocus.length === 0 && enterOk,
        missingActions.length || missingDetails.length || invisibleFocus.length || !enterOk
          ? `missingActions=[${missingActions.join(",")}] missingDetails=[${missingDetails.join(",")}] invisibleFocus=[${invisibleFocus.join(",")}] ${enterDetail}`
          : `reached ${expected.actions.length} actions & ${expected.details.length} Details with visible focus; ${enterDetail}`,
      )

      // Graph has a size after the quest's Details is opened.
      await p.eval(`(() => {
        const d = document.querySelector('main.questpage details.qp-details');
        if (d) { d.open = true; d.dispatchEvent(new Event("toggle")); }
      })()`)
      await p.settle()
      await Bun.sleep(80)
      await p.settle()
      const graph = await p.eval<{ graphW: number; graphH: number; svgW: number; svgH: number; lines: number; nodes: number }>(`(() => {
        const g = document.querySelector('main.questpage details.qp-details .way-graph');
        const svg = document.querySelector('main.questpage details.qp-details svg.way-lines');
        const gr = g ? g.getBoundingClientRect() : { width: 0, height: 0 };
        const sr = svg ? svg.getBoundingClientRect() : { width: 0, height: 0 };
        const lines = svg ? svg.querySelectorAll('path.way-line[d]').length : 0;
        const nodes = g ? Array.from(g.querySelectorAll('.way-node')).filter(n => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length : 0;
        return {
          graphW: Math.round(gr.width),
          graphH: Math.round(gr.height),
          svgW: Math.round(sr.width),
          svgH: Math.round(sr.height),
          lines,
          nodes,
        };
      })()`)
      const graphOk = graph.graphW > 0 && graph.graphH > 0 && graph.svgW > 0 && graph.svgH > 0 && graph.lines >= 5 && graph.nodes === 5
      record(
        1010,
        "q-working graph sized after Details open",
        graphOk,
        `graph=${graph.graphW}x${graph.graphH}, svg=${graph.svgW}x${graph.svgH}, lines=${graph.lines}, nodes=${graph.nodes}`,
      )
    } finally {
      await p.close()
    }
  })())

  // Deep-link #w/lantern/quest/q-working/task/q-working-4
  auditTasks.push((async () => {
    const p = await cdp.newPage({ contextId: afterCtx, width: 360, height: 800, theme: "dark", reducedMotion: true, mobile: true })
    try {
      await p.goto(questUrl(afterSrv, "q-working", "task/q-working-4"))
      await p.waitFor(`document.querySelector('main.questpage[data-quest="q-working"]')`, "deep-link task 4")
      await p.settle()
      await Bun.sleep(100)
      const info = await p.eval<{ open: boolean; inView: boolean; top: number; bottom: number; viewTop: number; viewBottom: number }>(`(() => {
        const row = document.querySelector('[data-target="task:q-working-4"]');
        const det = row && row.querySelector('details.task-details');
        const sc = document.querySelector('.qp-scroll');
        const r = row ? row.getBoundingClientRect() : { top: -1, bottom: -1 };
        const sr = sc ? sc.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
        const inView = !!row && r.bottom > sr.top && r.top < sr.bottom;
        return { open: !!(det && det.open), inView, top: Math.round(r.top), bottom: Math.round(r.bottom), viewTop: Math.round(sr.top), viewBottom: Math.round(sr.bottom) };
      })()`)
      record(
        1020,
        "deep-link #w/lantern/quest/q-working/task/q-working-4",
        info.open && info.inView,
        `open=${info.open}, inView=${info.inView} (row ${info.top}..${info.bottom} in ${info.viewTop}..${info.viewBottom})`,
      )
    } finally {
      await p.close()
    }
  })())

  // Deep-link #w/lantern/quest/q-asking/plan
  auditTasks.push((async () => {
    const p = await cdp.newPage({ contextId: afterCtx, width: 360, height: 800, theme: "dark", reducedMotion: true, mobile: true })
    try {
      await p.goto(questUrl(afterSrv, "q-asking", "plan"))
      await p.waitFor(`document.querySelector('main.questpage[data-quest="q-asking"]')`, "deep-link plan")
      await p.settle()
      await Bun.sleep(100)
      const info = await p.eval<{ open: boolean; inView: boolean; top: number; bottom: number; viewTop: number; viewBottom: number }>(`(() => {
        const det = document.querySelector('details[data-target="plan"]');
        const sc = document.querySelector('.qp-scroll');
        const r = det ? det.getBoundingClientRect() : { top: -1, bottom: -1 };
        const sr = sc ? sc.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
        const inView = !!det && r.bottom > sr.top && r.top < sr.bottom;
        return { open: !!(det && det.open), inView, top: Math.round(r.top), bottom: Math.round(r.bottom), viewTop: Math.round(sr.top), viewBottom: Math.round(sr.bottom) };
      })()`)
      record(
        1030,
        "deep-link #w/lantern/quest/q-asking/plan",
        info.open && info.inView,
        `open=${info.open}, inView=${info.inView} (plan ${info.top}..${info.bottom} in ${info.viewTop}..${info.viewBottom})`,
      )
    } finally {
      await p.close()
    }
  })())

  // --- 2. Capture panels for both sheets in parallel with the browser checks ---

  async function captureQuestPage(opts: {
    contextId: string
    url: string
    width: number
    theme: "light" | "dark"
    openTask4?: boolean
    maxHeight: number
  }): Promise<string> {
    const p = await cdp.newPage({ contextId: opts.contextId, width: opts.width, height: 900, theme: opts.theme, reducedMotion: true, mobile: opts.width <= 500 })
    try {
      await p.goto(opts.url)
      await p.waitFor(`document.querySelector('main.questpage')`, `capture ${opts.url}`)
      await p.settle()
      if (opts.openTask4) {
        await p.eval(`(() => {
          const det = document.querySelector('[data-target="task:q-working-4"] details.task-details');
          if (det && !det.open) det.open = true;
        })()`)
        await p.settle()
      }
      const fullH = await p.eval<number>(`(() => {
        const top = document.querySelector('main.questpage .bar-top')?.getBoundingClientRect().height || 0;
        const tab = document.querySelector('.tabbar')?.getBoundingClientRect().height || 0;
        const sc = document.querySelector('.qp-scroll');
        const bodyH = sc ? sc.scrollHeight : document.documentElement.scrollHeight;
        return Math.ceil(top + bodyH + tab + 8);
      })()`)
      const targetH = Math.max(760, Math.min(opts.maxHeight, fullH))
      await p.setViewport(opts.width, targetH)
      await p.settle()
      // Reset scroll to top so hero is cleanly aligned at top.
      await p.eval(`const sc = document.querySelector('.qp-scroll'); if (sc) sc.scrollTop = 0;`)
      await p.settle()
      return await p.screenshot()
    } finally {
      await p.close()
    }
  }

  async function captureBoardCard(opts: {
    contextId: string
    url: string
    width: number
    theme: "light" | "dark"
  }): Promise<string> {
    const p = await cdp.newPage({ contextId: opts.contextId, width: opts.width, height: 1400, theme: opts.theme, reducedMotion: true, mobile: true })
    try {
      await p.goto(opts.url)
      await p.waitFor(`document.querySelector('aside .panel article.quest[data-quest="q-working"]')`, `board card ${opts.url}`)
      await p.settle()
      // Cards use content-visibility: auto; scroll into view first so the real card lays out, then size viewport & re-center.
      await p.eval(`document.querySelector('aside .panel article.quest[data-quest="q-working"]')?.scrollIntoView({ block: "center" })`)
      await p.settle()
      await Bun.sleep(60)
      await p.settle()
      const cardH = await p.eval<number>(`(() => {
        const card = document.querySelector('aside .panel article.quest[data-quest="q-working"]');
        return card ? Math.ceil(card.getBoundingClientRect().height) : 600;
      })()`)
      const vpH = Math.max(960, cardH + 260)
      await p.setViewport(opts.width, vpH)
      await p.settle()
      // Scroll twice so content-visibility adjustments above the card settle completely.
      for (let attempt = 0; attempt < 3; attempt++) {
        await p.eval(`(() => {
          const panel = document.querySelector('aside .panel');
          const card = panel?.querySelector('article.quest[data-quest="q-working"]');
          if (!panel || !card) return;
          const cr = card.getBoundingClientRect();
          const pr = panel.getBoundingClientRect();
          panel.scrollTop += (cr.top - pr.top) - 14;
        })()`)
        await p.settle()
      }
      const rect = await p.eval<{ x: number; y: number; width: number; height: number }>(`(() => {
        const panel = document.querySelector('aside .panel');
        const card = panel?.querySelector('article.quest[data-quest="q-working"]');
        const cr = card.getBoundingClientRect();
        const pr = panel ? panel.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
        const pad = 12;
        const y = Math.max(Math.floor(pr.top), Math.floor(cr.top - pad));
        const bottom = Math.min(Math.ceil(pr.bottom), Math.ceil(cr.bottom + pad));
        return { x: 0, y, width: window.innerWidth, height: Math.max(120, bottom - y) };
      })()`)
      return await p.screenshot(rect)
    } finally {
      await p.close()
    }
  }

  const shotsPromise = Promise.all([
    // q9-7-page.png (1280px light & dark, before & after)
    captureQuestPage({ contextId: beforeCtx, url: questUrl(beforeSrv, "q-working"), width: 1280, theme: "light", maxHeight: 1460 }),
    captureQuestPage({ contextId: afterCtx, url: questUrl(afterSrv, "q-working"), width: 1280, theme: "light", maxHeight: 1460 }),
    captureQuestPage({ contextId: beforeCtx, url: questUrl(beforeSrv, "q-working"), width: 1280, theme: "dark", maxHeight: 1460 }),
    captureQuestPage({ contextId: afterCtx, url: questUrl(afterSrv, "q-working"), width: 1280, theme: "dark", maxHeight: 1460 }),
    // q9-7-phone.png (390px board card & quest page before/after + after with Task 4 Details open)
    captureBoardCard({ contextId: beforeCtx, url: `${beforeSrv.url}/#w/${project.id}/board`, width: 390, theme: "dark" }),
    captureBoardCard({ contextId: afterCtx, url: `${afterSrv.url}/#w/${project.id}/board`, width: 390, theme: "dark" }),
    captureQuestPage({ contextId: beforeCtx, url: questUrl(beforeSrv, "q-working"), width: 390, theme: "dark", maxHeight: 2200 }),
    captureQuestPage({ contextId: afterCtx, url: questUrl(afterSrv, "q-working"), width: 390, theme: "dark", maxHeight: 2200 }),
    captureQuestPage({ contextId: afterCtx, url: questUrl(afterSrv, "q-working"), width: 390, theme: "dark", openTask4: true, maxHeight: 3000 }),
  ])

  const [, captured] = await Promise.all([Promise.all(auditTasks), shotsPromise])
  const [
    pageBeforeLight, pageAfterLight, pageBeforeDark, pageAfterDark,
    cardBeforePhone, cardAfterPhone, pageBeforePhone, pageAfterPhone, pageAfterTask4Phone,
  ] = captured

  // Compose and write the two PNG sheets in parallel.
  mkdirSync(outDir, { recursive: true })
  const pageSheetPath = join(outDir, "q9-7-page.png")
  const phoneSheetPath = join(outDir, "q9-7-phone.png")

  async function renderSheet(html: string, destPath: string) {
    const p = await cdp.newPage({ contextId: afterCtx, width: 1400, height: 900, theme: "dark", reducedMotion: true, mobile: false })
    try {
      await p.setHtml(html)
      const dims = await p.eval<{ w: number; h: number }>(`(() => {
        const s = document.querySelector(".sheet");
        const r = s.getBoundingClientRect();
        return { w: Math.ceil(r.width), h: Math.ceil(r.height) };
      })()`)
      await p.setViewport(dims.w, dims.h)
      await p.settle()
      const b64 = await p.screenshot({ x: 0, y: 0, width: dims.w, height: dims.h })
      const buf = Buffer.from(b64, "base64")
      writeFileSync(destPath, buf)
      return { bytes: buf.length, w: dims.w, h: dims.h }
    } finally {
      await p.close()
    }
  }

  const [pageMeta, phoneMeta] = await Promise.all([
    renderSheet(buildSheetHtml({
      title: "Quest page (q-working) — Before vs After at 1280 px",
      subtitle: `before ${beforeCommit.slice(0, 8)} · after working tree`,
      rows: [
        {
          items: [
            { caption: "Before · 1280 px · light", b64: pageBeforeLight, width: 1280 },
            { caption: "After · 1280 px · light", b64: pageAfterLight, width: 1280 },
          ],
        },
        {
          items: [
            { caption: "Before · 1280 px · dark", b64: pageBeforeDark, width: 1280 },
            { caption: "After · 1280 px · dark", b64: pageAfterDark, width: 1280 },
          ],
        },
      ],
    }), pageSheetPath),
    renderSheet(buildSheetHtml({
      title: "Phone (390 px) — Board card & quest page (q-working) Before vs After",
      subtitle: `before ${beforeCommit.slice(0, 8)} · after working tree`,
      rows: [
        {
          items: [
            { caption: "Board card · Before (390 px)", b64: cardBeforePhone, width: 390 },
            { caption: "Board card · After (390 px)", b64: cardAfterPhone, width: 390 },
          ],
        },
        {
          items: [
            { caption: "Quest page · Before (390 px)", b64: pageBeforePhone, width: 390 },
            { caption: "Quest page · After (390 px)", b64: pageAfterPhone, width: 390 },
            { caption: "Quest page · After, Task 4 Details open", b64: pageAfterTask4Phone, width: 390 },
          ],
        },
      ],
    }), phoneSheetPath),
  ])

  record(
    2000,
    "sheet q9-7-page.png",
    pageMeta.bytes > 0 && pageMeta.bytes < MAX_SHEET_BYTES,
    `${pageSheetPath} (${pageMeta.w}x${pageMeta.h}, ${(pageMeta.bytes / 1024).toFixed(0)} KB)`,
  )
  record(
    2010,
    "sheet q9-7-phone.png",
    phoneMeta.bytes > 0 && phoneMeta.bytes < MAX_SHEET_BYTES,
    `${phoneSheetPath} (${phoneMeta.w}x${phoneMeta.h}, ${(phoneMeta.bytes / 1024).toFixed(0)} KB)`,
  )

  cdp.close()

  results.sort((a, b) => a.order - b.order)
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name}: ${r.detail}`)

  const failed = results.filter(r => !r.pass)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed (Chrome: ${basename(chromeBin!)})`)
  return failed.length ? 1 : 0
}

let exitCode = 1
try {
  exitCode = await run()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  exitCode = 1
} finally {
  await cleanup()
}
process.exit(exitCode)
