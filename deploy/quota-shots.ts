/**
 * Real-browser verification and screenshot generator for the Quota entry and dialog (Quest 33 Task 2).
 * Starts Ichor and deploy/quota-fake.ts, drives headless Chromium via CDP at 360px, 390px (touch) and
 * 1440px in dark and light themes, verifies every requirement, and writes PNG screenshots to --out.
 *
 * Usage: bun deploy/quota-shots.ts [--out <folder>]
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { findChromium } from "./logo-shots.ts"
import { FAKE_QUOTA_PASS, FAKE_QUOTA_USER, FAKE_SECRETS, startFakeQuota } from "./quota-fake.ts"
import { freePort } from "./side.ts"

const REPO = resolve(import.meta.dir, "..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function parseOutDir(): string {
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) return resolve(args[i + 1]!)
    if (args[i]?.startsWith("--out=")) return resolve(args[i]!.slice("--out=".length))
  }
  return "/tmp/quota-shots"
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
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)!) fn(msg.params)
      }
    }
  }
  on(method: string, fn: (params: any) => void): () => void {
    let set = this.listeners.get(method)
    if (!set) this.listeners.set(method, set = new Set())
    set.add(fn)
    return () => { set!.delete(fn) }
  }
  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP WS error"))
    })
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
    }
    return res.result?.value as T
  }
  async waitFor(predicateJs: string, label: string, timeoutMs = 12_000): Promise<void> {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const ok = await this.eval<boolean>(`Boolean(${predicateJs})`)
      if (ok) return
      await Bun.sleep(60)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  async setViewport(width: number, height: number, mobile: boolean, theme: "dark" | "light") {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
    })
    await this.send("Emulation.setTouchEmulationEnabled", {
      enabled: mobile,
      maxTouchPoints: mobile ? 5 : 1,
    })
    await this.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }],
    })
    await Bun.sleep(80)
  }
  async shot(file: string) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(file, Buffer.from(data, "base64"))
  }
  close() { this.ws.close() }
}

async function seedIchorDb(ichorHome: string, guestToken: string) {
  const db = new Database(join(ichorHome, "ichor.db"), { create: true })
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  db.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
  const put = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")

  const NOW = Date.now()
  const models = {
    god: "claude/opus:medium",
    leader: "claude/opus:high",
    party: "claude/sonnet:medium",
    judge: "claude/opus:high",
    helper: "claude/haiku:low",
  }

  put.run("project", "w-demo", JSON.stringify({
    id: "w-demo",
    name: "Ichor",
    url: "https://github.com/acme/ichor",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  }))

  put.run("room", "r-hall", JSON.stringify({
    id: "r-hall",
    name: "Guild Hall",
    owner: "owner",
    members: ["owner", "u-guest"],
    gods: ["w-demo"],
    at: NOW - 7200_000,
  }))

  put.run("user", "u-guest", JSON.stringify({
    id: "u-guest",
    name: "Guest",
    email: "guest@example.com",
    role: "guest",
    at: NOW - 3600_000,
    seen: NOW,
  }))

  put.run("leader", "l-demo", JSON.stringify({
    id: "l-demo",
    project: "w-demo",
    name: "Sable",
    field: "Interface",
    avatar: 3,
    xp: 60,
    level: 4,
    delivered: 5,
    memory: [],
    skills: [],
    at: NOW - 86400_000,
    quest: "q-demo-1",
  }))

  put.run("quest", "q-demo-1", JSON.stringify({
    id: "q-demo-1",
    n: 33,
    project: "w-demo",
    title: "Quota inside Ichor, as a dialog",
    goal: "Recreate the Quota overview inside Ichor as a modal dialog opened from the bottom-left menu between Servers and Settings, working great on phones and desktops.",
    state: "working",
    round: 1,
    hero: "l-demo",
    at: NOW - 3600_000,
    plan: {
      summary: "Task 1 builds server routes and math; Task 2 builds the lazy menu entry, modal dialog, overview, schedule, SSR checks, and headless Chromium shots.",
      tests: [
        "SSR checks for every state and quota-math parity",
        "Browser checks at 360, 390, and 1440 px in dark and light",
        "Guest isolation check for menu and API",
        "Scroll position and unsent text preserved on close",
      ],
      risks: ["Horizontal overflow on 360 px phones", "Escape leaving the page behind the dialog"],
      assumed: ["Owner connects with Quota gateway login"],
    },
    events: [
      { at: NOW - 3600_000, what: "posted" },
      { at: NOW - 3400_000, what: "leader", who: "l-demo", server: "gamma" },
      { at: NOW - 3000_000, what: "planned" },
      { at: NOW - 2400_000, what: "begun", n: 1, server: "gamma" },
      { at: NOW - 1200_000, what: "done", n: 1, server: "gamma" },
      { at: NOW - 1000_000, what: "begun", n: 2, server: "delta" },
    ],
  }))

  for (let i = 1; i <= 10; i++) {
    put.run("task", `t-demo-${i}`, JSON.stringify({
      id: `t-demo-${i}`,
      quest: "q-demo-1",
      n: i,
      title: `Step ${i}: Verify Quota dialog layout, responsiveness, touch targets, and error states`,
      brief: `Detailed verification task ${i} to make the quest page scrollable so scroll restoration can be proven.`,
      role: "builder",
      after: i > 1 ? [`t-demo-${i - 1}`] : [],
      state: i === 1 ? "done" : i === 2 ? "running" : "waiting",
      tries: 1,
      result: i === 1 ? "Server routes and math implemented and tested." : undefined,
    }))
  }

  for (let i = 1; i <= 26; i++) {
    const id = String(i).padStart(24, "0")
    put.run("message", id, JSON.stringify({
      id,
      project: "w-demo",
      from: i % 2 === 1 ? "you" : "god",
      by: i % 2 === 1 ? "owner" : undefined,
      text: `Message ${i}: Checking live chat scroll restoration and unsent composer text while opening and closing the Quota dialog.`,
      at: NOW - (30 - i) * 60_000,
      note: i % 2 === 1 ? "done" : undefined,
    }))
  }

  db.close()

  // Insert guest session into auth.db
  const authDb = new Database(join(ichorHome, "auth.db"), { create: true })
  authDb.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
  const guestHash = createHash("sha256").update(guestToken).digest("hex")
  authDb.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [guestHash, "u-guest", "guest@example.com", "ts", NOW + 86_400_000])
  authDb.close()
}

async function checkLayout(cdp: CDP, label: string, mobile: boolean, opts?: { checkUseNextAboveFold?: boolean; expectDayList?: boolean }) {
  const res = await cdp.eval<any>(`(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const docOverflow = document.documentElement.scrollWidth - vw;
    const dlg = document.querySelector("dialog.quota-dialog");
    if (!dlg || !dlg.open) return { ok: false, why: "dialog not open" };
    const dlgRect = dlg.getBoundingClientRect();
    const body = dlg.querySelector(".quota-body");
    const bodyOverflow = body ? body.scrollWidth - body.clientWidth : 0;

    // Check every visible interactive target on phone >= 44px and every visible text input >= 16px
    const smallTargets = [];
    const smallInputs = [];
    const rightOverflows = [];

    const interactives = dlg.querySelectorAll("button, a, input, select, textarea, label.switch");
    for (const el of interactives) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.right > vw + 1) {
        rightOverflows.push({ tag: el.tagName, cls: el.className, text: (el.textContent || "").trim().slice(0, 30), right: Math.round(r.right), vw });
      }
      if (el.tagName === "INPUT" && el.type !== "checkbox" && el.type !== "radio") {
        const fs = parseFloat(style.fontSize);
        if (fs < 15.9) smallInputs.push({ name: el.name, fontSize: fs });
      }
      if (${mobile ? "true" : "false"}) {
        if (el.tagName === "INPUT" && el.type === "checkbox") continue; // wrapped by label.switch
        if (r.height < 43.5) {
          smallTargets.push({ tag: el.tagName, cls: el.className, text: (el.textContent || "").trim().slice(0, 30), h: Math.round(r.height * 10) / 10 });
        }
      }
    }

    let useNextAboveFold = true;
    let useNextRect = null;
    if (${opts?.checkUseNextAboveFold ? "true" : "false"}) {
      const chip = dlg.querySelector(".quota-next-chip");
      if (!chip) {
        useNextAboveFold = false;
      } else {
        const cr = chip.getBoundingClientRect();
        useNextRect = { top: Math.round(cr.top), bottom: Math.round(cr.bottom), vh };
        useNextAboveFold = cr.top >= 0 && cr.bottom <= vh;
      }
    }

    let dayListOk = true;
    if (${opts?.expectDayList ? "true" : "false"}) {
      const dl = dlg.querySelector(".quota-day-list");
      const tl = dlg.querySelector(".quota-timeline");
      const dlVis = dl && getComputedStyle(dl).display !== "none";
      const tlHidden = !tl || getComputedStyle(tl).display === "none";
      dayListOk = Boolean(dlVis && tlHidden);
    }

    return {
      ok: true,
      vw, vh,
      docOverflow,
      bodyOverflow,
      dlgWidth: Math.round(dlgRect.width),
      dlgHeight: Math.round(dlgRect.height),
      smallTargets,
      smallInputs,
      rightOverflows,
      useNextAboveFold,
      useNextRect,
      dayListOk,
    };
  })()`)

  need(res.ok, `${label}: ${res.why}`)
  need(res.docOverflow <= 1, `${label}: document horizontal overflow ${res.docOverflow}px (vw=${res.vw})`)
  need(res.bodyOverflow <= 1, `${label}: dialog body horizontal overflow ${res.bodyOverflow}px (vw=${res.vw})`)
  need(res.rightOverflows.length === 0, `${label}: elements overflow viewport right edge: ${JSON.stringify(res.rightOverflows)}`)
  need(res.smallInputs.length === 0, `${label}: inputs smaller than 16px: ${JSON.stringify(res.smallInputs)}`)
  if (mobile) {
    need(res.smallTargets.length === 0, `${label}: touch targets smaller than 44px: ${JSON.stringify(res.smallTargets)}`)
  }
  if (opts?.checkUseNextAboveFold) {
    need(res.useNextAboveFold, `${label}: Use Next first chip not visible without scrolling: ${JSON.stringify(res.useNextRect)}`)
  }
  if (opts?.expectDayList) {
    need(res.dayListOk, `${label}: expected day-by-day list visible and timeline hidden on phone`)
  }
}

async function checkMenuOrder(cdp: CDP, label: string) {
  const order = await cdp.eval<any>(`(() => {
    const btns = [...document.querySelectorAll(".rail footer .row-page")].map(b => b.textContent.trim());
    const s = btns.findIndex(t => t.startsWith("Servers"));
    const q = btns.findIndex(t => t === "Quota");
    const g = btns.findIndex(t => t === "Settings");
    return { btns, s, q, g };
  })()`)
  need(order.s >= 0 && order.q === order.s + 1 && order.g === order.q + 1, `${label}: expected Quota between Servers and Settings, got ${JSON.stringify(order)}`)
}

async function openQuotaFromMenu(cdp: CDP) {
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll(".rail footer .row-page")].find(b => b.textContent.trim() === "Quota");
    if (!btn) throw new Error("Quota button not found in rail");
    btn.click();
  })()`)
  await cdp.waitFor(`document.querySelector("dialog.quota-dialog")?.open === true`, "quota dialog open")
}

async function run() {
  const outDir = parseOutDir()
  mkdirSync(outDir, { recursive: true })
  const chromeBin = findChromium()
  need(chromeBin, "Headless Chromium not found under ~/.cache/ms-playwright")

  const tmp = mkdtempSync(join(tmpdir(), "ichor-quota-shots-"))
  const ichorHome = join(tmp, "ichor")
  mkdirSync(ichorHome, { recursive: true })
  const guestToken = "guest-session-token-for-quota-shots-test-123456"

  const fake = startFakeQuota()
  let serverProc: ReturnType<typeof Bun.spawn> | undefined
  let chromeProc: ReturnType<typeof Bun.spawn> | undefined
  const shots: string[] = []

  const takeShot = async (cdp: CDP, name: string) => {
    const path = join(outDir, name)
    await cdp.shot(path)
    shots.push(path)
  }

  try {
    await seedIchorDb(ichorHome, guestToken)

    const port = await freePort()
    const baseUrl = `http://127.0.0.1:${port}`
    const startIchor = async () => {
      serverProc = Bun.spawn([process.execPath, "src/main.ts"], {
        cwd: REPO,
        env: {
          PATH: process.env.PATH!,
          HOME: tmp,
          ICHOR_HOME: ichorHome,
          ICHOR_EMPTY: "1",
          ICHOR_PORT: String(port),
          ICHOR_HOST: "127.0.0.1",
          QUOTA_URL: fake.url,
          QUOTA_STALE_MS: "360000000",
        },
        stdout: "pipe",
        stderr: "pipe",
      })

      let healthy = false
      for (let i = 0; i < 120; i++) {
        try {
          const r = await fetch(`${baseUrl}/health`)
          if (r.ok) { healthy = true; break }
        } catch {}
        await Bun.sleep(100)
      }
      need(healthy, "Ichor did not become healthy")
    }
    await startIchor()
    const ownerKey = readFileSync(join(ichorHome, "key"), "utf8").trim()

    // Launch headless Chromium
    const cdpPort = await freePort()
    const isShell = chromeBin.includes("headless-shell") || chromeBin.endsWith("headless_shell")
    chromeProc = Bun.spawn([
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
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${join(tmp, "chrome-profile")}`,
      "about:blank",
    ], { stdout: "ignore", stderr: "pipe" })

    let pageWs = ""
    for (let i = 0; i < 80; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json() as any[]
        const pg = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (pg) { pageWs = pg.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    need(pageWs, "Chromium CDP target did not appear")

    const cdp = new CDP(pageWs)
    await cdp.ready()
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Network.enable")

    // --- 1. Sign in as owner ---
    await cdp.setViewport(1440, 900, false, "dark")
    await cdp.send("Page.navigate", { url: `${baseUrl}/open/${ownerKey}` })
    await cdp.waitFor(`Boolean(document.querySelector(".rail footer .row-page"))`, "owner app loaded")
    await checkMenuOrder(cdp, "desktop 1440 dark menu")
    await takeShot(cdp, "menu-desktop-dark.png")

    await cdp.setViewport(1440, 900, false, "light")
    await checkMenuOrder(cdp, "desktop 1440 light menu")
    await takeShot(cdp, "menu-desktop-light.png")

    // Phone menu shots (390px dark & light)
    await cdp.eval(`location.hash = "menu"`)
    await cdp.setViewport(390, 844, true, "dark")
    await cdp.waitFor(`getComputedStyle(document.querySelector(".rail")).display !== "none"`, "phone menu visible")
    await checkMenuOrder(cdp, "phone 390 dark menu")
    await takeShot(cdp, "menu-phone-390-dark.png")

    await cdp.setViewport(390, 844, true, "light")
    await takeShot(cdp, "menu-phone-390-light.png")

    // --- 2. Not connected (Login view) + wrong login keeps username + keyboard shrink check ---
    await cdp.setViewport(360, 740, true, "dark")
    await openQuotaFromMenu(cdp)
    await cdp.waitFor(`Boolean(document.querySelector("input[name=username]"))`, "login form visible")
    await checkLayout(cdp, "login phone 360 dark", true)

    // Simulate wrong login -> keeps username and shows error
    await cdp.eval(`(() => {
      const u = document.querySelector("input[name=username]");
      const p = document.querySelector("input[name=password]");
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setVal.call(u, ${JSON.stringify(FAKE_QUOTA_USER)});
      u.dispatchEvent(new Event("input", { bubbles: true }));
      setVal.call(p, "wrong-password");
      p.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("button.quota-connect-btn").click();
    })()`)
    await cdp.waitFor(`document.querySelector(".quota-login-error")?.textContent?.includes("Wrong")`, "wrong login alert")
    const keptUser = await cdp.eval<string>(`document.querySelector("input[name=username]").value`)
    need(keptUser === FAKE_QUOTA_USER, `Wrong login did not keep username, got: ${keptUser}`)
    await takeShot(cdp, "login-phone-360-dark.png")

    // Simulate open virtual keyboard on 360px phone (height 360px): Connect button stays reachable via scroll
    await cdp.setViewport(360, 360, true, "dark")
    const kbReachable = await cdp.eval<boolean>(`(() => {
      const btn = document.querySelector("button.quota-connect-btn");
      btn.scrollIntoView({ block: "nearest" });
      const r = btn.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight + 1;
    })()`)
    need(kbReachable, "Connect button was not reachable with open keyboard on 360px phone")

    await cdp.setViewport(1440, 900, false, "light")
    await checkLayout(cdp, "login desktop 1440 light", false)
    await takeShot(cdp, "login-desktop-light.png")

    // Verify no password stored in localStorage
    const lsCheck = await cdp.eval<boolean>(`!JSON.stringify(localStorage).includes("wrong-password") && !JSON.stringify(localStorage).includes(${JSON.stringify(FAKE_QUOTA_PASS)})`)
    need(lsCheck, "Password leaked into localStorage!")

    // --- 3. Real login against fake gateway ---
    await cdp.eval(`(() => {
      const p = document.querySelector("input[name=password]");
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setVal.call(p, ${JSON.stringify(FAKE_QUOTA_PASS)});
      p.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("button.quota-connect-btn").click();
    })()`)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-summary")) && document.querySelector(".quota-groups")?.textContent?.includes("ann@example.com")`, "connected quota overview")
    const lsCheck2 = await cdp.eval<boolean>(`!JSON.stringify(localStorage).includes(${JSON.stringify(FAKE_QUOTA_PASS)})`)
    need(lsCheck2, "Real password leaked into localStorage!")

    // --- 4. Verify Overview & Schedule at 1440, 390, and 360 in dark and light ---
    await cdp.setViewport(1440, 900, false, "dark")
    await checkLayout(cdp, "overview desktop 1440 dark", false)
    // Expand first account to show details in desktop dark shot
    await cdp.eval(`document.querySelector(".quota-expand-btn").click()`)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-detail"))`, "account detail expanded")
    await takeShot(cdp, "overview-desktop-dark.png")
    // Collapse back
    await cdp.eval(`document.querySelector(".quota-expand-btn").click()`)

    await cdp.setViewport(1440, 900, false, "light")
    await checkLayout(cdp, "overview desktop 1440 light", false)
    await takeShot(cdp, "overview-desktop-light.png")

    await cdp.setViewport(360, 740, true, "dark")
    await checkLayout(cdp, "overview phone 360 dark", true, { checkUseNextAboveFold: true })
    await takeShot(cdp, "overview-phone-360-dark.png")

    await cdp.setViewport(360, 740, true, "light")
    await checkLayout(cdp, "overview phone 360 light", true, { checkUseNextAboveFold: true })

    await cdp.setViewport(390, 844, true, "dark")
    await checkLayout(cdp, "overview phone 390 dark", true, { checkUseNextAboveFold: true })

    await cdp.setViewport(390, 844, true, "light")
    await checkLayout(cdp, "overview phone 390 light", true, { checkUseNextAboveFold: true })
    await takeShot(cdp, "overview-phone-390-light.png")

    // Also inspect scrolled phone account card + details at 360px dark
    await cdp.setViewport(360, 740, true, "dark")
    await cdp.eval(`(() => {
      document.querySelector(".quota-group").scrollIntoView({ block: "start" });
    })()`)
    await Bun.sleep(60)
    await takeShot(cdp, "accounts-phone-360-dark.png")
    await cdp.eval(`document.querySelector(".quota-body").scrollTop = 0`)

    // Toggle Disabled switch -> verifies server reads disabled account (fay@example.com)
    await cdp.eval(`document.querySelector(".quota-disabled-toggle input").click()`)
    await cdp.waitFor(`document.querySelector(".quota-groups")?.textContent?.includes("fay@example.com")`, "disabled account shown")
    await cdp.eval(`document.querySelector(".quota-disabled-toggle input").click()`)

    // Switch to Schedule view and verify desktop timeline & phone day-by-day list
    await cdp.eval(`[...document.querySelectorAll(".quota-seg-btn")].find(b => b.textContent.trim() === "Schedule").click()`)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-schedule"))`, "schedule view")

    await cdp.setViewport(1440, 900, false, "dark")
    await checkLayout(cdp, "schedule desktop 1440 dark", false)
    await takeShot(cdp, "schedule-desktop-dark.png")

    await cdp.setViewport(390, 844, true, "dark")
    await checkLayout(cdp, "schedule phone 390 dark", true, { expectDayList: true })
    await takeShot(cdp, "schedule-phone-390-dark.png")

    await cdp.setViewport(360, 740, true, "light")
    await checkLayout(cdp, "schedule phone 360 light", true, { expectDayList: true })
    await takeShot(cdp, "schedule-phone-360-light.png")

    // Switch back to Overview
    await cdp.eval(`[...document.querySelectorAll(".quota-seg-btn")].find(b => b.textContent.trim() === "Overview").click()`)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-groups"))`, "overview view restored")

    // Close dialog before testing open/close over Chat, Quest page, and Settings
    await cdp.eval(`document.querySelector(".quota-close-btn").click()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "dialog closed")

    // --- 5. Open over Chat with unsent text, Quest page, and Settings; test all 4 close ways ---
    await cdp.setViewport(1440, 900, false, "dark")

    // 5a. Chat with unsent text -> close by Close button
    await cdp.eval(`location.hash = "w/w-demo"`)
    await cdp.waitFor(`Boolean(document.querySelector(".write textarea"))`, "chat composer visible")
    const draft = "Unsent message must survive Quota dialog!"
    await cdp.eval(`(() => {
      const chat = document.querySelector(".chat");
      chat.scrollTop = Math.max(0, chat.scrollHeight - chat.clientHeight - 120);
      const ta = document.querySelector(".write textarea");
      const setVal = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setVal.call(ta, ${JSON.stringify(draft)});
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    const chatBefore = await cdp.eval<{ hash: string; scroll: number; text: string }>(`({
      hash: location.hash,
      scroll: Math.round(document.querySelector(".chat").scrollTop),
      text: document.querySelector(".write textarea").value,
    })`)
    await openQuotaFromMenu(cdp)
    need(await cdp.eval<string>(`location.hash`) === chatBefore.hash, "Opening Quota changed address on chat")
    await cdp.eval(`document.querySelector(".quota-close-btn").click()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed via Close button")
    await Bun.sleep(100)
    const chatAfter = await cdp.eval<{ hash: string; scroll: number; text: string; active: string }>(`({
      hash: location.hash,
      scroll: Math.round(document.querySelector(".chat").scrollTop),
      text: document.querySelector(".write textarea").value,
      active: document.activeElement?.textContent?.trim() || "",
    })`)
    need(chatAfter.hash === chatBefore.hash, `Close button changed hash: ${chatBefore.hash} -> ${chatAfter.hash}`)
    need(chatAfter.text === draft, `Close button lost unsent text: ${chatAfter.text}`)
    need(Math.abs(chatAfter.scroll - chatBefore.scroll) <= 2, `Close button changed chat scroll: ${chatBefore.scroll} -> ${chatAfter.scroll}`)
    need(chatAfter.active === "Quota", `Close button did not return focus to Quota entry, got: ${chatAfter.active}`)

    // 5b. Quest page -> close by Escape (must NOT leave quest page!)
    await cdp.eval(`location.hash = "w/w-demo/quest/q-demo-1"`)
    await cdp.waitFor(`Boolean(document.querySelector(".qp-scroll"))`, "quest page visible")
    await cdp.eval(`document.querySelector(".qp-scroll").scrollTop = 240`)
    const questBefore = await cdp.eval<{ hash: string; scroll: number }>(`({
      hash: location.hash,
      scroll: Math.round(document.querySelector(".qp-scroll").scrollTop),
    })`)
    need(questBefore.scroll > 50, `Quest page did not scroll enough for test: ${questBefore.scroll}`)
    await openQuotaFromMenu(cdp)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-close-btn"))`, "dialog controls mounted")
    // Verify focus stays inside dialog across Tab key presses
    for (let t = 0; t < 4; t++) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
      const focusInside = await cdp.eval<boolean>(`(() => {
        const dlg = document.querySelector("dialog.quota-dialog");
        return dlg.contains(document.activeElement);
      })()`)
      need(focusInside, `Focus escaped Quota dialog on Tab #${t + 1}`)
    }
    // Press real Escape key via CDP
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed via Escape")
    await Bun.sleep(100)
    const questAfter = await cdp.eval<{ hash: string; scroll: number; active: string }>(`({
      hash: location.hash,
      scroll: Math.round(document.querySelector(".qp-scroll")?.scrollTop ?? -1),
      active: document.activeElement?.textContent?.trim() || "",
    })`)
    need(questAfter.hash === questBefore.hash, `Escape left quest page behind dialog: ${questBefore.hash} -> ${questAfter.hash}`)
    need(Math.abs(questAfter.scroll - questBefore.scroll) <= 2, `Escape changed quest scroll: ${questBefore.scroll} -> ${questAfter.scroll}`)
    need(questAfter.active === "Quota", `Escape did not return focus to Quota entry, got: ${questAfter.active}`)

    // 5c. Settings -> close by clicking beside dialog (backdrop click)
    await cdp.eval(`location.hash = "settings"`)
    await cdp.waitFor(`Boolean(document.querySelector(".page"))`, "settings page visible")
    await cdp.eval(`document.querySelector(".page").scrollTop = 180`)
    const setBefore = await cdp.eval<{ hash: string; scroll: number }>(`({
      hash: location.hash,
      scroll: Math.round(document.querySelector(".page").scrollTop),
    })`)
    await openQuotaFromMenu(cdp)
    // Click backdrop at (12, 12) which is outside the centered 980px dialog on 1440x900
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 12, y: 12, button: "left", clickCount: 1 })
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 12, y: 12, button: "left", clickCount: 1 })
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed via backdrop click")
    await Bun.sleep(100)
    const setAfterBackdrop = await cdp.eval<{ hash: string; scroll: number; active: string }>(`({
      hash: location.hash,
      scroll: Math.round(document.querySelector(".page")?.scrollTop ?? -1),
      active: document.activeElement?.textContent?.trim() || "",
    })`)
    need(setAfterBackdrop.hash === setBefore.hash, `Backdrop click changed hash: ${setBefore.hash} -> ${setAfterBackdrop.hash}`)
    need(Math.abs(setAfterBackdrop.scroll - setBefore.scroll) <= 2, `Backdrop click changed settings scroll: ${setBefore.scroll} -> ${setAfterBackdrop.scroll}`)
    need(setAfterBackdrop.active === "Quota", `Backdrop click did not return focus to Quota entry, got: ${setAfterBackdrop.active}`)

    // 5d. Settings -> close by browser Back
    await openQuotaFromMenu(cdp)
    await cdp.eval(`history.back()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed via browser Back")
    await Bun.sleep(100)
    const setAfterBack = await cdp.eval<{ hash: string; scroll: number; active: string }>(`({
      hash: location.hash,
      scroll: Math.round(document.querySelector(".page")?.scrollTop ?? -1),
      active: document.activeElement?.textContent?.trim() || "",
    })`)
    need(setAfterBack.hash === setBefore.hash, `Browser Back changed hash: ${setBefore.hash} -> ${setAfterBack.hash}`)
    need(Math.abs(setAfterBack.scroll - setBefore.scroll) <= 2, `Browser Back changed settings scroll: ${setBefore.scroll} -> ${setAfterBack.scroll}`)
    need(setAfterBack.active === "Quota", `Browser Back did not return focus to Quota entry, got: ${setAfterBack.active}`)

    // --- 6. Source stops answering -> shows reason and age while keeping old numbers ---
    fake.setMode("error_500")
    await openQuotaFromMenu(cdp)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-refresh-btn"))`, "refresh button mounted")
    await cdp.eval(`document.querySelector(".quota-refresh-btn").click()`)
    await cdp.waitFor(`document.querySelector(".quota-banner")?.textContent?.includes("Quota does not answer.")`, "failed banner visible")
    const bannerText = await cdp.eval<string>(`document.querySelector(".quota-banner").textContent`)
    need(bannerText.includes("Quota does not answer."), `Failed banner missing reason: ${bannerText}`)
    need(bannerText.includes("These are from "), `Failed banner missing age phrase: ${bannerText}`)
    const keptData = await cdp.eval<boolean>(`document.querySelector(".quota-groups")?.textContent?.includes("ann@example.com")`)
    need(keptData, "Failed state dropped previous account numbers!")

    await cdp.setViewport(1440, 900, false, "dark")
    await checkLayout(cdp, "failed desktop 1440 dark", false)
    await takeShot(cdp, "failed-desktop-dark.png")

    await cdp.setViewport(360, 740, true, "light")
    await checkLayout(cdp, "failed phone 360 light", true)
    await takeShot(cdp, "failed-phone-360-light.png")

    // Close dialog
    await cdp.eval(`document.querySelector(".quota-close-btn").click()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed after failed state")
    fake.setMode("ok")

    // --- 6b. One failing account keeps 2-day-old age ONLY at that account; header updates to 'Read just now' ---
    serverProc?.kill()
    await serverProc?.exited
    const twoDaysAgo = Date.now() - 2 * 86_400_000
    const lastPath = join(ichorHome, "quota-last.json")
    const aged = JSON.parse(readFileSync(lastPath, "utf8")) as any
    aged.at = twoDaysAgo
    aged.tried = twoDaysAgo
    aged.why = undefined
    for (const a of aged.accounts) {
      if (typeof a.at === "number") a.at = twoDaysAgo
      delete a.why
    }
    writeFileSync(lastPath, JSON.stringify(aged), { mode: 0o600 })
    fake.setFailAccount({
      authIndex: FAKE_SECRETS.authIndexAg,
      status: 403,
      verifyUrl: "https://accounts.google.com/v3/signin?flow=quota",
    })
    await startIchor()

    await cdp.setViewport(360, 740, true, "dark")
    await cdp.eval(`location.hash = "menu"`)
    await cdp.waitFor(`getComputedStyle(document.querySelector(".rail")).display !== "none"`, "phone menu visible for partial fail")
    await openQuotaFromMenu(cdp)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-refresh-btn")) && !document.querySelector(".quota-refresh-btn").disabled`, "refresh ready for partial fail")
    await cdp.eval(`document.querySelector(".quota-refresh-btn").click()`)
    await cdp.waitFor(`document.querySelector(".quota-acct-err")?.textContent?.includes("This account has to sign in again.")`, "partial fail account error visible")

    const partialCheck = await cdp.eval<{ headerAge: string; acctErr: string; otherErrs: number }>(`(() => {
      const headerAge = document.querySelector(".quota-age")?.textContent?.trim() || "";
      const errs = [...document.querySelectorAll(".quota-acct-err")];
      return {
        headerAge,
        acctErr: errs[0]?.textContent?.trim() || "",
        otherErrs: errs.length,
      };
    })()`)
    need(partialCheck.headerAge === "Read just now", `Expected header 'Read just now' on partial failure, got: ${partialCheck.headerAge}`)
    need(partialCheck.otherErrs === 1 && partialCheck.acctErr.includes("2 days ago"), `Expected 2-day stale age only on failing account, got: ${JSON.stringify(partialCheck)}`)
    await checkLayout(cdp, "partial fail phone 360 dark", true)
    await cdp.eval(`document.querySelector(".quota-acct[data-error]")?.scrollIntoView({ block: "center" })`)
    await Bun.sleep(60)
    await takeShot(cdp, "partial-fail-phone-360-dark.png")
    await cdp.eval(`document.querySelector(".quota-body").scrollTop = 0`)
    fake.setFailAccount(null)

    // Close dialog (page now remembers the connected view in memory)
    await cdp.eval(`document.querySelector(".quota-close-btn").click()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed after partial fail")

    // --- 6c. Ichor unreachable on opening dialog WITH cached numbers on this page -> shows last numbers + age + Try again, no login form, auto-recovers ---
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await openQuotaFromMenu(cdp)
    await cdp.waitFor(`document.querySelector(".quota-banner")?.textContent?.includes("No connection to Ichor right now.")`, "offline cached banner visible")
    const offlineCached = await cdp.eval<{ age: string; banner: string; hasLogin: boolean; hasAccounts: boolean; hasRetry: boolean }>(`({
      age: document.querySelector(".quota-age")?.textContent?.trim() || "",
      banner: document.querySelector(".quota-banner")?.textContent?.trim() || "",
      hasLogin: Boolean(document.querySelector(".quota-login") || document.querySelector("input[name=password]")),
      hasAccounts: Boolean(document.querySelector(".quota-groups")?.textContent?.includes("ann@example.com")),
      hasRetry: Boolean(document.querySelector(".quota-retry-btn")),
    })`)
    need(!offlineCached.hasLogin, `Unreachable dialog with cached numbers showed login form: ${JSON.stringify(offlineCached)}`)
    need(offlineCached.age !== "Not connected", `Unreachable dialog with cached numbers said 'Not connected': ${JSON.stringify(offlineCached)}`)
    need(offlineCached.banner.includes("These are from ") && offlineCached.hasAccounts && offlineCached.hasRetry, `Unreachable cached dialog missing age/numbers/Try again: ${JSON.stringify(offlineCached)}`)
    await checkLayout(cdp, "unreachable cached phone 360 dark", true)
    await takeShot(cdp, "unreachable-cached-phone-360-dark.png")

    // Connection returns -> reads again by itself without closing or clicking!
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await cdp.waitFor(`!document.querySelector(".quota-banner")`, "offline cached dialog recovered automatically")
    await cdp.eval(`document.querySelector(".quota-close-btn").click()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed after cached recovery")

    // --- 6d. Ichor unreachable on FIRST open (fresh page, no seen numbers) -> NO login form, NOT 'Not connected', auto-recovers & Try again ---
    await cdp.send("Page.navigate", { url: "about:blank" })
    await Bun.sleep(60)
    await cdp.send("Page.navigate", { url: `${baseUrl}/#menu` })
    await cdp.waitFor(`Boolean(document.querySelector(".rail footer .row-page"))`, "fresh page loaded for unreachable first open")

    let failMode: "none" | "refused" | "503" = "refused"
    const stopFetchListener = cdp.on("Fetch.requestPaused", async (p: any) => {
      try {
        if (failMode === "refused") {
          await cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "ConnectionRefused" })
        } else if (failMode === "503") {
          await cdp.send("Fetch.fulfillRequest", {
            requestId: p.requestId,
            responseCode: 503,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ wrong: "Ichor is restarting." })).toString("base64"),
          })
        } else {
          await cdp.send("Fetch.continueRequest", { requestId: p.requestId })
        }
      } catch {}
    })
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: `${baseUrl}/quota` }] })

    await openQuotaFromMenu(cdp)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-unreachable"))`, "unreachable card visible on first open")
    const unreachableEmpty = await cdp.eval<{ age: string; text: string; hasLogin: boolean; hasRetry: boolean }>(`({
      age: document.querySelector(".quota-age")?.textContent?.trim() || "",
      text: document.querySelector(".quota-unreachable")?.textContent?.trim() || "",
      hasLogin: Boolean(document.querySelector(".quota-login") || document.querySelector("input[name=password]")),
      hasRetry: Boolean(document.querySelector(".quota-retry-btn")),
    })`)
    need(unreachableEmpty.age === "Ichor not reachable", `Unreachable first open header was '${unreachableEmpty.age}', want 'Ichor not reachable'`)
    need(!unreachableEmpty.hasLogin, `Unreachable first open showed login form: ${JSON.stringify(unreachableEmpty)}`)
    need(unreachableEmpty.text.includes("Ichor is not reachable") && unreachableEmpty.hasRetry, `Unreachable first open missing text/Try again: ${JSON.stringify(unreachableEmpty)}`)
    await checkLayout(cdp, "unreachable empty phone 360 dark", true)
    await takeShot(cdp, "unreachable-empty-phone-360-dark.png")
    await cdp.setViewport(1440, 900, false, "light")
    await checkLayout(cdp, "unreachable empty desktop 1440 light", false)

    // Connection returns -> auto-recovers by itself without closing/reopening!
    failMode = "none"
    await cdp.waitFor(`Boolean(document.querySelector(".quota-summary")) && document.querySelector(".quota-groups")?.textContent?.includes("ann@example.com")`, "unreachable first open recovered automatically")
    await cdp.eval(`document.querySelector(".quota-close-btn").click()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed after auto recovery")

    // Also verify 503 restarting + manual 'Try again' button on a fresh page
    await cdp.send("Page.navigate", { url: "about:blank" })
    await Bun.sleep(60)
    await cdp.send("Page.navigate", { url: `${baseUrl}/#menu` })
    await cdp.waitFor(`Boolean(document.querySelector(".rail footer .row-page"))`, "fresh page loaded for 503 retry")
    failMode = "503"
    await openQuotaFromMenu(cdp)
    await cdp.waitFor(`document.querySelector(".quota-unreachable")?.textContent?.includes("Ichor is restarting.")`, "503 restarting card visible")
    failMode = "none"
    await cdp.eval(`document.querySelector(".quota-retry-btn").click()`)
    await cdp.waitFor(`Boolean(document.querySelector(".quota-summary")) && document.querySelector(".quota-groups")?.textContent?.includes("ann@example.com")`, "503 dialog recovered via Try again")
    await cdp.send("Fetch.disable")
    stopFetchListener()
    await cdp.eval(`document.querySelector(".quota-close-btn").click()`)
    await cdp.waitFor(`!document.querySelector("dialog.quota-dialog")`, "closed after Try again recovery")

    // --- 7. Guest user has NO Quota entry in menu and /quota returns 403 ---
    await cdp.send("Network.clearBrowserCookies")
    await cdp.send("Network.setCookie", {
      name: "ichor",
      value: guestToken,
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
    })
    await cdp.setViewport(1440, 900, false, "dark")
    await cdp.send("Page.navigate", { url: "about:blank" })
    await Bun.sleep(100)
    await cdp.send("Page.navigate", { url: `${baseUrl}/#r/r-hall` })
    await cdp.waitFor(`document.querySelector(".rail footer")?.textContent?.includes("Settings")`, "guest app loaded")
    const guestCheck = await cdp.eval<{ hasQuota: boolean; hasServers: boolean; hasSettings: boolean; apiStatus: number }>(`(async () => {
      const btns = [...document.querySelectorAll(".rail footer .row-page")].map(b => b.textContent.trim());
      const r = await fetch("/quota");
      return {
        hasQuota: btns.some(t => t.includes("Quota")),
        hasServers: btns.some(t => t.includes("Servers")),
        hasSettings: btns.some(t => t.includes("Settings")),
        apiStatus: r.status,
      };
    })()`)
    need(!guestCheck.hasQuota, "Guest saw Quota entry in menu!")
    need(!guestCheck.hasServers && guestCheck.hasSettings, `Unexpected guest footer buttons: ${JSON.stringify(guestCheck)}`)
    need(guestCheck.apiStatus === 403, `Expected GET /quota for guest to return 403, got ${guestCheck.apiStatus}`)

    // Also verify guest on phone menu (#menu at 390px)
    await cdp.setViewport(390, 844, true, "dark")
    await cdp.eval(`location.hash = "menu"`)
    await Bun.sleep(100)
    const guestPhoneQuota = await cdp.eval<boolean>(`[...document.querySelectorAll(".rail footer .row-page")].some(b => b.textContent.includes("Quota"))`)
    need(!guestPhoneQuota, "Guest saw Quota entry on phone menu!")

    cdp.close()

    console.log(`All Quota browser checks passed at 360px, 390px (touch), and 1440px in dark and light!`)
    console.log(`Wrote ${shots.length} screenshots to ${outDir}:`)
    for (const s of shots) console.log(`  ${s}`)
  } finally {
    try { chromeProc?.kill() } catch {}
    try { serverProc?.kill() } catch {}
    fake.stop()
    rmSync(tmp, { recursive: true, force: true })
  }
}

run().catch(err => {
  console.error("quota-shots FAILED:", err)
  process.exit(1)
})
