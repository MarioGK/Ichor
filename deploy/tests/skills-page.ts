/**
 * Checks for the Skills page (#skills) and Servers agent/join controls (#servers):
 * - Route table, guest/member isolation, Escape navigation
 * - Production bundle audit proving zero code of src/agents.ts or src/skills.ts enters the client page
 * - Static SSR rendering of every state (off, offline, loading, empty, waiting + diff, bad, foreign TerraScale/workspace,
 *   away server with last look, 36 skills cards vs table, Take into the library confirmation & refusal, .invalid never shown,
 *   add-server one-line code, expired line, joined state, agent statuses, rented without install, folded join log, plain words)
 * - Real headless Chromium check (when findChromium() finds Chromium, else skipped with a message):
 *   starts real src/main.ts with empty ICHOR_HOME, ICHOR_EMPTY=1, and NO ICHOR_DEV (real production bundle + CSP),
 *   replaces /live via CDP script injection (no extra packages), verifies interactive flows (lazy load, Accept sends shown hash,
 *   skillsRev reload, Take confirmation & refusal, Add server line + clipboard fallback + auto-joined + no localStorage + revoke),
 *   measures 360/390/1440 px in dark & light media (0 overflow, nothing covered, >=44px targets, >=16px fields), and saves shots.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { AgentJoinEntry } from "../../src/agents.ts"
import { bundleWeb } from "../../src/bundle.ts"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { SkillRow, SkillsView } from "../../src/skills.ts"
import type { Project, Server } from "../../src/types.ts"
import { escapeTarget } from "../../src/web/workspace-view.ts"
import { Menu } from "../../src/web/game/menu.tsx"
import { agentStatusText, Servers, visibleSsh } from "../../src/web/game/servers.tsx"
import type { State } from "../../src/web/live.ts"
import { canSee, parseRoute, resolveRouteName } from "../../src/web/routes.ts"
import { groupSkills, SKILL_STATE_WORD, SkillComparison, SkillsContent } from "../../src/web/skills.tsx"
import { findChromium } from "../logo-shots.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function checkNoGitJargon(html: string, label: string) {
  const text = html.replace(/<[^>]+>/g, " ")
  const forbidden = text.match(/\b(commits?|push(?:ed|ing)?|branch(?:es)?|repositor(?:y|ies)|hash(?:es)?|sha|reverts?|merg(?:e|ed|ing))\b/gi)
  need(!forbidden, `${label}: found Git jargon in visible text: ${forbidden?.join(", ")}`)
}

const NOW = Date.parse("2026-12-25T18:00:00Z")
const HASH_WAITING = "a".repeat(64)
const HASH_WAITING_CHANGED = "b".repeat(64)
const HASH_TAKE = "c".repeat(64)
const HASH_SAME = "d".repeat(64)

function makeRichSkillsView(count = 36): SkillsView {
  const servers: SkillsView["servers"] = [
    { id: "gamma", rented: false, online: true, at: NOW - 60_000 },
    { id: "delta", rented: false, online: false, at: NOW - 15 * 60_000, why: "Connection timed out." },
    { id: "a37-01", rented: true, online: true, at: NOW - 30_000 },
  ]
  const skills: SkillRow[] = [
    {
      name: "show-proof",
      description: "Always attach real command output and pictures as proof.",
      library: true,
      accepted: false,
      waiting: {
        hash: HASH_WAITING,
        who: "the God of Ichor",
        why: "Propose proof checklist skill",
        at: NOW - 300_000,
        changed: false,
      },
      on: [
        { server: "gamma", state: "waiting", ours: false },
        { server: "delta", state: "unknown", ours: false, why: "Connection timed out." },
        { server: "a37-01", state: "waiting", ours: false },
      ],
    },
    {
      name: "phone-audit",
      description: "Check every changed page at 360 and 390 px with touch.",
      library: true,
      accepted: true,
      waiting: {
        hash: HASH_WAITING_CHANGED,
        who: "the God of Ichor",
        why: "Add keyboard overlap reminder",
        at: NOW - 180_000,
        changed: true,
      },
      on: [
        { server: "gamma", state: "different", ours: true, hash: HASH_SAME },
        { server: "delta", state: "unknown", ours: false, why: "Connection timed out." },
        { server: "a37-01", state: "same", ours: true, hash: HASH_SAME },
      ],
    },
    {
      name: "broken-link-skill",
      description: "Has an unsafe symbolic link inside its folder.",
      library: true,
      accepted: false,
      bad: "Refused: contains a symbolic link.",
      on: [
        { server: "gamma", state: "missing", ours: false },
        { server: "delta", state: "unknown", ours: false, why: "Connection timed out." },
        { server: "a37-01", state: "missing", ours: false },
      ],
    },
    {
      name: "terrascale-ts-sdk",
      description: "Write type-safe TypeScript with the TerraScale SDK.",
      library: false,
      accepted: false,
      on: [
        { server: "gamma", state: "same", ours: false, by: "TerraScale/workspace", hash: HASH_TAKE },
        { server: "delta", state: "unknown", ours: false, why: "Connection timed out." },
        { server: "a37-01", state: "missing", ours: false },
      ],
    },
    {
      name: "shared-style",
      description: "Consistent dark forged layout rules.",
      library: true,
      accepted: true,
      on: [
        { server: "gamma", state: "same", ours: true, hash: HASH_SAME },
        { server: "delta", state: "same", ours: true, hash: HASH_SAME },
        { server: "a37-01", state: "same", ours: true, hash: HASH_SAME },
      ],
    },
    {
      name: "shared-notes-with-an-unusually-long-name-to-check-wrapping-01",
      description: "Team notes shared across all servers.",
      library: true,
      accepted: true,
      on: [
        { server: "gamma", state: "same", ours: true, hash: HASH_SAME },
        { server: "delta", state: "same", ours: true, hash: HASH_SAME },
        { server: "a37-01", state: "same", ours: true, hash: HASH_SAME },
      ],
    },
  ]

  // Fill up to `count` skills (like gamma's 36 TerraScale/workspace skills) to verify large lists.
  for (let i = skills.length; i < count; i++) {
    const n = String(i + 1).padStart(2, "0")
    skills.push({
      name: `terrascale-helper-${n}`,
      description: `Helper skill ${n} kept by TerraScale/workspace on gamma.`,
      library: false,
      accepted: false,
      on: [
        { server: "gamma", state: "same", ours: false, by: "TerraScale/workspace", hash: HASH_TAKE },
        { server: "delta", state: "unknown", ours: false, why: "Connection timed out." },
        { server: "a37-01", state: "missing", ours: false },
      ],
    })
  }

  return {
    state: "ok",
    looked: NOW - 45_000,
    servers,
    skills,
  }
}

function makeServersFixture(now = NOW): State {
  const models = { god: "c/o", leader: "c/o", party: "c/s", judge: "c/o", helper: "c/h" }
  const proj: Project = {
    id: "p-ichor",
    name: "Ichor",
    url: "https://example.invalid/ichor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  }
  const servers: Server[] = [
    {
      id: "gamma",
      ssh: "gamma.invalid",
      on: true,
      load: { at: now - 10_000, online: true, cores: 16, load1: 2.4, freeGb: 40, totalGb: 64, diskGb: 180, turns: 1 },
      agent: { joined: now - 86_400_000, connected: true, seen: now - 5_000, version: "v1", only: true },
    },
    {
      id: "delta",
      ssh: "delta.invalid",
      on: true,
      load: { at: now - 600_000, online: false, cores: 8, load1: 0, freeGb: 0, totalGb: 32, diskGb: 90 },
      agent: {
        joined: now - 72_000_000,
        connected: false,
        seen: now - 900_000,
        only: true,
        why: "Update failed to connect; kept the previous version.",
      },
    },
    {
      id: "north",
      ssh: "ops@north",
      on: true,
      load: { at: now - 20_000, online: true, cores: 8, load1: 1.2, freeGb: 14, totalGb: 32, diskGb: 120, turns: 0 },
    },
    {
      id: "a37-01",
      ssh: null,
      on: true,
      load: { at: now - 15_000, online: true, cores: 4, load1: 0.5, freeGb: 10, totalGb: 16, diskGb: 40, turns: 0 },
      rented: { instance: "ins-a37-01", state: "awake", made: now - 1_800_000 },
      agent: { joined: now - 1_700_000, connected: true, seen: now - 10_000 },
    },
  ]
  return {
    state: "open",
    seen: true,
    wrong: "",
    note: "",
    me: { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: now - 10_000_000 },
    store: { kind: "sqlite", ok: true },
    home: { state: "ok", pending: 0, failed: [] },
    skillsWaiting: 2,
    speech: false,
    here: {},
    update: false,
    first: {},
    version: "test",
    hellos: 1,
    project: [proj],
    room: [],
    quest: [],
    task: [],
    leader: [],
    tavern: [],
    user: [{ id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: now - 10_000_000 }],
    message: [],
    media: [],
    server: servers,
    routine: [],
    habit: [],
    schedule: [],
    todo: [],
    settings: [{ id: "main", rent: { ...rentDefaults }, home: "git@example.invalid:owner/ichor-home.git" }],
  }
}

// ==========================================================================
// 1. ROUTES, GUEST/MEMBER ISOLATION, ESCAPE
// ==========================================================================

{
  const parsed = parseRoute("#skills")
  need(parsed.matched && parsed.name === "skills" && parsed.at === "skills", `Expected #skills route, got ${JSON.stringify(parsed)}`)
  need(canSee("skills", false, false), "Owner must be able to see #skills")
  need(!canSee("skills", true, false), "Guest must NOT be able to see #skills")
  need(!canSee("servers", true, false), "Guest must NOT be able to see #servers")
  need(!canSee("skills", false, true), "Member must NOT be able to see #skills")
  need(resolveRouteName(parsed, true, { project: true }) === "home", "Guest opening #skills must fall back to home")
  need(resolveRouteName(parseRoute("#servers"), true, { project: true }) === "home", "Guest opening #servers must fall back to home")
  need(escapeTarget(parsed, false, "") === "", "Escape on #skills must leave the page like #servers")
}

// ==========================================================================
// 2. CLIENT BUNDLE ISOLATION (NO src/agents.ts OR src/skills.ts CODE IN BUILT PAGE)
// ==========================================================================

{
  const built = await bundleWeb({ dev: false })
  const forbiddenServerMarkers = [
    "agents.db",
    "skills.db",
    "ICHOR_AGENT_PROGRAM",
    "ICHOR_AGENT_PING_MS",
    "mv --exchange",
    "flock -w 120",
    "bun:sqlite",
    "runOnAgent",
    "TAKE_READ_SCRIPT",
    "BRING_SCRIPT",
    "SCAN_SCRIPT",
  ]
  for (const [path, file] of built) {
    if (!path.endsWith(".js") && !path.endsWith(".html") && path !== "/") continue
    const content = await file.body.text()
    for (const marker of forbiddenServerMarkers) {
      need(!content.includes(marker), `Client bundle artifact ${path} leaked server code marker "${marker}"!`)
    }
  }
}

// ==========================================================================
// 3. STATIC SSR RENDERING OF ALL STATES (MENU, SKILLS, SERVERS)
// ==========================================================================

{
  const live = makeServersFixture()

  // 3a. Menu: owner sees Skills beside Servers with waiting badge; guest sees neither; member sees Servers only.
  const ownerMenu = renderToStaticMarkup(createElement(Menu, { route: parseRoute("#skills"), live, tasks: [], now: NOW }))
  const iSrv = ownerMenu.indexOf(">Servers<")
  const iSkl = ownerMenu.indexOf(">Skills<")
  need(iSrv > 0 && iSkl > iSrv, "Owner menu must show Skills beside Servers")
  need(ownerMenu.includes('aria-label="2 waiting"'), "Owner menu must show waiting skills count badge")

  const guestLive: State = { ...live, me: { id: "u-g", name: "Guest", email: "g@example.invalid", role: "guest", at: NOW }, project: [], server: [] }
  const guestMenu = renderToStaticMarkup(createElement(Menu, { route: parseRoute("#menu"), live: guestLive, tasks: [], now: NOW }))
  need(!guestMenu.includes(">Skills<") && !guestMenu.includes(">Servers<"), "Guest menu must show neither Skills nor Servers")

  const memberLive: State = { ...live, me: { id: "u-m", name: "Member", email: "m@example.invalid", role: "member", at: NOW } }
  const memberMenu = renderToStaticMarkup(createElement(Menu, { route: parseRoute("#menu"), live: memberLive, tasks: [], now: NOW }))
  need(memberMenu.includes(">Servers<") && !memberMenu.includes(">Skills<"), "Member menu must not show Skills")

  // 3b. Skills states: off, offline, loading, empty.
  const offHtml = renderToStaticMarkup(createElement(SkillsContent, { view: { state: "off", servers: [], skills: [] } }))
  need(offHtml.includes("turned off") && offHtml.includes('href="#settings/folder"'), "Library-off state must link to folder settings")
  checkNoGitJargon(offHtml, "skills off")

  const offlineHtml = renderToStaticMarkup(createElement(SkillsContent, {
    view: { state: "offline", why: "Could not reach remote.", servers: [], skills: [] },
    offline: true,
    onLook: () => {},
  }))
  need(offlineHtml.includes("No connection to Ichor") && offlineHtml.includes("Could not reach the library"), "Offline state must show calm banners")
  checkNoGitJargon(offlineHtml, "skills offline")

  const loadingHtml = renderToStaticMarkup(createElement(SkillsContent, { loading: true }))
  need(loadingHtml.includes("Loading skills"), "Loading state missing")

  const emptyHtml = renderToStaticMarkup(createElement(SkillsContent, { view: { state: "ok", servers: [], skills: [] } }))
  need(emptyHtml.includes("No skills yet") && emptyHtml.includes('href="#folder"'), "Empty skills state must link to God's folder")
  checkNoGitJargon(emptyHtml, "skills empty")

  // 3c. Rich Skills state: waiting at top with diff, all 6 state words, foreign kept-by, bad skill, away server,
  //     take confirmation + refusal reason, search input, folded Same everywhere, cards vs table.
  const richView = makeRichSkillsView(36)
  const grouped = groupSkills(richView.skills, "")
  need(grouped.waiting.length === 2, `Expected 2 waiting skills, got ${grouped.waiting.length}`)
  need(grouped.same.some(s => s.name === "shared-style") && grouped.same.some(s => s.name.startsWith("shared-notes")),
    "Accepted skills matching all allowed servers must fold into Same everywhere")
  need(grouped.differs.some(s => s.name === "broken-link-skill") && grouped.differs.some(s => s.name === "terrascale-ts-sdk"),
    "Bad and differing/server-only skills must appear in the first group")

  const cardProps = {
    view: richView,
    layout: "cards" as const,
    texts: {
      "phone-audit": {
        name: "phone-audit",
        hash: HASH_WAITING_CHANGED,
        files: [{ path: "SKILL.md", was: "Check 360px.\n", text: "Check 360px.\nCheck open keyboard.\n" }],
      },
    },
    takeOpen: "terrascale-ts-sdk",
    takeErrors: { "terrascale-ts-sdk": "Refused: this skill contains text that looks like a key or secret." },
    onLook: () => {},
    onRead: () => {},
    onAccept: () => {},
  }
  const inventory = renderToStaticMarkup(createElement(SkillsContent, cardProps))
  need(inventory.includes("Skills &amp; MCP") && inventory.includes("Find project") && inventory.includes("List models"), "Owner inventory includes both read checks")
  need(!inventory.includes("sk-table") && !inventory.includes("sk-cards"), "Load the large server comparison only on demand")
  const cardsHtml = inventory + renderToStaticMarkup(createElement(SkillComparison, { ...cardProps, grouped }))

  const iWait = cardsHtml.indexOf("Inbox")
  const iDiff = cardsHtml.indexOf("Differs or needs attention")
  const iFold = cardsHtml.indexOf("Same everywhere")
  need(iWait > 0 && iDiff > iWait && iFold > iDiff, "Order must be: Waiting for you -> Differs -> Same everywhere")
  need(cardsHtml.includes("<ul class=\"sk-cards\">") && !cardsHtml.includes("<table"), "Phone layout must use cards and never a table")
  need(cardsHtml.includes('type="search"') && cardsHtml.includes("Search skills"), "Search field must show when there are many skills")
  for (const word of Object.values(SKILL_STATE_WORD)) {
    need(cardsHtml.includes(word), `Skills view must show state word "${word}"`)
  }
  need(cardsHtml.includes("kept by TerraScale/workspace"), "Foreign skill must show 'kept by TerraScale/workspace'")
  need(!cardsHtml.includes("sk-where") && !cardsHtml.includes("Own servers only"), "Obsolete server controls")
  need(cardsHtml.includes("all servers, including Agent 37 rentals"), "Explain the scope of acceptance")
  need(cardsHtml.includes("Yes, take into the library") && cardsHtml.includes("Refused: this skill contains text that looks like a key or secret."),
    "Take into the library confirmation and refusal reason missing")
  need(cardsHtml.includes("delta") && cardsHtml.includes("last looked"), "Away server must show last look time")
  need(cardsHtml.includes("Cannot be brought") && cardsHtml.includes("symbolic link"), "Bad skill must show reason")
  need(cardsHtml.includes("Check open keyboard.") && cardsHtml.includes("What changed"), "Changed waiting skill reader must show diff")
  need(cardsHtml.includes('<details class="sk-fold">'), "Same-everywhere skills must be folded in <details>")
  checkNoGitJargon(cardsHtml, "skills cards")

  const tableHtml = renderToStaticMarkup(createElement(SkillComparison, { view: richView, grouped, layout: "table" }))
  need(tableHtml.includes('<table class="sk-table">'), "Desktop layout must render skills-by-server table")
  need(!tableHtml.includes("Where it may go") && !tableHtml.includes("sk-where"), "Desktop targeting controls remain")
  checkNoGitJargon(tableHtml, "skills table")

  // 3d. Servers page: .invalid never shown, agent statuses, agent.why, agent.only warning, rented has no Install button,
  //     Add server line + countdown + one sentence + folded pairing, expired line, joined state, folded Who joined.
  need(visibleSsh("gamma.invalid") === undefined && visibleSsh("GAMMA.INVALID") === undefined, "visibleSsh must hide .invalid")
  need(visibleSsh("ops@north") === "ops@north", "visibleSsh must keep real SSH names")
  need(agentStatusText(live.server[0]!, NOW) === "Ichor agent connected", "Connected agent status mismatch")
  need(agentStatusText(live.server[1]!, NOW)?.startsWith("Ichor agent not connected, last seen "), "Disconnected agent status mismatch")
  need(agentStatusText(live.server[2]!, NOW) === "Automatic agent setup", "No-agent own server status mismatch")
  need(agentStatusText(live.server[3]!, NOW) === "Ichor agent connected", "Connected rented agent status mismatch")

  const joins: AgentJoinEntry[] = [
    { server: "gamma", at: NOW - 86_400_000, from: "10.0.0.5", host: "gamma-box", via: "owner" },
    { server: "old-box", at: NOW - 172_800_000, from: "10.0.0.9", host: "old-box", via: "owner", revoked: NOW - 3_600_000 },
  ]
  const lineText = "curl -fsS https://ichor.example/agent/install | ICHOR_CODE=testcode123 bash"
  const serversHtml = renderToStaticMarkup(createElement(Servers, {
    live,
    tasks: [],
    now: NOW,
    joins,
    initialCode: { server: "newbox", line: lineText, until: NOW + 9 * 60_000 },
  }))
  need(!serversHtml.includes(".invalid"), "Servers page must NEVER show an ssh name ending in .invalid")
  need(serversHtml.includes("Ichor agent connected"), "Servers page missing connected agent state")
  need(serversHtml.includes("Ichor agent not connected, last seen "), "Servers page missing disconnected agent state")
  need(serversHtml.includes("Automatic agent setup"), "Servers page missing automatic setup state")
  need(serversHtml.includes("Update failed to connect; kept the previous version."), "Servers page missing agent.why note")
  need(serversHtml.includes("Ichor cannot reach this server while the agent is away."), "Servers page missing agent.only away notice")
  need(!serversHtml.includes("Install the agent") && serversHtml.includes("Take the key back"), "Normal servers need only a Revoke button for their agent")
  need(serversHtml.includes(lineText) && serversHtml.includes("Works once. Needs Bun, and must not run as root."), "Servers page missing one-line code or note")
  need(serversHtml.includes("Works for 9 min."), "Servers page missing countdown")
  need(serversHtml.includes("Pair without SSH"), "Servers page missing folded pairing form")
  need(serversHtml.includes("Who joined") && serversHtml.includes("gamma-box") && serversHtml.includes("Key taken back"), "Servers page missing folded join log")

  // Verify rented machine gets NO Install button even when it has no agent.
  const noAgentRented: State = {
    ...live,
    server: [{ id: "a37-02", ssh: null, on: true, rented: { instance: "ins-2", state: "awake", made: NOW - 60_000 } }],
  }
  const rentedOnlyHtml = renderToStaticMarkup(createElement(Servers, { live: noAgentRented, tasks: [], now: NOW }))
  need(!rentedOnlyHtml.includes("Install the agent"), "Rented machines must never get an Install the agent button")

  const expiredHtml = renderToStaticMarkup(createElement(Servers, {
    live,
    tasks: [],
    now: NOW,
    initialCode: { server: "newbox", line: lineText, until: NOW - 1_000 },
  }))
  need(expiredHtml.includes("has expired") && expiredHtml.includes("New line"), "Expired install line must show New line")

  const joinedHtml = renderToStaticMarkup(createElement(Servers, {
    live,
    tasks: [],
    now: NOW,
    initialCode: { server: "gamma", line: lineText, until: NOW + 60_000, joined: true },
  }))
  need(joinedHtml.includes("gamma has joined") && !joinedHtml.includes(lineText), "Joined state must show 'gamma has joined' and hide the line")
}

console.log("Static SSR, route, guest, .invalid, and bundle isolation checks passed.")

// ==========================================================================
// 4. REAL HEADLESS CHROMIUM CHECKS (REAL BUNDLE + CSP + MOCKED /live SOCKET)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in deploy/tests/skills-page.ts. Safari on a real iPhone was not tried.")
  process.exit(0)
}

const shotsFlagIdx = process.argv.indexOf("--shots")
const shotsDir = shotsFlagIdx >= 0 && process.argv[shotsFlagIdx + 1]
  ? resolve(process.argv[shotsFlagIdx + 1]!)
  : join(process.env.HOME || homedir() || tmpdir(), "ichor", "shots", "skills-page")
mkdirSync(shotsDir, { recursive: true })

const tmp = mkdtempSync("/tmp/ichor-skills-page-browser-")
const ichorHome = join(tmp, "ichor")
mkdirSync(ichorHome, { recursive: true })

const appPort = freePort()
const baseUrl = `http://127.0.0.1:${appPort}`

// Start real src/main.ts with empty ICHOR_HOME, ICHOR_EMPTY=1, and NO ICHOR_DEV (real bundle + CSP!).
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: REPO,
  stdout: "pipe",
  stderr: "pipe",
  env: {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: ichorHome,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_PORT: String(appPort),
    ICHOR_ORIGIN: baseUrl,
    ICHOR_OWNER: "owner@example.invalid",
    ICHOR_EMPTY: "1",
  },
})

let chrome: ReturnType<typeof Bun.spawn> | undefined
let cdpWs: WebSocket | undefined
const savedShots: string[] = []

try {
  await started(`${baseUrl}/health`, app.exited)
  const key = readFileSync(join(ichorHome, "key"), "utf8").trim()
  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")

  chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "pipe", stderr: "pipe" })

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("Chromium CDP start timeout")), 15_000)
    ;(async () => {
      const r = (chrome!.stderr as ReadableStream<Uint8Array>).getReader()
      while (true) {
        const { value, done } = await r.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) {
          clearTimeout(timer)
          res(m[1]!)
          while (!(await r.read()).done) {}
          return
        }
      }
      clearTimeout(timer)
      rej(new Error(`Chromium exited early: ${buf}`))
    })()
  })

  cdpWs = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  cdpWs.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    }
  }
  await new Promise<void>((ok, fail) => {
    cdpWs!.onopen = () => ok()
    cdpWs!.onerror = () => fail(new Error("CDP WebSocket error"))
  })

  const sendRaw = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<T>((ok, fail) => {
      const id = nextId++
      pending.set(id, { ok, fail })
      cdpWs!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })

  const { targetId } = await sendRaw<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await sendRaw<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(method: string, params: Record<string, unknown> = {}) => sendRaw<T>(method, params, sessionId)

  await cdp("Page.enable")
  await cdp("Runtime.enable")

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) {
      throw new Error(`Page eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    }
    return r.result?.value as T
  }
  const waitFor = async (expr: string, label: string, ms = 12_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try {
        if (await evalPage<boolean>(`Boolean(${expr})`)) return
      } catch {}
      await Bun.sleep(30)
    }
    console.log(await evalPage(`window.__pageErrors`))
    throw new Error(`Timed out waiting for: ${label}`)
  }

  const richSkills = makeRichSkillsView(36)
  for (const id of ["a37-02", "a37-03", "a37-04", "a37-05"]) {
    richSkills.servers.push({ id, rented: true, online: false, why: "Asleep." })
    for (const row of richSkills.skills) row.on.push({ server: id, state: "unknown", ours: false, why: "Asleep." })
  }
  const fixture = makeServersFixture(Date.now())
  const mockJoins: AgentJoinEntry[] = [
    { server: "gamma", at: Date.now() - 86_400_000, from: "10.0.0.5", host: "gamma-box", via: "owner" },
    { server: "delta", at: Date.now() - 72_000_000, from: "10.0.0.6", host: "delta-box", via: "owner" },
  ]
  const mockCodeLine = `curl -fsS ${baseUrl}/agent/install | ICHOR_CODE=onetimecode987 bash`

  // Inject /live WebSocket replacement + CSP/error collector before any app script loads.
  const mockInitScript = `(() => {
    window.__pageErrors = [];
    window.__cspErrors = [];
    window.__sentOrders = [];
    window.addEventListener("error", e => window.__pageErrors.push(e.message || "error"));
    window.addEventListener("unhandledrejection", e => window.__pageErrors.push(String(e.reason || "rejection")));
    document.addEventListener("securitypolicyviolation", e => window.__cspErrors.push(e.violatedDirective + ":" + (e.blockedURI || "inline")));

    try {
      if ("serviceWorker" in navigator && navigator.serviceWorker) {
        Object.defineProperty(navigator.serviceWorker, "register", { value: () => new Promise(() => {}), configurable: true });
      }
    } catch {}

    const ROLE = () => new URLSearchParams(location.search).get("mockRole") || sessionStorage.getItem("__mockRole") || "owner";
    const BASE_DOCS = ${JSON.stringify({
      project: fixture.project,
      server: fixture.server,
      user: fixture.user,
      settings: fixture.settings,
      quest: [],
      task: [],
      leader: [],
      tavern: [],
      room: [],
      message: [],
      media: [],
      routine: [],
      habit: [],
      schedule: [],
      todo: [],
    })};
    let SKILLS_VIEW = ${JSON.stringify(richSkills)};
    const JOINS = ${JSON.stringify(mockJoins)};
    const CODE_LINE = ${JSON.stringify(mockCodeLine)};

    const RealWS = window.WebSocket;
    let activeSock = null;
    window.__pushLive = msg => {
      if (activeSock && activeSock.onmessage) {
        activeSock.onmessage({ data: JSON.stringify(msg) });
      }
    };
    window.__setSkillsView = v => { SKILLS_VIEW = v; };

    class MockWS {
      constructor(url) {
        this.url = String(url);
        if (!this.url.includes("/live")) return new RealWS(url);
        this.readyState = 0;
        activeSock = this;
        setTimeout(() => {
          this.readyState = 1;
          if (this.onopen) this.onopen({ type: "open" });
          const isGuest = ROLE() === "guest";
          const me = isGuest
            ? { id: "u-guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: Date.now() }
            : { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: Date.now() };
          const docs = isGuest
            ? { project: [], server: [], user: [me], settings: [], quest: [], task: [], leader: [], tavern: [], room: [], message: [], media: [], routine: [], habit: [], schedule: [], todo: [] }
            : BASE_DOCS;
          const hello = {
            hello: "mock-v1",
            me,
            docs,
            mark: "1",
            store: { kind: "sqlite", ok: true },
            ...(isGuest ? {} : { home: { state: "ok", pending: 0, failed: [] }, skillsWaiting: 2 }),
            speech: false,
          };
          window.__helloRole = isGuest ? "guest" : "owner";
          if (this.onmessage) this.onmessage({ data: JSON.stringify(hello) });
        }, 10);
      }
      send(raw) {
        if (raw === "?") {
          setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ mark: "1" }) }), 5);
          return;
        }
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        window.__sentOrders.push(msg);
        const reply = payload => setTimeout(() => {
          if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(payload) });
        }, 12);

        if (msg.order === "skills.list" || msg.order === "skills.look") {
          reply({ skills: SKILLS_VIEW });
        } else if (msg.order === "skills.gateway") {
          const retry = window.__sentOrders.filter(o => o.order === msg.order).length > 1;
          reply({ skillGateway: { at: Date.now(), workers: [{ server: "gamma", project: true, models: retry }] } });
        } else if (msg.order === "skills.text") {
          if (msg.name === "show-proof") {
            reply({
              name: "show-proof",
              skillText: {
                name: "show-proof",
                hash: ${JSON.stringify(HASH_WAITING)},
                files: [{ path: "SKILL.md", text: "---\\nname: show-proof\\ndescription: Always attach real proof.\\n---\\n\\nRun and copy output.\\n" }],
              },
            });
          } else {
            reply({
              name: msg.name,
              skillText: {
                name: msg.name,
                hash: ${JSON.stringify(HASH_WAITING_CHANGED)},
                files: [{ path: "SKILL.md", was: "Check 360px.\\n", text: "Check 360px.\\nCheck open keyboard.\\n" }],
              },
            });
          }
        } else if (msg.order === "skills.accept") {
          SKILLS_VIEW = {
            ...SKILLS_VIEW,
            skills: SKILLS_VIEW.skills.map(s =>
              s.name === msg.name ? { ...s, accepted: true, waiting: undefined } : s
            ),
          };
          reply({ skills: SKILLS_VIEW });
        } else if (msg.order === "skills.take") {
          reply({
            skillTaken: { ok: false, name: msg.name, error: "Refused: this skill contains text that looks like a key or secret." },
            skills: SKILLS_VIEW,
          });
        } else if (msg.order === "agent.code") {
          reply({ agentCode: { server: msg.server, line: CODE_LINE, until: Date.now() + 10 * 60_000 } });
        } else if (msg.order === "agent.list") {
          reply({ agents: JOINS });
        } else if (msg.order === "agent.revoke") {
          const cur = BASE_DOCS.server.find(s => s.id === msg.server);
          if (cur) {
            const next = { ...cur, agent: cur.agent?.only ? { joined: 0, only: true } : undefined };
            reply({ kind: "server", doc: next });
          }
        }
      }
      close() { this.readyState = 3; }
    }
    MockWS.CONNECTING = 0; MockWS.OPEN = 1; MockWS.CLOSING = 2; MockWS.CLOSED = 3;
    window.WebSocket = MockWS;
  })();`

  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: mockInitScript })

  const setViewport = async (width: number, height: number, mobile: boolean, theme: "dark" | "light") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "no-preference" }],
    })
    await Bun.sleep(100)
  }

  const measureLayout = async (label: string, mobile: boolean) => {
    // Wait for finite UI animations (such as tap-answer button scale bounce or page glide) to settle before measuring resting rects.
    await evalPage(`(async () => {
      const finite = document.getAnimations().filter(a => {
        if (a.playState !== "running" && a.playState !== "pending") return false;
        const t = a.effect?.getComputedTiming?.();
        return Boolean(t && Number.isFinite(t.iterations) && Number.isFinite(t.activeDuration));
      });
      if (finite.length === 0) return;
      await Promise.race([
        Promise.allSettled(finite.map(a => a.finished)).then(() => new Promise(r => requestAnimationFrame(r))),
        new Promise(r => setTimeout(r, 600)),
      ]);
    })()`)
    const res = await evalPage<{
      overflows: string[]
      smallTargets: string[]
      smallFields: string[]
      covered: string[]
    }>(`(() => {
      const vw = window.innerWidth, vh = window.innerHeight;
      const overflows = [];
      for (const sel of ["html", "body", ".app", "main", ".page", ".sv-page"]) {
        for (const el of document.querySelectorAll(sel)) {
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden" || el.clientWidth === 0) continue;
          if (el.scrollWidth > el.clientWidth + 1) overflows.push(sel + ":" + el.scrollWidth + ">" + el.clientWidth);
        }
      }
      const smallTargets = [];
      const smallFields = [];
      const covered = [];
      const tabbar = document.querySelector(".tabbar");
      const tabRect = tabbar && getComputedStyle(tabbar).display !== "none" ? tabbar.getBoundingClientRect() : null;
      const isHidden = el => {
        for (let cur = el; cur && cur.parentElement; cur = cur.parentElement) {
          const p = cur.parentElement;
          if (p.tagName === "DETAILS" && !p.open) {
            const sum = p.querySelector(":scope > summary");
            if (!sum || !sum.contains(el)) return true;
          }
        }
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return true;
        const r = el.getBoundingClientRect();
        return r.width < 1 || r.height < 1;
      };
      if (${mobile}) {
        const scrollers = [...document.querySelectorAll(".page, .sv-page")].filter(el => {
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden" && el.clientHeight > 0;
        });
        const controls = [];
        for (const el of document.querySelectorAll("button, a.gk-btn, summary, input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea")) {
          if (isHidden(el)) continue;
          const r = el.getBoundingClientRect();
          const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 32);
          if (r.height < 43.5) smallTargets.push(name + ":" + Math.round(r.height) + "px");
          if (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA") {
            const fs = parseFloat(getComputedStyle(el).fontSize);
            if (fs < 15.95) smallFields.push(name + ":" + fs + "px");
          }
          controls.push({ el, name });
          if (tabRect && !tabbar.contains(el) && !el.closest(".page, .sv-page") && r.top >= 0 && r.top < vh && r.bottom > tabRect.top + 1.5 && r.top < tabRect.top) {
            covered.push(name);
          }
        }
        if (tabRect) {
          for (const sc of scrollers) {
            const sr = sc.getBoundingClientRect();
            if (sr.bottom > tabRect.top + 1.5) {
              covered.push("scroller:" + Math.round(sr.bottom) + ">" + Math.round(tabRect.top));
              continue;
            }
            const prevTop = sc.scrollTop;
            sc.scrollTop = sc.scrollHeight;
            let lowest = null;
            for (const c of controls) {
              if (!sc.contains(c.el)) continue;
              const cr = c.el.getBoundingClientRect();
              if (!lowest || cr.bottom > lowest.bottom) lowest = { name: c.name, bottom: cr.bottom };
            }
            if (lowest && lowest.bottom > tabRect.top + 1.5) {
              covered.push(lowest.name);
            }
            sc.scrollTop = prevTop;
          }
        }
      }
      return { overflows, smallTargets, smallFields, covered };
    })()`)
    need(res.overflows.length === 0, `${label}: horizontal overflow: ${res.overflows.join(", ")}`)
    need(res.smallTargets.length === 0, `${label}: targets < 44px: ${res.smallTargets.join(", ")}`)
    need(res.smallFields.length === 0, `${label}: text fields < 16px: ${res.smallFields.join(", ")}`)
    need(res.covered.length === 0, `${label}: controls covered by bottom bar: ${res.covered.join(", ")}`)
  }

  const takeShot = async (filename: string) => {
    const out = join(shotsDir, filename)
    const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    writeFileSync(out, Buffer.from(data, "base64"))
    savedShots.push(out)
  }

  // Sign in via real /open/<key> so session cookie is set, then run guest check first.
  await setViewport(1440, 900, false, "dark")
  await cdp("Page.navigate", { url: `${baseUrl}/open/${encodeURIComponent(key)}` })
  await waitFor(`document.querySelector(".app")`, "app shell loaded")

  // 4a. Guest check: #skills and #servers render neither page nor menu links.
  // Change the query string so Chromium performs a full document navigation instead of a same-document hash change.
  await evalPage(`sessionStorage.setItem("__mockRole", "guest")`)
  await cdp("Page.navigate", { url: `${baseUrl}/?mockRole=guest#skills` })
  await waitFor(`window.__helloRole === "guest" && document.querySelector(".app") && document.body.innerText.includes("No God yet")`, "guest fallback on #skills")
  need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-skills]"))`)), "Guest must never see Skills page")
  need(!(await evalPage<boolean>(`/waiting for you/i.test(document.body.textContent || "")`)), "Guest must never see Skills content")
  await evalPage(`location.hash = "#servers"`)
  await Bun.sleep(100)
  need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-servers]"))`)), "Guest must never see Servers page")

  // 4b. Switch to owner: verify skills.list is NOT requested until #skills opens!
  await evalPage(`sessionStorage.setItem("__mockRole", "owner")`)
  await cdp("Page.navigate", { url: `${baseUrl}/?mockRole=owner` })
  await waitFor(`window.__helloRole === "owner" && document.querySelector(".mn-foot")`, "owner shell loaded")
  await Bun.sleep(100)
  const sentBeforeSkills = await evalPage<any[]>(`window.__sentOrders.filter(o => o.order === "skills.list" || o.order === "skills.gateway")`)
  need(sentBeforeSkills.length === 0, "skills.list must not be loaded before the Skills page opens")

  // Open #skills -> skills.list loads, waiting skill is at top without scrolling!
  await evalPage(`location.hash = "#skills"`)
  await waitFor(`document.querySelector("[data-skills] .sk-reader") && /MCP issue/.test(document.body.innerText)`, "Skills page loaded")
  const sentOnSkills = await evalPage<any[]>(`window.__sentOrders.filter(o => o.order === "skills.list")`)
  need(sentOnSkills.length >= 1, "skills.list must be sent when #skills opens")

  // Take 6 combinations of Skills (360, 390, 1440 x dark, light) + measure!
  for (const theme of ["dark", "light"] as const) {
    for (const [w, h, mobile] of [[360, 740, true], [390, 844, true], [1440, 900, false]] as const) {
      await setViewport(w, h, mobile, theme)
      await measureLayout(`skills ${w}px ${theme}`, mobile)
      need(await evalPage<boolean>(`document.querySelectorAll(".sk-away-item").length === 1 &&
        document.querySelector(".sk-away-item").textContent.includes("Connection timed out.")`),
        `${w}px: only the actual timeout should create a banner`)
      need(await evalPage<boolean>(`document.querySelectorAll("[data-skill]").length === 36 && document.querySelectorAll("[data-tool]").length === 2`),
        "All skills and MCP tools must be in the inventory")
      await takeShot(`skills-${w}-${theme}.png`)
    }
  }

  await evalPage(`document.querySelector(".si-compare summary").click()`)
  await waitFor(`document.querySelector(".sk-table")`, "Desktop comparison table")
  for (const w of [1440, 390, 360]) {
    const touch = w < 1080
    await setViewport(w, touch ? 844 : 900, touch, "dark")
    await waitFor(touch ? `document.querySelector(".sk-cards")` : `document.querySelector(".sk-table")`, "Responsive worker comparison")
    await evalPage(`document.querySelector(".si-compare").scrollIntoView({block:"start"})`)
    await Bun.sleep(150)
    await takeShot(`skills-servers-${w}.png`)
    const spill = await evalPage<number>(`(() => {
      const container = document.querySelector(".sk-table-wrap") || document.querySelector(".sk-card")
      return container.scrollWidth - container.clientWidth
    })()`)
    need(spill <= 1, `${w}px: seven server columns push actions ${spill}px out of view`)
    const dot = await evalPage<{ x: number; y: number; width: number; sameLine: boolean }>(`(() => {
      const dots = [...document.querySelector(".sk-dots").querySelectorAll("button")]
      const rect = dots.at(-1).getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
        width: document.querySelector(".sk-td-state")?.clientWidth ?? 0,
        sameLine: dots.length === 7 && dots.every(d => d.getBoundingClientRect().y === rect.y) }
    })()`)
    need(dot.sameLine && dot.width <= 248, `${w}px: seven dots must fit on one line in a compact server column, got ${JSON.stringify(dot)}`)
    if (touch) {
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: dot.x, y: dot.y }] })
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    } else {
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: dot.x, y: dot.y })
    }
    await waitFor(`document.querySelector(".gk-tip-title")?.textContent === "a37-05" &&
      document.querySelector(".gk-tip-pop").textContent.includes("Asleep.")`, "server name and state on hover or tap")
    await takeShot(`skills-server-name-${w}.png`)
    if (!touch) {
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 })
      await evalPage(`document.querySelector("[data-bad=true] .sk-dots button").focus()`)
      await waitFor(`document.querySelector(".gk-tip-title")?.textContent === "gamma" &&
        document.querySelector(".gk-tip-pop").textContent.includes("Missing")`, "skill status on keyboard focus")
    }
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await waitFor(`!document.querySelector(".gk-tip-pop") && document.querySelector(".sk-toolbar")`, "dismiss server details without leaving Skills")
    console.log(`${w}px: 7 servers, ${spill}px overflow, ${touch ? "tap" : dot.width + "px column, hover and keyboard focus"} revealed server details. Only the timeout raised an alert.`)
  }

  // A single pending revision opens automatically. Search collapses the inbox on a phone.
  await setViewport(390, 844, true, "dark")
  await evalPage(`document.querySelector(".si-compare summary").click(); document.querySelector(".si-health").click()`)
  await waitFor(`document.querySelector(".si-check")?.innerText.includes("Failed")`, "Failed read from worker")
  await evalPage(`document.querySelector(".si-content button").click()`)
  await waitFor(`document.querySelector(".si-health").innerText.includes("MCP ready")`, "Gateway rechecked")
  await takeShot("skills-gateway.png")
  const search = (q: string) => evalPage(`(() => {
    const input = document.querySelector(".si-search input")
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(q)})
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })()`)
  await evalPage(`document.querySelectorAll(".si-library [role=tab]")[2].click()`)
  await waitFor(`document.querySelectorAll(".si-tile").length === 2 && !document.querySelector("[data-skill]")`, "Only MCP tools")
  await evalPage(`document.querySelector('[data-tool="models"]').click()`)
  await waitFor(`document.querySelector(".si-content code")?.textContent === "orchestrator_capabilities"`, "View the models read")
  await search("no-such-tool")
  await waitFor(`document.querySelector(".si-library .sk-empty")`, "No results")
  await evalPage(`document.querySelector(".si-library .sk-empty button").click()`)
  await waitFor(`document.querySelectorAll(".si-tile").length === 38`, "Show everything resets the filter")
  await search("t3_project_list")
  await waitFor(`document.querySelectorAll(".si-tile").length === 1 && document.querySelector('[data-tool="project"]')`, "Search protocol names")
  await search("how do I improve a page")
  await waitFor(`document.querySelector('[data-skill="phone-audit"]') && !document.querySelector("[data-tool]")`, "Search by task")
  await search("")
  await waitFor(`document.querySelectorAll(".si-tile").length === 38`, "All results back")
  await evalPage(`document.querySelector('[data-skill="show-proof"]').click()`)
  await waitFor(`document.querySelector(".sk-reader") && document.body.innerText.includes("Run and copy output.")`, "waiting skill text shown")
  await evalPage(`window.__pushLive({name:"show-proof", skillText:{name:"show-proof", hash:"old", files:[]}})`)
  await waitFor(`document.querySelector(".si-content button[data-kind=you]").disabled && document.body.innerText.includes("Read latest") && !document.querySelector(".sk-reader")`, "A stale preview cannot be accepted")
  await evalPage(`document.querySelector(".si-content button").click()`)
  await waitFor(`document.querySelector(".sk-reader") && !document.querySelector(".si-content button[data-kind=you]").disabled`, "Latest version ready")
  await takeShot("skills-waiting-read-390-dark.png")
  await evalPage(`document.querySelector('.si-content button[data-kind="you"]').click()`)
  await waitFor(`window.__sentOrders.some(o => o.order === "skills.accept" && o.name === "show-proof")`, "skills.accept sent")
  const acceptOrder = await evalPage<any>(`window.__sentOrders.find(o => o.order === "skills.accept" && o.name === "show-proof")`)
  need(!("to" in acceptOrder), "Accept must not select a server")
  need(acceptOrder.hash === HASH_WAITING, `Accept must send the exact shown hash ${HASH_WAITING}, got ${acceptOrder.hash}`)

  await waitFor(`document.querySelector(".si-content h2")?.textContent === "phone-audit"`, "Move to the next review after acceptance")

  // Live skillsRev change makes an open Skills page request skills.list again.
  const listBeforeRev = await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.list").length`)
  await evalPage(`window.__pushLive({ skillsRev: 2, skillsWaiting: 1 })`)
  await waitFor(`window.__sentOrders.filter(o => o.order === "skills.list").length > ${listBeforeRev}`, "skillsRev triggers skills.list reload")

  // Take into the library: asks once first, explains distribution, then sends skills.take and shows refusal error!
  await evalPage(`document.querySelector('[data-skill="terrascale-ts-sdk"]').click()`)
  await waitFor(`document.querySelector(".si-content .sk-take button")`, "Server copy actions")
  await evalPage(`document.querySelector(".si-content .sk-take button").click()`)
  await waitFor(`document.querySelector(".sk-take-confirm") && document.querySelector(".sk-take-confirm").innerText.includes("all servers, including Agent 37 rentals")`, "Take confirmation shown")
  need(!(await evalPage<boolean>(`window.__sentOrders.some(o => o.order === "skills.take")`)), "First tap on Take must only ask, not send")
  await evalPage(`(() => {
    const btn = [...document.querySelectorAll(".sk-take-confirm button")].find(b => b.textContent?.includes("Yes, take into the library"));
    btn.click();
  })()`)
  await waitFor(`document.body.innerText.includes("Refused: this skill contains text that looks like a key or secret.")`, "Take refusal shown")

  await evalPage(`Array.from(document.querySelectorAll(".si-content button")).find(b => b.textContent === "Cancel").click()`)
  await evalPage(`Array.from(document.querySelectorAll(".si-content button")).find(b => b.textContent === "Keep local").click()`)
  await waitFor(`document.querySelector(".si-content h2")?.textContent === "phone-audit" && document.querySelector('[data-skill="terrascale-ts-sdk"]')`, "Keep local leaves the copy available")
  need(await evalPage<boolean>(`window.__sentOrders.filter(o => o.order === "skills.take").length === 1`), "Keep local must not change the library")

  // Escape leaves #skills.
  await setViewport(1440, 900, false, "dark")
  await evalPage(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`)
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await waitFor(`location.pathname === "/"`, "Escape leaves #skills")

  // 4c. Servers page: 6 combinations + interactive add-server one-line flow + clipboard fallback + auto-joined + revoke + Who joined.
  await evalPage(`location.hash = "#servers"`)
  await waitFor(`document.querySelector("[data-servers]")`, "Servers page loaded")
  need(!(await evalPage<boolean>(`document.body.innerText.includes(".invalid")`)), "Servers DOM must never show .invalid")

  for (const theme of ["dark", "light"] as const) {
    for (const [w, h, mobile] of [[360, 740, true], [390, 844, true], [1440, 900, false]] as const) {
      await setViewport(w, h, mobile, theme)
      await measureLayout(`servers ${w}px ${theme}`, mobile)
      await takeShot(`servers-${w}-${theme}.png`)
    }
  }

  // Open Add server form -> enter "zeta" -> get one-line code -> verify >=44px Copy button + clipboard fallback + no localStorage -> auto-joined!
  await setViewport(390, 844, true, "dark")
  await evalPage(`([...document.querySelectorAll("button")].find(b => b.textContent?.includes("Add server")))?.click()`)
  await waitFor(`document.querySelector('input[name="sshId"]')`, "Add server input opened")
  need(await evalPage<boolean>(`document.querySelector(".sv-ssh-form").offsetHeight > 0 && !document.querySelector(".sv-ssh-fold").open`), "Automatic setup should be the default")
  await measureLayout("servers add SSH 390px dark", true)
  await takeShot("servers-auto-390-dark.png")
  await evalPage(`(() => {
    const form = document.querySelector(".sv-ssh-form");
    form.elements.sshId.value = "east";
    form.elements.ssh.value = "ops@east";
    form.requestSubmit();
  })()`)
  await waitFor(`window.__sentOrders.some(o => o.order === "server" && o.id === "east" && o.ssh === "ops@east" && o.on) && !document.querySelector(".sv-ssh-form")`, "SSH server submitted and form closed")
  need(await evalPage<boolean>(`!window.__sentOrders.some(o => o.order === "agent.code")`), "Adding by SSH must never request a visible code")
  await evalPage(`([...document.querySelectorAll("button")].find(b => b.textContent?.includes("Add server")))?.click()`)
  await waitFor(`document.querySelector(".sv-ssh-fold summary")`, "Manual pairing available for servers without SSH")
  await evalPage(`document.querySelector(".sv-ssh-fold summary").click()`)
  await evalPage(`(() => {
    const inp = document.querySelector('input[name="id"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(inp, "zeta");
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    const btn = [...document.querySelectorAll(".sv-agent-form button[type=submit]")][0];
    btn.click();
  })()`)
  await waitFor(`document.querySelector(".sv-code-pre") && document.body.innerText.includes("ICHOR_CODE=")`, "One-line install code shown")
  await measureLayout("servers add-line 390px dark", true)
  await takeShot("servers-add-line-390-dark.png")

  const copyBtnHeight = await evalPage<number>(`document.querySelector(".sv-copy-btn").getBoundingClientRect().height`)
  need(copyBtnHeight >= 43.5, `Copy button must be >= 44px high, got ${copyBtnHeight}px`)

  // Verify the line is NOT stored in localStorage.
  const leakedInStorage = await evalPage<boolean>(`Object.values(localStorage).some(v => String(v).includes("onetimecode987") || String(v).includes("ICHOR_CODE"))`)
  need(!leakedInStorage, "Install line must NEVER be stored in localStorage")

  // Verify Copy fallback works when navigator.clipboard is missing (selects the text).
  const selectedText = await evalPage<string>(`(async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    document.querySelector(".sv-copy-btn").click();
    await new Promise(r => setTimeout(r, 40));
    return window.getSelection()?.toString() || "";
  })()`)
  need(selectedText.includes("ICHOR_CODE=onetimecode987"), `Clipboard fallback must select the install line, got: ${JSON.stringify(selectedText)}`)

  await setViewport(1440, 900, false, "dark")
  await takeShot("servers-add-line-1440-dark.png")

  // Simulate machine joining -> box automatically changes to "zeta has joined"!
  await evalPage(`window.__pushLive({
    kind: "server",
    doc: { id: "zeta", ssh: "zeta.invalid", on: true, agent: { joined: Date.now(), connected: true, only: true } }
  })`)
  await waitFor(`document.body.innerText.includes("zeta has joined")`, "Auto-changed to 'zeta has joined'")
  need(!(await evalPage<boolean>(`document.body.innerText.includes("zeta.invalid")`)), "Newly joined agent.only server must never show .invalid")

  // Revoke requires confirmation (Sure style).
  await evalPage(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Take the key back"));
    btn.click();
  })()`)
  await waitFor(`document.querySelector("button[data-armed]")`, "Take the key back asks first")
  need(!(await evalPage<boolean>(`window.__sentOrders.some(o => o.order === "agent.revoke")`)), "First click on Take the key back must not send revoke")
  await evalPage(`document.querySelector("button[data-armed]").click()`)
  await waitFor(`window.__sentOrders.some(o => o.order === "agent.revoke")`, "Second click sends agent.revoke")

  // Folded Who joined fetches agent.list.
  await evalPage(`document.querySelector(".sv-joins-fold > summary").click()`)
  await waitFor(`window.__sentOrders.some(o => o.order === "agent.list") && document.body.innerText.includes("gamma-box")`, "Who joined loaded agent.list")

  // Zero CSP violations or page errors throughout.
  const errs = await evalPage<{ page: string[]; csp: string[] }>(`({ page: window.__pageErrors, csp: window.__cspErrors })`)
  need(errs.page.length === 0, `Uncaught page errors: ${errs.page.join("; ")}`)
  need(errs.csp.length === 0, `CSP violations: ${errs.csp.join("; ")}`)

  console.log(`All Skills & Servers browser checks passed (360/390/1440 px dark & light, 0 overflow, >=44px targets, >=16px fields, 0 CSP/page errors). Safari on a real iPhone was not tried.`)
  console.log(`Screenshots (${savedShots.length}) saved to ${shotsDir}:`)
  for (const p of savedShots) console.log(`  ${p}`)
} finally {
  try { cdpWs?.close() } catch {}
  try { chrome?.kill("SIGTERM") } catch {}
  try { app.kill("SIGTERM") } catch {}
  await Promise.race([Promise.allSettled([chrome?.exited, app.exited]), Bun.sleep(1_500)])
  if (chrome && chrome.exitCode === null) try { chrome.kill("SIGKILL") } catch {}
  if (app.exitCode === null) try { app.kill("SIGKILL") } catch {}
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
