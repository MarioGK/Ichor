/**
 * Checks for the Skills page (#skills), owner Settings Skills, and Servers agent/join controls (#servers):
 * - Route table, owner Settings tabs/status, guest/Member/project Owner isolation, Escape navigation
 * - Production bundle audit proving no server code enters the client and inventory stays lazy
 * - Static SSR rendering of every state (off, offline, loading, empty, waiting + diff, bad, foreign TerraScale/workspace,
 *   away server with last look, 36 skills cards vs table, Take into the library confirmation & refusal, .invalid never shown,
 *   add-server one-line code, expired line, joined state, agent statuses, rented without install, folded join log, plain words)
 * - Real headless Chromium check (when findChromium() finds Chromium, else skipped with a message):
 *   starts real src/main.ts with empty ICHOR_HOME, ICHOR_EMPTY=1, and NO ICHOR_DEV (real production bundle + CSP),
 *   checks the unconfigured library on a real /live connection, then uses CDP fixtures to verify (lazy load, Accept sends shown hash,
 *   changed proposal recovery, live count clearing, offline/reconnect, skillsRev reload, Take confirmation & refusal,
 *   Add server line + clipboard fallback + auto-joined + no localStorage + revoke), the combined owner Settings journey
 *   from a non-first workspace at 360/390 touch and 1440 desktop (one-tap inventory, search, exact Back/Forward, reload,
 *   direct bookmarks, Escape, workspace Routines switching), role boundaries, measures 360/390/1440 px in dark & light
 *   media (0 overflow, nothing covered, >=44px targets, >=16px fields), and saves shots.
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
import { primarySettings, tabs as settingsTabs } from "../../src/web/settings/tabs.ts"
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
      description: n === "36"
        ? "Use this helper for a change in the workspace. Check the current task and read the relevant guide. ".repeat(12) + "End of description."
        : `Helper skill ${n} kept by TerraScale/workspace on gamma.`,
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
    project: [
      { ...proj, id: "harbor", name: "Harbor" },
      { ...proj, id: "cinder", name: "Cinder" },
      proj,
    ],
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

const inventoryMarker = "Search skills, tasks and MCP tools"
{
  let inventoryChunk: string | undefined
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
    if (content.includes(inventoryMarker)) {
      need(file.lazyChunk && !inventoryChunk, "Skills must ship in one shared lazy chunk")
      inventoryChunk = path
    }
    for (const marker of forbiddenServerMarkers) {
      need(!content.includes(marker), `Client bundle artifact ${path} leaked server code marker "${marker}"!`)
    }
  }
  need(inventoryChunk, "Missing Skills inventory chunk")
}

// ==========================================================================
// 3. STATIC SSR RENDERING OF ALL STATES (MENU, SKILLS, SERVERS)
// ==========================================================================

{
  const live = makeServersFixture()

  // 3a. Owner Settings owns Skills and Schedules beside God's folder, searchable and primary.
  // The old menu shortcuts are gone; menus keep Servers, Quota and Settings.
  const skillsTab = settingsTabs.find(t => t.id === "skills")
  const schedulesTab = settingsTabs.find(t => t.id === "schedules")
  need(skillsTab?.place === "ichor" && skillsTab.who === "owner", "Skills must be an owner-only global Settings tab")
  need(schedulesTab?.place === "ichor" && schedulesTab.who === "owner", "Schedules must be an owner-only global Settings tab")
  need(primarySettings.ichor.has("folder") && primarySettings.ichor.has("skills") && primarySettings.ichor.has("schedules"),
    "God's folder, Skills and Schedules must stand together in primary Settings")
  need(skillsTab?.mark?.({
    live: { ...live, state: "open", skillsWaiting: 2 },
    role: "owner",
  })?.label === "2 proposals waiting", "Skills Settings status must carry the waiting proposal badge label")
  need(skillsTab?.now?.({ live: { ...live, state: "closed", skillsWaiting: 2 }, role: "owner" })?.includes("Offline"),
    "Skills Settings status must show the offline indicator")
  need(schedulesTab?.now?.({ live: { ...live, state: "open", project: live.project, schedule: live.schedule, routine: live.routine }, role: "owner" }) === "On Schedules",
    "Schedules Settings status must report its resting summary")

  const ownerMenu = renderToStaticMarkup(createElement(Menu, { route: parseRoute("#settings/skills"), live, tasks: [], now: NOW }))
  const iSrv = ownerMenu.indexOf(">Servers<")
  need(iSrv > 0, "Owner menu must keep Servers")
  need(!ownerMenu.includes(">Skills<") && !ownerMenu.includes(">Schedules<") && !/data-nav="(?:skills|schedules)"/.test(ownerMenu),
    "Owner menu must not show Skills or Schedules shortcuts; Settings owns them")
  need(!ownerMenu.includes('aria-label="2 waiting"'), "Owner menu must not keep the waiting skills badge")

  const guestLive: State = { ...live, me: { id: "u-g", name: "Guest", email: "g@example.invalid", role: "guest", at: NOW }, project: [], server: [] }
  const guestMenu = renderToStaticMarkup(createElement(Menu, { route: parseRoute("#menu"), live: guestLive, tasks: [], now: NOW }))
  need(!guestMenu.includes(">Skills<") && !guestMenu.includes(">Schedules<") && !guestMenu.includes(">Servers<"), "Guest menu must show neither owner destinations nor Servers")

  const memberLive: State = { ...live, me: { id: "u-m", name: "Member", email: "m@example.invalid", role: "member", at: NOW } }
  const memberMenu = renderToStaticMarkup(createElement(Menu, { route: parseRoute("#menu"), live: memberLive, tasks: [], now: NOW }))
  need(memberMenu.includes(">Servers<") && !memberMenu.includes(">Skills<") && !memberMenu.includes(">Schedules<"), "Member menu must not show Skills or Schedules")

  // Direct full-page bookmarks remain usable; the new Settings routes are not menu shortcuts.
  for (const [hash, name, at] of [["#skills", "skills", "skills"], ["#schedules", "schedules", "schedules"], ["#settings/skills", "settings", "settings"], ["#settings/schedules", "settings", "settings"]] as const) {
    const r = parseRoute(hash)
    need(r.matched && r.name === name && r.at === at, `Bookmark ${hash} must keep its destination, got ${JSON.stringify(r)}`)
  }

  // 3b. Skills states: off, offline, loading, empty.
  const offHtml = renderToStaticMarkup(createElement(SkillsContent, { view: { state: "off", servers: [], skills: [] } }))
  need(offHtml.includes("turned off") && offHtml.includes('href="#settings/folder/home"'), "Library-off state must link directly to the shared address")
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
  const offlineStart = renderToStaticMarkup(createElement(SkillsContent, { setting: "library", loading: true, offline: true }))
  need(offlineStart.includes("Skills will load when you reconnect.") && !/Showing what was last loaded|Loading skills/.test(offlineStart),
    "Opening Skills offline without an inventory must explain when it will load")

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
  const inline = renderToStaticMarkup(createElement(SkillsContent, { ...cardProps, setting: "library" }))
  need(inline.includes('data-setting="library"') && inline.includes("Check MCP") && inline.includes("What changed") &&
    inline.includes("Compare worker copies") && !/<h1|class="sk-head"|class="page sk-page"|aria-label="Back to/.test(inline),
    "The Settings library keeps the inventory and leaves the heading, Back and scrolling to Settings")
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
  console.log("Chromium not installed; skipping browser checks in deploy/tests/skills-page.ts including Settings navigation, role isolation and offline reconnect. Safari on a real iPhone was not tried.")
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

    if (new URLSearchParams(location.search).has("realSkills")) return;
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
    const waitingCount = () => SKILLS_VIEW.skills.filter(s => !!s.waiting).length;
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
    window.__dropConnection = () => {
      const sock = activeSock;
      if (!sock) return;
      sock.readyState = 3;
      if (sock.onclose) sock.onclose({ type: "close" });
    };

    class MockWS {
      constructor(url) {
        this.url = String(url);
        if (!this.url.includes("/live")) return new RealWS(url);
        this.readyState = 0;
        activeSock = this;
        setTimeout(() => {
          this.readyState = 1;
          if (this.onopen) this.onopen({ type: "open" });
          const role = ROLE();
          const isOwner = role === "owner";
          const me = isOwner
            ? { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: Date.now() }
            : role === "projectOwner"
              ? { id: "u-lead", name: "Lead", email: "lead@example.invalid", role: "member", at: Date.now() }
              : role === "member"
                ? { id: "u-member", name: "Member", email: "member@example.invalid", role: "member", at: Date.now() }
                : { id: "u-guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: Date.now() };
          const harbor = BASE_DOCS.project.find(p => p.id === "harbor");
          const docs = role === "guest"
            ? { project: [], server: [], user: [me], settings: [], quest: [], task: [], leader: [], tavern: [], room: [], message: [], media: [], routine: [], habit: [], schedule: [], todo: [] }
            : role === "owner"
              ? BASE_DOCS
              : {
                  ...BASE_DOCS,
                  project: [{ ...(harbor ?? BASE_DOCS.project[0]), ...(role === "projectOwner" ? { projectOwner: true, owners: ["u-lead"] } : {}) }],
                  user: [me, ...BASE_DOCS.user.filter(u => u.id !== "u-owner")],
                };
          const hello = {
            hello: "mock-v1",
            me,
            docs,
            mark: "1",
            store: { kind: "sqlite", ok: true },
            ...(isOwner ? { home: { state: "ok", pending: 0, failed: [] }, skillsWaiting: waitingCount() } : {}),
            speech: false,
          };
          window.__helloRole = role;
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

  const waitValue = async <T = any>(expr: string, label: string, ms = 12_000): Promise<T> => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try {
        const value = await evalPage<T>(expr)
        if (value) return value
      } catch {}
      await Bun.sleep(30)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
  const hit = async (selector: string, width: number, label = selector) => {
    const point = await waitValue<{ x: number; y: number }>(`(() => {
      const el = ${q(selector)}
      if (!el || el.disabled || !el.getClientRects().length) return null
      for (const a of document.getAnimations()) try { a.finish() } catch {}
      el.scrollIntoView({ block: "center", behavior: "instant" })
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
      if (el.contains(document.elementFromPoint(x, y))) return { x, y }
    })()`, `${width}px reachable ${label}`)
    if (width < 1000) {
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 0, radiusX: 10, radiusY: 10, force: 1 }] })
      await Bun.sleep(15)
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    } else {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await cdp("Input.dispatchMouseEvent", { ...point, type, button: "left", clickCount: 1 })
      }
    }
  }
  const fillField = async (selector: string, text: string, width: number) => {
    await hit(selector, width)
    await waitFor(`document.activeElement === ${q(selector)}`, `focus ${selector}`)
    await evalPage(`${q(selector)}.select()`)
    await cdp("Input.insertText", { text })
    await waitValue(`${q(selector)}?.value === ${JSON.stringify(text)}`, `entered ${selector}`)
  }
  const waitPath = (path: string, label: string) => waitFor(`location.pathname === ${JSON.stringify(path)}`, label)

  const checkErrors = async (label: string) => {
    const errs = await evalPage<{ page: string[]; csp: string[] }>(`({ page: window.__pageErrors, csp: window.__cspErrors })`)
    need(errs.page.length === 0, `${label}: uncaught page errors: ${errs.page.join("; ")}`)
    need(errs.csp.length === 0, `${label}: CSP violations: ${errs.csp.join("; ")}`)
  }

  // Sign in via /open/<key> and use the temporary server's actual empty library and gateway first.
  await setViewport(390, 844, true, "dark")
  await cdp("Page.navigate", { url: `${baseUrl}/open/${encodeURIComponent(key)}` })
  await waitFor(`document.querySelector(".app")`, "app shell loaded")
  await cdp("Page.navigate", { url: `${baseUrl}/?realSkills=1#settings` })
  await waitFor(`!window.__helloRole && ${q('.st-side a[href="#settings/skills"]')}`, "Settings on a real connection")
  await hit('.st-side a[href="#settings/skills"]', 390)
  await waitPath("/settings/skills", "Real Settings Skills tab")
  await waitFor(`${q(".si-health")}?.textContent === "No workers up" && ${q(".sk-empty a[href='#settings/folder/home']")}`, "Real library setup and empty fleet")
  await measureLayout("Unconfigured Skills in Settings", true)
  await takeShot("settings-skills-unconfigured-390.png")
  await hit(".sk-empty a", 390)
  await waitPath("/settings/folder/home", "Shared library address")
  await waitFor(`document.activeElement === ${q('[data-setting="home"] input')}`, "Setup focuses the shared address")
  await checkErrors("Real Settings Skills")
  console.log("Real /live at 390px: Settings → Skills showed no active workers. Setup focused the shared library address.")

  // 4a. Guest check: #skills, #schedules, #servers and Settings destinations render neither page nor menu shortcuts.
  // Change the query string so Chromium performs a full document navigation instead of a same-document hash change.
  await setViewport(1440, 900, false, "dark")
  await evalPage(`sessionStorage.setItem("__mockRole", "guest")`)
  await cdp("Page.navigate", { url: `${baseUrl}/?mockRole=guest#skills` })
  await waitFor(`window.__helloRole === "guest" && document.querySelector(".app") && document.body.innerText.includes("No God yet")`, "guest fallback on #skills")
  need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-skills], [data-servers], .sched-page, .st-side, a[href^='#settings/skills'], a[href^='#settings/schedules']"))`)), "Guest must never see Skills, Schedules, Servers or restricted Settings links")
  need(!(await evalPage<boolean>(`/waiting for you|No proposals waiting|Schedule failed|Schedule waiting/i.test(document.body.textContent || "")`)), "Guest must never see Skills or Schedules status")
  for (const hash of ["#servers", "#schedules", "#settings/skills", "#settings/schedules", "#settings"]) {
    await evalPage(`location.hash = ${JSON.stringify(hash)}`)
    await Bun.sleep(80)
    need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-skills], [data-servers], .sched-page, .sched-create, [data-tab='skills'], [data-tab='schedules'], a[href^='#settings/skills'], a[href^='#settings/schedules']"))`)),
      `Guest must never open ${hash}`)
  }
  await cdp("Page.navigate", { url: `${baseUrl}/?mockRole=guest&again=1#settings/schedules` })
  await waitFor(`window.__helloRole === "guest" && Boolean(document.querySelector(".app"))`, "guest Settings fallback on #settings/schedules")
  need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-skills], .sched-page, .sched-create, [data-tab='folder'], [data-tab='skills'], [data-tab='schedules'], a[href^='#settings/skills'], a[href^='#settings/schedules'], a[href^='#settings/folder']"))`)),
    "Guest direct Settings Schedules link must stay gated")
  need(!/Open Skills|Open Schedules|No proposals waiting|Schedule failed|Schedule waiting/i.test(await evalPage<string>("document.body.innerText")),
    "Guest Settings must not show owner status or launchers")

  async function settingsJourney(width: number) {
    await evalPage(`sessionStorage.setItem("__mockRole", "owner")`)
    const mobile = width < 1000
    const height = width === 360 ? 740 : width === 390 ? 844 : 900
    const primary = (id: string) => `.st-side a:is([href="#settings/${id}"],[href="/settings/${id}"])`
    const tab = (id: string) => `.st-main[data-tab="${id}"]`
    const backToList = async () => {
      if (!mobile) return
      await hit(".st-back", width, "Back to settings list")
      await waitPath("/settings", `${width}px Settings list after Back`)
      await waitFor(`!!${q(".st-groups")}`, "Settings list visible")
    }
    const mark = (id: string) => `${q(primary(id) + " .st-tab-mark")}`
    const summary = (id: string) => `(${q(primary(id) + " small")}?.textContent?.trim() ?? "")`
    const searchSettings = async (query: string, pathPrefix: string) => {
      await fillField(".st-search input", query, width)
      const attrSel = `.st-hits a:is([href^="#${pathPrefix}"],[href^="/${pathPrefix}"])`
      await waitFor(`!!${q(attrSel)}`, `Settings search "${query}" shows ${pathPrefix}`)
      await hit(attrSel, width, `Settings search result for ${query}`)
    }
    const reload = async () => {
      await evalPage(`window.__beforeSkillsReload = true`)
      await cdp("Page.reload", { ignoreCache: true })
      await waitFor(`!window.__beforeSkillsReload && window.__helloRole === "owner"`, `${width}px reloaded page`)
    }
    const fresh = async (suffix: string, hash: string) => {
      await cdp("Page.navigate", { url: `${baseUrl}/?mockRole=owner&journey=${width}&n=${suffix}#${hash}` })
      await waitFor(`window.__helloRole === "owner" && document.querySelector(".app")`, `${width}px fresh ${hash}`)
    }

    await setViewport(width, height, mobile, "dark")
    await fresh("start", "w/harbor/chat")
    await waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Harbor"`, `${width}px Harbor workspace chat`)
    await waitPath("/harbor/chat", `${width}px canonical Harbor chat path`)
    if (mobile) {
      await hit('[data-nav="menu"]', width, "phone menu")
      await waitFor(`!!${q('[data-nav="settings"]')}`, "phone menu Settings shortcut")
    }
    need(!(await evalPage<boolean>(`Boolean(document.querySelector('nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]'))`)),
      `${width}px menu must not keep Skills or Schedules shortcuts`)
    need(!(await evalPage<boolean>(`[...document.querySelectorAll(".mn-foot button")].some(b => /^(Skills|Schedules)$/.test((b.textContent || "").trim()))`)),
      `${width}px menu footer must not show Skills or Schedules buttons`)
    await hit('[data-nav="settings"]', width, "Settings navigation")
    await waitPath("/settings", `${width}px Settings list`)
    await waitFor(`!!${q(".st-groups")}`, `${width}px Settings groups`)
    for (const id of ["folder", "skills", "schedules"]) {
      need(await evalPage<boolean>(`${q(primary(id))}?.getClientRects().length && !${q(primary(id))}.closest(".st-more")`),
        `${width}px ${id} must be a primary Settings destination outside More settings`)
    }
    need(await evalPage<boolean>(`${summary("skills")}.includes("2 waiting") && ${mark("skills")}?.textContent?.trim() === "2" &&
      ${mark("skills")}?.getAttribute("aria-label") === "2 proposals waiting" && ${mark("skills")}?.getAttribute("data-tone") === "you"`),
      `${width}px Settings Skills must show the waiting proposal count and badge`)
    need(await evalPage<boolean>(`${summary("schedules")} === "On Schedules" && !${mark("schedules")}`),
      `${width}px Settings Schedules must show its resting status without an attention mark`)

    // The first visit must be a single tap. No inventory code or worker reads on the Settings list.
    // The server builds separately. Check the scripts it served instead of assuming identical chunk names.
    const scripts = () => evalPage<string[]>(`performance.getEntriesByType("resource")
      .map(e => new URL(e.name).pathname).filter(path => path.endsWith(".js"))`)
    const before = new Set(await scripts())
    const search = ".si-search input"
    const reader = tab("skills") + " [data-skills] .sk-reader"
    need(await evalPage<boolean>(`!window.__sentOrders.some(o => o.order?.startsWith("skills."))`),
      `${width}px Settings list loaded Skills before the tab opened`)
    await hit(primary("skills"), width, "primary Skills Settings link")
    await waitPath("/settings/skills", `${width}px Skills Settings tab`)
    await waitFor(`!!${q(reader)} && ${q(".si-health")}?.textContent.includes("MCP issue")`, `${width}px inline proposal preview and MCP status`)
    await measureLayout(`Skills Settings ${width}px`, mobile)
    await takeShot(`settings-skills-${width}.png`)
    const result = await evalPage<{ path: string; openSkills: number; skills: number; tools: number; orders: string[] }>(`({
      path: location.pathname, openSkills: document.querySelectorAll('[data-tab="skills"] a:is([href="#skills"],[href="/skills"])').length,
      skills: document.querySelectorAll("[data-skill]").length, tools: document.querySelectorAll("[data-tool]").length,
      orders: window.__sentOrders.filter(o => o.order?.startsWith("skills.")).map(o => o.order)
    })`)
    console.log(width, JSON.stringify(result))
    let loaded = false
    for (const path of await scripts()) {
      if (!before.has(path) && (await (await fetch(baseUrl + path)).text()).includes(inventoryMarker)) loaded = true
    }
    need(loaded, `${width}px the inventory module should first load on entry to Skills`)
    need(result.path === "/settings/skills" && !result.openSkills && result.skills === 36 && result.tools === 2 &&
      result.orders.join(",") === "skills.list,skills.gateway,skills.text",
      `${width}px Settings → Skills must load the full inventory once with no launcher`)
    need(await evalPage<boolean>(`document.querySelector(".si-bar")?.textContent.includes("2 proposals") &&
      document.querySelectorAll(".st-page h1").length === 1 &&
      !document.querySelector("[data-skills] :is(.sk-head,.sk-back-phone,.page)") &&
      document.querySelector(".st-main").scrollTop === 0 &&
      document.querySelector(".si-content button[data-kind=you]").getBoundingClientRect().bottom <= document.querySelector(".st-main").getBoundingClientRect().bottom`),
      `${width}px Settings must provide the only heading, Back and scroll pane with the first decision in view`)
    if (mobile) {
      await hit(".si-bar button[aria-expanded]", width)
      await waitFor(`!!${q('.si-bar button[aria-expanded="false"]')} && !${q(".si-content")}`, "Fold the inbox to browse the inventory")
      await measureLayout(`Folded Skills inbox ${width}px`, mobile)
      need(await evalPage<boolean>(`${q(".si-tile")}.getBoundingClientRect().bottom <= ${q(tab("skills"))}.getBoundingClientRect().bottom`),
        `${width}px the first skill should be fully visible after folding the inbox`)
      await takeShot(`settings-skills-inventory-${width}.png`)
    }
    await hit(".si-health", width)
    await waitFor(`${q(".si-check")}?.innerText.includes("Failed")`, "Inline MCP details")
    await hit(".si-content button", width, "Check again")
    await waitFor(`${q(".si-health")}?.textContent.includes("MCP ready")`, "Inline MCP retry")
    await hit(".si-compare > summary", width)
    await waitFor(`!!${q(mobile ? ".si-compare .sk-cards" : ".si-compare .sk-table")}`, "Inline worker comparison")
    await measureLayout(`Inline worker comparison ${width}px`, mobile)
    await hit(".si-compare > summary", width)
    await hit('[data-skill="terrascale-helper-36"]', width, "last skill tile")
    await waitFor(`${q(".si-content h2")}?.textContent === "terrascale-helper-36" &&
      ${q(tab("skills"))}.scrollTop === 0 && document.activeElement === ${q(".si-bar button")}`, "Selected skill and keyboard focus returned to the inspector")
    const description = ".si-content .sk-desc"
    const expand = ".si-description-toggle"
    const lines = () => evalPage<number>(`Math.round(${q(description)}.clientHeight / parseFloat(getComputedStyle(${q(description)}).lineHeight))`)
    need(await lines() === 3, `${width}px long description must leave the actions in view`)
    await hit(expand, width)
    await waitFor(`${q(expand)}.getAttribute("aria-expanded") === "true" && ${q(description)}.innerText.endsWith("End of description.")`, "Read the full description")
    need(await lines() > 3, "Description expanded")
    await hit(expand, width)
    await waitFor(`${q(expand)}.getAttribute("aria-expanded") === "false"`, "Fold the description")
    if (mobile) {
      const { x, y } = await evalPage<{ x: number; y: number }>(`(() => {
        const r = ${q(".si-content h2")}.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      const point = (offset: number) => [{ x: x - offset, y, id: 0, radiusX: 10, radiusY: 10, force: 1 }]
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) })
      for (const offset of [16, 40, 72, 96]) {
        await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(offset) })
      }
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    } else await hit('[aria-label="Next decision"]', width)
    await waitFor(`${q(".si-content h2")}?.textContent === "terrascale-ts-sdk" && !${q(expand)}`, "Short description needs no disclosure")
    await hit('[aria-label="Previous decision"]', width)
    await waitFor(`${q(".si-content h2")}?.textContent === "terrascale-helper-36" && ${q(expand)}?.getAttribute("aria-expanded") === "false"`, "Return without deciding")
    await hit(".si-content .sk-take button", width)
    await waitFor(`!!${q(".sk-take-confirm")}`, "Review a server copy without accepting")
    await evalPage("history.back()")
    await waitPath("/settings", `${width}px browser Back goes directly to Settings`)
    await waitFor(`!!${q(".st-groups")} && !${q("[data-skills]")}`, "Settings list after browser Back")
    await evalPage("history.forward()")
    await waitPath("/settings/skills", `${width}px browser Forward to Skills`)
    await waitFor(`${q(".sk-take-confirm")}?.innerText.includes("terrascale-helper-36")`, "Browser Forward restores the unfinished review")
    need(!await evalPage<boolean>(`window.__sentOrders.some(o => o.order === "skills.take")`), "Navigating must not take a server copy")
    await checkErrors(`${width}px inline Skills`)
    await reload()
    await waitPath("/settings/skills", `${width}px reload keeps Skills in Settings`)
    await waitFor(`!!${q(reader)}`, `${width}px inline library after reload`)
    for (const type of ["rawKeyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
    await waitPath("/settings", `${width}px Escape on Skills Settings tab`)

    // Settings search targets the library field even while the inventory module is loading.
    await searchSettings("proposals", "settings/skills/library")
    await waitPath("/settings/skills/library", `${width}px Skills library search path`)
    await waitFor(`document.activeElement === ${q(search)} && !!${q(reader)}`, `${width}px Settings search focuses the inventory field`)
    await fillField(search, "show-proof", width)
    await waitFor(`document.querySelectorAll(".si-tile").length === 1 && ${q('[data-skill="show-proof"]')}`, "Filtered inventory")
    if (mobile) {
      await setViewport(width, 420, mobile, "dark")
      need(await evalPage<boolean>(`document.activeElement === ${q(search)} && ${q(search)}.value === "show-proof" &&
        ${q(search)}.getBoundingClientRect().bottom <= ${q(".st-main")}.getBoundingClientRect().bottom`), "Typing stays visible in the reduced viewport")
      await setViewport(width, height, mobile, "dark")
    }
    for (const type of ["rawKeyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
    await waitFor(`${q(".si-content h2")}?.textContent === "show-proof" && !!${q(reader)} && document.activeElement === ${q(".si-bar button")}`,
      "Enter opens the filtered proposal and moves keyboard focus to its controls")
    if (width === 390) {
      await evalPage("window.__dropConnection()")
      await waitFor(`${q(".sk-banner-offline")} && ${q(".si-content button[data-kind=you]")}?.disabled && ${q(search)}.value === "show-proof"`,
        "Offline review keeps the filter and disables acceptance")
      await waitFor(`!${q(".sk-banner-offline")} && ${q(".si-content button[data-kind=you]")}?.disabled === false && ${q(search)}.value === "show-proof"`,
        "Inline Skills reconnects without losing the filtered review")
    }
    await checkErrors(`${width}px inline Skills search`)
    await backToList()

    // God's folder through Settings search, preserving the launching Harbor workspace.
    await searchSettings("local files", "settings/folder")
    await waitPath("/settings/folder/home", `${width}px folder search target`)
    await waitFor(`${q(tab("folder") + " .god-files-head select")}?.value === "harbor"`,
      `${width}px folder Settings opens the Harbor file browser`)
    await backToList()

    // Search switches to Schedules in the same Settings pane. Workspace Routines still has its own return path below.
    await searchSettings("recurring wishes", "settings/schedules")
    await waitFor(`location.pathname.startsWith("/settings/schedules") &&
      ${q(tab("schedules") + " .sched-page[data-embedded] .sched-create")}`, `${width}px Schedules Settings controls`)
    need(!await evalPage<boolean>(`Boolean(${q(tab("schedules") + ' :is(.sched-back, a[href="#schedules"], a[href="/schedules"])')})`),
      `${width}px Schedules in Settings should have one Back button and no launcher`)
    await backToList()

    // Direct hash and canonical path bookmarks keep working without a Settings return.
    let bookmarkN = 0
    for (const [target, path, ready, back] of [
      ["#skills", "/skills", "[data-skills]", "Back to the menu"],
      ["skills", "/skills", "[data-skills]", "Back to the menu"],
      ["#schedules", "/schedules", ".sched-page", "Back to the menu"],
      ["schedules", "/schedules", ".sched-page", "Back to the menu"],
      ["#settings/folder", "/settings/folder", '.st-main[data-tab="folder"]', null],
      ["settings/skills", "/settings/skills", reader, null],
      ["#settings/skills/library", "/settings/skills/library", reader, null],
      ["#settings/schedules", "/settings/schedules", '.st-main[data-tab="schedules"]', null],
    ] as const) {
      const stamp = `${width}-${bookmarkN++}`
      const url = target.startsWith("#")
        ? `${baseUrl}/?mockRole=owner&bookmark=${stamp}${target}`
        : `${baseUrl}/${target}?mockRole=owner&bookmark=${stamp}`
      await cdp("Page.navigate", { url })
      await waitFor(`window.__helloRole === "owner" && document.querySelector(".app")`, `${width}px bookmark ${target} shell`)
      await waitPath(path, `${width}px bookmark ${target} -> ${path}`)
      await waitFor(`!!${q(ready)}`, `${width}px bookmark ${target} content`)
      if (back) {
        await waitFor(`${q('main [aria-label="' + back + '"]')} && !document.querySelector('main [aria-label="Back to Settings"]')`,
          `${width}px bookmark ${target} ${back}`)
        await hit(`main [aria-label="${back}"]`, width, `${target} ${back}`)
        await waitPath("/menu", `${width}px direct bookmark Back goes to menu`)
      }
    }

    // Workspace Routines and care reaches the same full page and returns to its exact workspace Settings.
    for (const workspace of ["harbor", "cinder"]) {
      await fresh(`routines-${workspace}`, `w/${workspace}/setup/routines`)
      await waitPath(`/${workspace}/settings/routines`, `${width}px ${workspace} Routines and care`)
      await waitFor(`!!${q('.st-main[data-tab="routines"]')} && !!${q('.st-main[data-tab="routines"] a:is([href="#schedules"],[href="/schedules"])')} &&
        !!${q('.st-main[data-tab="routines"] a:is([href="#w/' + workspace + '/history"],[href="/' + workspace + '/history"])')}`,
        `${width}px ${workspace} Routines and care controls`)
      await hit('.st-main[data-tab="routines"] a:is([href="#schedules"],[href="/schedules"])', width, `${workspace} Open Schedules`)
      await waitPath("/schedules", `${width}px ${workspace} full Schedules`)
      await waitFor(`${q(".sched-back")}?.getAttribute("aria-label") === "Back to Settings"`, `${width}px ${workspace} Schedules Back to Settings`)
      await hit(".sched-back", width, `${workspace} Schedules Back`)
      await waitPath(`/${workspace}/settings/routines`, `${width}px ${workspace} Routines and care return`)
      await waitFor(`!!${q('.st-main[data-tab="routines"]')}`, `${width}px ${workspace} Routines and care restored`)
    }
    console.log(`${width}px owner Settings destination journey passed: Harbor context, primary links and status, search, exact Back/Forward, reload, bookmarks, Escape and workspace Routines switching.`)
  }

  for (const width of [360, 390, 1440]) await settingsJourney(width)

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

  // Offline keeps the loaded inventory and recoverable review; reconnect reloads skills.list.
  const listBeforeOffline = await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.list").length`)
  await evalPage(`window.__dropConnection()`)
  await waitFor(`document.querySelector(".sk-banner-offline")?.textContent?.includes("No connection to Ichor right now")`, "Skills offline banner")
  await waitFor(`document.querySelector(".si-content button[data-kind=you]")?.disabled === true`, "Accept disabled while offline")
  await waitFor(`!document.querySelector(".sk-banner-offline") && window.__sentOrders.filter(o => o.order === "skills.list").length > ${listBeforeOffline}`,
    "Skills reconnect reloads the list", 12_000)
  await waitFor(`document.querySelector(".sk-reader") && document.querySelector(".si-content h2")?.textContent === "phone-audit" && document.querySelector(".si-content button[data-kind=you]")?.disabled === false`,
    "Phone-audit proposal ready after reconnect")

  // Settings shows the live proposal count, its offline indicator on the list, and the count after reconnect.
  await evalPage(`location.hash = "#settings"`)
  await waitPath("/settings", "Settings list status after first acceptance")
  await waitFor(`!!document.querySelector(".st-groups")`, "Settings list visible at phone width")
  const settingsSkillLink = `.st-side a:is([href="#settings/skills"],[href="/settings/skills"])`
  const settingsSkillSummary = `(${q(settingsSkillLink + " small")}?.textContent?.trim() ?? "")`
  const settingsSkillMark = `${q(settingsSkillLink + " .st-tab-mark")}`
  await waitFor(`${settingsSkillSummary} === "1 waiting" && ${settingsSkillMark}?.textContent?.trim() === "1" &&
    ${settingsSkillMark}?.getAttribute("aria-label") === "1 proposal waiting"`,
    "Settings shows one waiting proposal after first acceptance")
  await evalPage(`window.__dropConnection()`)
  await waitFor(`${settingsSkillSummary} === "Offline · 1 waiting" && ${settingsSkillMark}?.textContent?.trim() === "Offline" &&
    ${settingsSkillMark}?.getAttribute("aria-label") === "Offline"`,
    "Settings Skills offline indicator")
  await waitFor(`${settingsSkillSummary} === "1 waiting" && ${settingsSkillMark}?.textContent?.trim() === "1" &&
    ${settingsSkillMark}?.getAttribute("aria-label") === "1 proposal waiting"`,
    "Settings Skills status restores after reconnect", 12_000)
  await evalPage(`location.hash = "#skills"`)
  await waitPath("/skills", "Back to full Skills after checking Settings status")
  await waitFor(`document.querySelector("[data-skills] .sk-reader") && document.querySelector(".si-content h2")?.textContent === "phone-audit"`,
    "Skills review restored after return")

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

  // Accept the changed proposal too: live count clears to zero in Settings with no badge.
  await waitFor(`document.querySelector(".sk-reader") && document.querySelector(".si-content button[data-kind=you]")?.disabled === false`, "Changed proposal ready to accept")
  await evalPage(`document.querySelector('.si-content button[data-kind="you"]').click()`)
  await waitFor(`window.__sentOrders.some(o => o.order === "skills.accept" && o.name === "phone-audit")`, "skills.accept sent for changed proposal")
  const changedOrder = await evalPage<any>(`window.__sentOrders.find(o => o.order === "skills.accept" && o.name === "phone-audit")`)
  need(changedOrder.hash === HASH_WAITING_CHANGED, `Changed accept must send the exact shown hash ${HASH_WAITING_CHANGED}, got ${changedOrder.hash}`)
  await evalPage(`location.hash = "#settings"`)
  await waitPath("/settings", "Settings list after accepting every proposal")
  await waitFor(`${settingsSkillSummary} === "No proposals waiting" && !${settingsSkillMark} &&
    !document.querySelector('nav.mn-rail [data-nav="skills"]')`,
    "Skills Settings live proposal count clears after acceptance")
  await evalPage(`location.hash = "#skills"`)
  await waitPath("/skills", "Return to Skills before Escape")
  await waitFor(`!!document.querySelector("[data-skills]")`, "Skills loaded before Escape")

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

  // Zero CSP violations or page errors throughout the owner Skills & Servers flow.
  await checkErrors("owner Skills & Servers")

  // Role isolation: true guest, workspace Member and project Owner keep workspace controls but never Settings owner destinations.
  async function isolatedRole(role: "guest" | "member" | "projectOwner", width: number) {
    const mobile = width < 1000
    const height = width === 360 ? 740 : width === 390 ? 844 : 900
    await setViewport(width, height, mobile, "dark")
    await evalPage(`sessionStorage.setItem("__mockRole", ${JSON.stringify(role)})`)
    const open = async (suffix: string, hash: string) => {
      await cdp("Page.navigate", { url: `${baseUrl}/?mockRole=${role}&iso=${role}-${width}-${suffix}#${hash}` })
      await waitFor(`window.__helloRole === ${JSON.stringify(role)} && document.querySelector(".app")`, `${width}px ${role} ${hash}`)
    }
    const restricted = `window.__sentOrders.some(o => o.order?.startsWith("skills.")) || Boolean(document.querySelector('a[href^="#settings/folder"], a[href^="#settings/skills"], a[href^="#settings/schedules"], a[href$="/setup/routines"], [data-tab="routines"], [data-tab="folder"], [data-tab="skills"], [data-tab="schedules"], [data-skills], .sk-shell, .sched-page, .sched-create, nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]'))`
    const closedSetting = `document.querySelector(".st-groups") && document.querySelector(".st-none h2")?.textContent === "That setting is not here"`
    if (role === "guest") {
      for (const hash of ["settings/skills", "settings/skills/library", "skills", "schedules", "settings/folder", "settings/schedules"]) {
        await open(`g-${hash.replaceAll("/", "-")}`, hash)
        const ready = hash.startsWith("settings/") ? closedSetting : `document.body.innerText.includes("No God yet")`
        await waitFor(ready, `${width}px guest view on ${hash}`)
        need(!(await evalPage<boolean>(restricted)), `${width}px guest sees ${hash} owner controls`)
        need(!/Open Skills|Open Schedules|No proposals waiting|Schedule failed|Schedule waiting|proposals waiting/i.test(await evalPage<string>("document.body.innerText")),
          `${width}px guest sees owner status on ${hash}`)
      }
      await checkErrors(`${width}px guest`)
      return
    }
    await open("settings", "settings")
    await waitFor(`!!document.querySelector(".st-side")`, `${width}px ${role} Settings`)
    need(!(await evalPage<boolean>(`Boolean(document.querySelector('a[href^="#settings/folder"], a[href^="#settings/skills"], a[href^="#settings/schedules"], nav.mn-rail [data-nav="skills"], nav.mn-rail [data-nav="schedules"]'))`)),
      `${width}px ${role} must not see owner Settings destinations or old menu shortcuts`)
    for (const query of ["folder", "proposals", "schedules", "nightly care"]) {
      await fillField(".st-search input", query, width)
      await waitFor(`!!document.querySelector(".st-hits, .st-none")`, `${width}px ${role} Settings search ${query}`)
      need(!(await evalPage<boolean>(`Boolean(document.querySelector('.st-hits a[href^="#settings/folder"], .st-hits a[href^="#settings/skills"], .st-hits a[href^="#settings/schedules"]'))`)),
        `${width}px ${role} must not find owner destinations by searching "${query}"`)
    }
    for (const hash of ["settings/folder", "settings/skills", "settings/skills/library", "settings/schedules", "w/harbor/setup/routines"]) {
      await open(`s-${hash.replaceAll("/", "-")}`, hash)
      await waitFor(closedSetting, `${width}px ${role} direct ${hash} keeps permitted Settings`)
      need(!(await evalPage<boolean>(restricted)), `${width}px ${role} reached ${hash}`)
      need(!/Open Skills|Open Schedules|Proposals waiting|Schedule failed|Schedule waiting/i.test(await evalPage<string>("document.body.innerText")),
        `${width}px ${role} saw owner status on ${hash}`)
    }
    for (const hash of ["skills", "schedules"]) {
      await open(`f-${hash}`, hash)
      await waitFor(`document.querySelector("main h2.gt-subtitle")?.textContent === "That place is not here" &&
        document.querySelector("main").innerText.includes("Back to All Gods") && !document.querySelector(".gchat")`,
        `${width}px ${role} sees the unavailable page for direct ${hash}`)
      need(!(await evalPage<boolean>(restricted)), `${width}px ${role} opened ${hash} directly`)
    }
    await open("memory", "w/harbor/setup/memory")
    await waitFor(`!!document.querySelector('.st-main[data-tab="memory"] [data-setting="known"]')`, `${width}px ${role} can read workspace Memory`)
    need(!(await evalPage<boolean>(restricted)), `${width}px ${role} workspace Settings shows owner destinations`)
    if (role === "projectOwner") {
      await open("people", "w/harbor/setup/people")
      await waitFor(`!!document.querySelector('.st-main[data-tab="people"]')`, `${width}px project Owner opens workspace People controls`)
      need(!(await evalPage<boolean>(restricted)), `${width}px project Owner People page shows owner destinations`)
    }
    await checkErrors(`${width}px ${role}`)
  }
  for (const width of [360, 390, 1440]) {
    for (const role of ["guest", "member", "projectOwner"] as const) await isolatedRole(role, width)
  }
  console.log(`Role isolation passed at 360/390/1440px: guest gated, Member and project Owner keep workspace controls without Skills or Schedules owner access.`)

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
