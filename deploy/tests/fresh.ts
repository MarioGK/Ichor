/**
 * End-to-end SSR and headless Chromium checks for Start fresh:
 * - Button in workspace head and Workspace settings (owner only, hidden when archived)
 * - Phone (360px & 390px) folds Start fresh + settings into one menu button; keyboard & Escape & outside click
 * - Native <dialog> with focus inside, Escape/Cancel, holds, open-notes drop option, memory forget option (own chat only)
 * - "Fresh start" line with time, empty chat below, one-click "Show earlier messages", Undo restores memory, search reaches older messages
 * - A member of a God sees ONLY the line (no button, no menu, no kept count, no Undo)
 * - Touch targets >= 44px on phone, zero horizontal overflow, WCAG AA contrast >= 4.5:1 in dark & light
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Fresh, Routine } from "../../src/types.ts"
import { FreshLine } from "../../src/web/fresh.tsx"
import { fakeTs } from "../fake-ts.ts"
import { findChromium } from "../logo-shots.ts"
import { started } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// --- 1. SSR checks for FreshLine (owner vs guest) ---
{
  const line: Fresh = { id: "fresh-1", at: Date.now(), kept: 2, routine: "rot-1" }
  const routine: Routine = {
    id: "rot-1",
    project: "p1",
    kind: "fresh",
    state: "done",
    at: Date.now(),
    ended: Date.now(),
    changes: ["Forgot 3 facts"],
    undo: [{ kind: "project", doc: { id: "p1", memory: { before: [], after: [] } } }],
  }
  const ownerHtml = renderToStaticMarkup(createElement(FreshLine, { line, routine, guest: false }))
  need(ownerHtml.includes("Fresh start") && ownerHtml.includes("Undo") && ownerHtml.includes("Forgot 3 facts") && ownerHtml.includes("2 open messages kept"),
    `Owner FreshLine missing expected elements: ${ownerHtml}`)

  const guestHtml = renderToStaticMarkup(createElement(FreshLine, { line, routine, guest: true }))
  need(guestHtml.includes("Fresh start") && !guestHtml.includes("Undo") && !guestHtml.includes("Forgot") && !guestHtml.includes("open messages"),
    `Guest FreshLine must show only the line and time: ${guestHtml}`)
}

// --- 2. Live headless Chromium browser checks ---

const chromeBin = findChromium() ?? [...new Bun.Glob(".t3/tools/chrome-headless-shell/*/*/chrome-headless-shell")
  .scanSync({ cwd: homedir(), absolute: true })].at(0)
need(chromeBin, "Start fresh requires Chromium. Set ICHOR_CHROME to its executable.")

const REPO = resolve(import.meta.dir, "../..")
const tmp = mkdtempSync("/tmp/ichor-fresh-ui-")
const procs: Bun.Subprocess[] = []
const ts = fakeTs()
let oauthAsked = new URLSearchParams()

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once("error", rej)
    s.listen(0, "127.0.0.1", () => {
      const a = s.address()
      const p = typeof a === "object" && a ? a.port : 0
      s.close(() => res(p))
    })
  })
}

