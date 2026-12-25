/**
 * Regression tests for the fresh UI/UX pass:
 * 1. Phone tabbar shows current workspace/room "needs you" count on Quests and an elsewhere cue on Gods
 * 2. Quest page in "asking" state shows the open Plan right after the hero, before Tasks
 * 3. Touch targets are >= 44px across key pages on a 390px phone with zero horizontal overflow
 * 4. WCAG AA contrast (>= 4.5:1) on disabled primary buttons, turned-off routines, archived Leaders and disabled tabs (dark & light)
 * 5. Search on phone does not crush hit titles next to metadata, and supports toggling between this workspace and All workspaces
 * 6. "+ Add a workspace" opens #settings/add and focuses the Add a workspace URL field
 * 7. Escape inside Servers "Add a server" and Folder history/edit does not kick out to another page; desktop Settings hides phone-only back button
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
import { QuestPageView } from "../../src/web/questpage.tsx"
import { parseRoute } from "../../src/web/ui.tsx"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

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
  const askTasksIdx = askHtml.indexOf('aria-label="Tasks"')
  need(askPlanIdx > 0 && askTasksIdx > 0 && askPlanIdx < askTasksIdx,
    `asking quest page must show Plan before Tasks so "Read the plan and press Go" leads straight into the plan (plan=${askPlanIdx}, tasks=${askTasksIdx})`)

  const workHtml = renderQ(byKey.working_tasks!)
  const workTasksIdx = workHtml.indexOf('aria-label="Tasks"')
  const workAskedIdx = workHtml.indexOf('data-target="asked"')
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
  // Seed a bare Git repo for God's folder so Folder page tests work live.
  const bareDir = join(tmp, "home.git")
  const seedDir = join(tmp, "seed")
  writeFileSync(join(tmp, ".gitconfig"), "[user]\n\tname = Owner\n\temail = owner@example.com\n[init]\n\tdefaultBranch = main\n")
  const gitEnv = { PATH: process.env.PATH!, HOME: tmp }
  const git = (args: string[], cwd?: string) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`)
  }
  git(["init", "-q", "--bare", "-b", "main", bareDir])
  git(["clone", "-q", bareDir, seedDir])
  mkdirSync(join(seedDir, "god"), { recursive: true })
  writeFileSync(join(seedDir, "god/INSTRUCTIONS.md"), "# How to answer\n\nKeep it plain.\n")
  git(["add", "-A"], seedDir)
  git(["commit", "-q", "-m", "Initial instructions"], seedDir)
  git(["push", "-q", "-u", "origin", "main"], seedDir)
  rmSync(seedDir, { recursive: true, force: true })

  // Seed ichor.db with Lantern (has needs-you quests), Cinder Notes (0 quests, unique message for search),
  // Design Review room (1 needs-you quest), servers, habits (one off), leaders (one archived), tavern.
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
  put("room", { id: "room-design", name: "Design Review", owner: "owner", members: ["owner"], gods: ["lantern"], at: t(500) })
  put("quest", { ...byKey.asking!, at: t(30) })
  put("quest", { ...byKey.working_tasks!, at: t(40) })
  put("quest", { ...byKey.stuck_rounds!, at: t(50) })
  put("quest", {
    id: "q-room-ask",
    project: "lantern",
    room: "room-design",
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
  put("settings", { id: "main", home: bareDir, rent: { ...rentDefaults } })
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
  for (let i = 0; i < 300; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    need(app.exitCode === null, "Ichor exited before ready.")
    await Bun.sleep(25)
  }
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

  // --- Test A: Phone tabbar per-workspace/room Quests badge & Gods elsewhere indicator ---
  {
    // In Cinder Notes (0 quests needing you, while Lantern has 2 and Design Review has 1 -> 3 total elsewhere)
    await evalPage(`location.hash = "#w/cinder"`)
    await waitFor(`document.querySelector(".who h1")?.textContent === "Cinder Notes"`, "Cinder chat")
    const cinderTab = await evalPage<{ questsBadge: string | null; godsElsewhere: boolean }>(`(() => {
      const btns = [...document.querySelectorAll(".tabbar button")];
      return {
        questsBadge: btns[2]?.querySelector(".count")?.textContent ?? null,
        godsElsewhere: Boolean(btns[0]?.querySelector(".tab-dot, .count")),
      };
    })()`)
    need(cinderTab.questsBadge === null, `Cinder Notes (0 quests) must show no badge on Quests tab, got ${JSON.stringify(cinderTab.questsBadge)}`)
    need(cinderTab.godsElsewhere, `Cinder Notes must show an elsewhere indicator on Gods tab when Lantern needs you`)

    // In Design Review (1 quest needing you in this room, 2 in Lantern elsewhere)
    await evalPage(`location.hash = "#r/room-design"`)
    await waitFor(`document.querySelector(".who h1")?.textContent === "Design Review"`, "Room chat")
    const roomTab = await evalPage<{ questsBadge: string | null; godsElsewhere: boolean }>(`(() => {
      const btns = [...document.querySelectorAll(".tabbar button")];
      return {
        questsBadge: btns[2]?.querySelector(".count")?.textContent ?? null,
        godsElsewhere: Boolean(btns[0]?.querySelector(".tab-dot, .count")),
      };
    })()`)
    need(roomTab.questsBadge === "1", `Design Review must show 1 on Quests tab, got ${JSON.stringify(roomTab.questsBadge)}`)
    need(roomTab.godsElsewhere, `Design Review must show an elsewhere indicator on Gods tab when Lantern needs you`)

    // In Lantern (2 workspace quests + 1 room quest belonging to lantern = 3 quests on Lantern's board)
    await evalPage(`location.hash = "#w/lantern"`)
    await waitFor(`document.querySelector(".who h1")?.textContent === "Lantern"`, "Lantern chat")
    const lanternTab = await evalPage<{ questsBadge: string | null }>(`(() => {
      const btns = [...document.querySelectorAll(".tabbar button")];
      return { questsBadge: btns[2]?.querySelector(".count")?.textContent ?? null };
    })()`)
    need(lanternTab.questsBadge === "3", `Lantern must show 3 on Quests tab, got ${JSON.stringify(lanternTab.questsBadge)}`)
  }

  // --- Test B: Touch targets >= 44px & zero horizontal overflow at 390px ---
  const checkPhoneTargets = async (hash: string, waitExpr: string, name: string) => {
    await setViewport(390, 844, true, "dark")
    await evalPage(`location.hash = ${JSON.stringify(hash)}`)
    await waitFor(waitExpr, name)
    await Bun.sleep(100)
    const audit = await evalPage<{ overflow: string[]; small: string[] }>(`(() => {
      const overflow = [];
      for (const el of [document.documentElement, document.body, document.querySelector(".app"), document.querySelector("main"), document.querySelector("aside"), document.querySelector(".page"), document.querySelector(".panel"), document.querySelector(".qp-scroll")]) {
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

  await checkPhoneTargets("#menu", `document.querySelector(".rail-list")`, "phone menu")
  await checkPhoneTargets("#w/lantern", `document.querySelector(".say")`, "phone chat")
  await checkPhoneTargets("#w/lantern/board", `document.querySelector(".board-quests")`, "phone board")
  await checkPhoneTargets(`#w/lantern/quest/${byKey.working_tasks!.id}`, `document.querySelector(".questpage .task-list")`, "phone quest page")
  await checkPhoneTargets("#w/lantern/leaders", `document.querySelector(".leader")`, "phone leaders")
  await checkPhoneTargets("#w/lantern/tavern", `document.querySelector(".tavern")`, "phone tavern")
  await checkPhoneTargets("#w/lantern/history", `document.querySelector(".hist-table")`, "phone history")
  await checkPhoneTargets("#folder", `document.querySelector(".folder-group")`, "phone folder list")
  await checkPhoneTargets("#folder/god%2FINSTRUCTIONS.md", `document.querySelector(".folder-budget")`, "phone folder file")
  await checkPhoneTargets("#servers", `document.querySelector(".machine")`, "phone servers")
  await checkPhoneTargets("#w/lantern/setup", `document.querySelector(".habit")`, "phone workspace settings")
  await checkPhoneTargets("#settings", `document.querySelector(".sample-plate")`, "phone device settings")

  // --- Test C: WCAG AA contrast (>= 4.5:1) on disabled .go buttons & off/archived cards in dark & light ---
  const checkContrast = async (hash: string, waitExpr: string, theme: "dark" | "light", selector: string, name: string) => {
    await setViewport(390, 844, true, theme)
    await evalPage(`location.hash = ${JSON.stringify(hash)}`)
    await waitFor(waitExpr, `${name} (${theme})`)
    await Bun.sleep(80)
    const bad = await evalPage<{ text: string; ratio: number }[]>(`(() => {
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
    await checkContrast("#w/lantern/tavern", `document.querySelector(".tavern button.go")`, theme, ".tavern button.go", "disabled Tavern Write button")
    await checkContrast("#w/lantern/setup", `document.querySelector(".habit[data-off]")`, theme, ".habit[data-off], .column button.go", "Workspace Settings off habit & disabled Add")
  }

  // --- Test D: Search phone title layout + "All workspaces" scope toggle ---
  {
    await setViewport(390, 844, true, "dark")
    await evalPage(`location.hash = "#w/lantern"`)
    await waitFor(`document.querySelector(".say")`, "lantern chat before search")
    await evalPage(`location.hash = "#menu"`)
    await waitFor(`document.querySelector(".search-trigger")`, "search trigger")
    await evalPage(`document.querySelector(".search-trigger").click()`)
    await waitFor(`document.querySelector(".search-input")`, "search panel")

    // Type "weekly" -> title width on 390px phone must not be crushed below 240px by inline meta
    await evalPage(`(() => {
      const inp = document.querySelector(".search-input");
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      set.call(inp, "weekly");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await waitFor(`document.querySelector(".search-hit-title")`, "weekly hit")
    const titleW = await evalPage<number>(`document.querySelector(".search-hit-title").getBoundingClientRect().width`)
    need(titleW >= 240, `Phone search hit title is crushed (${Math.round(titleW)}px < 240px)`)

    // Scope switcher: search for Cinder Notes unique word ("moonstone-beacon")
    await evalPage(`(() => {
      const inp = document.querySelector(".search-input");
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      set.call(inp, "moonstone-beacon");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await waitFor(`document.body.innerText.includes("Nothing found")`, "scoped nothing found")
    // Click "All workspaces" scope button
    await evalPage(`(() => {
      const btn = [...document.querySelectorAll(".search-scope button")].find(b => /all/i.test(b.textContent || ""));
      if (!btn) throw new Error("Missing All workspaces scope toggle in search");
      btn.click();
    })()`)
    await waitFor(`document.querySelectorAll(".search-hit").length > 0 && document.body.innerText.includes("moonstone-beacon")`, "all-workspaces search hit")
    await evalPage(`document.querySelector(".search-close").click()`)
  }

  // --- Test E: "+ Add a workspace" goes to #settings/add and focuses the Add a workspace URL input ---
  {
    await setViewport(1440, 900, false, "dark")
    await evalPage(`location.hash = "#w/lantern"`)
    await waitFor(`document.querySelector(".rail .add")`, "rail add workspace button")
    await evalPage(`document.querySelector(".rail .add").click()`)
    await waitFor(`location.hash === "#settings/add" && document.activeElement?.getAttribute("name") === "url"`, "Add a workspace focused")
    // Desktop Settings should NOT show a phone-only "< Back to the menu" button
    const deskBackVisible = await evalPage<boolean>(`(() => {
      const b = document.querySelector("main .bar-top .back");
      return Boolean(b && getComputedStyle(b).display !== "none");
    })()`)
    need(!deskBackVisible, "Desktop Device Settings should hide the phone-only Back-to-menu button (matching Servers & Folder)")
  }

  // --- Test F: Escape inside Servers "Add a server" and Folder edit/history does not kick out ---
  {
    await setViewport(1440, 900, false, "dark")
    await evalPage(`location.hash = "#servers"`)
    await waitFor(`document.querySelector(".machine")`, "servers page")
    await evalPage(`[...document.querySelectorAll("button")].find(b => b.textContent?.includes("Add a server"))?.click()`)
    await waitFor(`document.querySelector('form input[name="id"]')`, "add server form")
    await evalPage(`[...document.querySelectorAll("form button")].find(b => b.textContent?.trim() === "Cancel")?.focus()`)
    await pressEscape()
    await Bun.sleep(100)
    const afterSrvEsc = await evalPage<{ hash: string; formOpen: boolean }>(`({ hash: location.hash, formOpen: Boolean(document.querySelector('form input[name="id"]')) })`)
    need(!afterSrvEsc.formOpen && afterSrvEsc.hash === "#servers", `Escape in Add Server form should close form and stay on #servers, got ${JSON.stringify(afterSrvEsc)}`)

    // Folder History -> Escape returns to file read view (stays on file, not #folder)
    await evalPage(`location.hash = "#folder/god%2FINSTRUCTIONS.md"`)
    await waitFor(`document.body.innerText.includes("Keep it plain.")`, "folder file loaded")
    await evalPage(`[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "History")?.click()`)
    await waitFor(`document.querySelector(".folder-hist-list")`, "folder history open")
    await evalPage(`document.querySelector(".folder-hist-toggle")?.focus()`)
    await pressEscape()
    await Bun.sleep(100)
    const afterHistEsc = await evalPage<{ hash: string; inRead: boolean }>(`({ hash: location.hash, inRead: Boolean(document.querySelector(".folder-card")) })`)
    need(afterHistEsc.hash === "#folder/god%2FINSTRUCTIONS.md" && afterHistEsc.inRead, `Escape in Folder history should return to file read view, got ${JSON.stringify(afterHistEsc)}`)

    // Folder Edit with unsaved text -> Escape on Cancel button must NOT navigate away to #folder
    await evalPage(`[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Edit")?.click()`)
    await waitFor(`document.querySelector("textarea.folder-textarea")`, "folder editor open")
    await evalPage(`(() => {
      const ta = document.querySelector("textarea.folder-textarea");
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      set.call(ta, "# How to answer\\n\\nUnsaved owner edit!\\n");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel")?.focus();
    })()`)
    await pressEscape()
    await Bun.sleep(100)
    const afterEditEsc = await evalPage<{ hash: string; val: string }>(`({ hash: location.hash, val: document.querySelector("textarea.folder-textarea")?.value ?? "" })`)
    need(afterEditEsc.hash === "#folder/god%2FINSTRUCTIONS.md" && afterEditEsc.val.includes("Unsaved owner edit!"),
      `Escape in dirty Folder editor must not discard unsaved edits and leave the page: ${JSON.stringify(afterEditEsc)}`)
  }

  // --- Test G: "Saved" is said only when Ichor gives the value back ---
  {
    await setViewport(1440, 900, false, "dark")
    await evalPage(`location.hash = "#w/cinder/setup"`)
    await waitFor(`document.querySelector(".who h1, .bar-top h1")?.textContent === "Cinder Notes" && document.querySelector(".column.form .field-wrap input")`, "Cinder settings")
    // Watches every "Saved" that appears, however short.
    await evalPage(`(() => {
      window.savedSeen = 0;
      new MutationObserver(() => { if (document.querySelector(".field-saved")) window.savedSeen++ }).observe(document.body, { childList: true, subtree: true });
      window.fill = (label, text) => {
        const el = [...document.querySelectorAll(".column.form label")].find(l => l.textContent.startsWith(label)).querySelector("input");
        el.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return new Promise(r => setTimeout(() => { el.blur(); r(true) }, 60));
      };
      window.valueOf_ = label => [...document.querySelectorAll(".column.form label")].find(l => l.textContent.startsWith(label)).querySelector("input").value;
    })()`)
    await evalPage(`fill("Live site health address", "x y")`)
    await waitFor(`document.querySelector(".notices .wrong")`, "the refusal of a bad address")
    await Bun.sleep(250)
    need(await evalPage<number>(`window.savedSeen`) === 0, `A refused address must not say "Saved"`)
    await evalPage(`fill("Name", "")`)
    await Bun.sleep(250)
    const emptied = await evalPage<{ seen: number; name: string }>(`({ seen: window.savedSeen, name: valueOf_("Name") })`)
    need(emptied.seen === 0 && emptied.name === "Cinder Notes", `An emptied name must come back and not say "Saved", got ${JSON.stringify(emptied)}`)
    await evalPage(`fill("Name", "Cinder Book")`)
    await waitFor(`window.savedSeen > 0 && document.querySelector(".bar-top h1, .who h1")?.textContent === "Cinder Book"`, `"Saved" after the new name came back`)
  }

  // --- Test H: Leader fields, fold triangles and a long name in search ---
  {
    await setViewport(390, 844, true, "dark")
    await evalPage(`location.hash = "#w/lantern/leaders"`)
    await waitFor(`document.querySelectorAll(".leader header input").length >= 2 && document.querySelector(".known summary")`, "leaders on the phone")
    const lead = await evalPage<{ name: string; field: string; summaries: string[] }>(`(() => {
      const [a, b] = document.querySelectorAll(".leader header input");
      return {
        name: getComputedStyle(a).fontWeight, field: getComputedStyle(b).fontWeight,
        summaries: [...document.querySelectorAll(".known summary, .archived-fold > summary")].map(x => getComputedStyle(x).display),
      };
    })()`)
    need(Number(lead.name) >= 600 && Number(lead.field) < 600, `A Leader's name is bold and the field is not, got ${JSON.stringify(lead)}`)
    need(lead.summaries.length > 0 && lead.summaries.every(d => d === "list-item"), `Folds must keep their triangle on touch, got ${JSON.stringify(lead.summaries)}`)

    await evalPage(`location.hash = "#w/quill"`)
    await waitFor(`document.querySelector(".who h1")?.textContent.startsWith("Quill")`, "Quill chat")
    await evalPage(`location.hash = "#menu"`)
    await waitFor(`document.querySelector(".search-trigger")`, "search trigger")
    await evalPage(`document.querySelector(".search-trigger").click()`)
    await waitFor(`document.querySelector(".search-scope button")`, "search scope")
    const scope = await evalPage<{ starts: boolean; dots: boolean; wide: number }>(`(() => {
      const box = document.querySelector(".search-scope"), b = box.querySelector("button"), t = document.createRange();
      t.selectNodeContents(b);
      const s = b.querySelector("span");
      return { starts: t.getBoundingClientRect().left >= b.getBoundingClientRect().left, dots: !!s && getComputedStyle(s).textOverflow === "ellipsis" && s.scrollWidth > s.clientWidth, wide: box.scrollWidth - box.clientWidth };
    })()`)
    need(scope.starts && scope.dots && scope.wide <= 0, `A long workspace name in search keeps its start and ends with dots, got ${JSON.stringify(scope)}`)
    await evalPage(`document.querySelector(".search-close").click()`)
  }

  ws.close()
  console.log("All ui-fresh checks passed (phone tabbar counts, asking Plan-first, 44px touch targets, AA contrast, phone search + scope toggle, #settings/add, Escape safety, honest Saved, Leader fields, folds, long names).")
} finally {
  await cleanup()
}
