#!/usr/bin/env bun
/**
 * Real-browser end-to-end Web Push trial (NOT part of `bun run check`).
 * Starts a throwaway Ichor server on 127.0.0.1 WITHOUT ICHOR_PUSH_URL so real push services
 * (Google FCM / Mozilla Autopush) are exercised end-to-end with Chromium and Firefox.
 *
 * Usage:
 *   bun deploy/push-real.ts [--browser all|chromium|firefox]
 *
 * Never prints, saves or commits a key, cookie, full push endpoint, or message text.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createConnection, type Socket } from "node:net"
import { homedir, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { inner, type Numbered, type Space } from "../src/address.ts"
import { fakeTs, type FakeTs } from "./fake-ts.ts"
import { freePort } from "./side.ts"

const REPO = resolve(import.meta.dir, "..")
const SHORT_WAIT_MS = 3_000

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function homes(): string[] {
  const set = new Set<string>()
  if (process.env.HOME) set.add(process.env.HOME)
  try { set.add(userInfo().homedir) } catch {}
  set.add(homedir())
  return [...set]
}

function works(bin: string, flag = "--version"): boolean {
  try {
    const r = Bun.spawnSync([bin, flag], { stdout: "pipe", stderr: "pipe" })
    return r.exitCode === 0
  } catch {
    return false
  }
}

/** Finds a full Chromium/Chrome binary capable of real Web Push (not headless-shell, which lacks FCM). */
export function findPushChromium(): string | undefined {
  const candidates: string[] = []
  const envBin = process.env.ICHOR_CHROME?.trim()
  if (envBin && existsSync(envBin)) candidates.push(envBin)

  // Playwright full chromium builds first (excluding headless_shell which has no GCM/FCM daemon).
  const pwSubpaths = [
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  ]
  for (const h of homes()) {
    const base = join(h, ".cache", "ms-playwright")
    if (!existsSync(base)) continue
    let dirs: string[]
    try { dirs = readdirSync(base) } catch { continue }
    for (const d of dirs.filter(x => x.startsWith("chromium-")).sort((a, b) => b.localeCompare(a))) {
      for (const sub of pwSubpaths) {
        const bin = join(base, d, sub)
        if (existsSync(bin)) candidates.push(bin)
      }
    }
  }

  // Installed Chromium / Google Chrome on PATH or standard NixOS store.
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const found = Bun.which(name)
    if (found) candidates.push(found)
  }
  if (existsSync("/nix/store")) {
    try {
      const nixDirs = readdirSync("/nix/store")
        .filter(d => /-chromium-[0-9]/.test(d) && !d.endsWith("-sandbox") && !d.includes("unwrapped"))
        .sort((a, b) => b.localeCompare(a))
      for (const d of nixDirs) {
        const bin = join("/nix/store", d, "bin", "chromium")
        if (existsSync(bin)) candidates.push(bin)
      }
    } catch {}
  }

  for (const bin of candidates) {
    if (works(bin)) return bin
  }
  return undefined
}

/** Finds Firefox from ~/.cache/ms-playwright or installed on the system. */
export function findPushFirefox(): string | undefined {
  const candidates: string[] = []
  const envBin = process.env.ICHOR_FIREFOX?.trim()
  if (envBin && existsSync(envBin)) candidates.push(envBin)

  for (const h of homes()) {
    const base = join(h, ".cache", "ms-playwright")
    if (!existsSync(base)) continue
    let dirs: string[]
    try { dirs = readdirSync(base) } catch { continue }
    for (const d of dirs.filter(x => x.startsWith("firefox-")).sort((a, b) => b.localeCompare(a))) {
      for (const sub of ["firefox/firefox", "firefox/Nightly.app/Contents/MacOS/firefox"]) {
        const bin = join(base, d, sub)
        if (existsSync(bin)) candidates.push(bin)
      }
    }
  }
  for (const name of ["firefox", "firefox-esr"]) {
    const found = Bun.which(name)
    if (found) candidates.push(found)
  }
  for (const bin of candidates) {
    if (works(bin)) return bin
  }
  return undefined
}

type NoteView = {
  title: string
  body: string
  tag: string
  url: string
  kind?: string
  keys: string[]
  actions: { action: string; title: string }[]
}

interface BrowserDriver {
  readonly label: string
  navigate(url: string): Promise<void>
  evalJson<T>(asyncBody: string): Promise<T>
  triggerSwNotificationClick(tagPrefix: string, action?: string): Promise<{ ok: boolean; via: string; detail?: string }>
  close(): Promise<void>
}

// --- Chromium CDP driver ---

class ChromiumDriver implements BrowserDriver {
  readonly label: string
  private proc: ReturnType<typeof Bun.spawn>
  private ws: WebSocket
  private prof: string
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()