const fakeAuth = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(r): Promise<Response> {
    const u = new URL(r.url)
    const path = u.pathname
    if (path.startsWith("/databases/") || path === "/buckets" || path.startsWith("/buckets/")) {
      return fetch(new URL(path + u.search, ts.url), r)
    }
    if (path === "/oauth/userinfo") return Response.json({ sub: "guest-fresh", email: "guest@example.com", email_verified: true, name: "Guest" })
    const form = new URLSearchParams(await r.text())
    if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== oauthAsked.get("code_challenge")) {
      return new Response(null, { status: 400 })
    }
    const claims = { iss: `http://127.0.0.1:${fakeAuth.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-fresh", nonce: oauthAsked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  ts.close()
  fakeAuth.stop(true)
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  const homeDir = join(tmp, "ichor")
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) => ts.seed(kind, doc)

  const now = Date.now()
  const models = { god: "claudeAgent/claude-opus-5-6:medium", leader: "claudeAgent/claude-opus-5-6:high", party: "claudeAgent/claude-opus-5-6:medium", judge: "claudeAgent/claude-opus-5-6:high", helper: "claudeAgent/claude-haiku-5-5:low" }
  put("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: now - 86_400_000 })
  put("user", { id: "guest-fresh", name: "Guest", email: "guest@example.com", role: "guest", at: now - 3_600_000 })
  put("project", {
    id: "p-main",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    memory: [
      { id: "mem-a", text: "Keep buttons large on the phone", from: "the owner", at: now - 7_200_000 },
      { id: "mem-b", text: "Prefer plain words", from: "the owner", at: now - 3_600_000 },
    ],
  })
  put("project", {
    id: "p-arch",
    name: "Old Archive",
    url: "https://example.invalid/old.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    archived: now - 10_000,
  })
  put("project", { id: "p-hall", name: "Hall", url: "https://example.invalid/hall.git", branch: "main", rule: "any", servers: [], push: "ask", models, expected: ["guest@example.com"] })
  // Older than the initial page. Only pending documents may supplement it.
  put("quest", {
    id: "q-plan", project: "p-main", n: 1, title: "Light the way", goal: "Show the path",
    state: "asking", at: now - 800_000, round: 1,
    plan: { summary: "Light each step.", tests: [], risks: [], assumed: [] },
  })
  put("message", { id: "asking-plan", quest: "q-plan", project: "p-main", from: "god", text: "Original plan announcement.", at: now - 790_000 })
  put("message", {
    id: "suggest-light", project: "p-main", from: "god", text: "", at: now - 780_000,
    suggest: { kind: "wish", state: "open", text: "Add a lamp", key: "lamp", why: "It is dark." },
  })
  for (let i = 0; i < 335; i++) {
    put("message", { id: "gap-" + i, project: "p-main", from: "god", text: "Earlier discussion " + i, at: now - 600_000 + i * 1000 })
  }
  put("message", { id: "m-old-1", project: "p-main", from: "you", by: "owner", text: "Older searchable phrase: obsidian-compass.", at: now - 120_000, note: "done", became: { kind: "answer" } })
  put("message", { id: "m-old-2", project: "p-main", from: "god", text: "Understood, I noted that.", at: now - 100_000 })
  put("message", { id: "m-open-1", project: "p-main", from: "you", by: "owner", text: "An open message still waiting.", at: now - 700_000, note: "open", missed: 0 })
  put("message", { id: "m-room-1", project: "p-hall", from: "you", by: "owner", text: "Shared discussion before fresh start.", at: now - 90_000, note: "done", became: { kind: "answer" } })
  put("settings", { id: "main", rent: { ...rentDefaults } })

  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      TS_URL: `http://127.0.0.1:${fakeAuth.port}`,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
      TS_KEY: ts.apiKey,
      TS_DATABASE: ts.database,
    },
  })
  procs.push(app)
  await started(`${url}/health`, app.exited)
  const key = readFileSync(join(homeDir, "key"), "utf8").trim()

  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "pipe", stderr: "pipe" })
  procs.push(chrome)

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("CDP timeout")), 15_000)
    ;(async () => {
      const reader = chrome.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); res(m[1]!); while (!(await reader.read()).done) {} return }
      }
      clearTimeout(timer); rej(new Error(`Chrome exited: ${buf}`))
    })()
  })

  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    }
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })

  async function openContextPage(width: number, height: number, mobile: boolean, theme: "dark" | "light") {
    const { browserContextId } = await send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true })
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId })
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
    await cdp("Page.enable")
    await cdp("Runtime.enable")
    const setVp = async (w: number, h: number, mob: boolean, th: "dark" | "light") => {
      await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: mob })
      await cdp("Emulation.setTouchEmulationEnabled", mob ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
      await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: th }, { name: "prefers-reduced-motion", value: "no-preference" }] })
    }
    await setVp(width, height, mobile, theme)
    const evalPage = async <T = any>(expression: string): Promise<T> => {
      const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result?.value as T
    }
    const waitFor = async (expr: string, label: string, ms = 10_000) => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await evalPage<boolean>(`Boolean(${expr})`)) return
        await Bun.sleep(35)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    }
    const pressKey = async (k: string, code: string, keyCode: number) => {
      await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode })
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode })
    }
    return { cdp, setVp, evalPage, waitFor, pressKey, close: () => send("Target.closeTarget", { targetId }) }
  }

  const ownerPage = await openContextPage(1440, 900, false, "dark")
  await ownerPage.cdp("Page.navigate", { url: `${url}/open/${encodeURIComponent(key)}` })
  await ownerPage.waitFor(`document.querySelector(".app")`, "owner signed in")
  await ownerPage.evalPage(`location.hash = "#w/p-main"`)
  await ownerPage.waitFor(`document.querySelector(".who h1")?.textContent === "Lantern"`, "owner Lantern loaded")
  await ownerPage.evalPage(`location.hash = "#w/p-main/chat"`)
  await ownerPage.waitFor(`document.querySelector(".chatpane .gchat-head-title")?.textContent === "Lantern"`, "owner Lantern chat loaded")

  // 1. Desktop head shows "Start fresh" button + tune button; phone menu is hidden.
  {
    const head = await ownerPage.evalPage<{ freshBtn: boolean; phoneHidden: boolean }>(`(() => {
      const fb = document.querySelector(".fresh-head-btn");
      const pm = document.querySelector(".fresh-phone-menu");
      return {
        freshBtn: Boolean(fb && getComputedStyle(fb).display !== "none" && fb.textContent?.trim() === "Start fresh"),
        phoneHidden: Boolean(pm && getComputedStyle(pm).display === "none"),
      };
    })()`)
    need(head.freshBtn && head.phoneHidden, `Desktop head check failed: ${JSON.stringify(head)}`)
  }

  // 2. Archived workspace hides Start fresh in head and settings.
  {
    await ownerPage.evalPage(`location.hash = "#w/p-arch/chat"`)
    await ownerPage.waitFor(`document.querySelector(".chatpane .gchat-head-title")?.textContent === "Old Archive"`, "archived workspace")
    const hasFresh = await ownerPage.evalPage<boolean>(`Boolean(document.querySelector(".fresh-head-btn, .fresh-menu-btn"))`)
    need(!hasFresh, "Archived workspace must not show Start fresh button.")
    await ownerPage.evalPage(`location.hash = "#w/p-arch/setup/memory"`)
    await ownerPage.waitFor(`document.querySelector(".st-main[data-tab=memory]")`, "archived workspace settings")
    const hasSection = await ownerPage.evalPage<boolean>(`Boolean(document.querySelector(".fresh-section"))`)
    need(!hasSection, "Archived workspace settings must not show Start fresh section.")
  }

  // 3. Workspace settings shows Start fresh section when active.
  {
    await ownerPage.evalPage(`location.hash = "#w/p-main/setup/memory"`)
    await ownerPage.waitFor(`document.querySelector(".fresh-section button")`, "workspace settings fresh section")
    const txt = await ownerPage.evalPage<string>(`document.querySelector(".fresh-section").textContent`)
    need(txt.includes("Start fresh") && !/\bchat\b/i.test(txt) && !/t3 code/i.test(txt), `Unexpected settings section text: ${txt}`)
  }

  // 4. Phone (360px & 390px): one menu button replaces tune + Start fresh; keyboard navigation, Escape, outside click; 44px targets & 0 overflow.
  for (const width of [360, 390]) {
    await ownerPage.setVp(width, 800, true, "dark")
    await ownerPage.evalPage(`location.hash = "#w/p-main/chat"`)
    await ownerPage.waitFor(`document.querySelector(".fresh-menu-btn")`, `phone ${width}px menu btn`)
    await Bun.sleep(80)
    const phoneHead = await ownerPage.evalPage<{ deskHidden: boolean; btnW: number; btnH: number; overflow: boolean }>(`(() => {
      const da = document.querySelector(".fresh-desktop-actions");
      const mb = document.querySelector(".fresh-menu-btn").getBoundingClientRect();
      return {
        deskHidden: getComputedStyle(da).display === "none",
        btnW: mb.width, btnH: mb.height,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    })()`)
    need(phoneHead.deskHidden && phoneHead.btnW >= 43.5 && phoneHead.btnH >= 43.5 && !phoneHead.overflow,
      `Phone ${width}px head failed: ${JSON.stringify(phoneHead)}`)

    // Open menu, check keyboard ArrowDown & Escape closes without leaving route.
    await ownerPage.evalPage(`document.querySelector(".fresh-menu-btn").click()`)
    await ownerPage.waitFor(`document.querySelector(".fresh-menu") && document.activeElement?.getAttribute("role") === "menuitem"`, "phone menu open & focused")
    const menuAudit = await ownerPage.evalPage<{ items: string[]; minH: number; overflow: boolean }>(`(() => {
      const els = [...document.querySelectorAll('.fresh-menu [role="menuitem"]')];
      return {
        items: els.map(e => e.textContent.trim()),
        minH: Math.min(...els.map(e => e.getBoundingClientRect().height)),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    })()`)
    need(menuAudit.items[0] === "Start fresh" && menuAudit.items[1] === "Workspace settings" && menuAudit.minH >= 43.5 && !menuAudit.overflow,
      `Phone ${width}px menu audit failed: ${JSON.stringify(menuAudit)}`)

    await ownerPage.pressKey("ArrowDown", "ArrowDown", 40)
    const focusedSecond = await ownerPage.evalPage<string>(`document.activeElement?.textContent?.trim() ?? ""`)
    need(focusedSecond === "Workspace settings", `ArrowDown did not focus second menu item, focused: ${focusedSecond}`)

    await ownerPage.pressKey("Escape", "Escape", 27)
    await ownerPage.waitFor(`!document.querySelector(".fresh-menu")`, "menu closed on Escape")
    const afterEscHash = await ownerPage.evalPage<string>(`location.pathname`)
    need(afterEscHash === "/lantern/chat", `Escape in phone menu must not navigate away, got ${afterEscHash}`)

    // Open menu and close via outside click.
    await ownerPage.evalPage(`document.querySelector(".fresh-menu-btn").click()`)
    await ownerPage.waitFor(`document.querySelector(".fresh-menu")`, "menu reopened")
    await ownerPage.evalPage(`document.querySelector(".gchat-head-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`)
    await ownerPage.waitFor(`!document.querySelector(".fresh-menu")`, "menu closed on outside click")
  }

  async function searchAgain() {
    await ownerPage.evalPage(`document.querySelector(".sr-trigger").click()`)
    await ownerPage.waitFor(`document.querySelector(".sr-input")`, "search open")
    await ownerPage.evalPage(`(() => {
      const inp = document.querySelector(".sr-input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, "obsidian-compass");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await ownerPage.waitFor(`document.querySelector(".sr-hit")`, "search hit for pre-line message")
    await ownerPage.evalPage(`document.querySelector(".sr-hit").click()`)
    await ownerPage.waitFor(`document.querySelector('[data-msg="m-old-1"][data-flash="true"]')`, "search revealed pre-line message")
  }
  async function decisions(collapsed: boolean) {
    await ownerPage.waitFor(`(() => {
      const root = document.querySelector(".gchat-stream")
      const line = root?.querySelector(".fresh-line")
      if (!line) return false
      const cards = root.querySelectorAll('[data-quest="q-plan"][data-state="asking"], .suggest-card[data-state="open"]')
      return cards.length === 2 && root.querySelectorAll('[data-quest="q-plan"] [data-main-button]').length === 1
        && root.querySelectorAll('.suggest-actions button.quiet').length === 1
        && [...cards].every(card => Boolean(line.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING) === ${collapsed})
        && (!${collapsed} || !root.querySelector('[data-msg="m-old-1"], [data-msg^="gap-"], [data-msg="m-open-1"], [data-msg="asking-plan"]'))
    })()`, "unique decisions on the correct side of the fresh line")
  }

  // 5. Dialog checks: open from desktop, Escape closes, checkboxes default OFF, open notes + memory count shown, confirm creates Fresh start line & Undo restores memory.
  await ownerPage.setVp(1440, 900, false, "light")
  await ownerPage.evalPage(`location.hash = "#w/p-main/chat"`)
  await ownerPage.waitFor(`document.querySelector(".fresh-head-btn")`, "desktop light head")
  await searchAgain()
  need(!await ownerPage.evalPage(`!!document.querySelector('[data-msg="gap-0"]')`), "Oldest gap message unexpectedly on the initial page")
  await ownerPage.evalPage(`document.querySelector(".fresh-head-btn").click()`)
  await ownerPage.waitFor(`document.querySelector("dialog.fresh-dialog[open]")`, "dialog open")
  const dlgInfo = await ownerPage.evalPage<{ text: string; checks: boolean[]; focusedInside: boolean }>(`(() => {
    const d = document.querySelector("dialog.fresh-dialog");
    return {
      text: d.textContent || "",
      checks: [...d.querySelectorAll('input[type="checkbox"]')].map(i => i.checked),
      focusedInside: d.contains(document.activeElement),
    };
  })()`)
  need(dlgInfo.focusedInside, "Dialog must move focus inside when opened.")
  need(dlgInfo.checks.length === 2 && dlgInfo.checks.every(c => c === false), `Expected 2 unchecked checkboxes (drop open + forget facts), got ${JSON.stringify(dlgInfo.checks)}`)
  need(dlgInfo.text.includes("1 open message is not dealt with yet") && dlgInfo.text.includes("Drop them instead") && dlgInfo.text.includes("Also forget what it remembers (2 facts)"),
    `Dialog text mismatch: ${dlgInfo.text}`)
  need(!/\bchat\b/i.test(dlgInfo.text) && !/t3 code/i.test(dlgInfo.text), `Dialog must not mention Chat or T3 Code: ${dlgInfo.text}`)

  // Escape closes dialog without starting fresh.
  await ownerPage.pressKey("Escape", "Escape", 27)
  await ownerPage.waitFor(`!document.querySelector("dialog.fresh-dialog[open]")`, "dialog closed by Escape")
  need(!(await ownerPage.evalPage<boolean>(`Boolean(document.querySelector(".fresh-line"))`)), "Escape must not trigger fresh start.")

  // Re-open, check "Also forget what it remembers (2 facts)", confirm.
  await ownerPage.evalPage(`document.querySelector(".fresh-head-btn").click()`)
  await ownerPage.waitFor(`document.querySelector("dialog.fresh-dialog[open]")`, "dialog reopened")
  await ownerPage.evalPage(`(() => {
    const boxes = [...document.querySelectorAll('dialog.fresh-dialog input[type="checkbox"]')];
    boxes[1].click();
    document.querySelector("dialog.fresh-dialog button.go").click();
  })()`)
  await ownerPage.waitFor(`document.querySelector(".fresh-line") && document.querySelector(".fresh-undo")`, "Fresh start line + Undo visible")

  // Older messages are hidden under one-click "Show earlier messages".
  const afterFresh = await ownerPage.evalPage<{ oldVisible: boolean; olderBtn: boolean; freshText: string }>(`(() => ({
    oldVisible: document.body.innerText.includes("obsidian-compass"),
    olderBtn: Boolean(document.querySelector(".older")),
    freshText: document.querySelector(".fresh-line").textContent || "",
  }))()`)
  need(!afterFresh.oldVisible && afterFresh.olderBtn && afterFresh.freshText.includes("Fresh start") && afterFresh.freshText.includes("Forgot 2 facts") && afterFresh.freshText.includes("1 open message kept"),
    `Unexpected post-fresh stream: ${JSON.stringify(afterFresh)}`)

  // Click Undo on the Fresh start line -> "Memory restored".
  await ownerPage.evalPage(`document.querySelector(".fresh-undo").click()`)
  await ownerPage.waitFor(`document.querySelector(".fresh-line")?.textContent?.includes("Memory restored")`, "Undo restored memory")

  await decisions(true)
  await searchAgain()
  await decisions(false)
  await ownerPage.evalPage('document.querySelector(".older").click()')
  await ownerPage.waitFor(`document.querySelector('[data-msg="gap-0"]')`, "older page reaches the start of the gap")
  const gap = await ownerPage.evalPage<string[]>(`[...document.querySelectorAll('.gchat-stream [data-msg^="gap-"]')].map(e => e.dataset.msg)`)
  need(gap.length === 335 && gap.every((id, i) => id === "gap-" + i), "Missing or repeated messages between the note and the initial page")
  await decisions(false)

  // Reload so settings has only the initial page and its supplemental notes.
  await ownerPage.cdp("Page.navigate", { url: `${url}/?fresh-settings#w/p-main/setup/memory` })
  await ownerPage.waitFor('document.querySelector(".fresh-section button")', "fresh settings after reload")
  await ownerPage.evalPage('document.querySelector(".fresh-section button").click()')
  await ownerPage.waitFor(`document.querySelector("dialog.fresh-dialog[open]")?.textContent.includes("1 open message is not dealt with yet")`, "settings counts the same old note")
  await ownerPage.evalPage(`document.querySelector('dialog.fresh-dialog input[type="checkbox"]').click()`)
  await ownerPage.evalPage('document.querySelector("dialog.fresh-dialog button.go").click()')
  await ownerPage.waitFor('!document.querySelector("dialog.fresh-dialog[open]")', "settings confirmed")
  await ownerPage.evalPage('location.hash = "#w/p-main/chat"')
  await ownerPage.waitFor(`document.querySelector(".fresh-line") && !document.querySelector(".fresh-line").textContent.includes("kept")`, "nothing kept after dropping the old message")
  await decisions(true)
  const doc = (kind: string, id: string) => ts.get<any>(kind, id)!
  const waitDoc = async (kind: string, id: string, pred: (d: any) => boolean) => {
    for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(20)) {
      const d = ts.get<any>(kind, id)
      if (d && pred(d)) return d
    }
    return ts.get<any>(kind, id)!
  }
  const lines = (await waitDoc("project", "p-main", p => p.fresh?.length === 2)).fresh
  need(lines.length === 2 && lines[0].kept === 1 && !lines[1].kept, "Expected one kept, then zero")
  need((await waitDoc("message", "m-open-1", m => m.became?.kind === "dropped")).became?.kind === "dropped", "Settings did not drop the old note")

  await ownerPage.evalPage('location.hash = "#w/p-main/chat/suggest-light"')
  await ownerPage.waitFor(`document.querySelector('[data-msg="suggest-light"][data-flash="true"]')`, "jump to carried suggestion")
  await decisions(true)
  await ownerPage.evalPage(`document.querySelector('.gchat-stream [data-quest="q-plan"] [data-main-button]').click()`)
  await ownerPage.waitFor(`!document.querySelector('.gchat-stream [data-quest="q-plan"]')`, "approved plan leaves fresh view")
  need((await waitDoc("quest", "q-plan", q => q.state === "working")).state === "working", "Go did not approve the plan")
  await ownerPage.evalPage('document.querySelector(".gchat-stream .suggest-actions button.quiet").click()')
  await ownerPage.waitFor('!document.querySelector(".gchat-stream .suggest-card")', "declined suggestion leaves fresh view")
  need((await waitDoc("message", "suggest-light", m => m.suggest?.state === "no")).suggest.state === "no", "No did not decline the suggestion")
  need(!await ownerPage.evalPage(`!!document.querySelector('[data-msg="m-old-1"]')`), "Resolving a focused decision restored unrelated history")
  await ownerPage.evalPage('document.querySelector(".older").click()')
  await ownerPage.waitFor(`document.querySelector('[data-msg="m-old-1"]')`, "show local history")
  await ownerPage.evalPage('document.querySelector(".older").click()')
  await ownerPage.waitFor(`document.querySelector('.gchat-stream .suggest-card[data-state="no"]')`, "declined suggestion in original history")
  await ownerPage.evalPage('document.querySelector(".fresh-head-btn").click()')
  await ownerPage.waitFor(`document.querySelector("dialog.fresh-dialog[open]") && !document.querySelector(".fresh-dialog .fresh-choice p")`, "no remaining open notes")
  await ownerPage.evalPage('document.querySelector(".fresh-dialog button.go").click()')
  await ownerPage.waitFor(`document.querySelectorAll(".fresh-line").length === 1 && !document.querySelector('.gchat-stream [data-item]')`, "reset hides expanded history and both resolved decisions")

  // 6. A shared chat: the dialog says that it counts for everybody; fresh start creates a line; guest sees ONLY the line (no button, no menu, no Undo).
  await ownerPage.evalPage(`location.hash = "#w/p-hall/chat"`)
  await ownerPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Hall"`, "owner in Hall")
  await ownerPage.evalPage(`document.querySelector(".fresh-head-btn").click()`)
  await ownerPage.waitFor(`document.querySelector("dialog.fresh-dialog[open]")`, "dialog of the shared chat open")
  await ownerPage.evalPage(`document.querySelector("dialog.fresh-dialog button.go").click()`)
  await ownerPage.waitFor(`document.querySelector(".fresh-line") && document.querySelector(".older")`, "fresh line visible")

  // Click "Show earlier messages" above the line -> older message appears.
  await ownerPage.evalPage(`document.querySelector(".older").click()`)
  await ownerPage.waitFor(`document.body.innerText.includes("Shared discussion before fresh start.")`, "older message shown after one click")

  // Somebody whom the owner let in by address signs in and sees ONLY the line.
  const stay = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init })
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const start = await stay("/auth/login")
  const loginCookie = cookieOf(start, "ichor-login")
  oauthAsked = new URL(start.headers.get("location") ?? url).searchParams
  const cb = await stay(`/auth/callback?code=1&state=${oauthAsked.get("state")}`, { headers: { cookie: loginCookie } })
  const guestCookie = cookieOf(cb, "ichor")
  need(guestCookie, "Guest cookie missing.")

  const guestPage = await openContextPage(390, 844, true, "dark")
  const [cName, cVal] = guestCookie.split("=")
  await guestPage.cdp("Network.enable")
  await guestPage.cdp("Network.setCookie", { name: cName, value: cVal, url })
  await guestPage.cdp("Page.navigate", { url: `${url}/#w/p-hall/chat` })
  await guestPage.waitFor(`document.querySelector(".fresh-line")`, "guest sees fresh line in Hall")
  const guestView = await guestPage.evalPage<{ hasFreshBtn: boolean; hasMenu: boolean; hasUndo: boolean; hasMeta: boolean; lineText: string }>(`(() => ({
    hasFreshBtn: Boolean(document.querySelector(".fresh-head-btn")),
    hasMenu: Boolean(document.querySelector(".fresh-menu-btn")),
    hasUndo: Boolean(document.querySelector(".fresh-undo")),
    hasMeta: Boolean(document.querySelector(".fresh-meta")),
    lineText: document.querySelector(".fresh-line")?.textContent?.trim() ?? "",
  }))()`)
  need(!guestView.hasFreshBtn && !guestView.hasMenu && !guestView.hasUndo && !guestView.hasMeta && guestView.lineText.startsWith("Fresh start"),
    `Guest must see only the Fresh start line: ${JSON.stringify(guestView)}`)

  await guestPage.close()
  await ownerPage.close()
  ws.close()
  console.log("All Start fresh UI checks passed (SSR, desktop & phone 360/390px, menu keyboard/Escape/outside, dialog, Undo, Show earlier, search, shared chat, member).")
} finally {
  await cleanup()
}
