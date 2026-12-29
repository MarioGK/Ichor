/**
 * Tests for the Schedules page (`src/web/schedules.tsx`, `src/web/schedules.css`, `src/web/habits.tsx`,
 * `src/web/suggestion.tsx`, `src/web/settings/`, `src/web/game/menu.tsx`):
 * - Pure route & SSR checks (#schedules owner-only, Escape target, Settings primary tabs, SuggestionCard for rule & skill,
 *   no <Habits/RoutineRow in workspace settings)
 * - Live real server + Chromium checks with throwaway ICHOR_HOME and ICHOR_EMPTY=1:
 *   1. Built-in cards (Tighten the memory, Learn, Clear away threads): switch, change time, reload persistence, refuse wrong time
 *   2. Typing in time editor is not lost when live server data arrives, offline keeps the draft and reconnect restores Save
 *   3. Waiting and skipped notices shown immediately; folded last runs with changes, failure reason, Take back with Sure (and threads note)
 *   4. Clear away threads own-server quiet thread count, error reason, "Settle them too" switch & days persistence
 *   5. Open care suggestion cards at top of page ("rule" and "skill"), buttons sending suggestion order
 *   6. Owner routines grouped by workspace, Run now, last-run `became` quest link, adding a routine picking workspace
 *   7. Settings "Routines and care" links to #schedules and history (no second list); owner Settings Schedules status,
 *      Failed/Waiting marks (workspace wait, retry wait), clearing, primary search, no menu shortcuts
 *   8. Guest, Member and project Owner isolation including direct links, Settings search and permitted workspace controls
 *   9. Combined Settings journey at 360/390 touch and 1440 desktop through #settings/folder, #settings/skills and
 *      #settings/schedules then #skills and #schedules, exact Back/Forward, reload, bookmarks, Escape, workspace switching
 *  10. Phone layout at 360px and 390px in dark & light: zero sideways scroll, every button/switch/field >= 44px, fields >= 16px,
 *      first card with switch & Run now visible without scrolling, long names, 20 routines, no workspace, offline, and 1440px desktop
 */
import assert from "node:assert/strict"
import { API_FLASH, FLASH_ANGEL, OPEN_CODE_FLASH } from "../../src/model-list.ts"
import { fakeTs } from "../fake-ts.ts"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Habit, Message, Project, Quest, Routine, Schedule, Server, Settings, User } from "../../src/types.ts"
import { escapeTarget } from "../../src/web/workspace-view.ts"
import { canSee, parseRoute, resolveRouteName } from "../../src/web/routes.ts"
import { scheduleStatus } from "../../src/web/schedule-status.ts"
import { mixedThreadHistoryFixture, recoveryFixture } from "../schedule-recovery-fixture.ts"
import { SuggestionCard } from "../../src/web/suggestion.tsx"
import { findChromium } from "../logo-shots.ts"
import { findWebKit, WebKitBrowser } from "../phone.ts"
import { started } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = resolve(import.meta.dir, "../..")

// --- 1. Pure route, settings cleanup & SSR checks (run even without Chromium) ---

{
  const r = parseRoute("#schedules")
  need(r.matched && r.name === "schedules" && r.at === "schedules", `Expected #schedules route, got ${JSON.stringify(r)}`)
  need(!canSee("schedules", true), "Guest must not be allowed on #schedules")
  need(!canSee("schedules", false, true), "Member must not be allowed on #schedules")
  need(canSee("schedules", false), "Owner must be allowed on #schedules")
  need(resolveRouteName(r, true, { project: true }) === "home", "Guest visiting #schedules must resolve to home")
  need(resolveRouteName(r, false, { project: true }, true) === "home", "Member visiting #schedules must resolve to home")
  need(escapeTarget(r, false, "") === "", "Escape on #schedules must navigate back to home")

  const settingsSrc = readFileSync(join(REPO, "src/web/settings/tabs/routines.tsx"), "utf8")
  const sharedSchedulesPath = join(REPO, "src/web/settings/schedules-shared.tsx")
  const sharedSchedulesSrc = existsSync(sharedSchedulesPath) ? readFileSync(sharedSchedulesPath, "utf8") : ""
  need(!/<Habits\b|RoutineRow|order\("care"/.test(settingsSrc), "src/web/settings/tabs/routines.tsx must not contain <Habits, RoutineRow, or order('care')")
  need(settingsSrc.includes("Routines and care") && settingsSrc.includes("SchedulesLauncher"), "src/web/settings/tabs/routines.tsx must keep Routines and care linked through the shared Schedules launcher")
  need(sharedSchedulesSrc.includes('href="#schedules"'), "src/web/settings/schedules-shared.tsx must link to #schedules")
  const settingsTabsSrc = readFileSync(join(REPO, "src/web/settings/tabs.ts"), "utf8")
  need(/ichor:\s*new Set\(\[[^\]]*"folder"[^\]]*"skills"[^\]]*"schedules"/.test(settingsTabsSrc),
    "God's folder, Skills and Schedules must stay primary owner Settings tabs")
  for (const [hash, name, at] of [["#schedules", "schedules", "schedules"], ["#settings/schedules", "settings", "settings"]] as const) {
    const parsed = parseRoute(hash)
    need(parsed.matched && parsed.name === name && parsed.at === at, `Bookmark ${hash} must keep its destination, got ${JSON.stringify(parsed)}`)
  }
  need(escapeTarget(parseRoute("#settings/schedules"), false, "") === "settings", "Escape on a Settings tab must return to the Settings list")

  const mainSrc = readFileSync(join(REPO, "src/main.ts"), "utf8")
  need(!/\bcare\s*:/.test(mainSrc), "Order 'care' must be removed from src/main.ts")

  // SSR checks for SuggestionCard rule (update + remove) and skill kinds
  const ruleEditMsg: Message = {
    id: "m-rule-1",
    project: "p1",
    from: "god",
    text: "",
    at: Date.now(),
    suggest: {
      key: "rule:god/INSTRUCTIONS.md:old",
      kind: "rule",
      place: "god/INSTRUCTIONS.md",
      old: "Always use verbose tables for status.",
      text: "Use compact one-line status summaries.",
      why: "You asked for shorter updates three times.",
      state: "open",
    },
  }
  const ruleEditHtml = renderToStaticMarkup(createElement(SuggestionCard, { m: ruleEditMsg }))
  need(
    ruleEditHtml.includes("Your words now")
      && ruleEditHtml.includes("Always use verbose tables for status.")
      && ruleEditHtml.includes("Use compact one-line status summaries.")
      && ruleEditHtml.includes("Do it")
      && ruleEditHtml.includes("Keep my words"),
    `Rule edit SuggestionCard missing expected content: ${ruleEditHtml}`,
  )

  const ruleDropMsg: Message = {
    id: "m-rule-2",
    project: "p1",
    from: "god",
    text: "",
    at: Date.now(),
    suggest: {
      key: "rule:god/INSTRUCTIONS.md:drop",
      kind: "rule",
      place: "god/INSTRUCTIONS.md",
      old: "Keep light-mode CSS in sync.",
      why: "Ichor is dark-only now.",
      state: "open",
    },
  }
  const ruleDropHtml = renderToStaticMarkup(createElement(SuggestionCard, { m: ruleDropMsg }))
  need(ruleDropHtml.includes("Would be removed") && ruleDropHtml.includes("Keep my words"), `Rule removal SuggestionCard missing expected content: ${ruleDropHtml}`)

  const skillMsg: Message = {
    id: "m-skill-1",
    project: "p1",
    from: "god",
    text: "",
    at: Date.now(),
    suggest: {
      key: "skill:phone-check",
      kind: "skill",
      name: "phone-check",
      description: "Verify 360px and 390px phone layouts before shipping",
      text: "# Steps\n1. Measure scrollWidth.\n2. Verify 44px touch targets.",
      from: ["Quest 29", "Angel round 2"],
      why: "Caught layout regressions on the last three UI quests.",
      state: "open",
    },
  }
  const skillHtml = renderToStaticMarkup(createElement(SuggestionCard, { m: skillMsg }))
  need(
    skillHtml.includes("phone-check")
      && skillHtml.includes("Verify 360px and 390px phone layouts before shipping")
      && skillHtml.includes("<details")
      && skillHtml.includes("Quest 29, Angel round 2")
      && skillHtml.includes("Add the skill")
      && skillHtml.includes(">No<"),
    `Skill SuggestionCard missing expected content: ${skillHtml}`,
  )
}

{
  const { schedule, routines } = recoveryFixture("waiting")
  for (const attempt of [0, 1, 2]) {
    const run = routines.find(r => r.restartAttempt === attempt)!
    const status = scheduleStatus("threads", schedule, [run, ...routines.slice(0, 2)], [])
    need(!status.failed && status.retryAt === run.retryAt, `Expected retry after attempt ${attempt}`)
  }
  const paused = { ...routines.at(-1)!, pausedForDeploy: true as const, why: "Paused for an Ichor update." }
  const afterDeploy = scheduleStatus("threads", schedule, [paused], [])
  need(!afterDeploy.failed && afterDeploy.retryReason === paused.why, "Deployment pause should show the actual reason while waiting for a retry")
  const queued = recoveryFixture("queued")
  const second = queued.routines.at(-1)!
  const retry = scheduleStatus("threads", queued.schedule, queued.routines, [])
  need(!retry.failed && !retry.summary && retry.retryAt === Date.UTC(2026, 11, 26, 15, 14),
    "A failed second recovery still has a third try five minutes after it ended")
  const earlier = { ...second, id: "earlier", at: second.at - 1000, ended: second.at, restartAttempt: 1 }
  const spent = scheduleStatus("threads", queued.schedule, [earlier, second], [])
  need(spent.failed && spent.retryAt === undefined, "Two real failures in one slot must end recovery")
  const off = { ...queued.schedule, on: false, said: "Failed: Old failure." }
  const past = { ...second, manual: false }
  const stopped = scheduleStatus("threads", off, [past], [])
  need(!stopped.failed && !stopped.summary && stopped.lastAt === undefined, "A paused schedule should keep old automatic failures in history")
  const manual = scheduleStatus("threads", off, [{ ...past, manual: true, restartAttempt: 0 }], [])
  need(manual.failed && !!manual.summary, "A paused schedule must still report a manual failure")
  const running = scheduleStatus("threads", off, [{ ...past, state: "running" }], [])
  need(running.running && !running.failed, "Pausing must preserve the running status")

  const attached: Routine = {
    id: "attached", kind: "tidy", project: "ichor", state: "done", at: 1, ended: 5,
    run: { started: 1, ended: 5, thread: "attached", server: "gamma", model: "test", link: "" },
    changes: ["Joined two notes."],
  }
  const failed: Routine = { id: "failure", kind: "tidy", project: "other", state: "failed", at: 2, ended: 3 }
  const memory = { ...schedule, id: "memory" as const, last: 3, said: "Failed: Model timed out." }
  const status = scheduleStatus("memory", memory, [failed, attached], [])
  need(!status.failed && status.summary === "Joined two notes.", "Attached completion must clear the old summary")
  need(status.workspaceFailures.some(f => f.id === "other"), "A successful workspace must not hide the most recent failure in another workspace")
}

// --- 2. Live server + headless Chromium checks ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("SKIP schedules-page browser checks: Chromium missing. No Settings navigation, role, offline draft or model workflow proof at 360, 390 or 1440px.")
  process.exit(0)
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const tok = () => randomBytes(24).toString("base64url")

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

const models: Project["models"] = {
  god: "atelier/quill:medium",
  leader: "atelier/quill:high",
  party: "atelier/spark:medium",
  judge: "atelier/quill:high",
  helper: "atelier/reed:low",
}

type BrowserSession = {
  cdp: <T = any>(m: string, p?: Record<string, unknown>) => Promise<T>
  evalPage: <T = any>(expr: string) => Promise<T>
  waitFor: (expr: string, label: string, ms?: number) => Promise<void>
  waitValue: <T>(expr: string, label: string, ms?: number) => Promise<T>
  setViewport: (w: number, h: number, mobile: boolean, theme?: "dark" | "light") => Promise<void>
  setCookie: (name: string, value: string, url: string) => Promise<void>
  clearCookies: () => Promise<void>
  navigate: (url: string) => Promise<void>
  reload: () => Promise<void>
  pressEscape: () => Promise<void>
  close: () => Promise<void>
}

async function launchBrowser(profileDir: string, procs: Bun.Subprocess[]): Promise<BrowserSession> {
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin!).includes("headless")
  const chrome = Bun.spawn([
    chromeBin!,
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
  await cdp("Network.enable")

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value as T
  }
  const waitValue = async <T>(expr: string, label: string, ms = 10_000): Promise<T> => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const value = await evalPage<T | null | undefined>(expr)
      if (value) return value
      await Bun.sleep(35)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  const waitFor = async (expr: string, label: string, ms?: number) => {
    await waitValue<boolean>(`Boolean(${expr})`, label, ms)
  }
  return {
    cdp,
    evalPage,
    waitFor,
    waitValue,
    async setViewport(width, height, mobile, theme = "dark") {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })
      await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
      await cdp("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" }],
      })
    },
    async setCookie(name, value, url) {
      await cdp("Network.setCookie", { name, value, url, httpOnly: true, sameSite: "Lax" })
    },
    async clearCookies() {
      await cdp("Page.navigate", { url: "about:blank" })
      await waitFor('location.href === "about:blank"', "previous session unloaded")
      await cdp("Network.clearBrowserCookies")
    },
    async navigate(url) {
      await cdp("Page.navigate", { url })
    },
    async reload() {
      await evalPage(`window.__beforeReload = true`)
      await cdp("Page.reload", { ignoreCache: true })
      await waitFor(`!window.__beforeReload`, "page reload")
    },
    async pressEscape() {
      await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    },
    async close() {
      ws.close()
      try { chrome.kill("SIGTERM") } catch {}
    },
  }
}