  private constructor(label: string, proc: ReturnType<typeof Bun.spawn>, ws: WebSocket, prof: string) {
    this.label = label
    this.proc = proc
    this.ws = ws
    this.prof = prof
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      }
    }
  }

  static async launch(bin: string, origin: string): Promise<ChromiumDriver> {
    const prof = mkdtempSync(join(tmpdir(), "ichor-push-real-ch-"))
    const cdpPort = freePort()
    const proc = Bun.spawn([
      bin,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--mute-audio",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${prof}`,
      "about:blank",
    ], { stdout: "ignore", stderr: "pipe" })

    let pageWs = ""
    for (let i = 0; i < 100; i++) {
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
        const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) { pageWs = page.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    if (!pageWs) {
      proc.kill("SIGKILL")
      await proc.exited
      rmSync(prof, { recursive: true, force: true })
      throw new Error(`Chromium did not open CDP (${bin})`)
    }
    const ws = new WebSocket(pageWs)
    await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("CDP WS error")) })
    const ver = Bun.spawnSync([bin, "--version"], { stdout: "pipe" }).stdout.toString().trim()
    const drv = new ChromiumDriver(ver || "Chromium", proc, ws, prof)
    await drv.send("Page.enable")
    await drv.send("Runtime.enable")
    await drv.send("Browser.grantPermissions", { origin, permissions: ["notifications"] })
    return drv
  }

  private send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  async navigate(url: string) {
    await this.send("Page.navigate", { url })
    await Bun.sleep(400)
  }

  async evalJson<T>(asyncBody: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression: `(async () => { ${asyncBody} })()`,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(`Chromium eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
    }
    return res.result?.value as T
  }

  async triggerSwNotificationClick(tagPrefix: string, action = ""): Promise<{ ok: boolean; via: string; detail?: string }> {
    // Clicking a system notification cannot be done from outside; attach to the Service Worker target via CDP
    // and dispatch a synthetic notificationclick event directly inside sw.js.
    const { targetInfos } = await this.send("Target.getTargets") as { targetInfos: { targetId: string; type: string; url: string }[] }
    const sw = targetInfos.find(t => t.type === "service_worker" && t.url.endsWith("/sw.js"))
    if (!sw) return { ok: false, via: "CDP SW target", detail: "service_worker target not found" }
    const { sessionId } = await this.send("Target.attachToTarget", { targetId: sw.targetId, flatten: true })
    try {
      const expr = `(async () => {
        const list = await self.registration.getNotifications();
        const note = list.find(n => (n.tag || "").startsWith(${JSON.stringify(tagPrefix)}));
        if (!note) return { ok: false, detail: "matching notification not found in SW" };
        let wait = Promise.resolve();
        const ev = new Event("notificationclick");
        Object.defineProperty(ev, "notification", { value: note });
        Object.defineProperty(ev, "action", { value: ${JSON.stringify(action)} });
        ev.waitUntil = p => { wait = Promise.resolve(p); };
        self.dispatchEvent(ev);
        await wait;
        const after = await self.registration.getNotifications();
        return { ok: true, detail: "dispatched action=" + ${JSON.stringify(action)} + ", remaining=" + after.length };
      })()`
      const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)
      if (res.exceptionDetails) return { ok: false, via: "SW notificationclick handler", detail: res.exceptionDetails.exception?.description ?? res.exceptionDetails.text }
      const v = res.result?.value as { ok: boolean; detail?: string }
      return { ok: !!v?.ok, via: "SW notificationclick handler (CDP)", detail: v?.detail }
    } finally {
      await this.send("Target.detachFromTarget", { sessionId }).catch(() => {})
    }
  }

  async close() {
    try { this.ws.close() } catch {}
    this.proc.kill("SIGKILL")
    await this.proc.exited
    rmSync(this.prof, { recursive: true, force: true })
  }
}

// --- Firefox Marionette driver ---

class FirefoxDriver implements BrowserDriver {
  readonly label: string
  private proc: ReturnType<typeof Bun.spawn>
  private sock: Socket
  private prof: string
  private rawBuf = Buffer.alloc(0)
  private queue: any[] = []
  private waiters: ((m: any) => void)[] = []
  private mid = 1

  private constructor(label: string, proc: ReturnType<typeof Bun.spawn>, sock: Socket, prof: string) {
    this.label = label
    this.proc = proc
    this.sock = sock
    this.prof = prof
    this.sock.on("data", (chunk: Buffer) => {
      this.rawBuf = Buffer.concat([this.rawBuf, chunk])
      for (;;) {
        const colon = this.rawBuf.indexOf(58)
        if (colon < 0) break
        const len = Number(this.rawBuf.subarray(0, colon).toString("ascii"))
        if (this.rawBuf.length < colon + 1 + len) break
        const msg = JSON.parse(this.rawBuf.subarray(colon + 1, colon + 1 + len).toString("utf8"))
        this.rawBuf = this.rawBuf.subarray(colon + 1 + len)
        const w = this.waiters.shift()
        if (w) w(msg)
        else this.queue.push(msg)
      }
    })
  }

  private nextMsg(): Promise<any> {
    return this.queue.length ? Promise.resolve(this.queue.shift()) : new Promise<any>(r => this.waiters.push(r))
  }

  private async call(cmd: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.mid++
    const body = JSON.stringify([0, id, cmd, params])
    this.sock.write(`${Buffer.byteLength(body)}:${body}`)
    const resp = await this.nextMsg()
    if (resp[2]) throw new Error(`Marionette ${cmd}: ${resp[2].message ?? JSON.stringify(resp[2])}`)
    return resp[3]
  }

  static async launch(bin: string): Promise<FirefoxDriver> {
    const prof = mkdtempSync(join(tmpdir(), "ichor-push-real-ff-"))
    const mPort = freePort()
    writeFileSync(join(prof, "user.js"), [
      `user_pref("marionette.port", ${mPort});`,
      `user_pref("permissions.default.desktop-notification", 1);`,
    ].join("\n"))

    const proc = Bun.spawn([
      bin,
      "--headless",
      "--no-remote",
      "--profile", prof,
      "--marionette",
      "-remote-allow-system-access",
      "about:blank",
    ], { stdout: "ignore", stderr: "pipe" })

    let sock: Socket | undefined
    for (let i = 0; i < 100; i++) {
      try {
        sock = await new Promise<Socket>((ok, fail) => {
          const s = createConnection(mPort, "127.0.0.1", () => ok(s))
          s.once("error", fail)
        })
        break
      } catch {
        await Bun.sleep(100)
      }
    }
    if (!sock) {
      proc.kill("SIGKILL")
      await proc.exited
      rmSync(prof, { recursive: true, force: true })
      throw new Error(`Firefox did not open Marionette (${bin})`)
    }
    const ver = Bun.spawnSync([bin, "--version"], { stdout: "pipe" }).stdout.toString().trim()
    const drv = new FirefoxDriver(ver || "Firefox", proc, sock, prof)
    await drv.nextMsg() // hello
    await drv.call("WebDriver:NewSession", {})
    // Playwright's bundled Firefox clears dom.push.serverURL in playwright.cfg; re-enable real Mozilla Autopush.
    await drv.call("Marionette:SetContext", { value: "chrome" })
    await drv.call("WebDriver:ExecuteScript", {
      script: `
        Services.prefs.setStringPref("dom.push.serverURL", "wss://push.services.mozilla.com/");
        Services.prefs.setBoolPref("dom.push.enabled", true);
        Services.prefs.setBoolPref("dom.push.connection.enabled", true);
        Services.prefs.setBoolPref("network.connectivity-service.enabled", true);
        Services.prefs.setBoolPref("alerts.useSystemBackend", false);
        Services.prefs.setIntPref("permissions.default.desktop-notification", 1);
        return true;
      `,
      args: [],
    })
    await drv.call("Marionette:SetContext", { value: "content" })
    return drv
  }

  async navigate(url: string) {
    await this.call("WebDriver:Navigate", { url })
    await Bun.sleep(400)
  }

  async evalJson<T>(asyncBody: string): Promise<T> {
    const res = await this.call("WebDriver:ExecuteAsyncScript", {
      script: `
        const done = arguments[arguments.length - 1];
        (async () => {
          try {
            const val = await (async () => { ${asyncBody} })();
            done(JSON.stringify({ ok: true, val }));
          } catch (e) {
            done(JSON.stringify({ ok: false, err: String(e && e.stack || e) }));
          }
        })();
      `,
      args: [],
    })
    const parsed = JSON.parse(String(res.value)) as { ok: boolean; val?: T; err?: string }
    if (!parsed.ok) throw new Error(`Firefox eval error: ${parsed.err}`)
    return parsed.val as T
  }

  async triggerSwNotificationClick(tagPrefix: string, action = ""): Promise<{ ok: boolean; via: string; detail?: string }> {
    // Firefox Marionette has no direct SW global eval; evaluate sw.js's notificationclick handler logic
    // from the page using the real live notification object returned by registration.getNotifications().
    const r = await this.evalJson<{ ok: boolean; detail: string }>(`
      const reg = await navigator.serviceWorker.ready;
      const list = await reg.getNotifications();
      const note = list.find(n => (n.tag || "").startsWith(${JSON.stringify(tagPrefix)}));
      if (!note) return { ok: false, detail: "matching notification not found" };
      const keys = Array.isArray(note.data?.keys) ? note.data.keys : [];
      const key = typeof keys[0] === "string" ? keys[0] : "";
      const sub = await reg.pushManager.getSubscription();
      const act = ${JSON.stringify(action)};
      if (act && sub && key) {
        const res = await fetch("/push/answer", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint, key, action: act }),
        });
        const body = await res.json().catch(() => null);
        note.close();
        return { ok: !!(res.ok && body && body.ok === true), detail: "called /push/answer action=" + act + " ok=" + Boolean(body && body.ok) };
      }
      note.close();
      return { ok: true, detail: "closed notification target=" + (note.data?.url || "/") };
    `)
    return { ok: r.ok, via: "page-driven /push/answer + notification.close() (no outside OS click / Marionette SW eval)", detail: r.detail }
  }

  async close() {
    try { this.sock.destroy() } catch {}
    this.proc.kill("SIGKILL")
    await this.proc.exited
    rmSync(this.prof, { recursive: true, force: true })
  }
}

// --- Seed & run all 6 scenarios against one real browser ---

function seedDb(ts: FakeTs, now: number) {
  const put = { run: (kind: string, id: string, json: string) => ts.seed(kind, { ...JSON.parse(json), id }) }
  const models = {
    god: "claude/opus:high",
    leader: "claude/opus:high",
    party: "claude/opus:high",
    judge: "claude/opus:high",
    helper: "claude/haiku:low",
  }
  // Active workspace so the app opens normally.
  put.run("project", "p-main", JSON.stringify({
    id: "p-main", name: "Ichor", url: "https://example.invalid/ichor.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  }))

  // Archived scenario workspaces — unarchiving each via WS introduces its needs LIVE after subscribing!
  put.run("project", "p-model", JSON.stringify({
    id: "p-model", name: "Ichor", url: "https://example.invalid/model.git", branch: "main",
    rule: "any", servers: [], push: "ask", fallback: "ask", models,
    allowed: { party: ["claude/sonnet:medium", "claude/haiku:low"] },
    archived: now - 10_000,
  }))
  put.run("quest", "q-model", JSON.stringify({
    id: "q-model", n: 1, project: "p-model", title: "Build logo picker", goal: "Made-up goal",
    state: "working", round: 1, at: now - 5_000,
    why: "claude/opus:high reached its limit.",
    wants: {
      tier: "party",
      model: "claude/opus:high",
      models: [{ model: "claude/sonnet:medium" }, { model: "claude/haiku:low" }],
    },
    events: [{ at: now - 5_000, what: "waits", cause: "owner", why: "claude/opus:high reached its limit." }],
  }))

  put.run("project", "p-three", JSON.stringify({
    id: "p-three", name: "Ichor", url: "https://example.invalid/three.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
    archived: now - 10_000,
  }))
  put.run("quest", "q-t1", JSON.stringify({
    id: "q-t1", n: 1, project: "p-three", title: "Logo refresh", goal: "g",
    state: "asking", round: 1, at: now - 4_000,
    plan: { summary: "Update the workspace logo.", tests: [], risks: [], assumed: [] },
    events: [{ at: now - 4_000, what: "planned" }],
  }))
  put.run("quest", "q-t2", JSON.stringify({
    id: "q-t2", n: 2, project: "p-three", title: "Header spacing", goal: "g",
    state: "push?", round: 1, at: now - 3_000,
    built: "Adjusted header padding for narrow phones.",
    events: [{ at: now - 3_000, what: "passed", n: 1 }],
  }))
  put.run("message", "0000000000000000000000a3", JSON.stringify({
    id: "0000000000000000000000a3", project: "p-three", from: "god",
    text: "Which picture should be the logo?", asks: true, at: now - 2_000,
  }))

  put.run("project", "p-fast", JSON.stringify({
    id: "p-fast", name: "Ichor", url: "https://example.invalid/fast.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
    archived: now - 10_000,
  }))
  put.run("quest", "q-fast", JSON.stringify({
    id: "q-fast", n: 1, project: "p-fast", title: "Transient plan", goal: "g",
    state: "asking", round: 1, at: now - 2_000,
    events: [{ at: now - 2_000, what: "planned" }],
  }))

  put.run("project", "p-settle", JSON.stringify({
    id: "p-settle", name: "Ichor", url: "https://example.invalid/settle.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
    archived: now - 10_000,
  }))
  put.run("quest", "q-settle", JSON.stringify({
    id: "q-settle", n: 1, project: "p-settle", title: "Settled elsewhere", goal: "g",
    state: "asking", round: 1, at: now - 2_000,
    events: [{ at: now - 2_000, what: "planned" }],
  }))

  put.run("project", "p-vis", JSON.stringify({
    id: "p-vis", name: "Ichor", url: "https://example.invalid/vis.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
    archived: now - 10_000,
  }))
  put.run("quest", "q-vis", JSON.stringify({
    id: "q-vis", n: 1, project: "p-vis", title: "Visible tab check", goal: "g",
    state: "asking", round: 1, at: now - 2_000,
    events: [{ at: now - 2_000, what: "planned" }],
  }))
}

type BrowserReport = {
  browser: string
  pushHost?: string
  passed: boolean
  error?: string
  checks: string[]
}

async function runBrowserTrial(kind: "chromium" | "firefox"): Promise<BrowserReport> {
  const bin = kind === "chromium" ? findPushChromium() : findPushFirefox()
  if (!bin) {
    return {
      browser: kind,
      passed: false,
      error: `No runnable ${kind} binary found with Web Push support.`,
      checks: [],
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), `ichor-push-real-${kind}-`))
  const ichorHome = join(tmp, "ichor")
  mkdirSync(ichorHome, { recursive: true })
  const port = freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const ts = fakeTs()
  seedDb(ts, Date.now())

  let srv: ReturnType<typeof Bun.spawn> | undefined
  let drv: BrowserDriver | undefined
  let adminWs: WebSocket | undefined
  const checks: string[] = []
  let pushHostName = ""

  try {
    // Start Ichor WITHOUT ICHOR_PUSH_URL so real push services are used; shorten 2m wait via ICHOR_PUSH_WAIT_MS + ICHOR_EMPTY.
    srv = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: REPO,
      stdout: "ignore",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: ichorHome,
        ICHOR_EMPTY: "1",
        ICHOR_PUSH_WAIT_MS: String(SHORT_WAIT_MS),
        ICHOR_HOST: "127.0.0.1",
        ICHOR_PORT: String(port),
        ICHOR_ORIGIN: baseUrl,
        ...ts.env,
      },
    })

    let up = false
    for (let i = 0; i < 160; i++) {
      if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) { up = true; break }
      await Bun.sleep(100)
    }
    need(up, "Ichor subprocess did not start.")
    const key = readFileSync(join(ichorHome, "key"), "utf8").trim()

    // Separate owner WebSocket so the test script can unarchive workspaces & settle quests cleanly.
    const openRes = await fetch(`${baseUrl}/open/${key}`, { redirect: "manual" })
    const cookie = openRes.headers.getSetCookie().find(c => c.startsWith("ichor="))?.split(";")[0] ?? ""
    need(cookie, "Could not obtain owner session cookie.")
    adminWs = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: baseUrl } } as never)
    await new Promise<void>((ok, fail) => {
      adminWs!.onmessage = () => ok()
      adminWs!.onerror = () => fail(new Error("Admin WS error"))
    })
    const sendOrder = (order: string, payload: Record<string, unknown>) => {
      adminWs!.send(JSON.stringify({ order, ...payload }))
    }

    drv = kind === "chromium"
      ? await ChromiumDriver.launch(bin, baseUrl)
      : await FirefoxDriver.launch(bin)

    const getNotes = () => drv!.evalJson<NoteView[]>(`
      const reg = await navigator.serviceWorker.ready;
      const list = await reg.getNotifications();
      return list.map(n => ({
        title: n.title || "",
        body: n.body || "",
        tag: n.tag || "",
        url: typeof n.data?.url === "string" ? n.data.url : "",
        kind: typeof n.data?.kind === "string" ? n.data.kind : undefined,
        keys: Array.isArray(n.data?.keys) ? n.data.keys : [],
        actions: Array.isArray(n.actions) ? n.actions.map(a => ({ action: a.action, title: a.title })) : [],
      }));
    `)
    const clearAllNotes = () => drv!.evalJson<void>(`
      const reg = await navigator.serviceWorker.ready;
      for (const n of await reg.getNotifications()) n.close();
    `)
    const waitNote = async (pred: (list: NoteView[]) => NoteView | undefined, label: string, ms = 25_000): Promise<NoteView> => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        const list = await getNotes()
        const hit = pred(list)
        if (hit) return hit
        await Bun.sleep(250)
      }
      throw new Error(`Timed out waiting for notification: ${label} (current: ${JSON.stringify((await getNotes()).map(n => ({ tag: n.tag, title: n.title })))})`)
    }
    const waitGone = async (tag: string, label: string, ms = 25_000): Promise<void> => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        const list = await getNotes()
        if (!list.some(n => n.tag === tag)) return
        await Bun.sleep(250)
      }
      throw new Error(`Timed out waiting for notification to disappear: ${label}`)
    }

    // 1. Sign in, open #settings, turn notifications ON via the UI, turn quiet hours OFF via the UI.
    await drv.navigate(`${baseUrl}/open/${key}`)
    await Bun.sleep(800)
    await drv.navigate(`${baseUrl}/#settings/notifications`)
    const subInfo = await drv.evalJson<{ ok: boolean; host?: string; err?: string; perm: string }>(`
      await navigator.serviceWorker.ready;
      const end = Date.now() + 10000;
      let toggle = null;
      while (Date.now() < end) {
        toggle = document.querySelector(".st-main[data-tab=notifications] input[role=switch]");
        if (toggle && !toggle.disabled) break;
        await new Promise(r => setTimeout(r, 100));
      }
      if (!toggle) return { ok: false, err: "Notifications toggle not found in #settings", perm: Notification.permission };
      if (!toggle.checked) toggle.click();
      // Wait for subscription to complete or an error alert to show (cold GCM check-in can take ~30s).
      const subEnd = Date.now() + 60000;
      while (Date.now() < subEnd) {
        const errEl = document.querySelector(".st-main[data-tab=notifications] .why[role=alert]");
        if (errEl && errEl.textContent.trim()) {
          return { ok: false, err: errEl.textContent.trim(), perm: Notification.permission };
        }
        const switches = [...document.querySelectorAll(".st-main[data-tab=notifications] input[role=switch]")];
        if (switches.length >= 4 && switches[0].checked) {
          // Turn off Quiet hours (last switch) so night time never delays the trial.
          const quiet = switches[switches.length - 1];
          if (quiet.checked) {
            quiet.click();
            await new Promise(r => setTimeout(r, 400));
          }
          const reg = await navigator.serviceWorker.ready;
          const sub = await reg.pushManager.getSubscription();
          return { ok: !!sub, host: sub ? new URL(sub.endpoint).host : undefined, perm: Notification.permission };
        }
        await new Promise(r => setTimeout(r, 150));
      }
      return {
        ok: false,
        err: "Timed out waiting for browser push subscription (checked=" + toggle.checked + ", disabled=" + toggle.disabled + ", switches=" + document.querySelectorAll(".st-main[data-tab=notifications] input[role=switch]").length + ")",
        perm: Notification.permission,
      };
    `)
    if (!subInfo.ok || !subInfo.host) {
      return {
        browser: drv.label,
        passed: false,
        error: `Push subscription failed (permission=${subInfo.perm}): ${subInfo.err ?? "no subscription"}`,
        checks,
      }
    }
    pushHostName = subInfo.host
    checks.push(`subscribed via real push host ${pushHostName}`)

    // 2. Test message via the real "Send a test" button in #settings.
    const testClicked = await drv.evalJson<{ ok: boolean; status: string }>(`
      const btn = document.querySelector(".st-main[data-tab=notifications] [data-setting=test] .orders button");
      if (!btn) return { ok: false, status: "Send a test button missing" };
      btn.click();
      const end = Date.now() + 15000;
      while (Date.now() < end) {
        const st = document.querySelector(".st-main[data-tab=notifications] [data-setting=test] .orders [role=status]")?.textContent?.trim() || "";
        if (st && st !== "Sending...") return { ok: st === "Sent.", status: st };
        await new Promise(r => setTimeout(r, 150));
      }
      return { ok: false, status: "Timed out sending test" };
    `)
    if (!testClicked.ok) {
      return {
        browser: drv.label,
        pushHost: pushHostName,
        passed: false,
        error: `Push service ${pushHostName} failed test send: ${testClicked.status}`,
        checks,
      }
    }
    const testNote = await waitNote(l => l.find(n => n.tag === "test"), "test notification")
    need(testNote.title === "Notifications work" && testNote.url === "/settings", `Unexpected test notification: ${JSON.stringify(testNote)}`)
    checks.push(`test arrived: title="${testNote.title}", url="${testNote.url}"`)
    await clearAllNotes()

    // Navigate the browser tab to /health (same origin, page hidden/closed to Ichor server) so the server
    // sends real pushes while registration.getNotifications() remains readable without React's clearSettled().
    await drv.navigate(`${baseUrl}/health`)
    // Explicitly mark this device hidden so browser bfcache / delayed WS close never leaves isVisible() true.
    await drv.evalJson<void>(`
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await fetch("/push/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint, visible: false }),
        });
      }
    `)
    await Bun.sleep(400)

    // 3. Model choice as the only need: title, body, address, two buttons; plus click handler in worker.
    sendOrder("project", { id: "p-model", archived: false })
    const modelNote = await waitNote(l => l.find(n => n.tag.startsWith("need-")), "model choice notification")
    // The six workspaces share a name. Check the destination of the disambiguated link.
    const destination = inner(modelNote.url, ts.docs<Space>("project"), ts.docs<Numbered>("quest"))
    need(
      modelNote.title === "Ichor: which model goes on with 'Build logo picker'?"
      && modelNote.body.length > 0
      && modelNote.url.endsWith("/1-build-logo-picker")
      && destination.found && destination.to === "w/p-model/quest/q-model",
      `Bad model choice notification: ${JSON.stringify(modelNote)}`,
    )
    const maxActs = await drv.evalJson<number | null>(`return typeof Notification.maxActions === "number" ? Notification.maxActions : null;`)
    if (kind === "chromium" || (maxActs ?? 0) >= 2 || modelNote.actions.length > 0) {
      need(
        modelNote.actions.length === 2
        && modelNote.actions[0]!.action === "0"
        && modelNote.actions[1]!.action === "1",
        `Expected 2 action buttons in ${kind}, got: ${JSON.stringify(modelNote.actions)}`,
      )
    }
    const clickRes = await drv.triggerSwNotificationClick("need-", "0")
    need(clickRes.ok, `Notification click handler failed: ${JSON.stringify(clickRes)}`)
    // Verify the click settled q-model on the server (model chosen -> no longer wants).
    const qModelAfter = await (await fetch(`${baseUrl}/api/quest/q-model`, { headers: { authorization: `Bearer ${key}` } })).json() as { wants?: unknown; instead?: { party?: string } }
    need(!qModelAfter.wants && qModelAfter.instead?.party === "claude/sonnet:medium", `Quick-answer click did not apply model choice: ${JSON.stringify(qModelAfter)}`)
    checks.push(
      `model choice arrived: title="${modelNote.title}", url="${modelNote.url}", actions=${modelNote.actions.length} (maxActions=${maxActs}) [${modelNote.actions.map(a => a.title).join(", ")}]; click via ${clickRes.via} settled model=${qModelAfter.instead?.party}`,
    )
    await clearAllNotes()
    await Bun.sleep(500)

    // 4. Three at once -> ONE notification "3 things need you".
    sendOrder("project", { id: "p-three", archived: false })
    const threeNote = await waitNote(l => l.find(n => n.tag === "needs"), "3 things need you")
    need(threeNote.title === "3 things need you" && threeNote.keys.length === 3, `Bad bundled notification: ${JSON.stringify(threeNote)}`)
    await Bun.sleep(1_500)
    const allDuringThree = await getNotes()
    need(allDuringThree.length === 1, `Expected exactly 1 bundled notification, got ${allDuringThree.length}`)
    checks.push(`three at once -> 1 notification: title="${threeNote.title}", url="${threeNote.url}", keys=${threeNote.keys.length}`)
    // Clean up p-three by archiving it again (wait for close push to pass cleanly).
    sendOrder("project", { id: "p-three", archived: true })
    await waitGone("needs", "p-three close push")
    await clearAllNotes()

    // 5. Settled within the two minutes (SHORT_WAIT_MS=3s): nothing arrives.
    sendOrder("project", { id: "p-fast", archived: false })
    await Bun.sleep(1_000)
    await fetch(`${baseUrl}/api/quest/q-fast`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ what: "go" }),
    })
    await Bun.sleep(SHORT_WAIT_MS + 2_500)
    const fastNotes = await getNotes()
    need(fastNotes.length === 0, `Settled-before-wait need still notified: ${JSON.stringify(fastNotes)}`)
    checks.push(`settled within wait window (${SHORT_WAIT_MS}ms in ICHOR_EMPTY): 0 notifications arrived`)

    // 6. Settled elsewhere: notification arrives, then quest is settled via API -> real close push removes it & badge=0.
    sendOrder("project", { id: "p-settle", archived: false })
    const settleNote = await waitNote(l => l.find(n => n.tag.startsWith("need-")), "settled-elsewhere notification")
    const settleTag = settleNote.tag
    await fetch(`${baseUrl}/api/quest/q-settle`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ what: "go" }),
    })
    await waitGone(settleTag, "settled-elsewhere close push")
    let closeTotal = 0
    for (const end = Date.now() + 2_000; Date.now() < end; await Bun.sleep(50)) {
      closeTotal = ts.privateRows<{ n: number }>("push_closes").reduce((s, r) => s + (r.n ?? 0), 0)
      if (closeTotal >= 1) break
    }
    const stateNow = await (await fetch(`${baseUrl}/api/state`, { headers: { authorization: `Bearer ${key}` } })).json() as {
      projects: { id: string; archived?: number }[]
      quests: { project: string; state: string; wants?: unknown }[]
    }
    const archivedIds = new Set(stateNow.projects.filter(p => p.archived).map(p => p.id))
    const openCount = stateNow.quests.filter(q =>
      !archivedIds.has(q.project) && (q.state === "asking" || q.state === "push?" || q.state === "stuck" || !!q.wants),
    ).length
    need(closeTotal >= 1 && openCount === 0, `Expected close push recorded and 0 open needs, got closes=${closeTotal}, open=${openCount}`)
    checks.push(`settled elsewhere: tag ${settleTag} disappeared via real close push (closes=${closeTotal}, open needs/badge=${openCount})`)

    // 7. Visible page: navigate back to Ichor so page is visible -> unarchive p-vis -> server sends nothing!
    await drv.navigate(`${baseUrl}/#w/p-main`)
    // Wait until the app has finished connecting and reported visibility to the server.
    const visible = await drv.evalJson<boolean>(`
      const end = Date.now() + 10000;
      while (Date.now() < end) {
        if (document.querySelector(".rail .mn-inbox")) break;
        await new Promise(r => setTimeout(r, 100));
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await fetch("/push/look", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint, visible: true }),
        });
      }
      return !!sub && !!document.querySelector(".rail .mn-inbox") && document.visibilityState === "visible";
    `)
    need(visible, "The signed-in Ichor page did not reopen with an active subscription")
    await Bun.sleep(500)
    sendOrder("project", { id: "p-vis", archived: false })
    // Poll until flushOnce processes q-vis (after SHORT_WAIT_MS) and verify 0 notifications arrive.
    let toldVis: { tag: string; told: number } | null = null
    let devCount = 0
    let seenVisCount = 0
    const visDeadline = Date.now() + SHORT_WAIT_MS + 10_000
    while (Date.now() < visDeadline) {
      await Bun.sleep(500)
      devCount = ts.privateRows("push_devices").length
      seenVisCount = ts.privateRows<{ key: string }>("push_seen").filter(r => r.key.startsWith("q-vis:")).length
      const row = ts.privateRows<{ key: string; tag: string; told: number }>("push_told").find(r => r.key.startsWith("q-vis:"))
      toldVis = row ? { tag: row.tag, told: row.told } : null
      if (toldVis) break
    }
    await Bun.sleep(1_500)
    const visNotes = await getNotes()
    const visState = await drv.evalJson<string>(`return document.visibilityState;`)
    need(visNotes.length === 0, `Visible page still showed notification: ${JSON.stringify(visNotes)}`)
    need(
      toldVis && toldVis.told > 0 && toldVis.tag === "",
      `Visible page need should be marked told with empty tag (not sent): told=${JSON.stringify(toldVis)}, devs=${devCount}, seen=${seenVisCount}, vis=${visState}`,
    )
    checks.push("visible page: server sent nothing (marked told with empty tag, 0 browser notifications)")

    return { browser: drv.label, pushHost: pushHostName, passed: true, checks }
  } catch (e) {
    return {
      browser: drv?.label ?? kind,
      pushHost: pushHostName || undefined,
      passed: false,
      error: e instanceof Error ? e.message : String(e),
      checks,
    }
  } finally {
    try { adminWs?.close() } catch {}
    if (drv) await drv.close().catch(() => {})
    if (srv) { srv.kill(); await srv.exited }
    ts.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function main() {
  const argv = process.argv.slice(2)
  let pick: "all" | "chromium" | "firefox" = "all"
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--browser" && argv[i + 1]) {
      const v = argv[++i]!
      if (v === "all" || v === "chromium" || v === "firefox") pick = v
      else throw new Error(`Unknown --browser value: ${v}`)
    }
  }
  const targets: ("chromium" | "firefox")[] = pick === "all" ? ["chromium", "firefox"] : [pick]
  const reports: BrowserReport[] = []
  for (const t of targets) {
    console.log(`\n=== Real Web Push trial: ${t} ===`)
    const rep = await runBrowserTrial(t)
    reports.push(rep)
    console.log(`Browser: ${rep.browser}${rep.pushHost ? ` (push host: ${rep.pushHost})` : ""}`)
    for (const c of rep.checks) console.log(`  OK: ${c}`)
    if (!rep.passed) console.error(`  FAIL: ${rep.error}`)
  }

  console.log("\nNote: Clicking a system notification from outside cannot be automated in headless browsers; the click handler was invoked directly in the worker (Chromium CDP) / via the live notification object (Firefox).")
  if (reports.some(r => !r.passed)) process.exit(1)
}

if (import.meta.main) {
  await main().catch(e => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
}
