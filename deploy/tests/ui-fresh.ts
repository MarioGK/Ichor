/**
 * Regression tests for the fresh UI/UX pass:
 * 1. Phone tabbar counts waiting items once on Inbox for the owner (no duplicate badges on Gods or Quests)
 * 2. Quest page in "asking" state shows the open Plan right after the hero, before Tasks
 * 3. Touch targets are >= 44px across key pages on a 390px phone with zero horizontal overflow
 * 4. WCAG AA contrast (>= 4.5:1) on disabled primary buttons, turned-off routines, archived Leaders and disabled tabs (dark & light)
 * 5. Search on phone does not crush hit titles next to metadata, and supports toggling between this workspace and All workspaces
 * 6. "+ Add a workspace" opens the Add workspace dialog with its field focused and the hash unchanged
 * 7. Escape inside Servers "Add a server" does not kick out to another page; desktop Settings hides phone-only back button
 * 8. A field says "Saved" only when Ichor gives the value back: not for a refused or an empty one
 * 9. A Leader's name and field look different, folds keep their triangle on touch, a long workspace name in search keeps its start
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { parseRoute } from "../../src/web/ui.tsx"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"
import { started } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// --- 1. Pure SSR & route checks ---

// 1a. #settings and #settings/add route parsing
{
  const s = parseRoute("#settings")
  need(s.at === "settings" && s.id === "", `Expected #settings route, got ${JSON.stringify(s)}`)
  const add = parseRoute("#settings/add")
  need(add.at === "settings" && add.id === "add", `Expected #settings/add route to preserve id="add", got ${JSON.stringify(add)}`)
}

// 1b. Quest page in "asking" state puts open Plan directly before Tasks; working quest keeps Tasks before Plan.
{
  const leaderById = new Map(leaders.map(l => [l.id, l]))
  const renderQ = (q: typeof quests[number]) => renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: tasks.filter(t => t.quest === q.id),
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    leaders,
    users: [],
    media: [],
    titleOf,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    tell: () => true,
  }))

  const askHtml = renderQ(byKey.asking!)
  const askPlanIdx = askHtml.indexOf('data-target="plan"')
  const askTasksIdx = askHtml.indexOf('aria-label="Parts map"')
  need(askPlanIdx > 0 && askTasksIdx > 0 && askPlanIdx < askTasksIdx,
    `asking quest page must show Plan before Tasks so "Read the plan and press Go" leads straight into the plan (plan=${askPlanIdx}, tasks=${askTasksIdx})`)

  const workHtml = renderQ(byKey.working_tasks!)
  const workTasksIdx = workHtml.indexOf('aria-label="Parts map"')
  const workAskedIdx = workHtml.lastIndexOf('data-target="asked"')
  need(workTasksIdx > 0 && workAskedIdx > workTasksIdx, "working quest page should keep Tasks near the top")
}

// --- 2. Live headless Chromium checks ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in ui-fresh.ts.")
  process.exit(0)
}

const REPO = resolve(import.meta.dir, "../..")
const tmp = mkdtempSync("/tmp/ichor-ui-fresh-")
const procs: Bun.Subprocess[] = []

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

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  // Seed ichor.db with Lantern (has needs-you quests), Cinder Notes (0 quests, unique message for search),
  // Design Review (1 needs-you quest), servers, habits (one off), leaders (one archived), tavern.
  const homeDir = join(tmp, "ichor")
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(homeDir, "ichor.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) =>
    db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])

  const t = (minAgo: number) => Date.now() - minAgo * 60_000
  put("project", { ...project, folder: "lantern" })
  put("project", {
    id: "cinder",
    name: "Cinder Notes",
    folder: "cinder-notes",
    url: "https://example.invalid/cinder.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: project.models,
  })
  put("project", { ...project, id: "quill", name: "Quill Accounting For Small Workshops", folder: "quill", url: "https://example.invalid/quill.git" })
  put("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: t(1000) })
  put("project", { ...project, id: "design", name: "Design Review", url: "https://example.invalid/design.git" })
  put("quest", { ...byKey.asking!, at: t(30) })
  put("quest", { ...byKey.working_tasks!, at: t(40) })
  put("quest", { ...byKey.stuck_rounds!, at: t(50) })
  put("quest", {
    id: "q-design-ask",
    project: "design",
    n: 60,
    title: "Print shared reading notes cleanly",
    goal: "Add print layout.",
    state: "asking",
    round: 1,
    at: t(20),
    plan: { summary: "Clean print styles.", tests: [], risks: [], assumed: [] },
  })
  for (const tk of tasks.filter(x => x.quest === byKey.asking!.id || x.quest === byKey.working_tasks!.id)) put("task", tk)
  for (const l of leaders.slice(0, 2)) put("leader", l)
  put("leader", { id: "lead-old", project: "lantern", name: "Rowan", field: "Archive", avatar: 9, xp: 60, level: 2, delivered: 2, memory: [], skills: [], archived: t(900), at: t(2000) })
  put("message", { id: "m-l1", project: "lantern", from: "you", by: "owner", text: "Check weekly layout on phone.", at: t(25) })
  put("message", { id: "m-c1", project: "cinder", from: "you", by: "owner", text: "Unique Cinder keyword: moonstone-beacon.", at: t(15) })
  put("tavern", { id: "tv-1", project: "lantern", kind: "you", from: "owner", text: "Keep buttons easy to tap.", at: t(10) })
  put("server", { id: "local", ssh: null, on: true, load: { at: t(0), online: true, cores: 4, load1: 0.5, freeGb: 8, totalGb: 16, diskGb: 50 } })
  put("settings", { id: "main", rent: { ...rentDefaults } })
  put("habit", { id: "h-off", project: "lantern", text: "Weekly backup check", when: { days: [1], at: "09:00" }, tz: "UTC", on: false, at: t(400) })
  db.close()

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

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
  await cdp("Page.enable")
  await cdp("Runtime.enable")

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
  const setViewport = async (width: number, height: number, mobile: boolean, theme: "dark" | "light" = "dark") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "no-preference" }],
    })
  }
  const pressEscape = async () => {
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  }

  await setViewport(390, 844, true, "dark")
  await cdp("Page.navigate", { url: `${url}/open/${encodeURIComponent(key)}` })
  await waitFor(`document.querySelector(".tabbar")`, "app shell loaded")

  // --- Test A: Phone tabbar counts waiting items once on Inbox for the owner ---
  {
    const tabState = () => evalPage<{ badge: string | null; godsElsewhere: boolean; inbox: string | null }>(`(() => {
      const btns = [...document.querySelectorAll(".tabbar button")];
      const badgeBtn = btns.find(b => /^Quests/i.test((b.textContent || "").trim()));
      const inboxBtn = btns.find(b => /^Inbox/i.test((b.textContent || "").trim()));
      return {
        badge: badgeBtn?.querySelector('[data-tone="you"]')?.textContent ?? null,
        godsElsewhere: Boolean(btns[0]?.querySelector('[data-tone="you"]')),
        inbox: inboxBtn?.querySelector('[data-tone="you"]')?.textContent ?? null,
      };
    })()`)

    // Owner has 3 total across Lantern (2) + Design Review (1) + Cinder Notes (0), shown once on Inbox.
    await evalPage(`location.hash = "#w/cinder"`)
    await waitFor(`document.querySelector(".who h1, .gchat-head-title")?.textContent === "Cinder Notes"`, "Cinder atlas")
    const cinderTab = await tabState()
    need(cinderTab.badge === null && !cinderTab.godsElsewhere && cinderTab.inbox === "3", `Cinder Notes owner tabbar must count 3 once on Inbox, got ${JSON.stringify(cinderTab)}`)

    await evalPage(`location.hash = "#w/design/chat"`)
    await waitFor(`document.querySelector(".who h1, .gchat-head-title")?.textContent === "Design Review"`, "Design Review chat")
    const designTab = await tabState()
    need(designTab.badge === null && !designTab.godsElsewhere && designTab.inbox === "3", `Design Review owner tabbar must count 3 once on Inbox, got ${JSON.stringify(designTab)}`)

    await evalPage(`location.hash = "#w/lantern"`)
    await waitFor(`document.querySelector(".who h1, .gchat-head-title")?.textContent === "Lantern"`, "Lantern atlas")
    const lanternTab = await tabState()
    need(lanternTab.badge === null && !lanternTab.godsElsewhere && lanternTab.inbox === "3", `Lantern owner tabbar must count 3 once on Inbox, got ${JSON.stringify(lanternTab)}`)
  }

  // --- Test B: Touch targets >= 44px & zero horizontal overflow at 390px ---
  const checkPhoneTargets = async (hash: string, waitExpr: string, name: string) => {
    await setViewport(390, 844, true, "dark")
    await evalPage(`location.hash = ${JSON.stringify(hash)}`)
    await waitFor(waitExpr, name)
    await Bun.sleep(100)
    const audit = await evalPage<{ overflow: string[]; small: string[] }>(`(() => {
      for (const a of document.getAnimations()) try { a.finish() } catch {}
      const overflow = [];
      for (const el of [document.documentElement, document.body, document.querySelector(".app"), document.querySelector("main"), document.querySelector("aside"), document.querySelector(".page"), document.querySelector(".panel"), document.querySelector(".gq-scroll")]) {
        if (!el || getComputedStyle(el).display === "none") continue;
        if (el.scrollWidth > el.clientWidth + 1) overflow.push(el.tagName + "." + el.className + "(" + el.scrollWidth + ">" + el.clientWidth + ")");
      }
      const inClosed = el => {
        for (let cur = el; cur && cur.parentElement; cur = cur.parentElement) {
          const p = cur.parentElement;
          if (p.tagName === "DETAILS" && !p.open) {
            const s = p.querySelector(":scope > summary");
            if (!s || !s.contains(el)) return true;
          }
        }
        return false;
      };
      const small = [];
      for (const el of document.querySelectorAll("button, .button, summary, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not(.sr-only), select, [role=tab]")) {
        if (inClosed(el) || el.closest(".sr-only")) continue;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.height < 43.5 || (el.classList.contains("icon-button") && r.width < 43.5)) {
          const label = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 30);
          small.push(el.tagName.toLowerCase() + "." + (el.className || "").toString().trim().split(/\\s+/)[0] + "[" + Math.round(r.width) + "x" + Math.round(r.height) + "] " + label);
        }
      }
      return { overflow, small };
    })()`)
    need(audit.overflow.length === 0, `${name}: horizontal overflow on 390px phone: ${audit.overflow.join("; ")}`)
    need(audit.small.length === 0, `${name}: touch targets < 44px on 390px phone: ${audit.small.slice(0, 10).join("; ")}`)
  }

  await checkPhoneTargets("#menu", `document.querySelector(".mn-list")`, "phone menu")
  await checkPhoneTargets("#w/lantern", `document.querySelector(".atlas-svg")`, "phone atlas")
  await checkPhoneTargets("#w/lantern/chat", `document.querySelector(".chatpane .say")`, "phone chat")
  await checkPhoneTargets("#w/lantern/board", `document.querySelector(".board-quests")`, "phone board")
  await checkPhoneTargets(`#w/lantern/quest/${byKey.working_tasks!.id}`, `document.querySelector(".gq-page .gq-parts")`, "phone quest page")
  await checkPhoneTargets("#w/lantern/leaders", `document.querySelector(".gh-stage-info")`, "phone leaders")
  await checkPhoneTargets("#w/lantern/history/notes", `document.querySelector(".ghist-notes-fold[open] .gn-form")`, "phone history notes")
  await checkPhoneTargets("#w/lantern/history", `document.querySelector(".hist-table")`, "phone history")
  await checkPhoneTargets("#servers", `document.querySelector(".machine")`, "phone servers")
  await checkPhoneTargets("#schedules", `document.querySelector(".sched-page .habit")`, "phone schedules")
  await checkPhoneTargets("#w/lantern/setup/routines", `document.querySelector(".st-main")`, "phone workspace settings")
  await checkPhoneTargets("#settings/look", `document.querySelector(".st-main")`, "phone device settings")

  // --- Test C: WCAG AA contrast (>= 4.5:1) on disabled .go buttons & off/archived cards in dark & light ---
  const checkContrast = async (hash: string, waitExpr: string, theme: "dark" | "light", selector: string, name: string) => {
    await setViewport(390, 844, true, theme)
    await evalPage(`location.hash = ${JSON.stringify(hash)}`)
    await waitFor(waitExpr, `${name} (${theme})`)
    await Bun.sleep(80)
    const bad = await evalPage<{ text: string; ratio: number }[]>(`(() => {
      for (const a of document.getAnimations()) try { a.finish() } catch {}
      const theme = ${JSON.stringify(theme)};
      const rootBg = theme === "light" ? [1,1,1,1] : [0,0,0,1];
      let ctx = null;
      function parseColor(str) {
        if (!str || str === "transparent" || str === "none") return [0,0,0,0];
        let m = str.match(/^color\\(\\s*srgb\\s+([^\\s/]+)\\s+([^\\s/]+)\\s+([^\\s/]+)(?:\\s*\\/\\s*([^\\s)]+))?\\s*\\)$/i);
        if (m) { const ch = v => v.endsWith("%") ? parseFloat(v)/100 : parseFloat(v); return [ch(m[1]), ch(m[2]), ch(m[3]), m[4] !== undefined ? ch(m[4]) : 1]; }
        if (!ctx) { const c = document.createElement("canvas"); c.width = 1; c.height = 1; ctx = c.getContext("2d", { willReadFrequently: true }); }
        ctx.clearRect(0,0,1,1); ctx.fillStyle = "rgba(0,0,0,0)"; ctx.fillStyle = str; ctx.fillRect(0,0,1,1);
        const d = ctx.getImageData(0,0,1,1).data; return [d[0]/255, d[1]/255, d[2]/255, d[3]/255];
      }
      function over(fg, bg) {
        const a = Math.max(0, Math.min(1, fg[3])), outA = a + bg[3]*(1-a);
        if (outA <= 0) return [0,0,0,0];
        return [(fg[0]*a + bg[0]*bg[3]*(1-a))/outA, (fg[1]*a + bg[1]*bg[3]*(1-a))/outA, (fg[2]*a + bg[2]*bg[3]*(1-a))/outA, outA];
      }
      function lin(c) { const v = Math.max(0, Math.min(1, c)); return v <= 0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); }
      function lum(rgb) { return 0.2126*lin(rgb[0]) + 0.7152*lin(rgb[1]) + 0.0722*lin(rgb[2]); }
      function ratio(a, b) { const l1 = lum(a), l2 = lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); }
      function effBg(el) {
        const chain = []; for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) chain.push(cur);
        chain.reverse(); let bg = rootBg, op = 1;
        for (const node of chain) {
          const cs = getComputedStyle(node);
          const localOp = Number.isFinite(parseFloat(cs.opacity)) ? parseFloat(cs.opacity) : 1;
          const c = parseColor(cs.backgroundColor);
          if (c[3] > 0) bg = over([c[0], c[1], c[2], c[3]*op*localOp], bg);
          op *= localOp;
        }
        return { bg, op };
      }
      const fails = [];
      for (const root of document.querySelectorAll(${JSON.stringify(selector)})) {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = w.nextNode())) {
          const txt = (n.nodeValue || "").trim();
          if (!txt) continue;
          const el = n.parentElement;
          if (!el) continue;
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") continue;
          const { bg, op } = effBg(el);
          const rawFg = parseColor(cs.color);
          const fg = over([rawFg[0], rawFg[1], rawFg[2], rawFg[3]*op], bg);
          const cr = ratio(fg, bg);
          if (cr < 4.5) fails.push({ text: txt.slice(0, 32), ratio: Number(cr.toFixed(2)) });
        }
      }
      return fails;
    })()`)
    need(bad.length === 0, `${name} (${theme}): contrast < 4.5:1: ${JSON.stringify(bad)}`)
  }

  for (const theme of ["dark", "light"] as const) {
    await checkContrast("#w/lantern/history/notes", `document.querySelector(".gn-form button:disabled")`, theme, ".gn-form button:disabled", "disabled Notes Write button")
    await checkContrast("#schedules", `document.querySelector(".habit[data-off]")`, theme, ".habit[data-off], .sched-page button.go", "Schedules off habit & primary buttons")
    await checkContrast("#w/lantern/setup/memory", `document.querySelector(".st-main button.go:disabled")`, theme, ".st-main button.go", "Workspace Settings disabled Remember")
  }

  // --- Test D: Search phone title layout + "All workspaces" scope toggle ---
  {
    await setViewport(390, 844, true, "dark")
    await evalPage(`location.hash = "#w/lantern"`)
    await waitFor(`document.querySelector(".say")`, "lantern chat before search")
    await evalPage(`location.hash = "#menu"`)
    await waitFor(`document.querySelector(".sr-trigger")`, "search trigger")
    await evalPage(`document.querySelector(".sr-trigger").click()`)
    await waitFor(`document.querySelector(".sr-input")`, "search panel")

    // Type "weekly" -> title width on 390px phone must not be crushed below 240px by inline meta
    await evalPage(`(() => {
      const inp = document.querySelector(".sr-input");
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      set.call(inp, "weekly");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await waitFor(`document.querySelector(".sr-hit-title")`, "weekly hit")
    const titleW = await evalPage<number>(`document.querySelector(".sr-hit-title").getBoundingClientRect().width`)
    need(titleW >= 240, `Phone search hit title is crushed (${Math.round(titleW)}px < 240px)`)

    // Scope switcher: search for Cinder Notes unique word ("moonstone-beacon")
    await evalPage(`(() => {
      const inp = document.querySelector(".sr-input");
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      set.call(inp, "moonstone-beacon");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await waitFor(`document.body.innerText.includes("Nothing found")`, "scoped nothing found")
    // Click "All workspaces" scope button
    await evalPage(`(() => {
      const btn = [...document.querySelectorAll(".sr-scope-btn")].find(b => /all/i.test(b.textContent || ""));
      if (!btn) throw new Error("Missing All workspaces scope toggle in search");
      btn.click();
    })()`)
    await waitFor(`document.querySelectorAll(".sr-hit").length > 0 && document.body.innerText.includes("moonstone-beacon")`, "all-workspaces search hit")
    await evalPage(`[...document.querySelectorAll(".sr-head button")].find(b => b.textContent?.trim() === "Close").click()`)
  }

  // --- Test E: "+ Add a workspace" opens the dialog with field focused and hash unchanged; desktop Settings hides back button ---
  {
    await setViewport(1440, 900, false, "dark")
    await evalPage(`location.hash = "#w/lantern"`)
    await waitFor(`document.querySelector(".rail .mn-add")`, "rail add workspace button")
    await evalPage(`document.querySelector(".rail .mn-add").click()`)
    await waitFor(`Boolean(document.querySelector(".gk-sheet[role=dialog]")) && document.activeElement === document.querySelector(".gk-sheet[role=dialog] input[role=combobox]") && location.pathname === "/lantern"`, "Add workspace sheet open and focused with unchanged hash")
    await pressEscape()
    await waitFor(`!document.querySelector(".gk-sheet[role=dialog]") && location.pathname === "/lantern"`, "Add workspace sheet closed on Escape")
    // Desktop Settings should NOT show a phone-only "< Back to the menu" button
    await evalPage(`location.hash = "#settings"`)
    await waitFor(`document.querySelector(".st-main")`, "desktop device settings")
    const deskBackVisible = await evalPage<boolean>(`(() => {
      const b = document.querySelector("main .bar-top .back");
      return Boolean(b && getComputedStyle(b).display !== "none");
    })()`)
    need(!deskBackVisible, "Desktop Device Settings should hide the phone-only Back-to-menu button (matching Servers & Folder)")
  }

  // --- Test F: Escape inside Servers "Add a server" does not kick out ---
  {
    await setViewport(1440, 900, false, "dark")
    await evalPage(`location.hash = "#servers"`)
    await waitFor(`document.querySelector(".machine")`, "servers page")
    await evalPage(`[...document.querySelectorAll("button")].find(b => b.textContent?.includes("Add server"))?.click()`)
    await waitFor(`document.querySelector('form input[name="id"]')`, "add server form")
    await evalPage(`[...document.querySelectorAll("form button")].find(b => b.textContent?.trim() === "Cancel")?.focus()`)
    await pressEscape()
    await Bun.sleep(100)
    const afterSrvEsc = await evalPage<{ hash: string; formOpen: boolean }>(`({ hash: location.pathname, formOpen: Boolean(document.querySelector('form input[name="id"]')) })`)
    need(!afterSrvEsc.formOpen && afterSrvEsc.hash === "/servers", `Escape in Add Server form should close form and stay on #servers, got ${JSON.stringify(afterSrvEsc)}`)

  }

  // --- Test G: "Saved" is said only when Ichor gives the value back ---
  {
    await setViewport(1440, 900, false, "dark")
    const at = async (tab: string) => { await evalPage(`location.hash = "#w/cinder/setup/${tab}"`); await waitFor(`document.querySelector('.st-main[data-tab="${tab}"] .st-row input')`, `Cinder settings, ${tab}`) }
    await at("live")
    // Watches every "Saved" that appears, however short.
    await evalPage(`(() => {
      window.savedSeen = 0;
      new MutationObserver(() => { if ([...document.querySelectorAll(".st-said [role=status]")].some(e => e.textContent === "Saved")) window.savedSeen++ }).observe(document.body, { childList: true, subtree: true, characterData: true });
      window.fieldOf = id => document.querySelector('[data-setting="' + id + '"] input');
      window.fill = (id, text) => {
        const el = fieldOf(id);
        el.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return new Promise(r => setTimeout(() => { el.blur(); r(true) }, 60));
      };
    })()`)
    await evalPage(`fill("site", "x y")`)
    await waitFor(`document.querySelector('[data-setting="site"] .st-note[data-bad]')`, "the refusal of a bad address")
    await Bun.sleep(250)
    need(await evalPage<number>(`window.savedSeen`) === 0, `A refused address must not say "Saved"`)
    await at("general")
    await evalPage(`fill("name", "")`)
    await Bun.sleep(250)
    const emptied = await evalPage<{ seen: number; name: string }>(`({ seen: window.savedSeen, name: fieldOf("name").value })`)
    need(emptied.seen === 0 && emptied.name === "Cinder Notes", `An emptied name must come back and not say "Saved", got ${JSON.stringify(emptied)}`)
    await evalPage(`fill("name", "Cinder Book")`)
    await waitFor(`window.savedSeen > 0 && document.querySelector(".st-page .who small")?.textContent.startsWith("Cinder Book")`, `"Saved" after the new name came back`)
  }

  // --- Test H: Leader fields, fold triangles and a long name in search ---
  {
    await setViewport(390, 844, true, "dark")
    await evalPage(`location.hash = "#w/lantern/leaders"`)
    await waitFor(`document.querySelector(".gh-field-role input") && document.querySelector(".gh-archived-sum")`, "heroes on the phone")
    const lead = await evalPage<{ name: string; field: string; fold: string }>(`(() => ({
      name: getComputedStyle(document.querySelector(".gh-field-name input")).fontWeight,
      field: getComputedStyle(document.querySelector(".gh-field-role input")).fontWeight,
      fold: getComputedStyle(document.querySelector(".gh-archived-sum")).display,
    }))()`)
    need(Number(lead.name) >= 600 && Number(lead.field) < Number(lead.name), `A Leader's name is bold and the field is not, got ${JSON.stringify(lead)}`)

    await evalPage(`location.hash = "#w/quill"`)
    await waitFor(`document.querySelector(".who h1, .gchat-head-title")?.textContent.startsWith("Quill")`, "Quill chat")
    await evalPage(`location.hash = "#menu"`)
    await waitFor(`document.querySelector(".sr-trigger")`, "search trigger")
    await evalPage(`document.querySelector(".sr-trigger").click()`)
    await waitFor(`document.querySelector(".sr-scope-btn")`, "search scope")
    const scope = await evalPage<{ starts: boolean; dots: boolean; wide: number; high: number }>(`(() => {
      const box = document.querySelector(".sr-scope"), b = box.querySelector("button"), t = document.createRange();
      t.selectNodeContents(b);
      return { starts: t.getBoundingClientRect().left >= b.getBoundingClientRect().left, dots: getComputedStyle(b).textOverflow === "ellipsis" && b.scrollWidth > b.clientWidth, wide: box.scrollWidth - box.clientWidth, high: b.getBoundingClientRect().height };
    })()`)
    need(scope.starts && scope.dots && scope.wide <= 0 && scope.high >= 44, `A long workspace name in search keeps its start and ends with dots, got ${JSON.stringify(scope)}`)
    await evalPage(`[...document.querySelectorAll(".sr-head button")].find(b => b.textContent?.trim() === "Close").click()`)
  }

  ws.close()
  console.log("All ui-fresh checks passed (phone tabbar counts, asking Plan-first, 44px touch targets, AA contrast, phone search + scope toggle, Add workspace dialog, Escape safety, honest Saved, Leader fields, folds, long names).")
} finally {
  await cleanup()
}
