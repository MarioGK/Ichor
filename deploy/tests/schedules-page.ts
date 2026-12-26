/**
 * Tests for the Schedules page (`src/web/schedules.tsx`, `src/web/schedules.css`, `src/web/habits.tsx`,
 * `src/web/suggestion.tsx`, `src/web/settings.tsx`, `src/web/game/menu.tsx`):
 * - Pure route & SSR checks (#schedules owner-only, Escape target, SuggestionCard for rule & skill, no <Habits/RoutineRow in settings)
 * - Live real server + Chromium checks with throwaway ICHOR_HOME and ICHOR_EMPTY=1:
 *   1. Built-in cards (Tighten the memory, Learn, Clear away threads): switch, change time, reload persistence, refuse wrong time
 *   2. Typing in time editor is not lost when live server data arrives
 *   3. Waiting and skipped notices shown immediately; folded last runs with changes, failure reason, Take back with Sure (and threads note)
 *   4. Clear away threads own-server quiet thread count, error reason, "Settle them too" switch & days persistence
 *   5. Open care suggestion cards at top of page ("rule" and "skill"), buttons sending suggestion order
 *   6. Owner routines grouped by workspace, Run now, last-run `became` quest link, adding a routine picking workspace
 *   7. Settings "Routines and care" links to #schedules and history (no second list); menu entry with wait/failed mark
 *   8. Guest isolation: guest gets neither menu entry nor #schedules page
 *   9. Phone layout at 360px and 390px in dark & light: zero sideways scroll, every button/switch/field >= 44px, fields >= 16px,
 *      first card with switch & Run now visible without scrolling, long names, 20 routines, no workspace, offline, and 1440px desktop
 */