async function startTestServer(
  homeDir: string,
  tmpRoot: string,
  procs: Bun.Subprocess[],
  seed: (put: (kind: string, doc: { id: string } & Record<string, unknown>) => void) => void,
  extraAccounts: readonly { id: string; email: string }[] = [],
) {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const ownerToken = tok()
  const guestToken = tok()
  const ownerEmail = "owner@example.invalid"

  const ts = fakeTs()
  stores.push(ts)
  const until = Date.now() + 7 * 86_400_000
  ts.seedSession({ token: ownerToken, user: "owner", email: ownerEmail, via: "ts", until })
  ts.seedSession({ token: guestToken, user: "guest-1", email: "guest@example.invalid", via: "ts", until })
  const extraTokens: Record<string, string> = {}
  for (const account of extraAccounts) {
    const token = tok()
    extraTokens[account.id] = token
    ts.seedSession({ token, user: account.id, email: account.email, via: "ts", until })
  }
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) => ts.seed(kind, doc)
  seed(put)

  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: tmpRoot,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url,
      ICHOR_OWNER: ownerEmail,
      ICHOR_EMPTY: "1",
      ...ts.env,
    },
  })
  procs.push(app)
  await started(`${url}/health`, app.exited)
  return { url, ownerToken, guestToken, extraTokens, app, ts }
}

