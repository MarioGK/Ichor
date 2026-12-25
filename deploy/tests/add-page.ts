/**
 * Browser end-to-end checks for the Add a workspace dialog and first-wish buttons:
 * - Opens from empty Ichor, menu rail, search (empty & owner/name via keyboard), and #settings/add
 * - Settings and Welcome have no address form any more
 * - Public, private without access, wrong, and already added (active + archived), with and without a GitHub key
 * - List filtering, 50-row cap + count, keyboard-only selection, no-key fold without a key input field
 * - Closing by Escape, Back, and outside backdrop tap keeps typed text & choices and leaves hash unchanged; Ctrl+K ignored while open
 * - Slow connection and offline during Add keep everything with plain error and re-enabled button
 * - After Add: goes to #w/ID/chat via location.replace, shows hello + 3 wishes, 1 tap = 1 message (persists across reload)
 * - GitHub key and pasted URL secrets never appear in DOM, localStorage, or /add/* answers
 * - 360, 390 and 1440 px, dark and light: zero horizontal overflow, >= 44px touch targets, >= 16px field
 * - Optional ICHOR_SHOTS=<dir> saves screenshots of dialog (list, found, fault) and hello at 390 and 1440, dark and light
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { findChromium } from "../logo-shots.ts"
import {
  GOOD_TOKEN,
  URL_SECRET_1,
  seedMakeBelieveRepos,
  startMakeBelieveGitHub,
  type MockUserRepo,
} from "../make-believe.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in add-page.ts.")
  process.exit(0)
}

const REPO_ROOT = resolve(import.meta.dir, "../..")
const SHOTS_DIR = process.env.ICHOR_SHOTS?.trim() || ""
if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true })

const tmp = mkdtempSync("/tmp/ichor-add-page-")
const homeDir = join(tmp, "ichor")
const reposDir = join(tmp, "repos")
const otherDir = join(tmp, "other")
const tokenFile = join(tmp, "github_token")
mkdirSync(homeDir, { recursive: true, mode: 0o700 })

seedMakeBelieveRepos(tmp, reposDir, otherDir)

// Add 55 extra repos so /add/repos returns >50 rows and exercises the 50-row cap + "more match" message.
const extraRepos: MockUserRepo[] = Array.from({ length: 55 }, (_, i) => ({
  full_name: `owner/sample-repo-${String(i + 1).padStart(2, "0")}`,
  private: i % 5 === 0,
  pushed_at: new Date(Date.parse("2026-11-01T00:00:00Z") - i * 3600_000).toISOString(),
  description: `Sample repository ${i + 1}`,
}))
const gh = startMakeBelieveGitHub({ extraRepos })

const procs: Bun.Subprocess[] = []

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  gh.stop()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

const setToken = (tok?: string) => {
  if (tok) writeFileSync(tokenFile, tok)
  else rmSync(tokenFile, { force: true })
}

try {
  // Seed an EMPTY Ichor (no workspaces yet!) with owner + own online server.
  const db = new Database(join(homeDir, "ichor.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) =>
    db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])

  put("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: Date.now() - 10_000 })
  put("server", {
    id: "local",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 },
  })
  put("settings", { id: "main", rent: { ...rentDefaults } })
  db.close()

  // Start WITHOUT GitHub key first.
  setToken(undefined)

  const port = freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      ICHOR_TEST: "1",
      ICHOR_GITHUB_API: gh.apiUrl,
      ICHOR_GITHUB_RAW: gh.rawUrl,
      GITHUB_TOKEN_FILE: tokenFile,
    },
  })
  procs.push(app)
  const startDeadline = Date.now() + 60_000
  const keyPath = join(homeDir, "key")
  let ready = false
  while (Date.now() < startDeadline) {
    if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false) && existsSync(keyPath)) {
      ready = true
      break
    }
    need(app.exitCode === null, `Ichor exited before ready (code ${app.exitCode}).`)
    await Bun.sleep(50)
  }
  need(ready, `Ichor did not start within 60 s (${baseUrl}/health).`)
  const ownerKey = readFileSync(keyPath, "utf8").trim()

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
  const addResponses: string[] = []
  const addRequests: string[] = []
  const trackedRequests = new Map<string, string>()

  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
      return
    }
    if (m.method === "Network.requestWillBeSent") {
      const u = String(m.params?.request?.url ?? "")
      if (u.includes("/add/")) addRequests.push(u)
    } else if (m.method === "Network.responseReceived") {
      const u = String(m.params?.response?.url ?? "")
      if (u.includes("/add/")) trackedRequests.set(m.params.requestId, u)
    } else if (m.method === "Network.loadingFinished") {
      const rid = m.params?.requestId
      if (rid && trackedRequests.has(rid)) {
        trackedRequests.delete(rid)
        void send<{ body?: string }>("Network.getResponseBody", { requestId: rid }, sessionId)
          .then(r => { if (r?.body) addResponses.push(r.body) })
          .catch(() => {})
      }
    }
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sid?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) })) })

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
  await cdp("Page.enable")
  await cdp("Runtime.enable")
  await cdp("Network.enable")

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value as T
  }
  const waitFor = async (expr: string, label: string, ms = 12_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evalPage<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(35)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  const setViewport = async (width: number, height: number, mobile: boolean, theme: "dark" | "light" = "dark") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "no-preference" }],
    })
  }
  const pressKey = async (key: string, code: string, vk: number, modifiers = 0) => {
    const text = key === "Enter" ? "\r" : key === " " ? " " : undefined
    await cdp("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
      ...(text ? { text, unmodifiedText: text } : {}),
    })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers })
  }
  const setInput = async (selector: string, value: string) => {
    await evalPage(`(() => {
      const inp = document.querySelector(${JSON.stringify(selector)});
      if (!inp) throw new Error("Missing input: " + ${JSON.stringify(selector)});
      inp.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, ${JSON.stringify(value)});
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
  }
  const shoot = async (name: string) => {
    if (!SHOTS_DIR) return
    await Bun.sleep(220)
    const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(SHOTS_DIR, `${name}.png`), Buffer.from(data, "base64"))
  }

  // --- 1. Empty Ichor: Welcome has no form, button opens dialog ---
  await setViewport(1440, 900, false, "dark")
  await cdp("Page.navigate", { url: `${baseUrl}/open/${encodeURIComponent(ownerKey)}` })
  await waitFor(`document.querySelector(".hello h2")?.textContent?.includes("No workspace yet")`, "empty Ichor Welcome")

  const welcomeCheck = await evalPage<{ hasForm: boolean; hasBtn: boolean }>(`({
    hasForm: Boolean(document.querySelector(".hello form, .hello input")),
    hasBtn: [...document.querySelectorAll(".hello button")].some(b => b.textContent?.trim() === "Add a workspace"),
  })`)
  need(!welcomeCheck.hasForm && welcomeCheck.hasBtn, `Empty Welcome must have one Add a workspace button and no form: ${JSON.stringify(welcomeCheck)}`)

  await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
  await waitFor(`document.querySelector(".gk-sheet[role=dialog]") && document.activeElement === document.querySelector(".add-input")`, "sheet opened from empty Ichor")
  need(await evalPage<boolean>(`!document.querySelector("dialog.add-dialog") && Boolean(document.querySelector(".gk-sheet .gk-btn.add-submit")) && Boolean(document.querySelector(".gk-sheet .gk-tip-btn"))`),
    "Dialog must be built on shared Sheet, Button, and Tip from game kit (no second <dialog>)")
  // Verify shared Tip opens on click and closes on Escape/outside
  await evalPage(`document.querySelector(".gk-sheet .gk-tip-btn").click()`)
  await waitFor(`document.querySelector(".gk-tip-pop[role=tooltip]")`, "shared Tip tooltip opens on click")
  await evalPage(`document.querySelector(".gk-sheet .gk-tip-btn").click()`)
  await waitFor(`!document.querySelector(".gk-tip-pop[role=tooltip]")`, "shared Tip tooltip closes on second click")
  need(await evalPage<string>(`location.hash`) === "", "Opening dialog from empty Ichor must not change hash")

  // --- 2. Without a GitHub key: quiet line + fold, NO field for the key ---
  await waitFor(`document.querySelector(".add-nokey")`, "no-key guidance")
  const noKeyInfo = await evalPage<{ text: string; foldText: string; inputs: number }>(`(() => {
    const fold = document.querySelector(".add-key-fold");
    fold.open = true;
    return {
      text: document.querySelector(".add-nokey")?.textContent || "",
      foldText: fold.textContent || "",
      inputs: document.querySelectorAll(".add-nokey input").length,
    };
  })()`)
  need(noKeyInfo.inputs === 0, "Dialog must never offer an input field for the GitHub key")
  need(noKeyInfo.foldText.includes("github") && noKeyInfo.foldText.includes("GITHUB_TOKEN"), `No-key fold missing instructions: ${noKeyInfo.foldText}`)

  // --- 3. Closing by Escape, Back, and outside backdrop tap keeps typed text and hash; Ctrl+K ignored while open ---
  await setInput(".add-input", "owner/lantern-web")
  await waitFor(`document.querySelector(".add-card-found")`, "public repo found (without key)")
  await waitFor(`document.querySelector(".add-logo-slot img")?.src?.startsWith("data:image/svg+xml")`, "logo loaded from /add/see")

  // Ctrl+K while dialog is open must NOT open Search
  await pressKey("k", "KeyK", 75, 2) // 2 = Ctrl
  await Bun.sleep(100)
  need(await evalPage<boolean>(`!document.querySelector(".search-panel") && Boolean(document.querySelector(".gk-sheet[role=dialog]"))`),
    "Ctrl+K must do nothing while Add workspace dialog is open")

  // Escape closes dialog, keeps text, leaves hash unchanged
  await pressKey("Escape", "Escape", 27)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed on Escape")
  need(await evalPage<string>(`location.hash`) === "", "Hash must stay unchanged after Escape")

  // Reopen -> draft text kept!
  await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
  await waitFor(`document.querySelector(".gk-sheet[role=dialog]") && document.querySelector(".add-input")?.value === "owner/lantern-web"`, "reopened with draft kept after Escape")

  // Browser Back closes dialog, keeps text, leaves hash unchanged
  await evalPage(`history.back()`)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed on Back")
  need(await evalPage<string>(`location.hash`) === "", "Hash must stay unchanged after Back")

  // Reopen -> outside tap / backdrop click closes dialog and keeps text
  await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
  await waitFor(`document.querySelector(".gk-sheet[role=dialog]") && document.querySelector(".add-input")?.value === "owner/lantern-web"`, "reopened after Back")
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "left", clickCount: 1 })
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: 10, y: 10, button: "left", clickCount: 1 })
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed on outside backdrop click")
  need(await evalPage<string>(`location.hash`) === "", "Hash must stay unchanged after backdrop click")

  // Reopen and verify draft kept
  await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
  await waitFor(`document.querySelector(".gk-sheet[role=dialog]") && document.querySelector(".add-input")?.value === "owner/lantern-web"`, "reopened after backdrop click")

  const failures: string[] = []
  const runStep = async (name: string, fn: () => Promise<void>, recover?: () => Promise<void>) => {
    try {
      await fn()
      console.log(`PASS ${name}`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      failures.push(`${name}: ${msg}`)
      console.log(`FAIL ${name}: ${msg}`)
    } finally {
      if (recover) await recover()
    }
  }
  const ensureWelcomeSheetOpen = async () => {
    const isSheetOpen = await evalPage<boolean>(`Boolean(document.querySelector(".gk-sheet[role=dialog]"))`)
    if (!isSheetOpen) {
      await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
      await waitFor(`document.querySelector(".gk-sheet[role=dialog]")`, "sheet reopened for next step")
    }
  }

  // Step A: Closing while looking at a slow repo and reopening must NOT stay stuck on "Looking at repository…"
  await runStep("closed while looking", async () => {
    await ensureWelcomeSheetOpen()
    await setInput(".add-input", "owner/slow-ok")
    await pressKey("Enter", "Enter", 13)
    await waitFor(`document.querySelector(".add-card-looking") && document.querySelector(".add-submit")?.disabled`, "slow-ok entered looking state")
    await pressKey("Escape", "Escape", 27)
    await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed while looking at slow-ok")
    await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
    await waitFor(`document.querySelector(".gk-sheet[role=dialog]") && document.querySelector(".add-input")?.value === "owner/slow-ok"`, "reopened after closing mid-look")
    await waitFor(`Boolean(document.querySelector(".add-card-found")) && !document.querySelector(".add-submit")?.disabled`, "reopened slow-ok finishes looking and enables Add", 4_000)
  }, ensureWelcomeSheetOpen)

  // Step B: Closing after 'found' while /add/see (logo & file count) is still in flight, then reopening, must ask /add/see again and show logo + file count
  await runStep("logo after opening again", async () => {
    await ensureWelcomeSheetOpen()
    await setInput(".add-input", "owner/slow-see")
    await pressKey("Enter", "Enter", 13)
    await waitFor(`document.querySelector(".add-card-found") && document.querySelector(".add-card-found")?.textContent?.includes("slow-see")`, "slow-see reached found state")
    const beforeClose = await evalPage<{ hasFiles: boolean; hasLogo: boolean }>(`({
      hasFiles: Boolean(document.querySelector(".add-facts")?.textContent?.includes("file")),
      hasLogo: Boolean(document.querySelector(".add-logo-slot img")),
    })`)
    need(!beforeClose.hasFiles && !beforeClose.hasLogo, `Expected /add/see to still be in flight before close, got ${JSON.stringify(beforeClose)}`)
    await pressKey("Escape", "Escape", 27)
    await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed while /add/see was in flight")
    const reqsBeforeReopen = addRequests.length
    await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
    await waitFor(`document.querySelector(".gk-sheet[role=dialog]") && document.querySelector(".add-input")?.value === "owner/slow-see" && Boolean(document.querySelector(".add-card-found"))`, "reopened with slow-see still found")
    await waitFor(`Boolean(document.querySelector(".add-facts")?.textContent?.includes("3 files")) && Boolean(document.querySelector(".add-logo-slot img")?.src?.startsWith("data:image/svg+xml"))`, "file count and logo appeared after reopening", 4_000)
    const afterReopen = addRequests.slice(reqsBeforeReopen)
    need(afterReopen.some(u => u.endsWith("/add/see")), `Expected /add/see on reopen, saw: ${JSON.stringify(afterReopen)}`)
    need(!afterReopen.some(u => u.endsWith("/add/look")), `Reopen after found must ask only /add/see (not /add/look), saw: ${JSON.stringify(afterReopen)}`)
  }, ensureWelcomeSheetOpen)

  // --- 4. Four kinds WITHOUT a key: empty + Look again recovery, private without access, wrong, secret in URL, public ---
  await setInput(".add-input", "owner/blank-repo")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-fault-text")?.textContent?.includes("no commits yet")`, "empty repo fault")
  gh.setBlankReady(true)
  await evalPage(`document.querySelector(".add-retry").click()`)
  await waitFor(`document.querySelector(".add-card-found")?.textContent?.includes("Ichor can reach it")`, "Look again finds repo after README added")
  gh.setBlankReady(false)

  await setInput(".add-input", "owner/secret-locked")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-card-fault")`, "private without access fault (no key)")
  const hiddenNoKeyText = await evalPage<string>(`document.querySelector(".add-fault-text")?.textContent || ""`)
  need(hiddenNoKeyText.toLowerCase().includes("private") && await evalPage<boolean>(`Boolean(document.querySelector(".add-retry"))`),
    `Private without access must show plain fault + Look again: ${hiddenNoKeyText}`)

  await setInput(".add-input", "not a repo")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-fault-text")?.textContent?.includes("repository address")`, "wrong address fault (no key)")

  // Secret in URL: hidden before localStorage!
  await setInput(".add-input", `https://user:${URL_SECRET_1}@github.com/owner/lantern-web`)
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-fault-text")?.textContent?.includes("Take the key out")`, "secret-in-URL fault")
  const draftRaw = await evalPage<string>(`localStorage.getItem("ichor.add.draft") || ""`)
  need(!draftRaw.includes(URL_SECRET_1), `URL secret leaked into localStorage draft: ${draftRaw}`)

  // Public repo with slow network + offline during Add
  await setInput(".add-input", "owner/lantern-web")
  await waitFor(`document.querySelector(".add-card-found") && document.querySelector(".add-card-found")?.textContent?.includes("Ichor can reach it")`, "public repo found via debounce")

  // Open More choices and customize push & name to confirm they survive offline failure
  await evalPage(`document.querySelector(".add-more > summary").click()`)
  await waitFor(`document.querySelector(".add-more").open`, "More choices open")
  await evalPage(`(() => {
    const sel = [...document.querySelectorAll(".add-more select")].at(-1);
    sel.value = "alone";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`)

  // Slow connection check (CDP Network.emulateNetworkConditions)
  await cdp("Network.emulateNetworkConditions", { offline: false, latency: 350, downloadThroughput: 60_000, uploadThroughput: 60_000 })
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-card-looking")`, "looking state on slow connection")
  await waitFor(`document.querySelector(".add-card-found")`, "recovered found state on slow connection")

  // Offline during Add: keeps everything, shows plain sentence, button free again
  await cdp("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
  await evalPage(`document.querySelector(".add-submit").click()`)
  await waitFor(`document.querySelector(".add-error") && !document.querySelector(".add-submit").disabled`, "offline Add error with button free again")
  const offlineKept = await evalPage<{ text: string; push: string; err: string }>(`({
    text: document.querySelector(".add-input")?.value || "",
    push: [...document.querySelectorAll(".add-more select")].at(-1)?.value || "",
    err: document.querySelector(".add-error")?.textContent || "",
  })`)
  need(offlineKept.text === "owner/lantern-web" && offlineKept.push === "alone" && offlineKept.err.length > 5,
    `Offline Add must keep text and choices: ${JSON.stringify(offlineKept)}`)

  // Restore network and Add for real!
  await cdp("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
  await evalPage(`document.querySelector(".add-submit").click()`)
  await waitFor(`/^#w\\/[^/]+\\/chat$/.test(location.hash) && document.querySelectorAll(".wish-btn").length === 3`, "navigated to #w/ID/chat with hello and 3 wishes")

  const addedHash = await evalPage<string>(`location.hash`)
  const addedId = addedHash.split("/")[1]!
  need(!await evalPage<string | null>(`localStorage.getItem("ichor.add.draft")`), "Draft must be cleared after successful Add")
  need(!await evalPage<boolean>(`Boolean(history.state && history.state.ichorAdd)`), "location.replace must replace the dialog history entry so back does not reopen it")

  // Capture hello screenshots (390 & 1440, dark & light) before tapping wishes
  if (SHOTS_DIR) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(390, 844, true, theme)
      await shoot(`hello-390-${theme}`)
      await setViewport(1440, 900, false, theme)
      await shoot(`hello-1440-${theme}`)
    }
    await setViewport(1440, 900, false, "dark")
  }

  // --- 5. First wishes: double-tapping the same spot on phone sends ONLY ONE wish, remaining wishes work after 1s pause, focus is not lost ---
  const firstWishText = await evalPage<string>(`document.querySelector(".wish-btn .wish-text")?.textContent?.trim() || ""`)
  need(firstWishText.length > 10, `Expected real wish text, got ${JSON.stringify(firstWishText)}`)
  await runStep("double tap on the same spot at 390 px", async () => {
    await setViewport(390, 844, true, "dark")
    await Bun.sleep(100)
    const tapPoint = await evalPage<{ x: number; y: number; topBefore: number }>(`(() => {
      const b = document.querySelector(".wish-btn");
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), topBefore: r.top };
    })()`)
    const tapAt = async (x: number, y: number) => {
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 10, radiusY: 10, force: 1, id: 1 }] })
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    }
    await tapAt(tapPoint.x, tapPoint.y)
    await waitFor(`document.querySelectorAll('.msg[data-from="me"]').length === 1`, "first wish sent on phone tap")
    // Wait ~220ms (same range as a phone double-tap after the sent message shifts the wish list up) and tap the exact same spot again!
    await Bun.sleep(220)
    const shiftInfo = await evalPage<{ movedPx: number; hitText: string }>(`(() => {
      const b0 = document.querySelector(".wish-btn");
      const el = document.elementFromPoint(${tapPoint.x}, ${tapPoint.y})?.closest(".wish-btn");
      return {
        movedPx: Math.round(${tapPoint.topBefore} - b0.getBoundingClientRect().top),
        hitText: el?.querySelector(".wish-text")?.textContent?.trim() || "",
      };
    })()`)
    need(shiftInfo.movedPx > 20, `Expected sent message to shift wishes up on phone, moved only ${shiftInfo.movedPx}px`)
    await tapAt(tapPoint.x, tapPoint.y)
    await Bun.sleep(250)
    const sentCountAfterDoubleTap = await evalPage<number>(`document.querySelectorAll('.msg[data-from="me"]').length`)
    need(sentCountAfterDoubleTap === 1, `Double tap at same phone spot must send 1 wish (shifted ${shiftInfo.movedPx}px, spot now over ${JSON.stringify(shiftInfo.hitText)}), got ${sentCountAfterDoubleTap} messages`)

    // After the 1s pause ends, the sent wish stays 'Sent' and remaining wishes can be tapped again.
    await waitFor(`(() => {
      const bs = [...document.querySelectorAll(".wish-btn")];
      return Boolean(bs[0]?.disabled && bs[0]?.textContent?.includes("Sent"))
        && bs.slice(1).every(b => !b.disabled && b.getAttribute("aria-disabled") !== "true");
    })()`, "remaining wishes unblocked after 1s pause while first stays Sent", 2_500)

    // Activate second wish via keyboard and verify focus is NOT lost to document.body while wishes are blocked during the 1s pause.
    await evalPage(`document.querySelectorAll(".wish-btn")[1].focus()`)
    await pressKey("Enter", "Enter", 13)
    await waitFor(`document.querySelectorAll('.msg[data-from="me"]').length === 2`, "second wish sent via keyboard after 1s pause")
    const duringPause = await evalPage<{ activeTag: string; activeInWishes: boolean; thirdBlocked: boolean; firstSent: boolean; secondSent: boolean }>(`(() => {
      const bs = [...document.querySelectorAll(".wish-btn")];
      const ae = document.activeElement;
      return {
        activeTag: ae ? ae.tagName : "",
        activeInWishes: Boolean(ae && ae.closest && ae.closest(".first-wishes")),
        thirdBlocked: Boolean(bs[2]?.disabled || bs[2]?.getAttribute("aria-disabled") === "true"),
        firstSent: Boolean(bs[0]?.disabled && bs[0]?.textContent?.includes("Sent")),
        secondSent: Boolean(bs[1]?.disabled && bs[1]?.textContent?.includes("Sent")),
      };
    })()`)
    need(duringPause.activeInWishes && duringPause.activeTag !== "BODY", `Keyboard focus must not be lost to top of page while wishes are blocked, got ${JSON.stringify(duringPause)}`)
    need(duringPause.thirdBlocked && duringPause.firstSent && duringPause.secondSent, `Expected sent wishes to stay Sent and third blocked during pause: ${JSON.stringify(duringPause)}`)

    // Pressing Enter on the focused blocked wish during the pause must not send a third message and must keep focus.
    await pressKey("Enter", "Enter", 13)
    await Bun.sleep(150)
    const afterBlockedEnter = await evalPage<{ count: number; activeInWishes: boolean }>(`({
      count: document.querySelectorAll('.msg[data-from="me"]').length,
      activeInWishes: Boolean(document.activeElement?.closest?.(".first-wishes")),
    })`)
    need(afterBlockedEnter.count === 2 && afterBlockedEnter.activeInWishes, `Blocked Enter during pause must not send or lose focus: ${JSON.stringify(afterBlockedEnter)}`)

    // After the second 1s pause ends, third wish is unblocked again and sent wishes remain Sent.
    await waitFor(`(() => {
      const bs = [...document.querySelectorAll(".wish-btn")];
      return Boolean(bs[0]?.disabled && bs[0]?.textContent?.includes("Sent"))
        && Boolean(bs[1]?.disabled && bs[1]?.textContent?.includes("Sent"))
        && !bs[2]?.disabled && bs[2]?.getAttribute("aria-disabled") !== "true";
    })()`, "third wish unblocked after second 1s pause", 2_500)
  }, async () => {
    await setViewport(1440, 900, false, "dark")
    await Bun.sleep(100)
  })

  // Reload and confirm sent wishes stay Sent + disabled (state comes from messages)
  const sentBeforeReload = await evalPage<number>(`document.querySelectorAll('.msg[data-from="me"]').length`)
  need(sentBeforeReload >= 1, `Expected at least 1 sent wish before reload, got ${sentBeforeReload}`)
  await cdp("Page.reload")
  await waitFor(`document.querySelectorAll(".wish-btn").length === 3 && document.querySelectorAll('.msg[data-from="me"]').length === ${sentBeforeReload}`, "reloaded chat with hello + sent messages")
  const wishAfterReload = await evalPage<{ disabled: boolean; sent: boolean }>(`(() => {
    const b = document.querySelector(".wish-btn");
    return { disabled: Boolean(b?.disabled), sent: b?.textContent?.includes("Sent") || false };
  })()`)
  need(wishAfterReload.disabled && wishAfterReload.sent, `Wish state after reload must come from messages: ${JSON.stringify(wishAfterReload)}`)

  // --- 6. #settings/add opens dialog and becomes #settings; Settings has NO address form ---
  await evalPage(`location.hash = "#settings/add"`)
  await waitFor(`location.hash === "#settings" && Boolean(document.querySelector(".gk-sheet[role=dialog]"))`, "#settings/add opens dialog and becomes #settings")
  await pressKey("Escape", "Escape", 27)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed after #settings/add")
  const settingsForm = await evalPage<boolean>(`Boolean(document.querySelector("#add-workspace, main form input[name=url]"))`)
  need(!settingsForm, "Settings page must no longer have an Add a workspace form")

  // --- 7. Opens from Menu rail and from Search (empty & owner/name via keyboard) ---
  await evalPage(`location.hash = ${JSON.stringify(addedHash)}`)
  await waitFor(`document.querySelector(".rail .add")`, "rail add button")
  await evalPage(`document.querySelector(".rail .add").click()`)
  await waitFor(`document.querySelector(".gk-sheet[role=dialog]") && location.hash === ${JSON.stringify(addedHash)}`, "opened from menu rail")
  await pressKey("Escape", "Escape", 27)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed after rail open")

  // Search empty -> "Add a workspace" via Enter
  await evalPage(`document.querySelector(".search-trigger").click()`)
  await waitFor(`document.querySelector(".search-input") && document.body.innerText.includes("Add a workspace")`, "search empty shows Add a workspace")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`!document.querySelector(".search-panel") && Boolean(document.querySelector(".gk-sheet[role=dialog]"))`, "search empty Enter opens dialog")
  await pressKey("Escape", "Escape", 27)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed after search empty open")

  // Search owner/name -> "Add owner/tiny-cli" via ArrowDown + Enter -> prefills and looks!
  await evalPage(`document.querySelector(".search-trigger").click()`)
  await waitFor(`document.querySelector(".search-input")`, "search open for owner/name")
  await setInput(".search-input", "owner/tiny-cli")
  await waitFor(`document.body.innerText.includes("Add owner/tiny-cli")`, "search shows Add owner/tiny-cli")
  await pressKey("ArrowDown", "ArrowDown", 40)
  await pressKey("Enter", "Enter", 13)
  await waitFor(`!document.querySelector(".search-panel") && Boolean(document.querySelector(".gk-sheet[role=dialog]")) && document.querySelector(".add-input")?.value === "owner/tiny-cli"`, "search owner/name opens dialog prefilled")
  await waitFor(`document.querySelector(".add-card-found")?.textContent?.includes("trunk")`, "prefilled tiny-cli auto-looked")

  // --- 8. Already added (active -> Open NAME; archived -> Bring it back) without key ---
  await setInput(".add-input", "owner/lantern-web")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-submit")?.textContent?.includes("Open lantern-web")`, "already added active shows Open NAME")
  await pressKey("Escape", "Escape", 27)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "closed before archiving")

  // Archive the only workspace -> Welcome all-archived has "Add a workspace" (not Open Settings), and dialog shows "Bring it back"
  await evalPage(`location.hash = "#w/${addedId}/setup"`)
  await waitFor(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Archive")`, "workspace setup Archive button")
  await evalPage(`[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Archive").click()`)
  await waitFor(`document.querySelector("button[data-armed]")`, "Archive button armed")
  await evalPage(`document.querySelector("button[data-armed]").click()`)
  await waitFor(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Bring it back")`, "workspace archived")
  await evalPage(`location.hash = ""`)
  await waitFor(`document.querySelector(".hello h2")?.textContent?.includes("Every workspace is archived")`, "all-archived Welcome")
  const archWelcome = await evalPage<{ hasAdd: boolean; hasOpenSettings: boolean }>(`({
    hasAdd: [...document.querySelectorAll(".hello button")].some(b => b.textContent?.trim() === "Add a workspace"),
    hasOpenSettings: Boolean([...document.querySelectorAll(".hello a, .hello button")].find(el => el.textContent?.includes("Open Settings"))),
  })`)
  need(archWelcome.hasAdd && !archWelcome.hasOpenSettings, `All-archived Welcome must show Add a workspace instead of Open Settings: ${JSON.stringify(archWelcome)}`)

  await evalPage(`[...document.querySelectorAll(".hello button")].find(b => b.textContent?.trim() === "Add a workspace").click()`)
  await waitFor(`document.querySelector(".gk-sheet[role=dialog]")`, "dialog from all-archived Welcome")
  await setInput(".add-input", "owner/lantern-web")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-submit")?.textContent?.trim() === "Bring it back"`, "archived repo shows Bring it back")
  await evalPage(`document.querySelector(".add-submit").click()`)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]") && document.querySelector(".who h1")?.textContent === "lantern-web"`, "Bring it back restored and opened workspace")

  // --- 9. WITH a GitHub key: repo list, 50-row cap, filter, keyboard-only, all 4 repo kinds + screenshots ---
  setToken(GOOD_TOKEN)
  await evalPage(`document.querySelector(".rail .add").click()`)
  await waitFor(`document.querySelectorAll(".add-repo").length === 50`, "50 capped repo rows loaded with key")
  const listInfo = await evalPage<{ first: string; more: string; hasAlready: boolean; hasPrivate: boolean }>(`({
    first: document.querySelector(".add-repo .add-repo-name")?.textContent || "",
    more: document.querySelector(".add-more-count")?.textContent || "",
    hasAlready: [...document.querySelectorAll(".add-repo")].some(r => r.textContent?.includes("lantern-web") && r.textContent?.includes("Already here")),
    hasPrivate: [...document.querySelectorAll(".add-repo")].some(r => r.textContent?.includes("secret-app") && r.textContent?.includes("Private")),
  })`)
  need(listInfo.first === "owner/secret-app" && listInfo.hasPrivate && listInfo.hasAlready && listInfo.more.includes("8 more match"),
    `Repo list check failed: ${JSON.stringify(listInfo)}`)

  // Dialog list screenshots
  if (SHOTS_DIR) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(390, 844, true, theme)
      await shoot(`dialog-list-390-${theme}`)
      await setViewport(1440, 900, false, theme)
      await shoot(`dialog-list-1440-${theme}`)
    }
    await setViewport(1440, 900, false, "dark")
  }

  // Filter + keyboard-only selection (ArrowDown + Enter)
  await setInput(".add-input", "secret-app")
  await waitFor(`document.querySelectorAll(".add-repo").length === 1`, "filtered to 1 repo")
  await pressKey("ArrowDown", "ArrowDown", 40)
  await waitFor(`document.querySelector(".add-repo[data-active]")`, "ArrowDown highlighted row")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-input")?.value === "owner/secret-app" && Boolean(document.querySelector(".add-card-found"))`, "Enter picked secret-app and found it")
  await waitFor(`document.querySelector(".add-logo-slot img")?.src?.startsWith("data:image/svg+xml")`, "private repo logo loaded with key")

  // Dialog found screenshots
  if (SHOTS_DIR) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(390, 844, true, theme)
      await shoot(`dialog-found-390-${theme}`)
      await setViewport(1440, 900, false, theme)
      await shoot(`dialog-found-1440-${theme}`)
    }
    await setViewport(1440, 900, false, "dark")
  }

  // Public, already added, wrong, and private without access WITH key
  await setInput(".add-input", "owner/tiny-cli")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-card-found")?.textContent?.includes("Public")`, "public repo with key")

  await setInput(".add-input", "owner/lantern-web")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-submit")?.textContent?.includes("Open lantern-web")`, "already added with key")

  await setInput(".add-input", "not a repo")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-card-fault")`, "wrong repo with key")

  await setInput(".add-input", "owner/secret-locked")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-fault-text")?.textContent?.includes("GitHub key")`, "private without access with key")
  const hiddenWithKeyText = await evalPage<string>(`document.querySelector(".add-fault-text")?.textContent || ""`)
  need(hiddenWithKeyText !== hiddenNoKeyText, "Private without access message must differ with vs without key")

  // Dialog fault screenshots
  if (SHOTS_DIR) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(390, 844, true, theme)
      await shoot(`dialog-fault-390-${theme}`)
      await setViewport(1440, 900, false, theme)
      await shoot(`dialog-fault-1440-${theme}`)
    }
    await setViewport(1440, 900, false, "dark")
  }

  // Grant access to secret-locked -> click Look again -> immediately reachable (404 not cached)
  gh.setLockedAccessible(true)
  await evalPage(`document.querySelector(".add-retry").click()`)
  await waitFor(`document.querySelector(".add-card-found")?.textContent?.includes("Ichor can reach it")`, "Look again finds private repo after granting access")
  gh.setLockedAccessible(false)

  // --- 10. Responsive checks at 360, 390, 390 with open keyboard, and 1440 px, dark and light ---
  // Put dialog in "found" state with list visible for thorough layout check
  await setInput(".add-input", "owner/tiny-cli")
  await pressKey("Enter", "Enter", 13)
  await waitFor(`document.querySelector(".add-card-found")`, "found state for responsive checks")

  const viewports: { w: number; h: number; mobile: boolean; kb?: boolean }[] = [
    { w: 360, h: 740, mobile: true },
    { w: 390, h: 844, mobile: true },
    { w: 390, h: 480, mobile: true, kb: true },
    { w: 1440, h: 900, mobile: false },
  ]
  for (const vp of viewports) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(vp.w, vp.h, vp.mobile, theme)
      await Bun.sleep(60)
      await waitFor(`(() => {
        const d = document.querySelector(".gk-sheet[role=dialog]");
        return Boolean(d) && d.getAnimations().every(a => a.playState !== "running");
      })()`, `sheet settled at ${vp.w}x${vp.h} ${theme}`)
      if (SHOTS_DIR && vp.kb && theme === "dark") await shoot("dialog-keyboard-390-dark")
      const dialogAudit = await evalPage<{ overflow: string[]; small: string[]; inputFont: number; inputVisible: boolean; addVisible: boolean }>(`(() => {
        const d = document.querySelector(".gk-sheet[role=dialog]");
        const overflow = [];
        for (const el of [document.documentElement, d, d.querySelector(".gk-sheet-body")]) {
          if (!el) continue;
          if (el.scrollWidth > el.clientWidth + 1) overflow.push(el.className + "(" + el.scrollWidth + ">" + el.clientWidth + ")");
        }
        const small = [];
        if (${vp.mobile}) {
          for (const el of d.querySelectorAll("button, summary, input:not([type=checkbox]), select, [role=option]")) {
            const p = el.closest("details:not([open])");
            if (p && !p.querySelector(":scope > summary")?.contains(el)) continue;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden") continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.height < 43.5) small.push((el.className || el.tagName) + "[" + Math.round(r.width) + "x" + Math.round(r.height) + "]");
          }
        }
        const inp = d.querySelector(".add-input");
        const inputFont = parseFloat(getComputedStyle(inp).fontSize);
        const ir = inp.getBoundingClientRect();
        const inputVisible = ir.top >= 0 && ir.bottom <= window.innerHeight + 1;
        const sub = d.querySelector(".add-submit").getBoundingClientRect();
        const addVisible = sub.top >= 0 && sub.bottom <= window.innerHeight + 1 && sub.height >= 43.5;
        return { overflow, small, inputFont, inputVisible, addVisible };
      })()`)
      need(dialogAudit.overflow.length === 0, `Dialog overflow at ${vp.w}x${vp.h} ${theme}: ${dialogAudit.overflow.join(", ")}`)
      need(dialogAudit.small.length === 0, `Dialog targets < 44px at ${vp.w}x${vp.h} ${theme}: ${dialogAudit.small.join(", ")}`)
      need(dialogAudit.inputFont >= 16, `Repository input fontSize must be >= 16px at ${vp.w}x${vp.h} ${theme}, got ${dialogAudit.inputFont}`)
      need(dialogAudit.inputVisible, `Repository input must stay visible at ${vp.w}x${vp.h} ${theme}`)
      need(dialogAudit.addVisible, `Add button must remain visible at bottom of sheet at ${vp.w}x${vp.h} ${theme}`)
    }
  }

  // Close dialog and check hello + 3 wishes at 360, 390, 1440 px dark & light
  await pressKey("Escape", "Escape", 27)
  await waitFor(`!document.querySelector(".gk-sheet[role=dialog]")`, "dialog closed for chat responsive checks")

  for (const vp of viewports) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(vp.w, vp.h, vp.mobile, theme)
      await Bun.sleep(60)
      const chatAudit = await evalPage<{ overflow: string[]; wishSmall: string[]; wishNotFull: boolean }>(`(() => {
        const overflow = [];
        for (const el of [document.documentElement, document.querySelector(".app"), document.querySelector("main"), document.querySelector(".chat")]) {
          if (!el || getComputedStyle(el).display === "none") continue;
          if (el.scrollWidth > el.clientWidth + 1) overflow.push((el.className || el.tagName) + "(" + el.scrollWidth + ">" + el.clientWidth + ")");
        }
        const wishSmall = [];
        let wishNotFull = false;
        const wrap = document.querySelector(".first-wishes");
        const wrapW = wrap ? wrap.getBoundingClientRect().width : 0;
        for (const b of document.querySelectorAll(".wish-btn")) {
          const r = b.getBoundingClientRect();
          if (r.height < 43.5) wishSmall.push(Math.round(r.height) + "px");
          if (${vp.mobile} && wrapW > 0 && r.width < wrapW - 2) wishNotFull = true;
        }
        return { overflow, wishSmall, wishNotFull };
      })()`)
      need(chatAudit.overflow.length === 0, `Hello chat overflow at ${vp.w}px ${theme}: ${chatAudit.overflow.join(", ")}`)
      need(chatAudit.wishSmall.length === 0, `Wish buttons < 44px at ${vp.w}px ${theme}: ${chatAudit.wishSmall.join(", ")}`)
      need(!chatAudit.wishNotFull, `Wish buttons must be full width on phone at ${vp.w}px ${theme}`)
    }
  }

  // --- 11. Security: GitHub key is NEVER in DOM, localStorage, or /add/* answers ---
  await Bun.sleep(100)
  const pageSurface = await evalPage<string>(`document.documentElement.outerHTML + "\\n" + JSON.stringify(localStorage)`)
  const combined = `${pageSurface}\n${addResponses.join("\n")}`
  for (const s of [GOOD_TOKEN, URL_SECRET_1]) {
    need(!combined.includes(s), `Secret leaked into page DOM, localStorage, or /add/* response!`)
  }

  ws.close()
  if (failures.length) {
    throw new Error(`${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`)
  }
  console.log("All add-page browser checks passed (empty/menu/search/#settings/add open, 4 repo kinds with & without key, 50-row cap + filter + keyboard, Escape/Back/backdrop close keeping draft & hash, Ctrl+K guard, slow/offline Add, hello + 3 wishes 1-tap dedup across reload, zero key leaks, 360/390/1440px dark & light).")
} finally {
  await cleanup()
}