import { fakeTs } from "../fake-ts.ts"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Habit, Message, Project, Quest, Routine, Schedule, Server, Settings, User } from "../../src/types.ts"
import { escapeTarget } from "../../src/web/atlas/route.ts"
import { canSee, parseRoute, resolveRouteName } from "../../src/web/routes.ts"
import { scheduleStatus } from "../../src/web/schedule-status.ts"
import { recoveryFixture } from "../schedule-recovery-fixture.ts"
import { SuggestionCard } from "../../src/web/suggestion.tsx"
import { findChromium } from "../logo-shots.ts"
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
  need(!/<Habits\b|RoutineRow|order\("care"/.test(settingsSrc), "src/web/settings/tabs/routines.tsx must not contain <Habits, RoutineRow, or order('care')")
  need(settingsSrc.includes("Routines and care") && settingsSrc.includes('href="#schedules"'), "src/web/settings/tabs/routines.tsx must link Routines and care to #schedules")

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
  console.log("Chromium not installed; skipping browser checks in schedules-page.ts.")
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
  const waitFor = async (expr: string, label: string, ms = 10_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evalPage<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(35)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  return {
    cdp,
    evalPage,
    waitFor,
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
      await Bun.sleep(60)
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
  return { url, ownerToken, guestToken, app, ts }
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
    // --- A. Guest isolation: guest sees neither menu entry nor #schedules page ---
    await browser.setViewport(1440, 900, false, "dark")
    await browser.setCookie("ichor", srvA.guestToken, srvA.url)
    await browser.navigate(`${srvA.url}/#schedules`)
    await browser.waitFor(`document.querySelector(".mn-rail")`, "guest app shell")
    await Bun.sleep(150)
    const guestCheck = await browser.evalPage<{ hasSchedPage: boolean; hasSchedMenu: boolean; hash: string }>(`({
      hasSchedPage: Boolean(document.querySelector(".sched-page")),
      hasSchedMenu: [...document.querySelectorAll(".mn-foot button")].some(b => (b.textContent || "").includes("Schedules")),
      hash: location.hash,
    })`)
    need(!guestCheck.hasSchedPage, "Guest visiting #schedules must NOT see the Schedules page")
    need(!guestCheck.hasSchedMenu, "Guest must NOT see a Schedules entry in the menu")

    // --- B. Owner on desktop 1440px: menu mark, open care cards, built-ins, own servers, habits, settings link, Escape ---
    await browser.clearCookies()
    await browser.setCookie("ichor", srvA.ownerToken, srvA.url)
    await browser.navigate(`${srvA.url}/#schedules`)
    await browser.waitFor(`document.querySelector(".sched-page .sched-card")`, "owner schedules page")
    await Bun.sleep(150)

    // Verify no forbidden words ("T3 Code", "Chat") appear anywhere on the Schedules page
    const pageText = await browser.evalPage<string>(`document.querySelector(".sched-page").innerText`)
    need(!/T3 Code/i.test(pageText), `Schedules page must never mention "T3 Code"`)
    need(!/\bChat\b/.test(pageText), `Schedules page must never use the word "Chat"`)

    // Menu shows Schedules with a small mark (Failed/Waiting)
    const menuMark = await browser.evalPage<{ present: boolean; mark: string }>(`(() => {
      const btn = [...document.querySelectorAll(".mn-foot button")].find(b => (b.textContent || "").includes("Schedules"));
      return { present: Boolean(btn), mark: btn?.querySelector("[data-mark]")?.textContent?.trim() || "" };
    })()`)
    need(menuMark.present && (menuMark.mark === "Failed" || menuMark.mark === "Waiting"), `Expected Schedules menu entry with Failed/Waiting mark, got ${JSON.stringify(menuMark)}`)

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

    // 2. Open "Change time" on memory, type a draft, trigger a live server update on ANOTHER schedule (threads switch), verify draft is NOT lost!
    await browser.evalPage(`[...document.querySelectorAll('[data-schedule="memory"] button')].find(b => b.textContent?.trim() === "Change time").click()`)
    await browser.waitFor(`document.querySelector('[data-schedule="memory"] .sched-editor')`, "memory time editor")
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
      const sel = document.querySelector('[data-schedule="memory"] .sched-editor select');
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
      const sel = document.querySelector('[data-schedule="memory"] .sched-editor select');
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
      const sel = form.querySelector("select");
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "northbridge");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      const inputs = [...form.querySelectorAll('input:not([type="time"]):not([type="number"]):not([list])')];
      const wishInput = inputs[1];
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
      return Boolean(li && (li.textContent || "").includes("waiting for the God"));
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
    await browser.evalPage(`document.querySelector('.sched-back').click()`)
    await browser.waitFor(`location.pathname === "/menu"`, "desktop Schedules Back returns to the menu")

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

    // --- D. Phone measurements at 360px and 390px in dark & light ---
    const auditSchedulesPhone = async (url: string, w: number, h: number, theme: "dark" | "light", label: string, checkFirstCardAboveFold: boolean) => {
      await browser.setViewport(w, h, true, theme)
      await browser.navigate(`${url}/#schedules`)
      await browser.waitFor(`document.querySelector(".sched-page .sched-card")`, `${label} loaded`)
      await Bun.sleep(100)
      if (url === srvA.url && theme === "dark") await checkThreadHistory()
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
        await auditSchedulesPhone(srvA.url, w, h, theme, "Schedules (20 routines + long names)", true)
      }
    }

    // --- E. No workspace state (Server B) & offline notice ---
    await browser.clearCookies()
    await browser.setCookie("ichor", srvB.ownerToken, srvB.url)
    await auditSchedulesPhone(srvB.url, 360, 640, "dark", "Schedules (no workspace)", true)
    const emptyText = await browser.evalPage<string>(`document.querySelector(".sched-page").innerText`)
    need(emptyText.includes("Add a workspace first to create your own routines."), "No-workspace state should guide owner cleanly")

    // Stop server B and verify offline banner shows clearly without losing page
    srvB.app.kill("SIGTERM")
    await browser.waitFor(`Boolean(document.querySelector(".sched-offline"))`, "offline notice on Schedules")

    // Also verify 1440px desktop has no overflow
    await browser.clearCookies()
    await browser.setCookie("ichor", srvA.ownerToken, srvA.url)
    await browser.setViewport(1440, 900, false, "dark")
    await browser.navigate(`${srvA.url}/#schedules`)
    await browser.waitFor(`document.querySelector(".sched-page .sched-card")`, "desktop schedules")
    const deskOverflow = await browser.evalPage<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)
    need(!deskOverflow, "Desktop 1440px Schedules page must not scroll sideways")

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
      await browser.navigate(`${srv.url}/#schedules`)
      await browser.waitFor(`document.querySelector('[data-routine="cut-2"]')`, state)
      const result = await browser.evalPage<string>(`(() => {
        const state = ${JSON.stringify(state)};
        const card = document.querySelector('[data-schedule="threads"]');
        const menu = [...document.querySelectorAll(".mn-foot button")].find(b => b.textContent.includes("Schedules"));
        const mark = menu?.querySelector("[data-mark]");
        const pill = card.querySelector(".sched-pill");
        const expected = state === "failed" ? "Failed" : state === "success" ? "" : "Waiting";
        if (!menu || (mark?.textContent || "") !== (state === "independent" ? "Failed" : expected)) return "Wrong menu mark";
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
        const undo = partial.querySelector("button");
        const historyState = state === "queued" || state === "independent" ? "failed" : "interrupted";
        if (!partial.textContent.includes(historyState) || undo?.textContent !== "Take back") return "Missing partial Take back";
        undo.click();
        return "ok";
      })()`)
      need(result === "ok", `${state}: ${result}`)
      await browser.waitFor(`document.querySelector('[data-routine="cut-2"] button')?.textContent === "Bring threads back?"`, "confirm interrupted cleanup")
      srv.app.kill("SIGTERM")
    }

    console.log("All schedules-page checks passed (routes, guest isolation, server persistence, wrong-time refusal, live draft preservation, rule/skill cards, waits/skipped, Take back, own servers, 20 routines, no workspace, offline, 360/390px dark & light, 1440px).")
  } finally {
    await browser.close()
  }
} finally {
  await cleanup()
}