const tmp = mkdtempSync("/tmp/ichor-schedules-page-")
const procs: Bun.Subprocess[] = []
const stores: ReturnType<typeof fakeTs>[] = []

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  await Promise.all(stores.map(ts => ts.close()))
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  const now = Date.now()
  const min = (m: number) => now - m * 60_000
  const longName = "NorthbridgeSupercalifragilisticexpialidociousPlatformServices"

  // Server A: full data (2 workspaces, 20 routines on one workspace, waits/skipped, own servers, rule/skill suggestions, undone & undoable routines)
  const srvA = await startTestServer(join(tmp, "ichor-a"), tmp, procs, put => {
    const users: User[] = [
      { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: min(5000) },
      { id: "guest-1", name: "Guest Maren", email: "guest@example.invalid", role: "guest", at: min(4000) },
    ]
    for (const u of users) put("user", u)

    const pIchor: Project = {
      id: "ichor",
      name: "Ichor",
      url: "https://example.invalid/ichor.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "alone",
      models,
      members: ["guest-1"],
      memory: [{ id: "m1", text: "Keep every tap target at least 44 px.", from: "the owner", at: min(500), said: true }],
    }
    const pLong: Project = {
      id: "northbridge",
      name: longName,
      url: "https://example.invalid/northbridge.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "ask",
      models,
    }
    put("project", pIchor)
    put("project", pLong)

    const q12: Quest = {
      id: "q-12",
      n: 12,
      project: "ichor",
      title: "Tighten nightly schedules",
      goal: "Build the Schedules page.",
      state: "working",
      round: 1,
      at: min(120),
    }
    put("quest", q12)

    const servers: Server[] = [
      { id: "gamma", ssh: null, on: true, load: { at: now, online: true, cores: 8, load1: 1.2, freeGb: 16, totalGb: 32, diskGb: 120 } },
      { id: "delta", ssh: "delta", on: true, load: { at: min(10), online: false, cores: 4, load1: 0, freeGb: 0, totalGb: 16, error: "SSH unreachable" } },
      { id: "rent-1", ssh: "ichor@rent-1", on: true, rented: { instance: "i-1", state: "awake", made: min(60) } },
    ]
    for (const s of servers) put("server", s)

    put("settings", { id: "main", rent: { ...rentDefaults } } satisfies Settings)

    // Built-in schedules with waits, skipped, failed, and own quiet thread counts
    const schedules: Schedule[] = [
      {
        id: "memory",
        on: true,
        tz: "UTC",
        when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" },
        from: min(2000),
        last: min(300),
        next: now + 5 * 3_600_000,
        said: "2 changes.",
        places: {
          ichor: { waits: { since: Date.UTC(2026, 11, 25, 3, 0), why: "Quest 12 is being built" } },
          northbridge: { skipped: { at: min(1440), why: "No own server had room before the next run." } },
        },
      },
      {
        id: "learn",
        on: true,
        tz: "UTC",
        when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:30" },
        from: min(2000),
        last: min(280),
        next: now + 5.5 * 3_600_000,
        said: "Failed: Model timed out.",
      },
      {
        id: "threads",
        on: true,
        tz: "UTC",
        when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 },
        from: min(2000),
        last: min(90),
        next: now + 3 * 3_600_000,
        said: "Failed: T3 Code database cannot be read.",
        own: {
          gamma: { at: min(90), quiet: 41, days: 7 },
          delta: { at: min(90), quiet: 0, days: 7, why: "T3 Code database was not found." },
        },
      },
    ]
    for (const sc of schedules) put("schedule", sc)

    // Folded routines: done with undo, undone, failed, and threads with threads[]
    const settled = [{ server: "gamma", thread: "th-2", title: "Quest 5" }]
    const routines: Routine[] = [
      {
        id: "rt-partial", project: "", kind: "threads", state: "failed", at: min(30), ended: min(29),
        threads: settled, why: "T3 Code database cannot be read.",
        changes: ["Left one on delta: Unexpected project list from T3 Code database."],
      },
      {
        id: "rt-empty", project: "", kind: "threads", state: "failed", at: min(40), ended: min(39),
        threads: [], why: "Neither python3, sqlite3 nor node could read the T3 Code database.",
      },
      { id: "rt-running", project: "", kind: "threads", state: "running", at: min(1), threads: settled },
      { id: "rt-undone", project: "", kind: "threads", state: "undone", at: min(60), ended: min(59), threads: settled },
      {
        id: "rt-mem-1",
        project: "ichor",
        kind: "tidy",
        state: "done",
        at: min(300),
        ended: min(296),
        changes: ["Joined two duplicate phone rules.", "Dropped outdated light-mode note."],
        undo: [{ kind: "project", doc: pIchor }],
      },
      {
        id: "rt-mem-2",
        project: "ichor",
        kind: "tidy",
        state: "undone",
        at: min(1800),
        ended: min(1795),
        changes: ["Shortened an older note."],
      },
      {
        id: "rt-mem-folder",
        project: "northbridge",
        kind: "tidy",
        state: "done",
        at: min(500),
        ended: min(497),
        changes: ["Shortened instructions in God's folder."],
        folder: { save: "abc1234" },
      },
      {
        id: "rt-learn-1",
        project: "ichor",
        kind: "improve",
        state: "failed",
        at: min(280),
        ended: min(278),
        why: "Model timed out.",
      },
      {
        id: "rt-learn-2",
        project: "northbridge",
        kind: "improve",
        state: "done",
        at: min(220),
        ended: min(210),
        changes: ["Reviewed recent work."],
      },
      {
        id: "rt-threads-1",
        project: "",
        kind: "threads",
        state: "done",
        at: min(90),
        ended: min(89),
        changes: ["Settled 4 finished quest threads and removed 2 safe folders."],
        threads: [{ server: "gamma", thread: "th-1", title: "Quest 4" }],
      },
    ]
    for (const r of routines) put("routine", r)

    // Open care suggestions (rule + skill)
    const sugMessages: Message[] = [
      {
        id: "m-sug-rule",
        project: "ichor",
        from: "god",
        text: "Suggestion: update rule",
        at: min(20),
        suggest: {
          key: "rule:god/INSTRUCTIONS.md:old-rule",
          kind: "rule",
          place: "god/INSTRUCTIONS.md",
          old: "Write long status essays.",
          why: "You asked for one-line answers twice.",
          state: "open",
        },
      },
      {
        id: "m-sug-skill",
        project: "ichor",
        from: "god",
        text: "Suggestion: add skill",
        at: min(15),
        suggest: {
          key: "skill:mobile-sweep",
          kind: "skill",
          name: "mobile-sweep",
          description: "Audit 360px and 390px phone views before shipping",
          text: "1. Check scrollWidth.\n2. Verify every button and switch is >= 44px.",
          from: ["Quest 12", "Angel round 1"],
          why: "Prevented regressions across 3 UI quests.",
          state: "open",
        },
      },
      {
        id: "m-habit-last",
        project: "ichor",
        from: "you",
        by: "owner",
        text: "Check open quests and list blockers",
        habit: "hab-0",
        at: min(60),
        note: "done",
        became: { kind: "quest", quest: "q-12" },
      },
    ]
    for (const m of sugMessages) put("message", m)

    // 20 routines on Ichor + 1 on long-name workspace to stress phone layout and grouping
    for (let i = 0; i < 20; i++) {
      put("habit", {
        id: `hab-${i}`,
        project: "ichor",
        text: i === 0 ? "Check open quests and list blockers" : `Daily maintenance routine #${i + 1} with longidentifier_0123456789abcdef`,
        by: "owner",
        on: i % 3 !== 0,
        tz: "UTC",
        when: i % 2 === 0 ? { days: [1, 2, 3, 4, 5], at: "08:00" } : { days: [0, 1, 2, 3, 4, 5, 6], every: 120 },
        at: min(2000 - i * 10),
        last: i === 0 ? min(60) : undefined,
        next: i % 3 !== 0 ? now + (i + 1) * 3_600_000 : undefined,
      } satisfies Habit)
    }
    put("habit", {
      id: "hab-long",
      project: "northbridge",
      text: "Check weekly deployments",
      by: "owner",
      on: true,
      tz: "America/Sao_Paulo",
      when: { days: [1], at: "09:30" },
      at: min(500),
      next: now + 86_400_000,
    } satisfies Habit)
  })

  // Server B: no workspaces at all (empty state + first card visible without scrolling)
  const srvB = await startTestServer(join(tmp, "ichor-b"), tmp, procs, put => {
    put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: min(1000) } satisfies User)
    put("settings", { id: "main", rent: { ...rentDefaults } } satisfies Settings)
  })

  const browser = await launchBrowser(join(tmp, "chrome"), procs)
  try {
    const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
    const waitPath = (path: string, label: string) => browser.waitFor(`location.pathname === ${JSON.stringify(path)}`, label)
    const hit = async (selector: string, width: number, label = selector) => {
      const point = await browser.waitValue<{ x: number; y: number }>(`(() => {
        const el = ${q(selector)}
        if (!el || el.disabled || !el.getClientRects().length) return null
        for (const a of document.getAnimations()) try { a.finish() } catch {}
        el.scrollIntoView({ block: "center", behavior: "instant" })
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
        if (el.contains(document.elementFromPoint(x, y))) return { x, y }
      })()`, `${width}px reachable ${label}`, 12_000)
      if (width < 1000) {
        await browser.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 0, radiusX: 10, radiusY: 10, force: 1 }] })
        await Bun.sleep(15)
        await browser.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      } else {
        for (const type of ["mousePressed", "mouseReleased"]) {
          await browser.cdp("Input.dispatchMouseEvent", { ...point, type, button: "left", clickCount: 1 })
        }
      }
    }
    const fillField = async (selector: string, text: string, width: number) => {
      await hit(selector, width)
      await browser.waitFor(`document.activeElement === ${q(selector)}`, `focus ${selector}`)
      await browser.evalPage(`${q(selector)}.select()`)
      await browser.cdp("Input.insertText", { text })
      await browser.waitFor(`${q(selector)}?.value === ${JSON.stringify(text)}`, `entered ${selector}`)
    }
    const settingsTab = (id: string, text = "small") => `${q(`.st-side a:is([href="#settings/${id}"],[href="/settings/${id}"])` + (text ? " " + text : ""))}`
    const settingsMark = (id: string) => `${q(`.st-side a:is([href="#settings/${id}"],[href="/settings/${id}"]) .st-tab-mark`)}`
    const tabBody = (id: string) => `.st-main[data-tab="${id}"]`
    const checkSettingsNote = async (id: string, note: string, bad: boolean, label: string) => {
      const el = q(tabBody(id) + " .st-note")
      await browser.waitFor(`${el}?.textContent?.trim() === ${JSON.stringify(note)}`, `${label} note`)
      need(await browser.evalPage<boolean>(`${el}?.hasAttribute("data-bad") === ${bad}`), `${label}: data-bad`)
    }
    const checkSettingsStatus = async (
      id: string,
      expected: { summary: string; mark?: string; tone?: string; label?: string; note?: string; bad?: boolean },
      label: string,
    ) => {
      if (expected.note !== undefined) {
        await checkSettingsNote(id, expected.note, expected.bad ?? false, label)
      }
      await browser.waitFor(`${settingsTab(id)}?.textContent?.trim() === ${JSON.stringify(expected.summary)} && ` + (
        expected.mark
          ? `${settingsMark(id)}?.textContent?.trim() === ${JSON.stringify(expected.mark)} && ${settingsMark(id)}?.getAttribute("aria-label") === ${JSON.stringify(expected.label ?? expected.mark)} && ${settingsMark(id)}?.getAttribute("data-tone") === ${JSON.stringify(expected.tone ?? "")}`
          : `!${settingsMark(id)}`
      ), label)
    }

    // --- A. Member isolation: no menu shortcut, no #schedules page, and no owner Settings destination ---
    await browser.setViewport(1440, 900, false, "dark")
    await browser.setCookie("ichor", srvA.guestToken, srvA.url)
    await browser.navigate(`${srvA.url}/#schedules`)
    await browser.waitFor(`document.querySelector(".mn-rail")`, "guest app shell")
    await Bun.sleep(150)
    const guestCheck = await browser.evalPage<{ hasSchedPage: boolean; hasSchedMenu: boolean; hasShortcut: boolean; hash: string }>(`({
      hasSchedPage: Boolean(document.querySelector(".sched-page")),
      hasSchedMenu: [...document.querySelectorAll(".mn-foot button")].some(b => (b.textContent || "").includes("Schedules")),
      hasShortcut: Boolean(document.querySelector('nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]')),
      hash: location.hash,
    })`)
    need(!guestCheck.hasSchedPage, "Member visiting #schedules must NOT see the Schedules page")
    need(!guestCheck.hasSchedMenu && !guestCheck.hasShortcut, "Member must NOT see Schedules or Skills menu shortcuts")
    await browser.navigate(`${srvA.url}/#settings`)
    await browser.waitFor(`document.querySelector(".st-side")`, "member Settings")
    need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('a[href^="#settings/folder"], a[href^="#settings/skills"], a[href^="#settings/schedules"]'))`)),
      "Member must not see owner Settings destinations")
    for (const query of ["proposals", "schedules", "nightly care"]) {
      await fillField(".st-search input", query, 1440)
      await browser.waitFor(`Boolean(document.querySelector(".st-hits, .st-none"))`, `member Settings search ${query}`)
      need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('.st-hits a[href^="#settings/folder"], .st-hits a[href^="#settings/skills"], .st-hits a[href^="#settings/schedules"]'))`)),
        `Member Settings search must not find owner destinations for "${query}"`)
    }

    // --- B. Owner on desktop 1440px: Settings status, full page, care cards, built-ins, own servers, habits, Escape ---
    await browser.clearCookies()
    await browser.setCookie("ichor", srvA.ownerToken, srvA.url)
    await browser.navigate(`${srvA.url}/#settings`)
    await browser.waitFor(`document.querySelector(".st-groups")`, "owner Settings loaded")
    need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]'))`)),
      "Owner menu must not keep Skills or Schedules shortcuts")
    for (const id of ["folder", "skills", "schedules"]) {
      need(await browser.evalPage<boolean>(`Boolean(${q(`.st-side a:is([href="#settings/${id}"],[href="/settings/${id}"])`)}?.getClientRects().length) && !${q(`.st-side a:is([href="#settings/${id}"],[href="/settings/${id}"])`)}.closest(".st-more")`),
        `${id} must be primary owner Settings destination`)
    }
    await checkSettingsStatus("skills", { summary: "No proposals waiting" }, "Settings Skills resting status")
    await browser.evalPage(`document.querySelector('.st-side a:is([href="#settings/schedules"],[href="/settings/schedules"])').click()`)
    await browser.waitFor(`document.querySelector('.st-main[data-tab="schedules"] .sched-page[data-embedded] .sched-card')`, "Schedules Settings tab opened inline")
    await checkSettingsStatus("schedules", { summary: "Failed", mark: "Failed", tone: "bad", label: "Schedule failed", note: "Schedule failed.", bad: true }, "Settings Schedules failed status")
    need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('.st-main[data-tab="schedules"] a:is([href="#schedules"],[href="/schedules"]), .st-main[data-tab="schedules"] .sched-back'))`)),
      "Inline Settings > Schedules must not render an Open Schedules launcher or duplicate Back button")
    await Bun.sleep(150)

    // Verify no forbidden words ("T3 Code", "Chat") appear anywhere on the Schedules page
    const pageText = await browser.evalPage<string>(`document.querySelector(".sched-page").innerText`)
    need(!/T3 Code/i.test(pageText), `Schedules page must never mention "T3 Code"`)
    need(!/\bChat\b/.test(pageText), `Schedules page must never use the word "Chat"`)

    // Open care suggestion cards at top of page (rule + skill).
    // Kit buttons uppercase innerText via CSS, so read button labels from textContent.
    const ruleBtnTexts = await browser.evalPage<string[]>(`[...document.querySelectorAll('.suggest-card[data-kind="rule"] button')].map(b => b.textContent?.trim() || "")`)
    const skillBtnTexts = await browser.evalPage<string[]>(`[...document.querySelectorAll('.suggest-card[data-kind="skill"] button')].map(b => b.textContent?.trim() || "")`)
    need(pageText.includes("Your words now") && pageText.includes("Would be removed") && ruleBtnTexts.includes("Keep my words"), "Open rule suggestion card missing expected fields/buttons")
    need(pageText.includes("mobile-sweep") && pageText.includes("What it is for") && pageText.includes("Quest 12, Angel round 1") && skillBtnTexts.includes("Add the skill"), "Open skill suggestion card missing expected fields/buttons")

    // Built-in waiting notice shown immediately (unfolded) & skipped notice shown
    need(pageText.includes("Ichor: waits since 03:00, quest 12 is being built"), `Expected immediate wait notice, got:\n${pageText.slice(0, 1200)}`)
    need(pageText.includes("skipped") && pageText.includes("No own server had room"), "Expected skipped notice with reason")

    // Own servers quiet threads text & error reason (rented server excluded)
    const serverFold = 'document.querySelector(".sched-server-settings")'
    need(await browser.evalPage(`!${serverFold}.open`), "Server settings should start collapsed")
    need(!pageText.includes("41 of your own threads"), "Closed server settings should fit outside the main card content")
    await browser.evalPage(`${serverFold}.open = true`)
    const serverText = await browser.evalPage<string>(`${serverFold}.innerText`)
    need(serverText.includes("41 of your own threads are older than 7 days and quiet"), "Expected own server quiet thread count")
    need(serverText.includes("They are only put out of the way, never deleted, and their folders are not touched."), "Expected own threads safety line")
    need(serverText.includes("Could not find the project list."), "Expected plain own server count error reason")
    const hasRentedOwn = await browser.evalPage<boolean>(`Boolean(document.querySelector('.sched-own-row[data-server="rent-1"]'))`)
    need(!hasRentedOwn, "Rented server must not appear in Your own threads")

    // Owner routines grouped by workspace with last-run became quest link
    const questLinkHref = await browser.evalPage<string | null>(`document.querySelector(".habit-became a")?.getAttribute("href") ?? null`)
    need(questLinkHref === "#w/ichor/quest/q-12", `Expected habit became quest link #w/ichor/quest/q-12, got ${questLinkHref}`)

    // Folded last runs: unfold memory and threads, check Take back with Sure and threads warning
    await browser.evalPage(`for (const d of document.querySelectorAll(".sched-fold")) d.open = true`)
    await Bun.sleep(60)
    const foldedText = await browser.evalPage<string>(`document.querySelector(".sched-page").innerText`)
    need(foldedText.includes("Joined two duplicate phone rules."), "Folded memory runs must show changes")
    need(foldedText.includes("Taken back."), "Undone run must say Taken back")
    need(foldedText.includes("Threads come back; removed folders do not, and their work is on origin."), "Threads Take back must explain folders do not come back and work is on origin")
    // Click Take back once -> armed confirmation via Sure (undo, folder, and threads all show Take back)
    const hasFolderUndo = await browser.evalPage<boolean>(`Boolean(document.querySelector('[data-routine="rt-mem-folder"] button'))`)
    need(hasFolderUndo, "Routine with folder.save must show Take back button")
    await browser.evalPage(`document.querySelector('[data-routine="rt-mem-1"] button')?.click()`)
    await Bun.sleep(50)
    const armedLabel = await browser.evalPage<string>(`document.querySelector('[data-routine="rt-mem-1"] button[data-armed]')?.textContent?.trim() ?? ""`)
    need(armedLabel === "Take this back?", `Expected Sure armed confirmation on Take back, got "${armedLabel}"`)

    async function checkThreadHistory() {
      const result = await browser.evalPage<string>(`(async () => {
        const card = document.querySelector('[data-schedule="threads"]');
        card.querySelector(".sched-server-settings").open = true;
        card.querySelector(".sched-fold:not(.sched-server-settings)").open = true;
        const row = id => card.querySelector('[data-routine="' + id + '"]');
        const partial = row("rt-partial");
        if (/T3 Code|sqlite3/i.test(card.innerText)) return "Technical project error in history";
        for (const id of ["rt-partial", "rt-empty"]) {
          if (row(id).querySelector(".why")?.textContent !== "Could not read the project list.") return "Wrong saved reason for " + id;
        }
        if (!card.querySelector(".sched-run-line").innerText.includes("Failed: Could not read the project list.")) return "Missing last failure";
        if (!card.querySelector('[data-server="delta"] .why').innerText.includes("Could not find the project list.")) return "Missing server reason";
        if (!partial.innerText.includes("Could not read the project list.") ||
            !partial.innerText.includes("Left one on delta: The project list has an unexpected format.")) return "Missing run details";
        for (const id of ["rt-empty", "rt-running", "rt-undone"]) {
          if (!row(id) || row(id).querySelector("button, .sched-undo-note")) return "Wrong eligibility for " + id;
        }
        if (!row("rt-threads-1").querySelector("button")) return "Missing completed action";
        if (!partial.querySelector(".sched-undo-note")?.innerText.includes("removed folders do not")) return "Missing folder warning";
        const button = partial.querySelector("button");
        if (button?.textContent.trim() !== "Take back") return "Missing partial action";
        const sent = [];
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function(data) {
          if (typeof data !== "string" || !data.startsWith("{")) return send.call(this, data);
          const msg = JSON.parse(data);
          if (msg.order === "routine.undo") sent.push(msg.id);
          else send.call(this, data);
        };
        try {
          button.click();
          await new Promise(resolve => setTimeout(resolve, 0));
          if (sent.length || button.textContent.trim() !== "Bring threads back?") return "First tap must ask";
          button.click();
          if (sent.length !== 1 || sent[0] !== "rt-partial") return "Second tap must undo only this run";
          return "ok";
        } finally {
          WebSocket.prototype.send = send;
        }
      })()`)
      need(result === "ok", result)
    }
    await checkThreadHistory()

    // Dismiss the open rule suggestion with "Keep my words" -> disappears from open suggestions
    await browser.evalPage(`[...document.querySelectorAll('.suggest-card[data-kind="rule"] button')].find(b => b.textContent?.trim() === "Keep my words")?.click()`)
    await browser.waitFor(`!document.querySelector('.suggest-card[data-kind="rule"]')`, "rule suggestion declined")

    // --- C. Drive the real server: toggle switch, change time, reload persistence, refuse wrong time, draft preserved during live updates ---

    // 1. Toggle "Tighten the memory" switch OFF, verify server updates, reload, still OFF; then turn back ON
    await browser.evalPage(`document.querySelector('[data-schedule="memory"] input[role="switch"]').click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="memory"]')?.hasAttribute("data-off")`, "memory schedule turned off")
    await browser.reload()
    await browser.waitFor(`document.querySelector('[data-schedule="memory"]')?.hasAttribute("data-off")`, "memory schedule still off after reload")
    await browser.evalPage(`document.querySelector('[data-schedule="memory"] input[role="switch"]').click()`)
    await browser.waitFor(`!document.querySelector('[data-schedule="memory"]')?.hasAttribute("data-off")`, "memory schedule turned back on")

    // 2. Open "Change time" on memory, verify natural quick preset pills, type a draft, trigger a live server update on ANOTHER schedule (threads switch), verify draft is NOT lost!
    await browser.evalPage(`[...document.querySelectorAll('[data-schedule="memory"] button')].find(b => b.textContent?.trim() === "Change time").click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="memory"] .sched-editor')`, "memory time editor")
    await browser.evalPage(`[...document.querySelectorAll('[data-schedule="memory"] .sched-preset')].find(b => b.textContent?.trim() === "Weekdays 08:00")?.click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]')?.value === "08:00" && [...document.querySelectorAll('[data-schedule="memory"] .sched-preset')].find(b => b.textContent?.trim() === "Weekdays 08:00")?.getAttribute("aria-pressed") === "true"`, "natural preset updates draft")
    await browser.evalPage(`(() => {
      const inp = document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, "04:15");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    // Trigger live update by toggling threads switch
    await browser.evalPage(`document.querySelector('[data-schedule="threads"] input[role="switch"]').click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="threads"]')?.hasAttribute("data-off")`, "threads toggled while memory editor open")
    const pausedCard = await browser.evalPage<string>(`document.querySelector('[data-schedule="threads"]').innerText`)
    need(!/Failed|Could not read/.test(pausedCard), "Paused cleanup should keep old automatic errors in history")
    need((pausedCard.match(/Paused/g) ?? []).length === 1, "Paused cleanup should label its status once")
    const draftAfterLive = await browser.evalPage<string>(`document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]')?.value ?? ""`)
    need(draftAfterLive === "04:15", `Live update overwrote typed time draft! Expected 04:15, got "${draftAfterLive}"`)
    // Restore threads switch ON
    await browser.evalPage(`document.querySelector('[data-schedule="threads"] input[role="switch"]').click()`)
    await browser.waitFor(`!document.querySelector('[data-schedule="threads"]')?.hasAttribute("data-off")`, "threads restored on")

    // Go offline while editing: the draft stays, Save waits for the connection, reconnect restores saving.
    await browser.cdp("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
    await browser.evalPage(`dispatchEvent(new Event("offline"))`)
    await browser.waitFor(`Boolean(document.querySelector(".sched-offline"))`, "offline notice while editing a schedule")
    const offlineDraft = await browser.evalPage<{ time: string; disabled: boolean }>(`({
      time: document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]')?.value ?? "",
      disabled: Boolean(document.querySelector('[data-schedule="memory"] .sched-editor button[type="submit"]')?.disabled),
    })`)
    need(offlineDraft.time === "04:15" && offlineDraft.disabled, `Offline must keep the schedule draft and wait: ${JSON.stringify(offlineDraft)}`)
    await browser.cdp("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await browser.evalPage(`dispatchEvent(new Event("online"))`)
    await browser.waitFor(`!document.querySelector(".sched-offline") && document.querySelector('[data-schedule="memory"] .sched-editor button[type="submit"]')?.disabled === false`,
      "reconnect restores Save while keeping draft", 20_000)
    need(await browser.evalPage(`document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]')?.value === "04:15"`),
      "Reconnect lost the offline schedule draft")

    // 3. Refuse a wrong time (invalid time zone AND invalid hours interval) -> Save disabled + error shown, stored value unchanged
    await browser.evalPage(`(() => {
      const tz = document.querySelector('[data-schedule="memory"] .sched-editor input[list="ichor-zones"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(tz, "Mars/Olympus");
      tz.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await Bun.sleep(60)
    const badTzState = await browser.evalPage<{ disabled: boolean; err: string }>(`({
      disabled: Boolean(document.querySelector('[data-schedule="memory"] .sched-editor button[type="submit"]')?.disabled),
      err: document.querySelector('[data-schedule="memory"] .sched-editor .why')?.textContent?.trim() ?? "",
    })`)
    need(badTzState.disabled && /time zone/i.test(badTzState.err), `Expected invalid time zone to be refused, got ${JSON.stringify(badTzState)}`)

    // Restore valid TZ, switch repeat to hours and enter 0 (invalid) -> refused
    await browser.evalPage(`(() => {
      const tz = document.querySelector('[data-schedule="memory"] .sched-editor input[list="ichor-zones"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(tz, "UTC");
      tz.dispatchEvent(new Event("input", { bubbles: true }));
      const sel = document.querySelector('[data-schedule="memory"] .sched-editor select:has(option[value="hours"])');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "hours");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    await Bun.sleep(50)
    await browser.evalPage(`(() => {
      const num = document.querySelector('[data-schedule="memory"] .sched-editor input[type="number"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(num, "0");
      num.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await Bun.sleep(50)
    const badHoursState = await browser.evalPage<{ disabled: boolean; err: string }>(`({
      disabled: Boolean(document.querySelector('[data-schedule="memory"] .sched-editor button[type="submit"]')?.disabled),
      err: document.querySelector('[data-schedule="memory"] .sched-editor .why')?.textContent?.trim() ?? "",
    })`)
    need(badHoursState.disabled && /hours/i.test(badHoursState.err), `Expected 0 hours to be refused, got ${JSON.stringify(badHoursState)}`)

    // Now set a valid time (At a time: 04:15), save, reload, and verify it persisted!
    await browser.evalPage(`(() => {
      const sel = document.querySelector('[data-schedule="memory"] .sched-editor select:has(option[value="hours"])');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "at");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    await Bun.sleep(50)
    await browser.evalPage(`(() => {
      const inp = document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, "04:15");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    await Bun.sleep(50)
    await browser.evalPage(`document.querySelector('[data-schedule="memory"] .sched-editor button[type="submit"]').click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="memory"] .sched-when-line')?.textContent?.includes("04:15")`, "memory time saved to 04:15")
    await browser.reload()
    await browser.waitFor(`document.querySelector('[data-schedule="memory"] .sched-when-line')?.textContent?.includes("04:15")`, "memory time still 04:15 after reload")

    // 4. Toggle gamma "Settle them too" ON and set days to 14, reload, verify persisted
    await browser.evalPage(`(() => {
      document.querySelector(".sched-server-settings").open = true;
      const row = document.querySelector('.sched-own-row[data-server="gamma"]');
      const days = row.querySelector('input[type="number"]');
      days.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(days, "14");
      days.dispatchEvent(new Event("input", { bubbles: true }));
      days.blur();
    })()`)
    await Bun.sleep(100)
    await browser.evalPage(`document.querySelector('.sched-own-row[data-server="gamma"] input[role="switch"]').click()`)
    await browser.waitFor(`document.querySelector('.sched-own-row[data-server="gamma"] input[role="switch"]')?.checked === true`, "gamma quiet enabled")
    await browser.reload()
    await browser.waitFor(`document.querySelector('.sched-own-row[data-server="gamma"] input[role="switch"]')?.checked === true`, "gamma quiet still enabled after reload")
    const gammaDaysAfterReload = await browser.evalPage<string>(`document.querySelector('.sched-own-row[data-server="gamma"] input[type="number"]')?.value ?? ""`)
    need(gammaDaysAfterReload === "14", `Expected gamma quiet days=14 after reload, got "${gammaDaysAfterReload}"`)

    // 4b. Change "Clear away threads" interval to every 4 hours, save, reload, verify persisted
    await browser.evalPage(`[...document.querySelectorAll('[data-schedule="threads"] button')].find(b => b.textContent?.trim() === "Change time").click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="threads"] .sched-editor')`, "threads time editor")
    await browser.evalPage(`(() => {
      const num = document.querySelector('[data-schedule="threads"] .sched-editor input[type="number"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(num, "4");
      num.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await Bun.sleep(50)
    await browser.evalPage(`document.querySelector('[data-schedule="threads"] .sched-editor button[type="submit"]').click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="threads"] .sched-when-line')?.textContent?.includes("Every 4 hours")`, "threads interval saved to Every 4 hours")
    await browser.reload()
    await browser.waitFor(`document.querySelector('[data-schedule="threads"] .sched-when-line')?.textContent?.includes("Every 4 hours")`, "threads interval still Every 4 hours after reload")

    // 4c. Add a new owner routine choosing workspace northbridge, verify it appears and Run now sends a message
    await browser.evalPage(`document.querySelector(".sched-create").click()`)
    await browser.waitFor(`!!document.querySelector(".routine-create[open]")`, "new routine dialog opens")
    await browser.evalPage(`(() => {
      const form = document.querySelector(".routine-create[open] .habit-form");
      const sel = form.querySelector('select:has(option[value="northbridge"])');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "northbridge");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      const wishInput = form.querySelector('input[placeholder="Tell me what is open"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(wishInput, "Summarize open PR checks");
      wishInput.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await Bun.sleep(50)
    await browser.evalPage(`document.querySelector(".routine-create[open] .habit-form").querySelector('button[type="submit"]').click()`)
    await browser.waitFor(`document.querySelector(".sched-page").innerText.includes("Summarize open PR checks")`, "new owner routine added")
    await browser.waitFor(`!document.querySelector(".routine-create[open]")`, "new routine dialog closes on save")

    await browser.evalPage(`(() => {
      const li = [...document.querySelectorAll(".sched-page .habit")].find(el => (el.textContent || "").includes("Summarize open PR checks"));
      const btn = [...li.querySelectorAll("button")].find(b => b.textContent?.trim() === "Run now");
      btn.click();
    })()`)
    await browser.waitFor(`(() => {
      const li = [...document.querySelectorAll(".sched-page .habit")].find(el => (el.textContent || "").includes("Summarize open PR checks"));
      return Boolean(li && /waiting for the God/i.test(li.textContent || ""));
    })()`, "owner routine Run now sent message")

    // Filter failed runs, then reach the creation form from the header.
    await browser.evalPage(`[...document.querySelectorAll(".sched-filters button")]
      .find(b => /needs attention/i.test(b.textContent)).click()`)
    const filtered = await browser.evalPage<string[]>(`[...document.querySelectorAll(".sched-card:not([hidden])")]
      .map(c => c.dataset.schedule)`)
    need(filtered.includes("threads"), "Thread cleanup failure should be visible in Needs attention")
    need(filtered.includes("learn"), "A successful workspace must not hide another workspace's failure from Needs attention")
    const retry = await browser.evalPage<string>(`(() => {
      const failure = document.querySelector('[data-schedule="learn"] .sched-workspace-failures');
      failure.open = true;
      return failure.innerText + " " + failure.querySelector("button").getAttribute("aria-label");
    })()`)
    need(/try again in ichor/i.test(retry) && retry.includes("Model timed out."), "A workspace failure should show its reason and offer a targeted retry")
    await browser.evalPage(`document.querySelector(".sched-create").click()`)
    await browser.waitFor(`document.activeElement?.matches(".routine-create .gk-sheet-close")`, "dialog close button receives focus")
    await browser.pressEscape()
    await browser.waitFor(`!document.querySelector(".routine-create[open]") && document.activeElement?.matches(".sched-create")`, "Escape closes the dialog and restores focus")
    need(await browser.evalPage(`/Needs attention/i.test(document.querySelector('.sched-filters [aria-selected="true"]')?.textContent)`),
      "Closing the dialog must leave the schedule filter selected")
    need(await browser.evalPage<boolean>(`location.pathname === "/settings/schedules" && Boolean(document.querySelector('.st-main[data-tab="schedules"] .sched-page[data-embedded]'))`),
      "desktop Schedules workflow stays inline in Settings > Schedules")

    // 5. Workspace settings shows "Routines and care" linking to #schedules and history (no .habit or .routines)
    await browser.navigate(`${srvA.url}/#w/ichor/setup/routines`)
    await browser.waitFor(`document.querySelector('.st-main[data-tab="routines"]')`, "workspace settings routines tab")
    const setupCheck = await browser.evalPage<{ hasLink: boolean; hasHist: boolean; hasHabits: boolean; hasRoutines: boolean }>(`({
      hasLink: Boolean(document.querySelector('a[href="#schedules"]')),
      hasHist: Boolean(document.querySelector('a[href="#w/ichor/history"]')),
      hasHabits: Boolean(document.querySelector(".habits, .habit")),
      hasRoutines: Boolean(document.querySelector(".routines")),
    })`)
    need(setupCheck.hasLink && setupCheck.hasHist && !setupCheck.hasHabits && !setupCheck.hasRoutines, `Unexpected workspace settings state: ${JSON.stringify(setupCheck)}`)

    // 6. Escape on #schedules goes back to home
    await browser.navigate(`${srvA.url}/#schedules`)
    await browser.waitFor(`document.querySelector(".sched-page .sched-card")`, "schedules before Escape")
    await browser.pressEscape()
    await browser.waitFor(`location.pathname === "/"`, "Escape leaves #schedules")

    // --- D. Phone measurements at 360px and 390px in dark & light (both #settings/schedules inline and standalone #schedules) ---
    const auditSchedulesPhone = async (url: string, hash: string, w: number, h: number, theme: "dark" | "light", label: string, checkFirstCardAboveFold: boolean) => {
      await browser.setViewport(w, h, true, theme)
      await browser.navigate(`${url}/?phone=${w}-${theme}-${hash.replace("/", "-")}#${hash}`)
      await browser.waitFor(`document.querySelector(".sched-page .sched-card")`, `${label} loaded`)
      await Bun.sleep(100)
      if (url === srvA.url && hash === "schedules" && theme === "dark") await checkThreadHistory()
      const res = await browser.evalPage<{
        overflow: boolean
        scrollW: number
        winW: number
        smallTargets: string[]
        smallFields: string[]
        firstCardVisible: boolean
        firstCardBottom: number
        tabbarTop: number
      }>(`(() => {
        const winW = window.innerWidth;
        const page = document.querySelector(".sched-page");
        const scrollW = Math.max(document.documentElement.scrollWidth, page ? page.scrollWidth : 0);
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
        const smallTargets = [];
        const smallFields = [];
        const sel = "button, .button, summary, select, textarea, input:not([type=hidden]):not([type=range]):not([type=file])";
        for (const el of document.querySelectorAll(".sched-page " + sel)) {
          if (inClosed(el) || el.closest(".sr-only")) continue;
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") continue;
          const isToggle = el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio");
          const box = isToggle ? (el.closest("label") || el) : el;
          const r = box.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const desc = box.tagName.toLowerCase() + "." + (box.className || "").toString().trim().split(/\\s+/)[0] + " (" + (box.getAttribute("aria-label") || box.textContent || "").trim().slice(0, 28) + ")";
          if (r.height < 43.5) smallTargets.push(desc + " h=" + Math.round(r.height));
          const isField = el.tagName === "SELECT" || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !isToggle);
          if (isField) {
            const fs = parseFloat(cs.fontSize);
            if (fs < 15.95) smallFields.push(desc + " fs=" + fs.toFixed(1));
          }
        }
        const firstCard = document.querySelector('.sched-card[data-schedule="memory"]');
        const sw = firstCard?.querySelector('input[role="switch"]');
        const runBtn = [...(firstCard?.querySelectorAll("button") || [])].find(b => /Run now|Running/i.test(b.textContent || ""));
        const tabbar = document.querySelector(".tabbar");
        const tabbarTop = tabbar ? tabbar.getBoundingClientRect().top : window.innerHeight;
        const swR = sw?.getBoundingClientRect();
        const runR = runBtn?.getBoundingClientRect();
        const firstCardVisible = Boolean(swR && runR && swR.top >= 0 && runR.bottom <= tabbarTop + 1);
        return {
          overflow: scrollW > winW + 1,
          scrollW,
          winW,
          smallTargets,
          smallFields,
          firstCardVisible,
          firstCardBottom: runR ? Math.round(runR.bottom) : 0,
          tabbarTop: Math.round(tabbarTop),
        };
      })()`)
      need(!res.overflow, `${label} (${w}x${h} ${theme}): horizontal overflow scrollWidth=${res.scrollW} > innerWidth=${res.winW}`)
      need(res.smallTargets.length === 0, `${label} (${w}x${h} ${theme}): targets < 44px: ${res.smallTargets.slice(0, 8).join("; ")}`)
      need(res.smallFields.length === 0, `${label} (${w}x${h} ${theme}): fields < 16px: ${res.smallFields.slice(0, 8).join("; ")}`)
      if (checkFirstCardAboveFold) {
        need(res.firstCardVisible, `${label} (${w}x${h} ${theme}): first card with switch & Run now must be visible without scrolling (runBottom=${res.firstCardBottom}, tabbarTop=${res.tabbarTop})`)
      }
    }

    // Dismiss remaining open skill suggestion on srvA so first card sits right at top for above-the-fold check too
    await browser.setViewport(1440, 900, false, "dark")
    await browser.navigate(`${srvA.url}/#schedules`)
    await browser.waitFor(`document.querySelector('.suggest-card[data-kind="skill"]')`, "skill suggestion visible")
    await browser.evalPage(`[...document.querySelectorAll('.suggest-card[data-kind="skill"] button')].find(b => b.textContent?.trim() === "No")?.click()`)
    await browser.waitFor(`!document.querySelector('.suggest-card[data-kind="skill"]')`, "skill suggestion declined")

    for (const [w, h] of [[360, 640], [390, 844]] as const) {
      for (const theme of ["dark", "light"] as const) {
        await auditSchedulesPhone(srvA.url, "settings/schedules", w, h, theme, "Settings > Schedules (20 routines + long names)", true)
        await auditSchedulesPhone(srvA.url, "schedules", w, h, theme, "Standalone Schedules (20 routines + long names)", true)
      }
    }

    // --- E. No workspace state (Server B) & offline notice ---
    await browser.clearCookies()
    await browser.setCookie("ichor", srvB.ownerToken, srvB.url)
    await auditSchedulesPhone(srvB.url, "settings/schedules", 360, 640, "dark", "Settings > Schedules (no workspace)", true)
    const emptyText = await browser.evalPage<string>(`document.querySelector(".sched-page").innerText`)
    need(emptyText.includes("Add a workspace first to create your own routines."), "No-workspace state should guide owner cleanly")

    // Stop server B and verify offline banner shows clearly without losing page
    srvB.app.kill("SIGTERM")
    await browser.waitFor(`Boolean(document.querySelector(".sched-offline"))`, "offline notice on Schedules")

    // Also verify 1440px desktop has no overflow on both inline Settings > Schedules and standalone #schedules
    await browser.clearCookies()
    await browser.setCookie("ichor", srvA.ownerToken, srvA.url)
    await browser.setViewport(1440, 900, false, "dark")
    for (const hash of ["settings/schedules", "schedules"]) {
      await browser.navigate(`${srvA.url}/?desk=${hash.replace("/", "-")}#${hash}`)
      await browser.waitFor(`document.querySelector(".sched-page .sched-card")`, `desktop ${hash}`)
      const deskOverflow = await browser.evalPage<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)
      need(!deskOverflow, `Desktop 1440px ${hash} must not scroll sideways`)
    }

    // --- E2. Combined Settings journey for Schedules, Skills and God's folder at 360/390/1440 ---
    const journeyProject = (id: string, name: string, extra: Partial<Project> = {}): Project => ({
      id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any",
      servers: [], push: "ask", models, ...extra,
    })
    for (const width of [360, 390, 1440]) {
      const mobile = width < 1000
      const height = width === 360 ? 740 : width === 390 ? 844 : 900
      const jnow = Date.now()
      const srvJourney = await startTestServer(join(tmp, `journey-${width}`), tmp, procs, put => {
        put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: jnow - 10_000 } satisfies User)
        put("project", journeyProject("cinder", "Cinder"))
        put("project", journeyProject("harbor", "Harbor"))
        put("settings", { id: "main", rent: { ...rentDefaults } } satisfies Settings)
        put("schedule", {
          id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" },
          from: jnow - 10_000, next: jnow + 3_600_000,
          places: { harbor: { waits: { since: jnow - 1_000, why: "Quest 12 is being built" } } },
        } satisfies Schedule)
      })
      try {
        const primary = (id: string) => `.st-side a:is([href="#settings/${id}"],[href="/settings/${id}"])`
        const tab = (id: string) => `.st-main[data-tab="${id}"]`
        const backToList = async () => {
          if (!mobile) return
          await hit(".st-back", width, "Back to settings list")
          await waitPath("/settings", `${width}px Settings list after Back`)
          await browser.waitFor(`Boolean(document.querySelector(".st-groups"))`, "Settings list visible")
        }
        const searchSettings = async (query: string, prefix: string) => {
          await fillField(".st-search input", query, width)
          const sel = `.st-hits a:is([href^="#${prefix}"],[href="/${prefix}"])`
          await browser.waitFor(`Boolean(document.querySelector(${JSON.stringify(sel)}))`, `${width}px Settings search ${query}`)
          await hit(sel, width, `Settings search ${query}`)
        }
        const reload = async () => {
          await browser.evalPage(`window.__beforeJourneyReload = true`)
          await browser.cdp("Page.reload", { ignoreCache: true })
          await browser.waitFor(`!window.__beforeJourneyReload && Boolean(document.querySelector(".app"))`, `${width}px reloaded`)
        }
        await browser.clearCookies()
        await browser.setCookie("ichor", srvJourney.ownerToken, srvJourney.url)
        await browser.setViewport(width, height, mobile, "dark")
        await browser.navigate(`${srvJourney.url}/?journey=${width}#w/harbor/chat`)
        await browser.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Harbor"`, `${width}px Harbor workspace chat`)
        await waitPath("/harbor/chat", `${width}px canonical Harbor chat`)
        if (mobile) {
          await hit('[data-nav="menu"]', width, "phone menu")
          await browser.waitFor(`Boolean(document.querySelector('[data-nav="settings"]'))`, `${width}px phone Settings shortcut`)
        }
        need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]'))`)),
          `${width}px menu must not keep Skills or Schedules shortcuts`)
        need(!(await browser.evalPage<boolean>(`[...document.querySelectorAll(".mn-foot button")].some(b => /^(Skills|Schedules)$/.test((b.textContent || "").trim()))`)),
          `${width}px menu footer must not show Skills or Schedules buttons`)
        await hit('[data-nav="settings"]', width, "Settings navigation")
        await waitPath("/settings", `${width}px Settings list`)
        await browser.waitFor(`Boolean(document.querySelector(".st-groups"))`, `${width}px Settings groups`)
        for (const id of ["folder", "skills", "schedules"]) {
          need(await browser.evalPage<boolean>(`Boolean(${q(primary(id))}?.getClientRects().length) && !${q(primary(id))}.closest(".st-more")`),
            `${width}px ${id} must be a primary Settings destination outside More settings`)
        }
        await checkSettingsStatus("skills", { summary: "No proposals waiting" }, `${width}px Settings Skills status`)
        const waiting = { summary: "Waiting", mark: "Waiting", tone: "you", label: "Schedule waiting for workspace" }
        await checkSettingsStatus("schedules", waiting, `${width}px Settings Schedules waiting status`)

        await searchSettings("local files", "settings/folder")
        await waitPath("/settings/folder/home", `${width}px folder search target`)
        await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="folder"] a:is([href="#folder/local/harbor"],[href="/folder/local/harbor"])'))`,
          `${width}px folder Settings preserves Harbor`)
        await backToList()

        await searchSettings("proposals", "settings/skills")
        await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="skills"] [data-skills] .si-search input')) && Boolean(document.querySelector('.st-main[data-tab="skills"] .si-health')) && !document.querySelector('.st-main[data-tab="skills"] a:is([href="#skills"],[href="/skills"])') && !document.querySelector('.st-main[data-tab="skills"] [aria-label="Back to Settings"]')`,
          `${width}px inline Skills Settings destination`)
        await backToList()

        await searchSettings("recurring wishes", "settings/schedules")
        const schedulesSearchPath = await browser.evalPage<string>("location.pathname")
        need(schedulesSearchPath.startsWith("/settings/schedules"), `${width}px Schedules search path, got ${schedulesSearchPath}`)
        await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="schedules"] .sched-page[data-embedded] .sched-card'))`, `${width}px inline Schedules mounted`)
        need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('.st-main[data-tab="schedules"] a:is([href="#schedules"],[href="/schedules"]), .st-main[data-tab="schedules"] .sched-back'))`)),
          `${width}px inline Schedules has no Open Schedules launcher or duplicate Back`)
        // Phones replace the list with the tab. Check the badge again when the list returns.
        await checkSettingsNote("schedules", "Schedule waiting for workspace.", false, `${width}px Schedules Settings tab live status`)
        if (!mobile) await checkSettingsStatus("schedules", waiting, `${width}px Schedules sidebar while open`)

        // Starter template prefills New routine dialog with Harbor workspace without creating a routine automatically.
        await browser.waitFor(`document.querySelectorAll('.st-main[data-tab="schedules"] .sched-template').length === 3`, `${width}px starter templates shown when no custom routines exist`)
        await hit('.st-main[data-tab="schedules"] .sched-template button', width, "Use template")
        await browser.waitFor(`Boolean(document.querySelector('.routine-create[open] .habit-form'))`, `${width}px template opened New routine dialog`)
        need(await browser.evalPage<boolean>(`document.querySelector('.routine-create[open] .habit-form select')?.value === "harbor" && Boolean(document.querySelector('.routine-create[open] .habit-form input[placeholder="Tell me what is open"]')?.value.trim())`),
          `${width}px template prefilled wish and preserved Harbor launch workspace`)
        await browser.pressEscape()
        await browser.waitFor(`!document.querySelector('.routine-create[open]')`, `${width}px Escape closes template dialog`)
        need(srvJourney.ts.docs("habit").length === 0, `${width}px using a template must not auto-create a routine`)

        // An unfinished inline schedule edit stays with its workspace through a Settings trip.
        await browser.evalPage(`[...document.querySelectorAll('[data-schedule="memory"] button')].find(b => b.textContent?.trim() === "Change time")?.click()`)
        await browser.waitFor(`Boolean(document.querySelector('[data-schedule="memory"] .sched-editor'))`, `${width}px memory editor`)
        await browser.evalPage(`(() => {
          const inp = document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, "05:20");
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
        })()`)
        await browser.waitFor(`document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]')?.value === "05:20"`, `${width}px edited time draft`)
        if (mobile) {
          await backToList()
          await hit(primary("schedules"), width, "reopen inline Schedules on phone")
        } else {
          await hit(primary("you"), width, "switch Settings tab on desktop")
          await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="you"]'))`, `${width}px switched to You tab`)
          await hit(primary("schedules"), width, "reopen inline Schedules on desktop")
        }
        await browser.waitFor(`document.querySelector('[data-schedule="memory"] .sched-editor input[type="time"]')?.value === "05:20"`,
          `${width}px unfinished time edit restored across Settings trip`)
        await browser.evalPage(`(() => { const el = document.activeElement; if (el && el.blur) el.blur() })()`)
        await browser.pressEscape()
        await waitPath("/settings", `${width}px Escape on inline Schedules returns to Settings list`)
        await browser.waitFor(`Boolean(document.querySelector(".st-groups"))`, `${width}px Settings list visible after Escape`)
        await checkSettingsStatus("schedules", waiting, `${width}px Settings Schedules waiting status after return`)

        await hit(primary("skills"), width, "primary Skills Settings link")
        await waitPath("/settings/skills", `${width}px Skills Settings tab`)
        await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="skills"] .sk-shell')) && Boolean(document.querySelector('.st-main[data-tab="skills"] [data-skills]')) && !document.querySelector('.st-main[data-tab="skills"] a:is([href="#skills"],[href="/skills"])') && !document.querySelector('.st-main[data-tab="skills"] [aria-label="Back to Settings"]')`,
          `${width}px Skills renders inline in Settings`)
        await browser.evalPage("history.back()")
        await waitPath("/settings", `${width}px browser Back from inline Skills returns to Settings`)
        await browser.evalPage("history.forward()")
        await waitPath("/settings/skills", `${width}px browser Forward returns to inline Skills`)
        await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="skills"] .sk-shell'))`, `${width}px inline Skills after browser Forward`)
        await reload()
        await waitPath("/settings/skills", `${width}px reload stays on inline Skills`)
        await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="skills"] .sk-shell')) && !document.querySelector('.st-main[data-tab="skills"] [aria-label="Back to Settings"]')`,
          `${width}px inline Skills restored after reload`)

        await browser.evalPage(`(() => { const el = document.activeElement; if (el && el.blur) el.blur() })()`)
        await browser.pressEscape()
        await waitPath("/settings", `${width}px Escape on Skills Settings tab`)

        let bookmarkN = 0
        for (const [target, path, ready, hasBack] of [
          ["#skills", "/skills", ".sk-shell", true],
          ["skills", "/skills", ".sk-shell", true],
          ["#schedules", "/schedules", ".sched-page", true],
          ["schedules", "/schedules", ".sched-page", true],
          ["#settings/folder", "/settings/folder", '.st-main[data-tab="folder"]', false],
          ["settings/skills", "/settings/skills", '.st-main[data-tab="skills"] .sk-shell', false],
          ["#settings/schedules", "/settings/schedules", '.st-main[data-tab="schedules"] .sched-page[data-embedded]', false],
        ] as const) {
          const stamp = `${width}-${bookmarkN++}`
          const url = target.startsWith("#")
            ? `${srvJourney.url}/?bookmark=${stamp}${target}`
            : `${srvJourney.url}/${target}?bookmark=${stamp}`
          await browser.navigate(url)
          await waitPath(path, `${width}px bookmark ${target} -> ${path}`)
          await browser.waitFor(`Boolean(document.querySelector(${JSON.stringify(ready)}))`, `${width}px bookmark ${target} content`)
          if (hasBack) {
            await browser.waitFor(`Boolean(document.querySelector('main [aria-label="Back to the menu"]')) && !document.querySelector('main [aria-label="Back to Settings"]')`,
              `${width}px bookmark ${target} has no Settings return`)
            await hit('main [aria-label="Back to the menu"]', width, `${target} Back to the menu`)
            await waitPath("/menu", `${width}px bookmark ${target} Back to menu`)
          }
        }

        for (const workspace of ["harbor", "cinder"]) {
          await browser.navigate(`${srvJourney.url}/?routines=${width}-${workspace}#w/${workspace}/setup/routines`)
          await waitPath(`/${workspace}/settings/routines`, `${width}px ${workspace} Routines and care`)
          await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="routines"]')) && Boolean(document.querySelector('.st-main[data-tab="routines"] a:is([href="#schedules"],[href="/schedules"])')) && Boolean(document.querySelector('.st-main[data-tab="routines"] a:is([href="#w/${workspace}/history"],[href="/${workspace}/history"])'))`,
            `${width}px ${workspace} Routines and care controls`)
          await hit('.st-main[data-tab="routines"] a:is([href="#schedules"],[href="/schedules"])', width, `${workspace} Open Schedules`)
          await waitPath("/schedules", `${width}px ${workspace} full Schedules`)
          await browser.waitFor(`document.querySelector(".sched-back")?.getAttribute("aria-label") === "Back to Settings"`, `${width}px ${workspace} Schedules Back to Settings`)
          await hit(".sched-back", width, `${workspace} Schedules Back`)
          await waitPath(`/${workspace}/settings/routines`, `${width}px ${workspace} Routines and care return`)
          await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="routines"]'))`, `${width}px ${workspace} Routines and care restored`)
        }
        console.log(`${width}px owner Settings journey passed: Harbor context, primary links/status, search, exact Back/Forward, reload, bookmarks, Escape and workspace Routines switching.`)
      } finally {
        srvJourney.app.kill("SIGTERM")
      }
    }

    // --- E3. Failed and both Waiting sources in Settings: workspace wait, retry wait, failure and clearing ---
    const statusNow = Date.now()
    const statusSrv = await startTestServer(join(tmp, "schedule-status-sources"), tmp, procs, put => {
      put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: statusNow - 10_000 } satisfies User)
      put("project", journeyProject("harbor", "Harbor"))
      put("settings", { id: "main", rent: { ...rentDefaults } } satisfies Settings)
      put("schedule", {
        id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" },
        from: statusNow - 100_000,
        places: { harbor: { waits: { since: statusNow - 10_000, why: "Quest 12 is being built" } } },
      } satisfies Schedule)
    })
    try {
      await browser.clearCookies()
      await browser.setCookie("ichor", statusSrv.ownerToken, statusSrv.url)
      await browser.setViewport(1440, 900, false, "dark")
      await browser.navigate(`${statusSrv.url}/#settings/schedules`)
      await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="schedules"]'))`, "status sources Settings tab")
      await checkSettingsStatus("schedules", {
        summary: "Waiting", mark: "Waiting", tone: "you", label: "Schedule waiting for workspace",
        note: "Schedule waiting for workspace.", bad: false,
      }, "Workspace wait source")
      const currentMemory = statusSrv.ts.get<Schedule>("schedule", "memory")!
      statusSrv.ts.seed("schedule", { ...currentMemory, places: {} })
      await checkSettingsStatus("schedules", { summary: "On Schedules" }, "Workspace wait clears")
      need(await browser.evalPage<boolean>(`!document.querySelector('.st-main[data-tab="schedules"] .st-note')`), "Cleared workspace wait removes the Settings note")

      statusSrv.ts.seed("routine", {
        id: "tidy-fail", project: "harbor", kind: "tidy", state: "failed", manual: true,
        at: statusNow + 10, ended: statusNow + 20, why: "Model timed out.",
      } satisfies Routine)
      await checkSettingsStatus("schedules", {
        summary: "Failed", mark: "Failed", tone: "bad", label: "Schedule failed",
        note: "Schedule failed.", bad: true,
      }, "Failed status")
      statusSrv.ts.seed("routine", {
        id: "tidy-ok", project: "harbor", kind: "tidy", state: "done", manual: true,
        at: statusNow + 30, ended: statusNow + 40, changes: ["Tightened one note."],
      } satisfies Routine)
      await checkSettingsStatus("schedules", { summary: "On Schedules" }, "Failure clears")
      need(await browser.evalPage<boolean>(`!document.querySelector('.st-main[data-tab="schedules"] .st-note')`), "Cleared failure removes the Settings note")

      statusSrv.ts.seed("routine", {
        id: "learn-retry", project: "harbor", kind: "improve", state: "interrupted", manual: true,
        at: statusNow + 50, ended: statusNow + 51, retryAt: statusNow + 300_000, why: "Ichor restarted during this run.",
      } satisfies Routine)
      await checkSettingsStatus("schedules", {
        summary: "Waiting", mark: "Waiting", tone: "quiet", label: "Schedule waiting to retry",
        note: "Schedule waiting to retry.", bad: false,
      }, "Retry wait source")
      statusSrv.ts.seed("routine", {
        id: "learn-ok", project: "harbor", kind: "improve", state: "done", manual: true,
        at: statusNow + 60, ended: statusNow + 61, changes: ["Learned one lesson."],
      } satisfies Routine)
      await checkSettingsStatus("schedules", { summary: "On Schedules" }, "Retry wait clears")
      need(await browser.evalPage<boolean>(`!document.querySelector('.st-main[data-tab="schedules"] .st-note')`), "Cleared retry wait removes the Settings note")
      console.log("Settings Schedules status sources passed: workspace wait, retry wait, failure and each clearing.")
    } finally {
      statusSrv.app.kill("SIGTERM")
    }

    // --- E4. Guest, Member and project Owner isolation, including direct links, search and permitted workspace controls ---
    const roleSrv = await startTestServer(join(tmp, "schedule-roles"), tmp, procs, put => {
      for (const user of [
        { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner" as const, at: min(5000) },
        { id: "guest-1", name: "Guest", email: "guest@example.invalid", role: "guest" as const, at: min(4000) },
        { id: "member-1", name: "Member", email: "member@example.invalid", role: "guest" as const, at: min(3000) },
        { id: "lead", name: "Lead", email: "lead@example.invalid", role: "guest" as const, at: min(2000) },
      ]) put("user", user satisfies User)
      put("project", journeyProject("cinder", "Cinder"))
      put("project", journeyProject("harbor", "Harbor", { members: ["member-1", "lead"], owners: ["lead"] }))
      put("settings", { id: "main", rent: { ...rentDefaults } } satisfies Settings)
      put("schedule", {
        id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" },
        from: now - 10_000, places: { harbor: { waits: { since: now - 1_000, why: "Owner only detail" } } },
      } satisfies Schedule)
    }, [
      { id: "member-1", email: "member@example.invalid" },
      { id: "lead", email: "lead@example.invalid" },
    ])
    try {
      const restrictedSelector = `Boolean(document.querySelector('a:is([href^="#settings/folder"], [href^="#settings/skills"], [href^="#settings/schedules"], [href^="/settings/folder"], [href^="/settings/skills"], [href^="/settings/schedules"], [href$="/setup/routines"], [href$="/settings/routines"]), [data-tab="folder"], [data-tab="skills"], [data-tab="schedules"], [data-tab="routines"], .sk-shell, .sched-page, .sched-create, nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]'))`
      for (const width of [360, 390, 1440]) {
        const mobile = width < 1000
        const height = width === 360 ? 740 : width === 390 ? 844 : 900
        await browser.setViewport(width, height, mobile, "dark")
        const openAs = async (token: string, suffix: string, hash: string) => {
          await browser.clearCookies()
          await browser.setCookie("ichor", token, roleSrv.url)
          await browser.navigate(`${roleSrv.url}/?role=${width}-${suffix}#${hash}`)
          // /live refuses accounts without a workspace before the app or Settings mounts.
          if (token === roleSrv.guestToken) {
            await browser.waitFor(`document.querySelector('[data-gate="nogod"] .gt-subtitle')?.textContent === "No God yet"`, `${width}px true guest gated at ${hash}`)
            return
          }
          // Restricted Settings tabs fall back to the permitted list, which loads after the app shell.
          const ready = hash.startsWith("settings/")
            ? `document.querySelector('.st-side a:is([href="#settings/you"],[href="/settings/you"])')`
            : `document.querySelector(".app")`
          await browser.waitFor(ready, `${width}px role ${suffix} ${hash}`)
        }
        // True guest: no workspace at all.
        for (const hash of ["schedules", "skills", "settings/schedules", "settings/skills", "settings/folder"]) {
          await openAs(roleSrv.guestToken, `guest-${hash.replaceAll("/", "-")}`, hash)
          need(await browser.evalPage<boolean>(`!document.querySelector(".app, .st-side, .st-search")`), `${width}px true guest reached the app at ${hash}`)
          need(!(await browser.evalPage<boolean>(restrictedSelector)),
            `${width}px true guest reached ${hash}`)
          need(!/Open Schedules|Open Skills|Schedule failed|Schedule waiting|proposals waiting/i.test(await browser.evalPage<string>("document.body.innerText")),
            `${width}px true guest saw owner status at ${hash}`)
        }
        // Workspace Member and project Owner: owner destinations hidden from links, search and direct routes.
        for (const [who, token] of [["member", roleSrv.extraTokens["member-1"]!], ["project-owner", roleSrv.extraTokens["lead"]!]] as const) {
          await openAs(token, `${who}-settings`, "settings")
          await browser.waitFor(`Boolean(document.querySelector(".st-side"))`, `${width}px ${who} Settings`)
          need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('a[href^="#settings/folder"], a[href^="#settings/skills"], a[href^="#settings/schedules"], nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]'))`)),
            `${width}px ${who} sees owner Settings or old menu shortcuts`)
          for (const query of ["folder", "proposals", "schedules", "nightly care"]) {
            await fillField(".st-search input", query, width)
            await browser.waitFor(`Boolean(document.querySelector(".st-hits, .st-none"))`, `${width}px ${who} search ${query}`)
            need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('.st-hits a[href^="#settings/folder"], .st-hits a[href^="#settings/skills"], .st-hits a[href^="#settings/schedules"]'))`)),
              `${width}px ${who} found owner destination searching "${query}"`)
          }
          for (const hash of ["settings/folder", "settings/skills", "settings/schedules"]) {
            await openAs(token, `${who}-${hash.replaceAll("/", "-")}`, hash)
            need(!(await browser.evalPage<boolean>(restrictedSelector)), `${width}px ${who} reached ${hash}`)
            need(!/Open Schedules|Open Skills|Schedule failed|Schedule waiting|proposals waiting/i.test(await browser.evalPage<string>("document.body.innerText")),
              `${width}px ${who} saw owner status at ${hash}`)
          }
          for (const hash of ["skills", "schedules"]) {
            await openAs(token, `${who}-${hash}`, hash)
            // A restricted address must reveal no more than an unknown one.
            await browser.waitFor(`document.querySelector('.app[data-page="missing"]:not([data-pending]) main [role="status"] .gt-subtitle')?.textContent === "That place is not here"`,
              `${width}px ${who} private fallback on ${hash}`)
            need(!/Schedule failed|Schedule waiting|proposals waiting/i.test(await browser.evalPage<string>("document.body.innerText")),
              `${width}px ${who} saw owner status at ${hash}`)
            need(!(await browser.evalPage<boolean>(restrictedSelector)), `${width}px ${who} opened ${hash} directly`)
          }
          await openAs(token, `${who}-routines`, "w/harbor/setup/routines")
          await browser.waitFor(`Boolean(document.querySelector(".st-page .st-side"))`, `${width}px ${who} workspace Settings fallback on direct routines`)
          need(!(await browser.evalPage<boolean>(restrictedSelector)),
            `${width}px ${who} reached owner Routines or exposed owner destinations`)
          need(!(await browser.evalPage<boolean>(`Boolean(document.querySelector('a:is([href="#schedules"],[href="/schedules"])'))`)),
            `${width}px ${who} got the owner Open Schedules link`)
          await openAs(token, `${who}-history`, "w/harbor/history")
          await browser.waitFor(`Boolean(document.querySelector(".hist-page"))`, `${width}px ${who} keeps workspace History access`)
          need(!(await browser.evalPage<boolean>(restrictedSelector)), `${width}px ${who} History exposes owner destinations`)
          await openAs(token, `${who}-memory`, "w/harbor/setup/memory")
          await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="memory"]'))`, `${width}px ${who} keeps workspace Memory controls`)
          need(!(await browser.evalPage<boolean>(restrictedSelector)), `${width}px ${who} Memory page exposes owner destinations`)
          if (who === "project-owner") {
            await openAs(token, "project-owner-people", "w/harbor/setup/people")
            await browser.waitFor(`Boolean(document.querySelector('.st-main[data-tab="people"]'))`, `${width}px project Owner keeps workspace People controls`)
            need(!(await browser.evalPage<boolean>(restrictedSelector)), `${width}px project Owner People page exposes owner destinations`)
          }
        }
        console.log(`${width}px role isolation passed: true guest gated, Member and project Owner keep History, Memory and workspace controls without Routines, Skills or Schedules owner access.`)
      }
    } finally {
      roleSrv.app.kill("SIGTERM")
    }

    for (const width of [360, 390, 1440]) await modelWorkflow(browser, width)

    async function verifyTakeBack(
      evalFn: BrowserSession["evalPage"], waitFn: BrowserSession["waitFor"], id: string, label: string,
    ) {
      const button = `document.querySelector('[data-routine="${id}"] button')`
      need(await evalFn(`${button}?.textContent.trim() === "Take back"`), `${label}: missing Take back on ${id}`)
      await evalFn(`(() => {
        window.__undoSent = [];
        window.__origSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function(data) {
          if (typeof data === "string" && data.startsWith("{")) {
            const msg = JSON.parse(data);
            if (msg.order === "routine.undo") { window.__undoSent.push(msg.id); return; }
          }
          return window.__origSend.call(this, data);
        };
        ${button}.click();
      })()`)
      try {
        await waitFn(`${button}?.textContent.trim() === "Bring threads back?"`, `${label}: confirm ${id}`)
        need(await evalFn("window.__undoSent.length === 0"), `${label}: first tap sent an order`)
        const sent = await evalFn<string[]>(`(() => { ${button}.click(); return window.__undoSent })()`)
        need(sent.length === 1 && sent[0] === id, `${label}: expected one undo for ${id}, got ${JSON.stringify(sent)}`)
      } finally {
        await evalFn("void (WebSocket.prototype.send = window.__origSend)")
      }
    }

    for (const state of ["waiting", "queued", "failed", "success", "independent"] as const) {
      const fixture = recoveryFixture(state)
      const srv = await startTestServer(join(tmp, state), tmp, procs, put => {
        put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: min(1000) } satisfies User)
        put("project", {
          id: "ichor", name: "Ichor", url: "https://example.invalid/ichor.git",
          branch: "main", rule: "any", servers: [], push: "alone", models,
        } satisfies Project)
        put("schedule", fixture.schedule)
        if (state === "independent") put("schedule", { ...fixture.schedule, id: "learn", on: true, last: undefined, said: undefined })
        for (const r of fixture.routines) put("routine", r)
      })
      await browser.clearCookies()
      await browser.setCookie("ichor", srv.ownerToken, srv.url)
      await browser.setViewport(1440, 900, false, "dark")
      await browser.navigate(`${srv.url}/#settings/schedules`)
      await browser.waitFor(`document.querySelector('.st-main[data-tab="schedules"] .sched-page[data-embedded] [data-routine="cut-2"]')`, `${state} Settings Schedules tab inline`)
      const attention = state === "failed" || state === "independent"
        ? { summary: "Failed", mark: "Failed", tone: "bad", label: "Schedule failed", note: "Schedule failed.", bad: true }
        : state === "success"
          ? { summary: "On Schedules" }
          : { summary: "Waiting", mark: "Waiting", tone: "quiet", label: "Schedule waiting to retry", note: "Schedule waiting to retry.", bad: false }
      await checkSettingsStatus("schedules", attention, `${state} Settings Schedules status`)
      if (state === "success") {
        need(await browser.evalPage<boolean>(`!document.querySelector('.st-main[data-tab="schedules"] .st-note')`),
          "Successful schedule status must clear the Settings note")
      }
      const result = await browser.evalPage<string>(`(() => {
        const state = ${JSON.stringify(state)};
        const card = document.querySelector('[data-schedule="threads"]');
        const pill = card.querySelector(".sched-pill");
        const expected = state === "failed" ? "Failed" : state === "success" ? "" : "Waiting";
        if ((pill?.textContent || "") !== expected) return "Wrong cleanup mark";
        if (state === "independent" && document.querySelector('[data-schedule="learn"] .sched-pill')?.textContent !== "Failed")
          return "Learn failure hidden";
        const [last, next] = card.querySelectorAll(".sched-run-line");
        if (!next.textContent.includes("18:00")) return "Regular next time missing";
        if (last.hasAttribute("data-failed") !== (state === "failed")) return "Wrong warning color";
        if (expected === "Waiting") {
          const interrupted = state === "waiting";
          const reason = interrupted ? "Ichor restarted during this run." : "Could not reach gamma.";
          if (!last.textContent.includes(reason + " Trying again at ") ||
              !last.textContent.includes(interrupted ? "12:12" : "12:14") || last.textContent.includes("Failed"))
            return "Wrong retry deadline";
        } else if (last.textContent.includes("Trying again")) return "Stale deadline";
        if (state === "failed" && !last.textContent.includes("Failed: Could not reach gamma.")) return "Final reason missing";
        if (state === "success" && (!last.textContent.includes("Cleared two finished threads.") || last.textContent.includes("Failed")))
          return "Stale summary after Run now";
        card.querySelector(".sched-server-settings").open = true;
        card.querySelector(".sched-fold:not(.sched-server-settings)").open = true;
        const row = id => card.querySelector('[data-routine="' + id + '"]');
        if (card.textContent.includes("before the agent began")) return "Old agent wording";
        for (const id of ["dec-26-0", "dec-26-3"]) {
          if (!row(id)?.textContent.includes("Ichor restarted during this run.") || row(id).dataset.state !== "failed")
            return "Lost December history";
        }
        if (row("cut-0").querySelector("button") || row("cut-1").querySelector("button")) return "Unconfirmed or undone action";
        const partial = row("cut-2");
        const failed = state === "queued" || state === "independent";
        const raw = failed ? "failed" : "interrupted";
        const status = failed ? "failed" : state === "waiting" ? "waiting" : "superseded";
        const expectedLabel = failed ? "failed · retrying" : state === "waiting" ? "interrupted · retrying" : "superseded";
        const label = partial.querySelector(".gk-tag-text")?.textContent;
        if (partial.dataset.state !== raw || partial.dataset.threadStatus !== status || label !== expectedLabel)
          return "Wrong cut-2 history: " + [partial.dataset.state, partial.dataset.threadStatus, label].join(", ");
        return "ok";
      })()`)
      need(result === "ok", `${state}: ${result}`)
      await verifyTakeBack(browser.evalPage, browser.waitFor, "cut-2", state)
      srv.app.kill("SIGTERM")
    }

    // --- F. Mixed thread history (>10 records, recovery projection, progressive disclosure, older Take back, Chromium + WebKit) ---
    {
      const startMixed = (engine: string, width: number) =>
        startTestServer(join(tmp, `mixed-${engine}-${width}`), tmp, procs, put => {
          const mixed = mixedThreadHistoryFixture()
          put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: min(1000) } satisfies User)
          put("project", {
            id: "ichor", name: "Ichor", url: "https://example.invalid/ichor.git",
            branch: "main", rule: "any", servers: [], push: "alone", models,
          } satisfies Project)
          put("schedule", mixed.schedule)
          for (const r of mixed.routines) put("routine", r)
        })
      const verifyMixed = async (
        evalFn: <T = any>(expr: string) => Promise<T>,
        waitFn: (expr: string, label: string) => Promise<void>,
        width: number,
        engine: string,
        ts: ReturnType<typeof fakeTs>,
      ) => {
        await waitFn(`document.querySelector('[data-schedule="threads"]')`, `${engine} ${width}px mixed card`)
        const step1 = await evalFn<string>(`(() => {
          const card = document.querySelector('[data-schedule="threads"]');
          const pill = card.querySelector(".sched-pill")?.textContent?.trim() || "";
          if (pill !== "Recovering") return "Expected Recovering pill, got " + pill;
          card.querySelector(".sched-fold:not(.sched-server-settings)").open = true;
          const initialCount = card.querySelectorAll("[data-routine]").length;
          if (initialCount !== 10) return "Expected 10 initial rows, got " + initialCount;
          const moreCount = card.querySelector(".sched-runs-count")?.textContent?.trim() || "";
          if (moreCount !== "Showing 10 of 15 runs") return "Unexpected count text: " + moreCount;
          const expandBtn = [...card.querySelectorAll(".sched-runs-more button")].find(b => /older runs/i.test(b.textContent || ""));
          if (!expandBtn) return "Missing progressive disclosure button";
          if (innerWidth < 760 && expandBtn.getBoundingClientRect().height < 43.5) return "Disclosure button < 44px on phone";
          expandBtn.click();
          return "ok";
        })()`)
        need(step1 === "ok", `${engine} ${width}px mixed thread history (initial): ${step1}`)
        await waitFn(`document.querySelectorAll('[data-schedule="threads"] [data-routine]').length === 15`, `${engine} ${width}px all 15 rows expanded`)
        const row = `document.querySelector('[data-routine="old-interrupted"]')`
        await evalFn(`${row}.scrollIntoView({ block: "center" })`)
        const pending = `${row}.querySelector(".sched-pending-note")`
        const visible = `${pending}?.getBoundingClientRect().height > 0 &&
          ${pending}.innerText.replace(/\\s+/g, " ").trim() === "Outcome not yet confirmed for Old Pending Quest on gamma."`
        await waitFn(visible, `${engine} ${width}px visible uncertainty on old-interrupted`)
        const step2 = await evalFn<string>(`(() => {
          const card = document.querySelector('[data-schedule="threads"]');
          const status = id => card.querySelector('[data-routine="' + id + '"]')?.dataset.threadStatus || "";
          if (status("dec-active-running") !== "recovering") return "Active zero-attempt run must be recovering";
          if (status("dec-active-2") !== "superseded") return "Predecessor of active run must be superseded";
          if (status("upd-await-0") !== "paused_for_update") return "Unrelated success must not recover upd-await-0";
          if (status("dec-rec-0") !== "recovered") return "Linked interrupted run dec-rec-0 must be recovered";
          if (status("dec-fail-exhausted") !== "failed") return "Exhausted failure must stay failed";
          if (status("old-interrupted") !== "unresolved") return "Old exhausted interruption must be unresolved";
          const oldRow = card.querySelector('[data-routine="old-interrupted"]');
          if (!oldRow.innerText.replace(/\\s+/g, " ").includes("Old Pending Quest")) return "Missing pendingThread uncertainty on old-interrupted";
          if (document.documentElement.scrollWidth > window.innerWidth + 1) return "Horizontal overflow at " + innerWidth + "px";
          return "ok";
        })()`)
        need(step2 === "ok", `${engine} ${width}px mixed thread history (expanded): ${step2}`)
        await verifyTakeBack(evalFn, waitFn, "old-interrupted", `${engine} ${width}px`)
        // Feed the result of restoring the confirmed thread. The unanswered one stays pending.
        const old = ts.get<Routine>("routine", "old-interrupted")!
        assert.equal(old.pendingThread?.thread, "pend-old")
        assert.equal(old.threads?.[0]?.thread, "old-th-14")
        ts.seed("routine", { ...old, threads: [], why: old.why + " Brought back 1 thread. Removed folders do not come back." })
        await waitFn(`${row}?.innerText.includes("Brought back 1 thread.") && !${row}.querySelector("button") && ${visible}`,
          `${engine} ${width}px restored confirmed thread with remaining uncertainty`)
        console.log(`PASS ${engine} ${width}px mixed cleanup history, pending settlement and confirmed Take back order`)
      }
      for (const [w, h, mobile] of [[360, 640, true], [390, 844, true], [1440, 900, false]] as const) {
        const srvMixed = await startMixed("chromium", w)
        try {
          await browser.clearCookies()
          await browser.setViewport(w, h, mobile, "dark")
          await browser.setCookie("ichor", srvMixed.ownerToken, srvMixed.url)
          await browser.navigate(`${srvMixed.url}/#schedules`)
          await verifyMixed(browser.evalPage, browser.waitFor, w, "chromium", srvMixed.ts)
        } finally {
          srvMixed.app.kill("SIGTERM")
        }
      }
      const wk = findWebKit()
      if (!wk.bin) {
        console.log(`SKIP Schedules WebKit mixed-history check: ${wk.why}`)
      } else {
        const wkBrowser = await WebKitBrowser.launch(wk.bin)
        try {
          for (const [w, h, mobile] of [[360, 640, true], [390, 844, true], [1440, 900, false]] as const) {
            const srvMixed = await startMixed("webkit", w)
            const handle = await wkBrowser.newPage()
            try {
              await handle.setViewport(w, h, "dark", false, mobile)
              await handle.setCookie("ichor", srvMixed.ownerToken, srvMixed.url)
              await handle.navigate(`${srvMixed.url}/#schedules`)
              // WebKit navigation restores fixed mobile layout even for a desktop viewport.
              if (!mobile) await handle.setViewport(w, h, "dark", false, false)
              await verifyMixed(handle.eval, handle.waitFor, w, "webkit", srvMixed.ts)
            } finally {
              srvMixed.app.kill("SIGTERM")
              await handle.close()
            }
          }
        } finally {
          await wkBrowser.close()
        }
      }
    }

    console.log("All schedules-page checks passed (routes, Settings destinations/status/bookmarks/role isolation at 360/390 touch and 1440 desktop, server persistence, wrong-time refusal, live/offline draft preservation, rule/skill cards, waits/skipped, Take back, own servers, 20 routines, no workspace, offline, 360/390px dark & light, 1440px). Settings journey and role isolation ran in Chromium only; Safari on a real iPhone was not tried.")
  } finally {
    await browser.close()
  }
} finally {
  await cleanup()
}

