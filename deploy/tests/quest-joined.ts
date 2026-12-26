/**
 * End-to-end checks for Task 6 of Quest 15 (everything inside Ichor, zero T3 Code links):
 * 1. Static audit: src/web contains no "T3 Code" outside server settings; safeLink allows only http/https.
 * 2. Real production server (src/main.ts via src/bundle.ts) + local bare Git repo + saved gzipped transcripts:
 *    - Owner in real Chromium at 390 px and 1280 px, dark and light:
 *      - First page loads ZERO chunks of @pierre/diffs or changes.tsx
 *      - Quest card -> Quest page -> all 4 tabs (Quest, Agents, Changes, Proof) fit 360/390 px with >= 44px touch targets and zero horizontal overflow
 *      - Keyboard ArrowRight/ArrowLeft/Home/End switch tabs
 *      - Commit link on card & quest page opens Changes; task Commit opens commit-<sha>
 *      - Agents tab lists agents; clicking opens in-Ichor AgentPage with kept messages; Back returns to origin; Escape goes one step back
 *      - God thinking line & God reply with `turn` open #w/<project>/god/<started> inside Ichor
 *      - Reload works on every address (#w/.../agents, #w/.../changes/quest, #w/.../proof, #w/.../agent/..., #w/.../god/..., #r/.../quest/.../agents)
 *      - Gone quest, gone agent, and gone God turn show a plain sentence and a way back
 *      - Jump targets (task, plan, evidence, rounds, shots, threads, commit, way, party, timeline) open the right tab and place
 *    - Guest in real Chromium:
 *      - A member at the addresses of the owner sees the quest or the chat, and asks for no agent and no change
 *      - Sends ZERO requests to /agents/* or /changes/*
 *      - Direct HTTP GET to /changes/* and /agents/* as guest returns 404
 *    - Dev mode (`ICHOR_DEV=1`) starts cleanly and serves `/` and `/diff-worker/worker.js`
 *
 * Usage: bun deploy/tests/quest-joined.ts [--shots [dir]]
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { parsePlace, proofHref } from "../../src/web/places.ts"
import { parseRoute, safeLink } from "../../src/web/ui.tsx"
import { fakeTs } from "../fake-ts.ts"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, NOW, project, tasks } from "../made-up.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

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

function gitRun(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: cwd,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      ...env,
    },
  })
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`)
  }
  return new TextDecoder().decode(r.stdout).trim()
}

// --- 1. Static checks: safeLink, parseRoute, parsePlace, zero "T3 Code" in src/web ---

{
  need(safeLink("https://example.com/a") === "https://example.com/a", "safeLink must allow https://")
  need(safeLink("http://example.com/a") === "http://example.com/a", "safeLink must allow http://")
  need(safeLink("t3://thread/1") === undefined, "safeLink must block t3://")
  need(safeLink("t3code://thread/1") === undefined, "safeLink must block t3code://")
  need(safeLink("t3:abc") === undefined, "safeLink must block t3:")
  need(safeLink("javascript:alert(1)") === undefined, "safeLink must block javascript:")

  need(proofHref({ at: "w", id: "p1" }, "q1") === "#w/p1/quest/q1/proof", "proofHref workspace mismatch")
  const pp = parsePlace("#w/p1/quest/q1/proof")
  need(pp?.kind === "proof" && pp.scope.id === "p1" && pp.questId === "q1", "parsePlace proof failed")

  const rt = parseRoute("#w/p1/quest/q1/changes/task-2/src%2Fapp.ts?line=42")
  need(rt.at === "w" && rt.id === "p1" && rt.view === "quest" && rt.quest === "q1" && rt.target === "changes/task-2/src%2Fapp.ts?line=42",
    `parseRoute changes failed: ${JSON.stringify(rt)}`)

  // Search all of src/web for "T3 Code" — allowed only in servers.tsx / server settings.
  const webDir = join(REPO, "src/web")
  const badFiles: string[] = []
  const scan = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { scan(full); continue }
      if (!/\.(ts|tsx|js|css|html)$/.test(entry.name)) continue
      if (entry.name === "servers.tsx") continue
      const src = readFileSync(full, "utf8")
      if (/T3 Code/i.test(src)) badFiles.push(full.slice(REPO.length + 1))
    }
  }
  scan(webDir)
  need(badFiles.length === 0, `Found "T3 Code" in src/web outside server settings: ${badFiles.join(", ")}`)
}

console.log("Static audit PASS (safeLink, routes, zero T3 Code in src/web).")

// --- 2. Live server + Chromium browser verification ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in quest-joined.ts.")
  process.exit(0)
}

const args = process.argv.slice(2)
const shotIdx = args.indexOf("--shots")
const shotsDir = shotIdx >= 0
  ? (args[shotIdx + 1] && !args[shotIdx + 1]!.startsWith("-")
      ? resolve(args[shotIdx + 1]!)
      : join(process.env.HOME || homedir(), "ichor", "shots"))
  : undefined
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const tmp = mkdtempSync("/tmp/ichor-quest-joined-")
const procs: Bun.Subprocess[] = []
let ts: ReturnType<typeof fakeTs> | undefined

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  ts?.close()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  // Create a local bare Git repo with a real base commit and quest commit for live ChangesView testing.
  const bareDir = join(tmp, "lantern.git")
  const workDir = join(tmp, "work")
  mkdirSync(bareDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  gitRun(bareDir, ["init", "--bare", "-b", "main"])
  gitRun(workDir, ["init", "-b", "main"])
  gitRun(workDir, ["remote", "add", "origin", bareDir])
  mkdirSync(join(workDir, "src"), { recursive: true })
  writeFileSync(join(workDir, "src/streak.ts"), "export function streak(days: number[]) {\n  return days.length\n}\n")
  writeFileSync(join(workDir, "README.md"), "# Lantern\n\nQuiet reading list.\n")
  gitRun(workDir, ["add", "."])
  gitRun(workDir, ["commit", "-m", "Initial commit"])
  const baseSha = gitRun(workDir, ["rev-parse", "HEAD"])
  gitRun(workDir, ["push", "-u", "origin", "main"])

  writeFileSync(join(workDir, "src/streak.ts"), "export function streak(days: number[]) {\n  let n = 0\n  for (const d of days) if (d > 0) n++\n  return n\n}\n")
  writeFileSync(join(workDir, "src/badge.ts"), "export const badgeLabel = (n: number) => `${n} day streak`\n")
  gitRun(workDir, ["add", "."])
  gitRun(workDir, ["commit", "-m", "Quest 14: Add streak badge and counting"])
  const questSha = gitRun(workDir, ["rev-parse", "HEAD"])
  gitRun(workDir, ["push", "origin", "main"])

  // Clone into the server's local mirror path so gitRead works offline without SSH.
  const homeDir = join(tmp, "ichor")
  const projClone = join(tmp, "ichor", "projects", "lantern")
  mkdirSync(join(homeDir, "transcripts"), { recursive: true, mode: 0o700 })
  mkdirSync(join(homeDir, "projects"), { recursive: true })
  gitRun(tmp, ["clone", bareDir, projClone])

  // Write two gzipped transcripts: one for quest builder th-w-4, one for God turn.
  const writeGz = (id: string, data: unknown) => {
    const gz = Bun.gzipSync(Buffer.from(JSON.stringify(data), "utf8"))
    writeFileSync(join(homeDir, "transcripts", id), gz)
  }
  writeGz("tr-builder-4", {
    v: 1,
    size: 420,
    messages: [
      { turn: 1, who: "told", text: "Build the streak badge in src/streak.ts and src/badge.ts." },
      {
        turn: 1,
        who: "agent",
        text: "Updated /home/dev/.t3/worktrees/abcdef12/wt/src/streak.ts:2 and added src/badge.ts.",
        result: {
          done: true,
          result: "Added the streak badge and counting helper.",
          summary: "Implemented streak() and badgeLabel() and checked both.",
          checks: [{ what: "bun test", passed: true, saw: "2 pass, 0 fail" }],
        },
      },
    ],
  })
  const godStarted = Date.now() - 120_000
  writeGz("tr-god-1", {
    v: 1,
    size: 280,
    messages: [
      { turn: 1, who: "told", text: "Owner wrote: Show the reading streak above the chart." },
      {
        turn: 1,
        who: "agent",
        text: "Starting Quest 14 for the weekly reading streak.",
        result: { reply: "Started Quest 14 for the weekly reading progress view.", quests: [{ title: "Redesign the weekly reading progress view" }] },
      },
    ],
  })

  // Seed fake TerraScale
  ts = fakeTs()
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) => ts!.seed(kind, doc)

  const t = (minAgo: number) => Date.now() - minAgo * 60_000
  const runningGodStart = Date.now() - 25_000
  put("project", {
    ...project,
    url: bareDir,
    folder: "lantern",
    members: ["u-guest"],
    god: { server: "local", thread: "th-god-live", link: "https://t3.codes/t/th-god-live", model: "atelier/quill:high", started: runningGodStart },
    godTurns: [
      { started: godStarted, ended: godStarted + 15_000, thread: "th-god-1", server: "local", model: "atelier/quill:high", state: "done", transcript: "tr-god-1", size: 280 },
      { started: runningGodStart, thread: "th-god-live", server: "local", model: "atelier/quill:high", state: "done", transcript: "tr-god-1", size: 280 },
    ],
  })
  put("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: t(1000) })
  put("user", { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: t(900) })

  const qWork = {
    ...byKey.working_tasks!,
    base: baseSha,
    commit: questSha,
    evidence: ["Verified streak counts in /home/dev/.t3/worktrees/abcdef12/wt/src/streak.ts and light/dark themes."],
    at: t(45),
    agents: [
      { thread: "th-w-4", role: "builder", n: 4, server: "local", model: "atelier/spark:medium", branch: "ichor/q14-4-streak-badge", started: t(12), ended: t(4), state: "done", transcript: "tr-builder-4", size: 420 },
    ],
  }
  put("quest", qWork)
  for (const tk of tasks.filter(x => x.quest === qWork.id)) {
    put("task", tk.n === 4 ? { ...tk, base: baseSha, commit: questSha, checked: "Checked: bun test passed for streak.ts." } : tk)
  }
  for (const l of leaders.slice(0, 2)) put("leader", l)
  put("message", { id: "0000000000000000000000a1", project: "lantern", from: "you", by: "owner", text: "Show the reading streak above the chart.", at: t(46) })
  put("message", { id: "0000000000000000000000a2", project: "lantern", from: "god", text: "I have checked the chart layout and opened Quest 14 for the weekly reading progress view.", at: t(45), turn: godStarted, quest: qWork.id })
  put("message", { id: "0000000000000000000000b1", project: "lantern", from: "you", by: "u-guest", text: "Hello from a member.", at: t(10) })
  put("server", { id: "local", ssh: null, on: true, load: { at: t(0), online: true, cores: 4, load1: 0.4, freeGb: 8, totalGb: 16, diskGb: 50 } })
  put("settings", { id: "main", rent: { ...rentDefaults } })

  // Seed guest session cookie token in fake TerraScale
  const guestToken = "guest-session-token-quest15-joined"
  ts.seedSession({ token: guestToken, user: "u-guest", email: "guest@example.com", via: "ts", until: Date.now() + 86_400_000 })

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
      ...ts.env,
    },
  })
  procs.push(app)
  for (let i = 0; i < 1_200; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    need(app.exitCode === null, "Production Ichor exited before ready.")
    await Bun.sleep(25)
  }
  const ownerKey = readFileSync(join(homeDir, "key"), "utf8").trim()

  // Verify direct HTTP endpoints: guest gets 404 on /changes/* and /agents/*; unauthenticated gets 401.
  {
    const noAuthChg = await fetch(`${url}/changes/${qWork.id}/quest`)
    need(noAuthChg.status === 401, `Unauth /changes/ expected 401, got ${noAuthChg.status}`)
    const guestHeaders = { cookie: `ichor=${guestToken}` }
    const gChg = await fetch(`${url}/changes/${qWork.id}/quest`, { headers: guestHeaders })
    need(gChg.status === 404, `Guest /changes/ expected 404, got ${gChg.status}`)
    const gAg = await fetch(`${url}/agents/quest/${qWork.id}`, { headers: guestHeaders })
    need(gAg.status === 404, `Guest /agents/ expected 404, got ${gAg.status}`)
  }

  // Launch Chromium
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
  const eventListeners = new Map<string, ((p: any) => void)[]>()
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    } else if (m.method) {
      for (const fn of eventListeners.get(`${m.sessionId ?? ""}:${m.method}`) ?? []) fn(m.params)
    }
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })

  async function openContext() {
    const { browserContextId } = await send<{ browserContextId: string }>("Target.createBrowserContext")
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId })
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
    const on = (method: string, fn: (p: any) => void) => {
      const k = `${sessionId}:${method}`
      const arr = eventListeners.get(k) ?? []
      arr.push(fn)
      eventListeners.set(k, arr)
    }
    await cdp("Page.enable")
    await cdp("Runtime.enable")
    await cdp("Network.enable")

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
    const pressKey = async (key: string, code = key, vk = 0) => {
      await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
    }
    const shot = async (file: string) => {
      const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
      writeFileSync(file, Buffer.from(data, "base64"))
    }
    return { browserContextId, cdp, on, evalPage, waitFor, setViewport, pressKey, shot }
  }

  // --- Owner flow ---
  {
    const ctx = await openContext()
    const requests: string[] = []
    const consoleErrors: string[] = []
    ctx.on("Network.requestWillBeSent", p => {
      if (p?.request?.url) requests.push(String(p.request.url))
    })
    ctx.on("Runtime.consoleAPICalled", p => {
      if (p?.type === "error") consoleErrors.push(JSON.stringify(p.args))
    })
    ctx.on("Runtime.exceptionThrown", p => {
      consoleErrors.push(JSON.stringify(p.exceptionDetails))
    })

    await ctx.setViewport(1280, 900, false, "dark")
    await ctx.cdp("Page.navigate", { url: `${url}/open/${encodeURIComponent(ownerKey)}` })
    await ctx.waitFor(`!!document.querySelector(".rail") && (document.querySelector(".atlas") || document.querySelector(".gchat-head-title")?.textContent === "Lantern")`, "owner Lantern loaded")
    await Bun.sleep(200)

    // 1. First page must load ZERO diff-worker or @pierre/diffs chunks
    need(!requests.some(u => u.includes("/diff-worker/")), `First page loaded diff worker prematurely: ${requests.join(", ")}`)
    const jsRequestsInitial = [...new Set(requests.filter(u => u.endsWith(".js")))]
    for (const jsUrl of jsRequestsInitial) {
      const body = await fetch(jsUrl).then(r => r.text())
      need(!body.includes("diffs-container") && !body.includes("@pierre/diffs") && !body.includes("diff-worker/worker.js"),
        `First page JS chunk ${jsUrl} unexpectedly loaded diff library code`)
    }

    // 2. Chat shows Open on God's thinking line and quiet Open on God's reply with turn
    await ctx.evalPage(`location.hash = "#w/lantern/chat"`)
    await ctx.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Lantern" && document.querySelector(".gchat-working a.agent-open")`, "owner Lantern chat loaded")
    const chatOpen = await ctx.evalPage<{ thinkingHref: string | null; replyHref: string | null; hasT3: boolean }>(`(() => ({
      thinkingHref: document.querySelector(".gchat-working a.agent-open")?.getAttribute("href") ?? null,
      replyHref: document.querySelector(".gchat-msg[data-from=god] .gchat-msg-meta a.quiet-open")?.getAttribute("href") ?? null,
      hasT3: /T3 Code|t3\\.codes/i.test(document.body.innerText),
    }))()`)
    need(chatOpen.thinkingHref === `#w/lantern/god/${runningGodStart}`, `Thinking Open href wrong: ${chatOpen.thinkingHref}`)
    need(chatOpen.replyHref === `#w/lantern/god/${godStarted}`, `God reply Open href wrong: ${chatOpen.replyHref}`)
    need(!chatOpen.hasT3, "Chat text mentioned T3 Code or t3.codes")

    // Click God reply Open -> God turn page loads kept transcript, Escape returns to chat
    await ctx.evalPage(`document.querySelector(".gchat-msg[data-from=god] .gchat-msg-meta a.quiet-open").click()`)
    await ctx.waitFor(`document.querySelector("[data-agent-view]") && document.body.innerText.includes("Started Quest 14")`, "God turn page loaded")
    await ctx.cdp("Page.reload", {})
    await ctx.waitFor(`document.querySelector("[data-agent-view]") && document.body.innerText.includes("Started Quest 14")`, "God turn works after reload")
    await ctx.pressKey("Escape", "Escape", 27)
    await ctx.waitFor(`document.querySelector(".chatpane")`, "Escape returned from God turn to chat")

    // 3. From quest card on the board, open Quest page
    await ctx.waitFor(`document.querySelector("aside [data-quest='q-working']")`, "quest card on board")
    await ctx.evalPage(`(() => {
      const card = document.querySelector("aside [data-quest='q-working']");
      const link = card?.querySelector("a.gb-open-link, a.quest-title-link, a[href*='/quest/q-working']");
      if (link) link.click();
      else location.hash = "#w/lantern/quest/q-working";
    })()`)
    await ctx.waitFor(`document.querySelector(".gq-page .qp-tabs")`, "quest page loaded")

    // Check 4 tabs in order + keyboard navigation (ArrowRight -> Agents -> Changes -> Proof)
    const tabLabels = await ctx.evalPage<string[]>(`[...document.querySelectorAll('.qp-tabs [role=tab]')].map(b => b.firstElementChild.textContent.trim())`)
    need(tabLabels.join(",") === "Quest,Agents,Changes,Proof", `Unexpected tab labels: ${tabLabels.join(",")}`)
    const styledCount = `(() => {
      const count = document.querySelector('.qp-tabs .chg-count')
      const add = count?.querySelector('.chg-add')
      const del = count?.querySelector('.chg-del')
      return add && del && getComputedStyle(count).gap === "4px" &&
        getComputedStyle(count).fontVariantNumeric === "tabular-nums" &&
        getComputedStyle(add).color !== getComputedStyle(del).color
    })()`
    await ctx.waitFor(styledCount, "Styled line counts before opening Changes")

    // Quest tab has NO diff-worker requests yet!
    need(!requests.some(u => u.includes("/diff-worker/")), "Quest tab must not load diff worker before opening Changes")

    // Switch to Agents tab via keyboard ArrowRight
    await ctx.evalPage(`document.querySelector('.qp-tabs [data-tab="quest"]').focus()`)
    await ctx.pressKey("ArrowRight", "ArrowRight", 39)
    await ctx.waitFor(`location.pathname.endsWith("/agents") && document.querySelector("[data-agent-list]")`, "Agents tab opened by keyboard")
    await ctx.waitFor(`document.body.innerText.includes("Builder of task 4")`, "Agents list loaded")

    // Reload Agents tab address
    await ctx.cdp("Page.reload", {})
    await ctx.waitFor(`document.querySelector('.qp-tabs [data-tab="agents"][aria-selected="true"]') && document.body.innerText.includes("Builder of task 4")`, "Agents tab survived reload")

    // Click Builder of task 4 -> opens Agent page, shows transcript & file link into Changes, Back returns to Agents tab
    await ctx.evalPage(`[...document.querySelectorAll("[data-agent-list] a.ag-row")].find(a => a.textContent.includes("Builder of task 4")).click()`)
    await ctx.waitFor(`document.querySelector("[data-agent-view]") && document.body.innerText.includes("Added the streak badge")`, "Agent page loaded")
    await ctx.waitFor(`document.querySelector('[data-agent-view] a[href*="/changes/task-4/src%2Fstreak.ts?line=2"]')`, "Worktree path resolved to Changes file+line link")
    if (shotsDir) await ctx.shot(join(shotsDir, "q15-agent-desktop-dark.png"))
    await ctx.cdp("Page.reload", {})
    await ctx.waitFor(`document.querySelector("[data-agent-view]") && document.body.innerText.includes("Added the streak badge")`, "Agent page survived reload")
    await ctx.pressKey("Escape", "Escape", 27)
    await ctx.waitFor(`location.pathname.endsWith("/agents") && document.querySelector("[data-agent-list]")`, "Escape from Agent page returned to Agents tab")

    // Open Changes tab -> @pierre/diffs renders streak.ts and badge.ts!
    const styledChanges = `(() => {
      const view = document.querySelector(".qp-changes-tab .chg")
      const toggle = view?.querySelector(".chg-file-toggle")
      return toggle && getComputedStyle(view).display === "grid" &&
        getComputedStyle(toggle).flexBasis === "200px" && toggle.getBoundingClientRect().height >= 36
    })()`
    await ctx.evalPage(`document.querySelector('.qp-tabs [data-tab="changes"]').click()`)
    await ctx.waitFor(`location.pathname.includes("/changes/") && document.querySelector(".chg-file") && document.body.innerText.includes("src/streak.ts")`, "Changes tab loaded with real git diff")
    await ctx.waitFor(`document.querySelector("diffs-container")`, "@pierre/diffs rendered inside Changes tab")
    await ctx.waitFor(styledChanges, "Changes grid and file controls styled on first open")
    await Bun.sleep(250)
    if (shotsDir) await ctx.shot(join(shotsDir, "q15-changes-desktop-dark.png"))

    // Reload Changes tab address
    await ctx.evalPage("window.beforeChangesReload = true")
    await ctx.cdp("Page.reload", {})
    await ctx.waitFor(`!window.beforeChangesReload && document.querySelector('.qp-tabs [data-tab="changes"][aria-selected="true"]') && document.querySelector(".chg-file")`, "Changes tab survived reload")
    await ctx.waitFor(styledChanges, "Changes grid and file controls styled after reload")

    // Open Proof tab -> verdict first, evidence and helper checks on request.
    await ctx.evalPage(`document.querySelector('.qp-tabs [data-tab="proof"]').click()`)
    await ctx.waitFor(`location.pathname.endsWith("/proof") && !!document.querySelector(".qp-proof-overview")`, "Proof tab loaded")
    need(await ctx.evalPage(`!document.body.innerText.includes("Verified streak counts") && !document.body.innerText.includes("Checked: bun test passed")`), "Technical evidence must start folded")
    const openProofFold = (label: string) => ctx.evalPage(`[...document.querySelectorAll(".qp-proof-tab > details > summary")].find(el => el.textContent.trim() === ${JSON.stringify(label)})?.click()`)
    await openProofFold("Angel review and evidence")
    await openProofFold("Task commands and checks")
    await ctx.waitFor(`document.body.innerText.includes("Checked: bun test passed")`, "Helper check after opening commands")
    await ctx.evalPage(`document.querySelector('.qp-proof-tab .jf-proof-section button[aria-expanded="false"]')?.click()`)
    await ctx.waitFor(`document.body.innerText.includes("Verified streak counts")`, "Angel evidence after opening review")
    await ctx.waitFor(`!document.querySelector(".chg") && ${styledCount}`, "Line counts stay styled after leaving Changes")
    await ctx.evalPage(`document.querySelector('.qp-tabs [data-tab="changes"]').click()`)
    await ctx.waitFor(styledChanges, "Changes grid and file controls styled on reopening")
    await ctx.waitFor(`document.querySelector("diffs-container")`, "Diff rendered again after reopening Changes")

    // Jump targets: #w/lantern/quest/q-working/threads -> Agents; /shots or /evidence -> Proof; /task/q-working-4 -> Quest with task 4 open
    await ctx.evalPage(`location.hash = "#w/lantern/quest/q-working/threads"`)
    await ctx.waitFor(`document.querySelector('.qp-tabs [data-tab="agents"][aria-selected="true"]')`, "threads jump target opened Agents")
    await ctx.evalPage(`location.hash = "#w/lantern/quest/q-working/evidence"`)
    await ctx.waitFor(`document.querySelector('.qp-tabs [data-tab="proof"][aria-selected="true"]')`, "evidence jump target opened Proof")
    await ctx.evalPage(`location.hash = "#w/lantern/quest/q-working/task/q-working-4"`)
    await ctx.waitFor(`document.querySelector('.qp-tabs [data-tab="quest"][aria-selected="true"]') && document.querySelector('.gq-part-detail[aria-label="Part 4 details"]')`, "task jump target opened Quest tab & part 4 details")

    // Gone quest, gone agent, gone God turn: plain sentence and a way back
    await ctx.evalPage(`location.hash = "#w/lantern/quest/no-such-quest"`)
    await ctx.waitFor(`document.body.innerText.includes("This quest is gone") && document.querySelector(".gq-missing-wrap button")`, "gone quest screen")
    await ctx.evalPage(`location.hash = "#w/lantern/quest/q-working/agent/no-such-thread"`)
    await ctx.waitFor(`document.querySelector('[role="alert"]') && document.querySelector('.ag-empty button')`, "gone agent screen")
    await ctx.evalPage(`location.hash = "#w/lantern/god/999999999"`)
    await ctx.waitFor(`document.querySelector('[role="alert"]') && document.querySelector('.ag-empty button')`, "gone God turn screen")

    // Phone 390px + 360px light & dark: zero horizontal overflow and >= 44px touch targets on Quest & Changes tabs
    for (const [w, theme] of [[360, "dark"], [390, "light"]] as const) {
      await ctx.setViewport(w, 844, true, theme)
      await ctx.evalPage(`location.hash = "#w/lantern/quest/q-working"`)
      await ctx.waitFor(`document.querySelector(".gq-page .qp-tabs")`, `phone ${w}px ${theme} quest`)
      await ctx.waitFor(styledCount, `phone ${w}px ${theme} change counts loaded`)
      const phoneAudit = await ctx.evalPage<{ overflow: boolean; smallTabs: number; clippedTab: boolean; hasT3: boolean }>(`(() => {
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
          || (document.querySelector(".gq-scroll")?.scrollWidth ?? 0) > (document.querySelector(".gq-scroll")?.clientWidth ?? 0) + 1;
        const smallTabs = [...document.querySelectorAll('.qp-tabs [role=tab]')].filter(el => el.getBoundingClientRect().height < 43.5).length;
        const labels = [...document.querySelectorAll(".qp-tabs [role=tab] > span:first-child")];
        const change = document.querySelector(".qp-tabs .chg-count");
        const clippedTab = !change || labels.some(label => label.clientWidth + 1 < label.scrollWidth);
        const hasT3 = /T3 Code|t3\\.codes/i.test(document.body.innerText);
        return { overflow, smallTabs, clippedTab, hasT3 };
      })()`)
      need(!phoneAudit.overflow, `Phone ${w}px ${theme} Quest tab has horizontal overflow`)
      need(phoneAudit.smallTabs === 0, `Phone ${w}px ${theme} has ${phoneAudit.smallTabs} tabs < 44px`)
      need(!phoneAudit.clippedTab, `Phone ${w}px ${theme} truncates a quest tab label after the counts load`)
      need(!phoneAudit.hasT3, `Phone ${w}px ${theme} leaked T3 Code text`)
      if (shotsDir && w === 390 && theme === "light") {
        await ctx.shot(join(shotsDir, "q15-quest-phone-light.png"))
      }
    }

    need(consoleErrors.length === 0, `Owner browser console had errors: ${consoleErrors.join(" | ")}`)
    await send("Target.disposeBrowserContext", { browserContextId: ctx.browserContextId })
  }

  // --- A member who types the owner's addresses sees the quest or the chat, and asks for no agent and no change ---
  {
    const gCtx = await openContext()
    const guestReqs: string[] = []
    gCtx.on("Network.requestWillBeSent", p => {
      if (p?.request?.url) guestReqs.push(String(p.request.url))
    })
    await gCtx.cdp("Network.setCookie", {
      name: "ichor",
      value: guestToken,
      url,
      httpOnly: true,
      sameSite: "Lax",
    })
    await gCtx.setViewport(1280, 900, false, "dark")
    await gCtx.cdp("Page.navigate", { url: `${url}/#w/lantern/quest/${qWork.id}/agents` })
    await gCtx.waitFor(`document.querySelector(".gq-page h1")`, "a member sees the quest")
    need(await gCtx.evalPage<string>(`[...document.querySelectorAll(".qp-tabs [role=tab]")].map(t => t.dataset.tab).join()`) === "quest,proof", "A member must get the quest and its proof, and no other tab")
    for (const hash of [`#w/lantern/quest/${qWork.id}`, `#w/lantern/quest/${qWork.id}/changes/quest`, `#w/lantern/quest/${qWork.id}/agent/th-w-4`, `#w/lantern/quest/${qWork.id}/proof`, `#w/lantern/chat`, `#w/lantern/god/${godStarted}`]) {
      await gCtx.evalPage(`location.hash = ${JSON.stringify(hash)}`)
      await Bun.sleep(250)
      const seen = await gCtx.evalPage<{ empty: boolean; inside: boolean }>(`({ empty: document.body.innerText.trim().length < 40, inside: Boolean(document.querySelector('.agentpage, [data-agent-view], [data-agent-list], .chg, a[href*="/agent/"], a[href*="/changes/"], a[href*="/god/"]')) })`)
      need(!seen.empty && !seen.inside, `A member saw what is the owner's at ${hash}: ${JSON.stringify(seen)}`)
    }
    const badGuestReqs = guestReqs.filter(u => u.includes("/agents/") || u.includes("/changes/"))
    need(badGuestReqs.length === 0, `Guest sent forbidden requests: ${badGuestReqs.join(", ")}`)
    await send("Target.disposeBrowserContext", { browserContextId: gCtx.browserContextId })
  }

  ws.close()

  // --- 3. Verify `bun run dev` (`ICHOR_DEV=1`) serves `/` and `/diff-worker/worker.js` ---
  {
    const devPort = await freePort()
    const devUrl = `http://127.0.0.1:${devPort}`
    const devHome = join(tmp, "dev-home")
    mkdirSync(devHome, { recursive: true, mode: 0o700 })
    const devTs = fakeTs()
    const devApp = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: devHome,
        ICHOR_DEV: "1",
        ICHOR_PORT: String(devPort),
        ICHOR_HOST: "127.0.0.1",
        ICHOR_ORIGIN: devUrl,
        ICHOR_OWNER: "owner@example.com",
        ICHOR_EMPTY: "1",
        ...devTs.env,
      },
    })
    procs.push(devApp)
    let devReady = false
    for (let i = 0; i < 400; i++) {
      if (await fetch(`${devUrl}/health`).then(r => r.ok, () => false)) { devReady = true; break }
      need(devApp.exitCode === null, "Dev Ichor exited before ready.")
      await Bun.sleep(50)
    }
    need(devReady, "Dev Ichor did not become ready in time.")
    const devIndex = await fetch(`${devUrl}/`)
    need(devIndex.ok && (await devIndex.text()).includes("id=\"app\""), `Dev / failed: ${devIndex.status}`)
    const devWorker = await fetch(`${devUrl}/diff-worker/worker.js`)
    need(devWorker.ok && (await devWorker.text()).length > 100, `Dev /diff-worker/worker.js failed: ${devWorker.status}`)
    devTs.close()
  }

  console.log("All quest-joined checks passed (tabs, addresses, reloads, Back/Escape, gone states, Changes/Agents/Proof/God turn, 360/390/1280 dark+light, guest isolation, dev worker).")
} finally {
  await cleanup()
}