/** Real orders and persistence, with cached provider listings and no background engine.
 * Only the refused acknowledgement and historical worker evidence are simulated. */
async function modelWorkflow(browser: BrowserSession, width: number) {
  const home = join(tmp, "models-" + width)
  const now = Date.now()
  const high = FLASH_ANGEL + ":high"
  const direct = OPEN_CODE_FLASH + ":low"
  const api = API_FLASH + ":high"
  const fallbackRoute = "atelier/quill:medium"
  const missing = "codex/retired:high"
  const days = [1, 2, 3, 4, 5]
  const when = { days, at: "08:00" }
  const tz = "UTC"
  const text = "Review overnight deliveries"
  const oldText = "Check the previous delivery"
  const reason = "The selected routine model and effort need a current listing on an approved server."
  const workspaces = ["ichor", "bryta"]
  const allowed = { god: ["atelier/quill:medium"] }
  const srv = await startTestServer(home, tmp, procs, put => {
    put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: now })
    put("user", { id: "guest-1", name: "Guest", email: "guest@example.invalid", role: "guest", at: now })
    for (const id of workspaces) put("project", {
      id, name: id === "ichor" ? "Ichor" : "Bryta", url: "https://example.invalid/" + id + ".git",
      branch: "main", push: "ask", rule: "any", servers: [], models, allowed, fallback: "auto", members: ["guest-1"],
    } satisfies Project)
    const servers = ["beta-gods", "worker"]
    for (const id of servers) put("server", { id, ssh: null, on: true, ...(id === "beta-gods" && { only: "gods" }) })
    writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: servers.map(id => ({
      id, at: now, ok: true, more: 0, providers: [{
        id: "opencode", driver: "opencode", canRun: true, more: 0,
        models: [FLASH_ANGEL, OPEN_CODE_FLASH, API_FLASH].map(key => ({
          key, id: key.slice(9), name: "DeepSeek V4.1 Flash", maker: "DeepSeek",
          levels: ["low", "high"], optionId: "variant", favorite: false,
        })),
      }],
    })) }))
    for (const id of ["memory", "learn"] as const) put("schedule", {
      id, on: false, tz, when, from: now, ...(id === "memory" && { model: missing }),
    } satisfies Schedule)
    put("habit", {
      id: "previous", project: "ichor", text: oldText, by: "owner", on: false, tz, when,
      model: missing, at: now - 60000, last: now - 10000,
    } satisfies Habit)
    // Members can read past wishes in chat. Keep the current schedule text distinct from that shared history.
    const note = { project: "ichor", habit: "previous", text: "Check yesterday's release", from: "you", by: "owner", note: "done" } as const
    put("message", { ...note, id: "legacy", at: now - 40000 } satisfies Message)
    put("message", { ...note, id: "accepted", at: now - 30000, routineUsedModel: direct } satisfies Message)
    put("message", { ...note, id: "fallback-wish", at: now - 25000, routineRequestedModel: fallbackRoute, routineUsedModel: direct } satisfies Message)
    // Only the request snapshot and open state reach the owner while acceptance is unknown.
    put("message", { ...note, id: "launch-wish", at: now - 10000, note: "open", routineRequestedModel: high } satisfies Message)
    put("message", { ...note, id: "other-workspace", project: "bryta", at: now - 5000, routineUsedModel: api } satisfies Message)
    put("message", { ...note, id: "blocked", at: now - 20000, routineModel: high,
      became: { kind: "dropped", why: reason } } satisfies Message)
    const at = now - 30000
    put("routine", { id: "confirmed", project: "ichor", kind: "tidy", at, ended: at + 1000, state: "done",
      run: { model: api, thread: "confirmed", server: "worker", link: "", started: at, ended: at + 1000 },
    } satisfies Routine)
    put("routine", { id: "fallback-care", project: "ichor", kind: "tidy", at: at + 1000, ended: at + 2000, state: "done",
      routineRequestedModel: fallbackRoute,
      run: { model: api, thread: "fallback-care", server: "worker", link: "", started: at + 1000, ended: at + 2000 },
    } satisfies Routine)
    put("routine", { id: "launch-care", project: "ichor", kind: "tidy", at: at + 2000, ended: at + 2500, state: "done",
      routineLaunch: { server: "worker", branch: "main", title: "Tidy", model: high },
    } satisfies Routine)
    put("routine", { id: "blocked", project: "bryta", kind: "tidy", at, ended: at + 1000,
      state: "failed", routineModel: high, why: reason } satisfies Routine)
    put("routine", { id: "legacy", project: "bryta", kind: "tidy", at: at - 5000, state: "done" } satisfies Routine)
  })
  const { ts } = srv
  const { evalPage, waitFor } = browser
  const card = (id: string) => `document.querySelector('[data-schedule="${id}"]')`
  const habit = (wish: string) => `[...document.querySelectorAll(".habit")].find(h => h.querySelector(".habit-text")?.textContent === "${wish}")`
  const form = 'document.querySelector(".habit .habit-form, .routine-create[open] .habit-form")'
  const editor = (id: string) => `${card(id)}.querySelector(".sched-editor")`
  const read = (row: string) => evalPage<string>(`(${row}).innerText`)
  const button = (row: string, name: string) => `[...(${row}).querySelectorAll("button")].find(b => b.textContent.trim() === "${name}")`
  const expectOrder = async (expected: object) => {
    assert.deepEqual(await evalPage("window.ordersSent.splice(0)"), [expected], width + "px orders")
  }
  async function ready() {
    await waitFor(habit(oldText), "model fixture loaded")
    await evalPage(`(() => {
      window.ordersSent = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === "string" && data.startsWith("{")) {
          const { ack, ...body } = JSON.parse(data);
          if (["habit", "schedule", "schedule.run", "project"].includes(body.order)) {
            window.ordersSent.push(body);
            if (window.refuseSave) {
              const wrong = window.refuseSave;
              window.refuseSave = "";
              this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ack, wrong }) }));
              return;
            }
          }
        }
        return send.call(this, data);
      };
      window.fillField = (el, value) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
        el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      };
    })()`)
  }
  async function reload() {
    await browser.reload()
    await ready()
  }
  async function fit(row: string) {
    const issues = await evalPage<string[]>(`(() => {
      const root = (${row}), errors = [];
      for (const el of [document.documentElement, document.querySelector(".sched-page"), root]) {
        if (el.scrollWidth > el.clientWidth + 1) errors.push(el.className + " overflows");
      }
      for (const el of root.querySelectorAll("button, input, select, textarea, summary")) {
        const box = el.getBoundingClientRect();
        if (!box.width || !box.height || el.matches('[role="switch"]')) continue;
        if (box.left < -1 || box.right > innerWidth + 1 ||
            ((innerWidth < 760 || el.matches(".rm-picker-trigger") || el.closest(".habit-form")) && (box.height < 43.5 ||
              (el.matches("select,input,textarea") && parseFloat(getComputedStyle(el).fontSize) < 16))))
          errors.push(el.outerHTML.slice(0, 100));
      }
      return errors;
    })()`)
    assert.deepEqual(issues, [], width + "px " + row)
  }
  async function choose(root: string, value: string | null) {
    if (value === null) {
      await evalPage(`${button(root, "Use Flash first")}.click()`)
      await waitFor(`${root}.innerText.toLowerCase().includes("will use flash first")`, "clear draft")
    } else {
      const accounts = new Map([[high, "CLI Proxy"], [direct, "direct"], [api, "CLI Proxy API"]])
      await evalPage(`${root}.querySelector(".rm-picker-trigger").click()`)
      await waitFor('document.querySelector(".mp-row .mp-provider")', "Flash picker")
      const labels = await evalPage<string[]>('[...document.querySelectorAll(".mp-row .mp-provider")].map(p => p.textContent.trim())')
      for (const account of accounts.values()) {
        need(labels.includes("via OpenCode Go (" + account + ")"), "Missing Flash account " + account + " in " + JSON.stringify(labels))
      }
      await evalPage(`[...document.querySelectorAll(".mp-row .mp-provider")]
        .find(p => p.textContent.trim() === "via OpenCode Go (${accounts.get(value)})").closest(".mp-row").click()`)
      const level = `document.querySelector('.mp-level-btn[data-level="${value.split(":")[1]}"]')`
      await waitFor(level, "Flash thinking level")
      await evalPage(`${level}.click()`)
      await waitFor(`!document.querySelector(".mp-panel") && ${root}.querySelector(".rm-route-code")?.textContent === "${value}"`, "exact draft " + value)
    }
    await fit(root)
  }
  async function edit(id: string) {
    await evalPage(`${card(id)}.querySelector(".sched-actions button[aria-expanded]").click()`)
    await waitFor(editor(id), id + " editor")
  }
  async function submit(root: string, expected: object, refused = false) {
    const failure = "The routine model or effort is unavailable. Check its provider or choose another model."
    if (refused) await evalPage(`window.refuseSave = "${failure}"`)
    await evalPage(`(() => {
      const save = ${root}.querySelector('button[type="submit"]');
      save.click();
      save.click();
    })()`)
    if (refused) {
      await waitFor(`[...document.querySelectorAll(".rm-error")].some(e =>
        e.innerText.includes("${failure}") && e.innerText.includes("Choose an effort listed"))`, "actionable model refusal")
      await fit(root)
    } else await waitFor(`!${root}`, "saved editor closed")
    await expectOrder(expected)
  }
  async function run(row: string, id: string, done: string) {
    await waitFor(`(${row}).hasAttribute("data-off") && ${button(row, "Run now")}?.disabled === false`, "paused Run now")
    await evalPage(`(() => { const b = ${button(row, "Run now")}; b.click(); b.click() })()`)
    await waitFor(done, id + " manual dispatch")
    if (!id.startsWith("habit:")) await waitFor(`(${row}).innerText.includes("Run requested")`, id + " acknowledged")
    await expectOrder({ order: "schedule.run", id })
    need(await evalPage(`(${row}).hasAttribute("data-off")`), id + " resumed on manual run")
  }
  const previous = habit(oldText)
  const created = habit(text)
  const later = { days, at: "09:15" }
  const setTime = (root: string) => evalPage(`fillField(${root}.querySelector('input[type="time"]'), "09:15")`)
  const stored = (id: string) => ts.get<Schedule>("schedule", id)!
  const expand = (root: string) => evalPage(`(${root}).querySelectorAll("details").forEach(d => d.open = true)`)
  async function evidence(row: string, requested: string, confirmed: string) {
    const facts = await evalPage(`[...(${row}).querySelectorAll(".rm-fact")].map(f => {
      const dd = f.querySelector("dd");
      const pending = dd.querySelector(".rm-pending");
      return [f.querySelector("dt").textContent, pending ? pending.firstChild.textContent.trim() : (dd.querySelector("code")?.innerText ?? dd.innerText.trim())];
    })`)
    assert.deepEqual(facts, [["Requested", requested], ["Confirmed", confirmed]], row)
  }
  const invocation = (row: string, index = 0) => `(${row}).querySelectorAll(".rm-invocation")[${index}]`
  const savedRoute = (row: string) => evalPage(`(${row}).querySelector(".rm-saved-line code")?.innerText`)

  await browser.clearCookies()
  await browser.setViewport(width, width === 360 ? 640 : width === 390 ? 844 : 900, width < 760)
  await browser.setCookie("ichor", srv.guestToken, srv.url)
  await browser.navigate(srv.url + "/#schedules")
  await waitFor(`location.origin === "${srv.url}" && document.querySelector(".app .mn-rail")`, "member shell")
  need(await evalPage(`!document.querySelector(".sched-page, .sched-create, [data-nav='schedules'], [href='#schedules']")`), "Member saw owner controls")
  for (const value of [oldText, missing, high, direct, api]) {
    need(!await evalPage(`document.body.innerText.includes(${JSON.stringify(value)})`), `Member saw private schedule detail: ${value}`)
  }

  await browser.clearCookies()
  await browser.setCookie("ichor", srv.ownerToken, srv.url)
  await browser.navigate(srv.url + "/#schedules")
  await ready()
  await edit("threads")
  assert.doesNotMatch(await read(card("threads")), /model|effort|deepseek|flash first/i)
  need(await evalPage(`!${card("threads")}.querySelector(".rm-field, .rm-facts, .rm-saved-line")`), "Cleanup has model controls")
  assert.equal(await evalPage(`${editor("threads")}.querySelectorAll("select").length`), 1)
  await evalPage(`${button(card("threads"), "Close")}.click()`)

  await evalPage('document.querySelector(".sched-create").click()')
  await waitFor(form, "new routine")
  const createDefaultText = await read(form)
  need(createDefaultText.includes("Flash first"), "New routine picker must default to Flash first")
  need(/DeepSeek V4\.1 Flash via CLI Proxy is preferred when eligible/i.test(createDefaultText)
    && /ordinary workspace selection and fallback/i.test(createDefaultText), "New routine picker must explain Flash preference and fallback")
  await evalPage(`fillField(${form}.querySelector('select:has(option[value="ichor"])'), "ichor")`)
  await evalPage(`fillField(${form}.querySelector('input[placeholder="Tell me what is open"]'), "${text}")`)
  await evalPage(`fillField(${form}.querySelector("input[list]"), "UTC")`)
  await choose(form, high)
  const create = { order: "habit", project: "ichor", on: true, text, tz, when, model: high }
  await submit(form, create, true)
  assert.equal(ts.docs<Habit>("habit").length, 1)
  assert.equal(await evalPage(`${form}.querySelector('input[placeholder="Tell me what is open"]').value`), text)
  await submit(form, create)
  await waitFor(created, "created wish")
  await reload()
  await waitFor(created, "persisted wish")
  const added = ts.docs<Habit>("habit").filter(h => h.text === text)
  assert.equal(added.length, 1)
  const { id } = added[0]!
  assert.equal(added[0]!.model, high)
  assert.equal(await savedRoute(created), high)
  await evalPage(`${created}.querySelector('[role="switch"]').click()`)
  await waitFor(`${created}.hasAttribute("data-off")`, "paused wish")
  await expectOrder({ order: "habit", id, on: false })
  await run(created, "habit:" + id, `${created}.innerText.includes("Waiting for the God")`)
  await expand(created)
  await evidence(invocation(created), high, "Pending confirmation")
  await waitFor(`${button(created, "Edit")}?.disabled === false`, "manual dispatch acknowledged")
  const sent = ts.docs<Message>("message").filter(m => m.habit === id)
  assert.equal(sent.length, 1)
  need(sent[0]?.manualHabit && sent[0].routineModel === high && !sent[0].routineUsedModel, "Wrong manual request or invented confirmation")

  await evalPage(`${button(created, "Edit")}.click()`)
  await waitFor(form, "edit wish")
  await choose(form, api)
  const change = { order: "habit", id, text, tz, when }
  await submit(form, { ...change, model: api })
  await reload()
  await expand(created)
  assert.equal(await savedRoute(created), api)
  await evidence(invocation(created), high, "Pending confirmation")
  await evalPage(`${button(previous, "Edit")}.click()`)
  await waitFor(form, "unavailable wish")
  await waitFor(`/not currently listed/i.test(${form}.innerText)`, "missing wish route")
  await setTime(form)
  await submit(form, { order: "habit", id: "previous", text: oldText, tz, when: later })
  assert.equal(ts.get<Habit>("habit", "previous")?.model, missing)

  await edit("memory")
  await waitFor(`/not currently listed/i.test(${editor("memory")}.innerText)`, "missing memory route")
  await setTime(editor("memory"))
  const memory = { order: "schedule", id: "memory", tz, when: later }
  await submit(editor("memory"), memory)
  await reload()
  assert.equal(stored("memory").model, missing)
  for (const row of [previous, card("memory")]) {
    const saved = await read(row)
    need(saved.includes(missing) && saved.includes("09:15"), "Time edit lost unavailable choice: " + saved)
  }
  await expand(previous)
  assert.equal(await evalPage(`(${previous}).querySelectorAll(".rm-invocation").length`), 5)
  need(await evalPage(`(${invocation(previous)}).hasAttribute("data-open") && ${button(previous, "Run now")}.disabled`), "Open wish must prevent a duplicate run")
  await evidence(invocation(previous), high, "Pending confirmation")
  await evidence(invocation(previous, 1), high, "Not recorded")
  await evidence(invocation(previous, 2), fallbackRoute, direct)
  await evidence(invocation(previous, 3), "Ordinary default", direct)
  await evidence(invocation(previous, 4), "Not recorded", "Not recorded")
  const history = await read(previous)
  need(history.includes(reason) && history.includes("Choose an effort listed"), "Blocked wish needs recovery guidance")

  await edit("memory")
  await choose(editor("memory"), direct)
  await submit(editor("memory"), { ...memory, model: direct }, true)
  assert.equal(stored("memory").model, missing)
  await submit(editor("memory"), { ...memory, model: direct })
  await edit("learn")
  await choose(editor("learn"), high)
  await submit(editor("learn"), { order: "schedule", id: "learn", tz, when, model: high })
  await reload()
  for (const [key, model] of [["memory", direct], ["learn", high]] as const) {
    assert.equal(stored(key).model, model)
    assert.equal(await savedRoute(card(key)), model)
  }
  assert.equal(ts.get<Habit>("habit", id)?.model, api)
  await expand(card("memory"))
  const record = (key: string) => `document.querySelector('[data-routine="${key}"]')`
  await evidence(record("launch-care"), high, "Pending confirmation")
  await evidence(record("fallback-care"), fallbackRoute, api)
  await evidence(record("confirmed"), "Ordinary default", api)
  await evidence(record("blocked"), high, "Not recorded")
  await evidence(record("legacy"), "Not recorded", "Not recorded")
  const blocked = await read(record("blocked"))
  need(blocked.includes(reason) && blocked.includes("Choose an effort listed"), "Blocked care needs recovery guidance")
  await fit(card("memory"))
  // No notes or fresh learning sources. Both real orders record the requested
  // route for each workspace without ever starting a worker.
  for (const [key, kind, model] of [["memory", "tidy", direct], ["learn", "improve", high]] as const) {
    const before = ts.docs<Routine>("routine").filter(r => r.kind === kind).length
    await run(card(key), key, `${card(key)}.querySelectorAll("[data-routine]").length === ${before + 2}`)
    await reload()
    const manual = ts.docs<Routine>("routine").filter(r => r.manual && r.kind === kind)
    assert.deepEqual(manual.map(r => r.project).sort(), ["bryta", "ichor"])
    await expand(card(key))
    for (const r of manual) {
      need(r.routineModel === model && !r.run, "Empty workspace substituted a model")
      const group = await evalPage(`${record(r.id)}.closest(".sched-runs-ws").querySelector("h4").textContent`)
      assert.equal(group.toLowerCase(), r.project)
      await evidence(record(r.id), model, "Not recorded")
    }
  }
  await edit("memory")
  await choose(editor("memory"), null)
  await submit(editor("memory"), { ...memory, model: null })
  await evalPage(`${button(created, "Edit")}.click()`)
  await waitFor(form, "clear wish")
  await choose(form, null)
  await submit(form, { ...change, model: null })
  await reload()
  assert.equal(stored("memory").model, undefined)
  assert.equal(stored("learn").model, high)
  assert.equal(stored("threads").model, undefined)
  assert.equal(ts.get<Habit>("habit", id)?.model, undefined)
  for (const row of [created, card("memory")]) {
    assert.equal(await evalPage(`(${row}).querySelector(".rm-saved-line span").innerText`), "Flash first")
    await expand(row)
    await fit(row)
  }
  await evidence(record("confirmed"), "Ordinary default", api)
  await evidence(record("fallback-care"), fallbackRoute, api)
  await evidence(invocation(created), high, "Pending confirmation")
  await expand(previous)
  await evidence(invocation(previous), high, "Pending confirmation")
  await evidence(invocation(previous, 2), fallbackRoute, direct)
  await evidence(invocation(previous, 3), "Ordinary default", direct)
  for (const project of workspaces) {
    const saved = ts.get<Project>("project", project)!
    assert.deepEqual(saved.models, models)
    assert.deepEqual(saved.allowed, allowed)
    assert.equal(saved.fallback, "auto")
  }
  srv.app.kill("SIGTERM")
  console.log(`PASS Schedules ${width}px browser: create, refused saves, edit, reload, clear, unavailable time edits, independent Flash accounts and effort, unchanged workspace defaults, paused manual wish, memory and Learn dispatch, confirmed/blocked/unconfirmed/legacy history fixtures, cleanup exclusion, guest isolation and layout.`)
}
