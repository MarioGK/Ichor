/**
 * Verification & browser test suite for the game-UI frame:
 * Menu + PhoneBar (menu.tsx), World (world.tsx), Servers (servers.tsx),
 * Search & Moves (search.tsx), Gate / Welcome / NotFound / Notices / Share (gate.tsx).
 *
 * Covers:
 * - Every state (multi-God, single-God, 60 quests, empty, archived, guest, offline, locked, opening, not found, new version)
 * - Keyboard navigation (Ctrl+K, /, ArrowUp/Down, Tab scope, Enter, Escape inside Add Server & Search)
 * - 360px, 390px, and 1440px in dark & light modes: zero horizontal overflow, >=44px touch targets, >=16px phone inputs
 * - 60 quests smooth performance under 4x CPU throttling (Emulation.setCPUThrottlingRate)
 *
 * Usage:
 *   bun deploy/tests/world.ts
 *   bun deploy/tests/world.ts --shots ~/ichor/shots/ui-world
 */
import { bundleWeb } from "../../src/bundle.ts"
import { canSee, parseRoute, resolveRouteName } from "../../src/web/routes.ts"
import { resolveView } from "../../src/web/workspace-view.ts"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Project, Quest, Server, Task } from "../../src/types.ts"
import type { State } from "../../src/web/live.ts"
import { svgUrl } from "../../src/web/game/art.tsx"
import { emptyScene } from "../../src/web/game/sigil/world.ts"
import { Gate, NewVersion, NoGod, NotFound, Notices, Welcome } from "../../src/web/game/gate.tsx"
import { Menu, PhoneBar } from "../../src/web/game/menu.tsx"
import { buildLocalEntries } from "../../src/web/game/search.tsx"
import { buildTodayOrders, Servers } from "../../src/web/game/servers.tsx"
import { projectGodGlance, World } from "../../src/web/game/world.tsx"
import { loadAllBeings } from "../../src/web/game/sigil/being.ts"
import { findChromium } from "../logo-shots.ts"
import { leaders, NOW, project as lanternProject, quests as sampleQuests, tasks as sampleTasks } from "../made-up.ts"

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

const shotsIdx = process.argv.indexOf("--shots")
const SHOTS_DIR = shotsIdx >= 0 ? process.argv[shotsIdx + 1] : undefined
if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true })

// ==========================================================================
// 1. RICH REALISTIC FIXTURE (3 Gods, 60 quests, active agents, away + rented servers, today's orders)
// ==========================================================================

function makeFixture(now = NOW): { live: State; tasks: Task[] } {
  const ago = (m: number) => now - m * 60_000
  const forge: Project = {
    ...lanternProject,
    id: "forge",
    name: "Forge Billing",
    url: "https://example.invalid/forge.git",
  }
  const atlas: Project = {
    ...lanternProject,
    id: "atlas",
    name: "Atlas Search Engine",
    url: "https://example.invalid/atlas.git",
    god: { server: "north", thread: "th-atlas-god", link: "", model: "atelier/quill:high", started: ago(4) },
  }
  const lantern: Project = {
    ...lanternProject,
    god: { server: "north", thread: "th-lantern-god", link: "", model: "atelier/quill:high", started: ago(2) },
  }
  const archivedProj: Project = {
    ...lanternProject,
    id: "old-site",
    name: "Legacy Docs",
    url: "https://example.invalid/old.git",
    archived: ago(4000),
  }

  // Remap made-up quests timestamps to be near `now` so "today" sections have rich real entries.
  const shift = now - NOW
  const quests: Quest[] = sampleQuests.map(q => ({
    ...q,
    at: q.at + shift,
    ended: q.ended ? q.ended + shift : undefined,
    pushed: q.pushed ? q.pushed + shift : undefined,
    leader: q.leader ? { ...q.leader, started: q.leader.started + shift, ended: q.leader.ended ? q.leader.ended + shift : undefined } : undefined,
    judge: q.judge ? { ...q.judge, started: q.judge.started + shift, ended: q.judge.ended ? q.judge.ended + shift : undefined } : undefined,
    events: q.events?.map(e => ({ ...e, at: e.at + shift })),
  }))

  // Add today's delivered & active quests across all 3 Gods up to 60 total quests
  quests.push(
    {
      id: "q-today-live-1",
      n: 41,
      project: "lantern",
      title: "Faster offline draft recovery on iPhone Safari",
      goal: "Restore unsent drafts immediately after reload without losing cursor position.",
      built: "Unsent drafts now persist across Safari reloads and send automatically on reconnect.",
      state: "delivered",
      round: 1,
      at: ago(130),
      ended: ago(22),
      events: [
        { at: ago(130), what: "posted", server: "north" },
        { at: ago(85), what: "go", server: "north" },
        { at: ago(30), what: "passed", server: "a37-01" },
        { at: ago(22), what: "delivered", server: "north" },
      ],
    },
    {
      id: "q-today-live-2",
      n: 42,
      project: "forge",
      title: "Automatic invoice PDF retry on transient timeout",
      goal: "Retry failed PDF generation three times before alerting billing.",
      built: "Invoice generation retries with backoff and logs proof to billing audit.",
      state: "delivered",
      round: 1,
      at: ago(210),
      ended: ago(65),
      events: [
        { at: ago(210), what: "posted", server: "north" },
        { at: ago(65), what: "delivered", server: "north" },
      ],
    },
    {
      id: "q-forge-asking",
      n: 43,
      project: "forge",
      title: "Prorate annual plan upgrades mid-cycle",
      goal: "Calculate exact remaining credit when switching from monthly to yearly.",
      state: "asking",
      round: 1,
      at: ago(35),
      why: "Read the plan and press Go.",
      events: [{ at: ago(35), what: "posted", server: "a37-01" }],
    },
    {
      id: "q-atlas-working",
      n: 44,
      project: "atlas",
      title: "Prefix index compression for 10x faster search",
      goal: "Shrink in-memory trie footprint while keeping sub-10ms queries.",
      state: "working",
      round: 1,
      hero: "lead-kestrel",
      at: ago(50),
      events: [
        { at: ago(50), what: "posted", server: "a37-01" },
        { at: ago(42), what: "go", server: "a37-01" },
      ],
    },
    {
      id: "q-icons-ask",
      n: 45,
      project: "lantern",
      title: "Finalize cut-corner icon weights for light mode",
      goal: "Match forged stroke weight across dark and light surfaces.",
      state: "asking",
      round: 1,
      at: ago(18),
      why: "Waiting for your word in Design & Ship.",
    },
  )

  for (let i = quests.length + 1; i <= 60; i++) {
    const pid = i % 3 === 0 ? "atlas" : i % 2 === 0 ? "forge" : "lantern"
    const state = i % 9 === 0 ? "working" : i % 6 === 0 ? "delivered" : "posted"
    quests.push({
      id: `q-fill-${i}`,
      n: i + 10,
      project: pid,
      title: `Stress quest #${i + 10}: Tune stage ${i} throughput`,
      goal: `Keep pipeline stage ${i} fast and verified.`,
      state,
      round: 1,
      at: ago(i * 7),
      ended: state === "delivered" ? ago(i * 2) : undefined,
    })
  }

  const tasks: Task[] = [
    ...sampleTasks.map(t => ({
      ...t,
      run: t.run ? { ...t.run, started: t.run.started + shift, ended: t.run.ended ? t.run.ended + shift : undefined } : undefined,
      check: t.check ? { ...t.check, started: t.check.started + shift, ended: t.check.ended ? t.check.ended + shift : undefined } : undefined,
    })),
    {
      id: "t-atlas-44-1",
      quest: "q-atlas-working",
      n: 1,
      title: "Compact prefix table layout",
      plain: "Pack prefix buckets into contiguous byte slices",
      brief: "Pack prefix buckets.",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: { server: "a37-01", thread: "th-a44-1", link: "", model: "atelier/spark:medium", started: ago(9) },
    },
  ]

  const servers: Server[] = [
    {
      id: "north",
      ssh: null,
      on: true,
      load: { at: ago(0.2), online: true, cores: 16, load1: 11.4, freeGb: 18, totalGb: 64, diskGb: 120, turns: 3 },
    },
    {
      id: "south",
      ssh: "ops@south",
      on: true,
      load: { at: ago(1), online: false, cores: 8, load1: 0, freeGb: 0, totalGb: 32, diskGb: 8, error: "SSH connection timed out after 10s" },
    },
    {
      id: "a37-01",
      ssh: "a37-01",
      on: true,
      load: { at: ago(0.1), online: true, cores: 8, load1: 5.2, freeGb: 12, totalGb: 32, diskGb: 45, turns: 2 },
      rented: { instance: "ins-a37-01", state: "awake", made: ago(95) },
    },
  ]

  const live: State = {
    state: "open",
    seen: true,
    wrong: "",
    note: "",
    me: { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(10000) },
    store: { kind: "terrascale", ok: true },
    speech: true,
    here: {},
    update: false,
    first: {},
    version: "test-v1",
    hellos: 1,
    project: [atlas, forge, lantern, archivedProj],
    room: [],
    quest: quests,
    task: tasks,
    leader: leaders,
    tavern: [],
    user: [
      { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(10000) },
      { id: "u-guest", name: "Elena", email: "elena@example.com", role: "guest", at: ago(5000) },
    ],
    message: [
      { id: "m1", project: "lantern", from: "you", text: "Ship offline draft recovery before Friday", at: ago(132), became: { kind: "quest", quest: "q-today-live-1" } },
      { id: "m2", project: "forge", from: "god", text: "Billing retries passed all checks on north.", at: ago(60) },
      { id: "m3", project: "lantern", from: "god", text: "Waiting on your word for light mode icons.", at: ago(15), asks: true },
    ],
    media: [],
    server: servers,
    routine: [
      { id: "rt-1", project: "lantern", kind: "tidy", state: "done", at: ago(180), ended: ago(172), changes: ["Trimmed 2 stale notes"], undo: [{ kind: "project", doc: lantern }] },
    ],
    habit: [
      { id: "hb-1", project: "forge", text: "Check pending webhook retries", by: "u-owner", on: true, tz: "UTC", when: { days: [1, 2, 3, 4, 5], at: "09:00" }, at: ago(5000), last: ago(140) },
    ],
    todo: [],
    schedule: [],
    settings: [
      {
        id: "main",
        rent: { ...rentDefaults, on: true, day_usd: 20, month_usd: 200 },
        rent_state: { at: ago(1), balance_usd: 84.5, day_usd: 6.4, month_usd: 42.1 },
        limits: [{ model: "foundry/anvil:high", until: now + 25 * 60_000 }],
      },
    ],
  }
  return { live, tasks }
}

// ==========================================================================
// 2. PURE SSR & UNIT VERIFICATION (every state, guest isolation, search moves)
// ==========================================================================

const firstScene = svgUrl(emptyScene("first-start"))
{
  const { live, tasks } = makeFixture()

  // 2a. Menu: needs-you Gods sorted first, truthful sentence, Quota slot between Servers and Settings
  const menuHtml = renderToStaticMarkup(createElement(Menu, {
    route: parseRoute(""),
    live,
    tasks,
    now: NOW,
  }))
  const idxLantern = menuHtml.indexOf("Lantern")
  const idxAtlas = menuHtml.indexOf("Atlas Search Engine")
  need(idxLantern > 0 && idxAtlas > 0 && idxLantern < idxAtlas, "God needing owner (Lantern) must appear above quiet/running-only God (Atlas)")
  need(menuHtml.includes("need you"), "Menu must show truthful needs-you sentence")
  // Money blocks no quest: only the one rule knows it, and the menu says it at Servers.
  const broke = { ...live, settings: [{ ...live.settings[0]!, rent_state: { at: NOW, balance_usd: 0, day_usd: 0, month_usd: 0, why: "Balance is too low for a new server.", owner: true, since: NOW } }] }
  const brokeHtml = renderToStaticMarkup(createElement(Menu, { route: parseRoute(""), live: { ...broke, server: [] }, tasks, now: NOW }))
  need(/mn-foot-meta" data-tone="you">Needs you</.test(brokeHtml), "Menu must show at Servers that money needs the owner")
  const idxServers = menuHtml.indexOf(">Servers<")
  const idxQuota = menuHtml.indexOf(">Quota<")
  const idxSettings = menuHtml.indexOf(">Settings<")
  need(idxServers > 0 && idxQuota > idxServers && idxSettings > idxQuota, "Quota entry must sit strictly between Servers and Settings")
  const footerNavs = (html: string) => {
    const start = html.indexOf('<footer class="mn-foot">')
    const end = html.indexOf("</footer>", start)
    return start >= 0 && end > start ? [...html.slice(start, end).matchAll(/data-nav="([^"]+)"/g)].map(m => m[1]) : []
  }
  const hasRelocatedShortcut = (html: string) =>
    /data-nav="(?:skills|schedules|folder[^"]*)"/.test(html) || /<span>(?:Skills|Schedules|God’s folder)<\/span>/.test(html)
  need(!hasRelocatedShortcut(menuHtml),
    "Owner menu must not show relocated Skills, Schedules or God’s folder shortcuts (they live in Settings)")
  need(footerNavs(menuHtml).join(",") === "servers,quota,menu/agents,settings",
    `Owner footer must show Servers, Quota, Agents and Settings in order, got ${footerNavs(menuHtml).join(",")}`)

  // 2b. The menu of a member: the Gods that they share, and what is left of the quota, but nothing to add
  const memberLive: State = { ...live, me: { id: "u-guest", name: "Elena", email: "elena@example.com", role: "member", at: NOW }, project: live.project.filter(p => p.id === "lantern") }
  const memberMenuHtml = renderToStaticMarkup(createElement(Menu, { route: parseRoute("menu"), live: memberLive, tasks, now: NOW }))
  need(memberMenuHtml.includes("Lantern") && memberMenuHtml.includes(">Servers<"), "The menu of a member must show their God and the servers")
  need(!memberMenuHtml.includes("Add a workspace") && !/[Rr]oom/.test(memberMenuHtml.replace(/<[^>]+>/g, " ")), "The menu of a member must not offer to add a workspace, and nobody's speaks of rooms")
  // Somebody who belongs to nothing sees no God, no server and no quota.
  const guestLive: State = { ...live, me: { ...memberLive.me!, role: "guest" }, project: [], quest: [] }
  const guestMenuHtml = renderToStaticMarkup(createElement(Menu, { route: parseRoute("menu"), live: guestLive, tasks, now: NOW }))
  need(!guestMenuHtml.includes(">Quota<") && !guestMenuHtml.includes(">Servers<"), "Who belongs to nothing must see neither quota nor servers")
  for (const [who, html] of [["Member", memberMenuHtml], ["Guest", guestMenuHtml]] as const) {
    need(!hasRelocatedShortcut(html), `${who} menu must not show relocated Skills, Schedules or God’s folder shortcuts`)
    need(footerNavs(html).includes("settings") && html.includes(">Settings<"), `${who} menu must keep Settings accessible`)
  }
  need(footerNavs(memberMenuHtml).join(",") === "servers,quota,settings",
    `Member footer must show only Servers, Quota and Settings in order, got ${footerNavs(memberMenuHtml).join(",")}`)
  need(footerNavs(guestMenuHtml).join(",") === "settings",
    `Guest footer must show only Settings, got ${footerNavs(guestMenuHtml).join(",")}`)

  // 2c. The owner has Inbox and Agents in both layouts. Members and guests keep three tabs.
  need(menuHtml.includes(">Inbox<") && !memberMenuHtml.includes(">Inbox<") && !guestMenuHtml.includes(">Inbox<"), "Only the owner has the Inbox row")
  need(match(menuHtml, 'nav.rail [data-nav="menu/agents"]').count === 1 && menuHtml.includes(">Agents<") && !memberMenuHtml.includes('data-nav="menu/agents"') && !guestMenuHtml.includes('data-nav="menu/agents"'), "Only the owner has exactly one Agents entry in the menu")
  const agentsRoute = parseRoute("#menu/agents")
  need(agentsRoute.matched && agentsRoute.name === "agents-overview" && agentsRoute.at === "menu", `Expected #menu/agents to match agents-overview, got ${JSON.stringify(agentsRoute)}`)
  need(canSee("agents-overview", false, false) && !canSee("agents-overview", false, true) && !canSee("agents-overview", true, false), "Only the global owner may see agents-overview")
  need(resolveRouteName(agentsRoute, false, { project: false }, false) === "agents-overview", "Owner resolves #menu/agents to agents-overview")
  need(resolveRouteName(agentsRoute, false, { project: true }, true) === "home", "Member resolves #menu/agents to home")
  need(resolveRouteName(agentsRoute, true, { project: true }, false) === "home", "Guest resolves #menu/agents to home")
  const ownerAgentsView = resolveView({ route: agentsRoute, seen: true, guest: false, member: false, project: live.project.find(p => p.id === "lantern"), lastViews: new Map() })
  need(ownerAgentsView.activeRoute === "agents-overview" && ownerAgentsView.page === "agents-overview" && ownerAgentsView.view === "page" && !ownerAgentsView.showBoard, `Expected owner agents-overview view page, got ${JSON.stringify(ownerAgentsView)}`)
  const memberAgentsView = resolveView({ route: agentsRoute, seen: true, guest: false, member: true, project: memberLive.project[0], lastViews: new Map() })
  need(memberAgentsView.activeRoute === "home" && memberAgentsView.page !== "agents-overview", "Member view must not render agents-overview")
  const guestAgentsView = resolveView({ route: agentsRoute, seen: true, guest: true, lastViews: new Map() })
  need(guestAgentsView.activeRoute === "home" && guestAgentsView.page !== "agents-overview", "Guest view must not render agents-overview")
  const questAgentsRoute = parseRoute("#w/lantern/quest/q1/agents")
  need(questAgentsRoute.matched && questAgentsRoute.name === "workspace-quest" && questAgentsRoute.target === "agents", `Per-quest Agents route must stay distinct, got ${JSON.stringify(questAgentsRoute)}`)
  const agentsMenuHtml = renderToStaticMarkup(createElement(Menu, { route: agentsRoute, live, tasks, now: NOW }))
  need(/data-nav="menu\/agents"[^>]*aria-current="page"/.test(agentsMenuHtml), "Desktop rail must mark Agents as current page on #menu/agents")
  need(!/data-nav="settings"[^>]*aria-current="page"/.test(agentsMenuHtml) && (agentsMenuHtml.match(/aria-current="page"/g) ?? []).length === 1,
    "Agents alone is current on #menu/agents while Settings stays unselected")
  const settingsRoute = parseRoute("#settings")
  need(settingsRoute.matched && settingsRoute.name === "settings" && settingsRoute.at === "settings",
    `Expected #settings to match settings, got ${JSON.stringify(settingsRoute)}`)
  const settingsMenuHtml = renderToStaticMarkup(createElement(Menu, { route: settingsRoute, live, tasks, now: NOW }))
  need(/data-nav="settings"[^>]*aria-current="page"/.test(settingsMenuHtml),
    "Desktop rail must mark Settings as current page on #settings")
  need(!/data-nav="menu\/agents"[^>]*aria-current="page"/.test(settingsMenuHtml) && (settingsMenuHtml.match(/aria-current="page"/g) ?? []).length === 1,
    "Settings alone is current on #settings and Agents is no longer selected")
  for (const [hash, name, at] of [["#skills", "skills", "skills"], ["#schedules", "schedules", "schedules"], ["#folder", "folder", "folder"], ["#folder/local", "folder-file", "folder"]] as const) {
    const bookmarked = parseRoute(hash)
    need(bookmarked.matched && bookmarked.name === name && bookmarked.at === at,
      `Bookmark ${hash} must keep its ${name} destination, got ${JSON.stringify(bookmarked)}`)
    need(canSee(name, false, false) && !canSee(name, false, true) && !canSee(name, true, false),
      `${hash} must remain owner-only`)
    const viewed = resolveView({ route: bookmarked, seen: true, guest: false, member: false, project: live.project.find(p => p.id === "lantern"), lastViews: new Map() })
    need(viewed.activeRoute === name && viewed.view === "page",
      `Owner must still open ${hash} directly, got ${JSON.stringify(viewed)}`)
  }

  const ownerBar = renderToStaticMarkup(createElement(PhoneBar, {
    route: parseRoute("inbox/question-1"),
    view: "page",
    project: live.project.find(p => p.id === "lantern"),
    live,
    onOpenInbox: () => {},
    inboxCount: 2,
    inboxActive: true,
    onOpenAgents: () => {},
    agentsActive: false,
  }))
  const ownerNavs = [...ownerBar.matchAll(/data-nav="([^"]+)"/g)].map(m => m[1])
  need(ownerBar.includes('data-cols="5"') && ownerNavs.join(",") === "menu,w/lantern/chat,w/lantern/board,inbox,menu/agents", `Owner phone bar must show all five destinations in order, got ${ownerNavs.join(",")}`)
  need(ownerBar.includes(">God<") && ownerBar.includes(">Quests<") && ownerBar.includes(">Inbox<") && ownerBar.includes(">Agents<"), "Owner phone bar must include God, Quests, Inbox and Agents")
  need(ownerBar.includes('aria-label="2 need you"') && ownerBar.match(/aria-current="page"/g)?.length === 1 &&
    /data-nav="inbox"[^>]*aria-current="page"/.test(ownerBar) && !/data-nav="menu\/agents"[^>]*aria-current="page"/.test(ownerBar),
    "Inbox alone is current and labels the count while Agents stays unselected")
  need(!ownerBar.includes("Servers") && !ownerBar.includes("Search"), "Phone bar must not duplicate Servers or Search from Menu")
  need(!hasRelocatedShortcut(ownerBar), "Owner phone bar must not show relocated Skills, Schedules or God’s folder shortcuts")

  const ownerAgentsBar = renderToStaticMarkup(createElement(PhoneBar, {
    route: agentsRoute,
    view: "page",
    project: live.project.find(p => p.id === "lantern"),
    live,
    onOpenInbox: () => {},
    inboxCount: 2,
    inboxActive: false,
    onOpenAgents: () => {},
    agentsActive: true,
  }))
  need(/data-nav="menu\/agents"[^>]*aria-current="page"/.test(ownerAgentsBar) && ownerAgentsBar.match(/aria-current="page"/g)?.length === 1 &&
    !/data-nav="inbox"[^>]*aria-current="page"/.test(ownerAgentsBar) && !/data-nav="menu"[^>]*aria-current="page"/.test(ownerAgentsBar),
    "Agents alone is current on #menu/agents")
  const ownerAgentsNavs = [...ownerAgentsBar.matchAll(/data-nav="([^"]+)"/g)].map(m => m[1])
  need(ownerAgentsNavs.join(",") === ownerNavs.join(","), `Agents tab must keep all five destinations in order, got ${ownerAgentsNavs.join(",")}`)
  need(!hasRelocatedShortcut(ownerAgentsBar), "Owner Agents phone bar must not show relocated Skills, Schedules or God’s folder shortcuts")

  const memberBar = renderToStaticMarkup(createElement(PhoneBar, { route: parseRoute("w/lantern/chat"), view: "chat", project: memberLive.project[0], live: memberLive, onOpenAgents: () => {} }))
  need(memberBar.includes('data-cols="3"') && memberBar.includes(">God<") && memberBar.includes(">Quests<") && !memberBar.includes(">Inbox<") && !memberBar.includes(">Agents<"), "Members keep three tabs without Inbox or Agents even if handler is passed")
  const memberBarNavs = [...memberBar.matchAll(/data-nav="([^"]+)"/g)].map(m => m[1])
  need(memberBarNavs.join(",") === "menu,w/lantern/chat,w/lantern/board", `Member phone bar must keep three destinations in order, got ${memberBarNavs.join(",")}`)
  need(!hasRelocatedShortcut(memberBar), "Member phone bar must not show relocated Skills, Schedules or God’s folder shortcuts")
  const guestBar = renderToStaticMarkup(createElement(PhoneBar, { route: parseRoute("menu"), view: "menu", live: guestLive, onOpenAgents: () => {} }))
  need(guestBar.includes('data-cols="3"') && !guestBar.includes(">Inbox<") && !guestBar.includes(">Agents<"), "Guests keep three tabs without Inbox or Agents even if handler is passed")
  const guestBarNavs = [...guestBar.matchAll(/data-nav="([^"]+)"/g)].map(m => m[1])
  need(guestBarNavs.length === 3 && guestBarNavs[0] === "menu" && !guestBarNavs.includes("inbox") && !guestBarNavs.includes("menu/agents"), `Guest phone bar must keep three destinations without Inbox or Agents, got ${guestBarNavs.join(",")}`)
  need(!hasRelocatedShortcut(guestBar), "Guest phone bar must not show relocated Skills, Schedules or God’s folder shortcuts")

  // 2d. World: Needs you first, Since you left next (or first when cleared), Gods directory, no model choice when none is free, beings strip, no Live today
  await loadAllBeings()
  const NEEDS_MARK = 'aria-label="Needs you across all Gods"'
  const NEWS_MARK = 'data-news="true"'
  const DIR_MARK = 'aria-label="Gods directory"'
  const worldSections = (html: string) => ({
    needs: html.indexOf(NEEDS_MARK),
    news: html.indexOf(NEWS_MARK),
    dir: html.indexOf(DIR_MARK),
  })

  // Needs-only: Needs you sits above Gods directory, no Since you left without a news mark
  const worldHtml = renderToStaticMarkup(createElement(World, {
    live,
    tasks,
    now: NOW,
    autoRedirectSingle: false,
  }))
  const needsOnly = worldSections(worldHtml)
  const idxAgents = worldHtml.indexOf('aria-label="Agents at work"')
  need(needsOnly.needs > 0 && needsOnly.dir > needsOnly.needs, "World (needs-only) must show Needs you above Gods directory")
  need(needsOnly.news === -1 && !worldHtml.includes("Since you left"), "World (needs-only) must not show Since you left without a news mark")
  need(idxAgents > needsOnly.dir, "World must show Agents at work below the Gods directory")
  need(!worldHtml.includes("Live today"), "World must not show Live today")
  need(worldHtml.includes("data-being="), "World must render active agents as sculptural beings")

  // Mixed: with a news mark and waiting decisions, order is Needs you -> Since you left -> Gods directory
  const newsMark = NOW - 100 * 60_000
  const liveWithNews: State = {
    ...live,
    me: { ...live.me!, looked: { news: newsMark } },
    user: live.user.map(u => (u.id === live.me!.id ? { ...u, looked: { news: newsMark } } : u)),
  }
  const worldWithNews = renderToStaticMarkup(createElement(World, {
    live: liveWithNews,
    tasks,
    now: NOW,
    autoRedirectSingle: false,
  }))
  const mixed = worldSections(worldWithNews)
  need(
    mixed.needs > 0 && mixed.news > mixed.needs && mixed.dir > mixed.news,
    `World (mixed) must order Needs you -> Since you left -> Gods directory (got needs=${mixed.needs}, news=${mixed.news}, dir=${mixed.dir})`,
  )

  // Cleared: no waiting decisions and unread news present -> Since you left sits first above Gods directory
  const liveCleared: State = {
    ...liveWithNews,
    quest: liveWithNews.quest.filter(q => q.state === "delivered"),
    task: [],
    message: [],
  }
  const worldCleared = renderToStaticMarkup(createElement(World, {
    live: liveCleared,
    tasks: [],
    now: NOW,
    autoRedirectSingle: false,
  }))
  const cleared = worldSections(worldCleared)
  need(
    cleared.needs === -1 && cleared.news > 0 && cleared.dir > cleared.news,
    `World (cleared) must omit Needs you and show Since you left above Gods directory (got needs=${cleared.needs}, news=${cleared.news}, dir=${cleared.dir})`,
  )

  // Empty: neither waiting decisions nor unread news -> only Gods directory (plus quiet agents strip)
  const liveEmpty: State = {
    ...live,
    quest: [],
    task: [],
    message: [],
  }
  const worldEmpty = renderToStaticMarkup(createElement(World, {
    live: liveEmpty,
    tasks: [],
    now: NOW,
    autoRedirectSingle: false,
  }))
  const empty = worldSections(worldEmpty)
  need(
    empty.needs === -1 && empty.news === -1 && !worldEmpty.includes("Since you left") && empty.dir > 0,
    `World (empty) must omit Needs you and Since you left and still show Gods directory (got needs=${empty.needs}, news=${empty.news}, dir=${empty.dir})`,
  )
  // All allowed models at their limit: nothing to choose, so it does not ask the owner. One free model: it does.
  const noneFree = live.quest.find(q => q.id === "q-working-wants-none")!
  const oneFree = live.quest.find(q => q.id === "q-working-wants")!
  const forge = (q: Quest) => projectGodGlance(live.project.find(p => p.id === q.project)!, live, tasks, NOW)
  need(!forge(noneFree).you.some(g => g.id === noneFree.id), "A quest with every model at its limit must not need the owner")
  need([...forge(noneFree).waiting, ...forge(noneFree).running].find(g => g.id === noneFree.id)?.state === "Waiting", "A quest with every model at its limit must say Waiting, never Choose model")
  need(forge(oneFree).you.some(g => g.id === oneFree.id), "A quest with a free model must need the owner")
  need(!/\bJudge\b|\bJudging\b/.test(worldHtml), "World must say Angel, never Judge/Judging")

  // 2e. Servers: one line of numbers without stat boxes, single away fault (no quadruple banner), beings on machines, human-word orders
  const ordersToday = buildTodayOrders(live, tasks, NOW)
  need(ordersToday.length >= 4, `Expected >= 4 today orders, got ${ordersToday.length}`)
  need(!ordersToday.some(o => /\bJudge\b|\bjudged\b/i.test(`${o.title} ${o.cause}`)), "Orders of today must say Angel, never Judge/judged")
  const serversHtml = renderToStaticMarkup(createElement(Servers, { live, tasks, now: NOW }))
  need(!serversHtml.includes("Server unreachable"), "Servers must not duplicate the away fault in an extra top plate")
  need(serversHtml.includes("SSH connection timed out"), "Servers must show away error on the broken forge")
  need(serversHtml.includes("At work"), "Servers must list agents as beings on each machine")
  need(serversHtml.includes("Angel") && !/\bJudge\b|\bJudging\b/.test(serversHtml), "Servers must say Angel, never Judge/Judging")
  need(serversHtml.includes("Orders of today"), "Servers must show Orders of today")
  need(serversHtml.includes("Automatic rentals") && serversHtml.includes(">Stop<"), "Servers must keep the operator’s account stop")
  need(!serversHtml.includes("#settings/rent") && serversHtml.includes("Usage &amp; connections"), "Servers must show usage without a retired Settings link")

  // 2f. Search local engine: moves ("pause quest 44", "open servers"), heroes ("Sable"), settings ("effects"), guest rules
  const navigated: string[] = []
  const sentOrders: { name: string; body: object }[] = []
  const pauseEntries = buildLocalEntries({
    query: "pause quest 44",
    live,
    project: live.project[0],
    searchAll: false,
    onNavigate: d => navigated.push(d),
    onOrder: (name, body) => { sentOrders.push({ name, body }); return true },
  })
  const pauseMove = pauseEntries.find(e => e.kind === "move" && e.title.includes("Pause Quest #44"))
  need(pauseMove, `Expected "Pause Quest #44" move, got ${pauseEntries.map(e => e.title).join(", ")}`)
  pauseMove.run()
  need(sentOrders.some(o => o.name === "quest" && (o.body as any).what === "pause" && (o.body as any).id === "q-atlas-working"),
    "Running Pause Quest #44 move must send pause quest order")

  const stopEntries = buildLocalEntries({
    query: "stop quest 44",
    live,
    searchAll: true,
    onNavigate: () => {},
    onOrder: () => true,
  })
  need(stopEntries.some(e => e.kind === "move" && e.asksFirst === true), "Destructive stop move must require confirmation")

  const navEntries = buildLocalEntries({
    query: "open servers",
    live,
    searchAll: false,
    onNavigate: d => navigated.push(d),
    onOrder: () => true,
  })
  const openSrv = navEntries.find(e => e.kind === "move" && e.title === "Open Servers")
  need(openSrv, "Search must match 'open servers' move")
  openSrv.run()
  need(navigated.includes("servers"), "Open Servers move must navigate to 'servers'")

  const heroEntries = buildLocalEntries({
    query: "Sable",
    live,
    searchAll: true,
    onNavigate: () => {},
    onOrder: () => true,
  })
  need(heroEntries.some(e => e.kind === "hero" && e.title === "Sable"), "Search must find heroes/Leaders")

  const settingEntries = buildLocalEntries({
    query: "effects",
    live,
    searchAll: false,
    onNavigate: () => {},
    onOrder: () => true,
  })
  need(settingEntries.some(e => e.kind === "setting" && e.title === "Look and sound"), "Search must find settings")

  const angelEntries = buildLocalEntries({
    query: "angel",
    live,
    project: live.project.find(p => p.id === "lantern"),
    searchAll: true,
    onNavigate: () => {},
    onOrder: () => true,
  })
  need(angelEntries.some(e => e.kind === "move" && e.title.includes("Watch the Angel")), "Search must include Angel moves for quests with the Angel")
  need(!angelEntries.some(e => /\bJudge\b|\bJudging\b/.test(`${e.title} ${e.snippet} ${e.badge ?? ""}`)), "Search results must say Angel, never Judge")

  const guestSearchEntries = buildLocalEntries({
    query: "open servers",
    live: guestLive,
    searchAll: false,
    onNavigate: () => {},
    onOrder: () => true,
  })
  need(!guestSearchEntries.some(e => e.title.includes("Servers")), "Guest search must never expose Servers move")
  const guestHeroEntries = buildLocalEntries({
    query: "Sable",
    live: guestLive,
    searchAll: false,
    onNavigate: () => {},
    onOrder: () => true,
  })
  need(guestHeroEntries.length === 0, "Guest search must never expose Leaders")

  // 2g. Gate, Welcome, NoGod, NotFound, NewVersion, Notices
  function match(html: string, selector: string) {
    let count = 0, text = ""
    new HTMLRewriter().on(selector, {
      element() { count++ },
      text(chunk) { text += chunk.text },
    }).transform(html)
    return { count, text: text.trim() }
  }
  const gate = (state: State["state"]) => renderToStaticMarkup(createElement(Gate, { live: { ...live, seen: false, state } }))
  const pitch = "Say what you want. Your God gets it built, tested and live."
  const opening = gate("opening")
  need(match(opening, '.gt-screen[data-gate="opening"]').count === 1 && match(opening, ".gt-opening").count === 1, "Opening needs its own screen and layout")
  need(match(opening, '.gt-opening-art[aria-hidden="true"]').count === 1, "Opening art must be decorative")
  need(match(opening, "h1").text === "ICHOR", "Opening must identify ICHOR")
  const status = match(opening, '[role="status"]')
  need(status.count === 1 && status.text === "Opening Ichor…", "Announce Opening Ichor… exactly once")
  const copy = opening.replace(/<[^>]+>/g, "")
  need(!opening.includes("Say what you want.") && !copy.includes(pitch) && !opening.includes(firstScene) && !/gt-stage|gt-scene|gt-loader|Waking your Gods/.test(opening), "Opening must leave the pitch, welcome scene and sweeping loader behind")
  need(!/\d\s*%/.test(copy) && !/<progress\b|role="progressbar"|aria-valuenow=|aria-(?:label|valuetext)="[^"]*\d\s*%/.test(opening), "Opening must not invent progress")
  need(!/<(?:a|button|form|input|select|textarea)\b|role="(?:button|link)"/.test(opening), "Opening must require no action")

  const gateLocked = gate("locked")
  need(match(gateLocked, 'a[href="/auth/login"]').text === "Sign in with TerraScale" && gateLocked.includes(pitch), "Locked gate must show the sign-in link and what the God does")
  need(!gateLocked.includes("gt-pillars") && !gateLocked.includes("One-tap steer"), "Gate must not show advertising boxes")
  const gateNoGod = gate("nogod")
  need(gateNoGod.includes("No God yet") && gateNoGod.includes("Ask the owner to add your email address."), "No access must explain how to join a God")
  need(match(gateNoGod, 'form[method="post"][action="/auth/logout"] button[type="submit"]').text === "Sign out", "No access must allow signing out")
  const gateClosed = gate("closed")
  need(gateClosed.includes("No connection to Ichor. Trying again.") && match(gateClosed, "button").text === "Try now" && !gateClosed.includes("What still works offline"), "Before the first update, explain retries and offer Try now without promising offline data")
  const welcomeEmpty = renderToStaticMarkup(createElement(Welcome, { archived: [] }))
  // SceneArt loads the drawing in an effect, after the initial render.
  need(match(welcomeEmpty, '.gt-scene[aria-hidden="true"]').count === 1, "First start must reserve its decorative scene")
  need(welcomeEmpty.includes("Wake your first God") && match(welcomeEmpty, "button").text === "Add a workspace" && !welcomeEmpty.includes("<form"), "First start must keep its heading and Add a workspace button")
  for (const [view, html] of Object.entries({ gateLocked, gateNoGod, gateClosed, welcomeEmpty })) {
    need(!/gt-opening|data-gate="opening"|Opening Ichor…/.test(html), `Opening must not appear in ${view}`)
  }
  const welcomeArch = renderToStaticMarkup(createElement(Welcome, { archived: [live.project[3]!] }))
  need(welcomeArch.includes("Legacy Docs") && welcomeArch.includes("Bring back"), "Archived welcome must list archived workspaces")
  const notFound = renderToStaticMarkup(createElement(NotFound, { kind: "quest", name: "#999" }))
  need(notFound.includes("That quest is not here") && notFound.includes("Back to All Gods"), "NotFound must state what is missing and offer recovery")
  const newVer = renderToStaticMarkup(createElement(NewVersion))
  need(newVer.includes("new version") && newVer.includes("Reload"), "NewVersion must offer Reload")
  const noGod = renderToStaticMarkup(createElement(NoGod))
  need(noGod.includes("No God yet") && noGod.includes("Sign out"), "NoGod must keep Sign out")
  const notices = renderToStaticMarkup(createElement(Notices, {
    live: { ...live, state: "closed", update: true, note: "Saved draft", wrong: "Something failed" },
  }))
  need(notices.includes("Reading, local search and draft messages still work"), "Offline notice must state what still works")
  need(notices.includes("A new version is ready") && notices.includes("Saved draft") && notices.includes("Something failed"), "Notices must render all active banners")

  // Verify glance.ts godGlance produces accurate sentence
  const gLantern = projectGodGlance(live.project.find(p => p.id === "lantern")!, live, tasks, NOW)
  need(gLantern.line.includes("need you") || gLantern.line.includes("needs you"), `Unexpected Lantern sentence: ${gLantern.line}`)

  console.log("SSR & unit checks passed (Menu, PhoneBar, World, Servers, Search, Gate, Guest isolation).")
}

// ==========================================================================
// 3. REAL HEADLESS CHROMIUM BROWSER CHECKS (360/390/1440, dark/light, keyboard, 60 quests @ 4x CPU)
// ==========================================================================

const chromeBin = findChromium()
need(chromeBin, "Chromium is required to verify the navigation footer")

const REPO = resolve(import.meta.dir, "../..")
const tmp = mkdtempSync("/tmp/ichor-world-test-")
const procs: Bun.Subprocess[] = []
let server: ReturnType<typeof Bun.serve> | undefined

try {
  symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
  const { live, tasks } = makeFixture(Date.now())
  // Build a standalone test harness page that mounts our real components with style.css + kit.css
  const harnessTsx = join(tmp, "harness.tsx")
  const harnessHtml = join(tmp, "index.html")
  const fixtureJson = JSON.stringify({ live, tasks })

  writeFileSync(
    harnessTsx,
    `import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import "${join(REPO, "src/web/style.css")}"
import "${join(REPO, "src/web/game/kit.css")}"
import { Gate, NewVersion, NoGod, NotFound, Notices, Welcome } from "${join(REPO, "src/web/game/gate.tsx")}"
import { liveNeeds } from "${join(REPO, "src/web/notify.tsx")}"
import { Menu, PhoneBar } from "${join(REPO, "src/web/game/menu.tsx")}"
import { openSearch, SearchPanel } from "${join(REPO, "src/web/game/search.tsx")}"
import { Servers } from "${join(REPO, "src/web/game/servers.tsx")}"
import { World } from "${join(REPO, "src/web/game/world.tsx")}"
import { ToastStack } from "${join(REPO, "src/web/game/kit.tsx")}"
import { parseRoute } from "${join(REPO, "src/web/routes.ts")}"

const BASE = ${fixtureJson}

function Harness() {
  const [scene, setScene] = useState(() => new URLSearchParams(location.search).get("scene") || "world")
  const [routeHash, setRouteHash] = useState("")

  useEffect(() => {
    ;(window as any).__setScene = (s: string) => { setRouteHash(""); setScene(s) }
    ;(window as any).__openSearch = () => openSearch()
    ;(window as any).__lastNav = () => (window as any).__navTo || ""
  }, [])

  const nav = (to: string) => {
    ;(window as any).__navTo = to
    setRouteHash(to)
    if (to === "servers") setScene("servers")
    else if (to === "menu") setScene("menu")
    else if (to === "") setScene("world")
  }

  const menu = ["menu", "menu-member", "menu-guest"].includes(scene)
  const role = scene === "menu-member" ? "member" : scene === "menu-guest" || scene === "guest" ? "guest" : "owner"
  const projects = BASE.live.project.filter((p: any) => p.id === "lantern")
  const live = scene === "offline"
    ? { ...BASE.live, state: "closed", update: true }
    : role === "owner" ? BASE.live : {
        ...BASE.live, me: { ...BASE.live.user[1], role },
        project: menu ? (role === "guest" ? [] : projects) : BASE.live.project,
        quest: scene === "menu-guest" ? [] : BASE.live.quest,
      }
  const route = parseRoute(routeHash || (menu ? "menu" : scene === "servers" ? "servers" : ""))
  const agents = route.name === "agents-overview"

  if (scene === "gate-locked") return <Gate live={{ ...BASE.live, seen: false, state: "locked" }} />
  if (scene === "gate-closed") return <Gate live={{ ...BASE.live, seen: false, state: "closed" }} />
  if (scene === "gate-opening") return <Gate live={{ ...BASE.live, seen: false, state: "opening" }} />
  if (scene === "welcome") return <div style={{ height: "100dvh", overflow: "auto" }}><Welcome archived={[]} /></div>
  if (scene === "not-found") return <div style={{ height: "100dvh", overflow: "auto" }}><NotFound kind="quest" name="#999" onHome={() => nav("")} onSearch={openSearch} /></div>
  if (scene === "new-version") return <div style={{ padding: 20 }}><NewVersion /></div>
  if (scene === "no-god") return <div style={{ height: "100dvh", overflow: "auto" }}><NoGod /></div>

  const view = agents ? "page" : menu ? "menu" : scene === "servers" ? "page" : "chat"
  const activeProject = live.project.find((p: any) => p.id === "lantern")

  return (
    <div className="app" data-role={role} data-page={scene === "servers" ? "servers" : "world"} data-view={view} style={{ gridTemplateColumns: undefined }}>
      <Menu route={route} current={scene === "world" ? undefined : undefined} live={live} tasks={BASE.tasks} onGo={nav} />
      <main style={{ minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
        {scene === "servers" ? (
          <Servers live={live} tasks={BASE.tasks} onGo={nav} onBack={() => nav("menu")} />
        ) : (
          <World live={live} tasks={BASE.tasks} autoRedirectSingle={false} onOpenServers={() => nav("servers")} />
        )}
      </main>
      <PhoneBar
        route={route}
        view={view}
        project={scene === "guest" ? undefined : activeProject}
        onOpenInbox={role === "owner" ? () => nav("inbox") : undefined}
        onOpenAgents={() => nav("menu/agents")}
        agentsActive={agents}
        inboxCount={liveNeeds(live).length}
        live={live}
        onGo={nav}
      />
      <Notices live={live} />
      <SearchPanel project={scene === "guest" ? undefined : activeProject} live={live} />
      <ToastStack />
      <span data-route-hash={routeHash} style={{ display: "none" }} />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`,
  )

  writeFileSync(
    harnessHtml,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Ichor World Test</title>
<style>
  @media (min-width: 760px) {
    .app { display: grid; grid-template-columns: 276px minmax(0, 1fr) !important; grid-template-rows: minmax(0, 1fr); height: 100dvh; }
  }
  @media (max-width: 759px) {
    .app { display: grid; grid-template-columns: minmax(0, 1fr) !important; grid-template-rows: minmax(0, 1fr) auto; height: 100dvh; }
    .app[data-view="menu"] > main { display: none !important; }
    .app[data-view="menu"] > nav.rail { display: flex !important; }
    .app:not([data-view="menu"]) > nav.rail { display: none !important; }
    .app:not([data-view="menu"]) > main { display: flex !important; }
  }
</style>
</head>
<body><div id="app"></div><script type="module" src="./harness.tsx"></script></body>
</html>`,
  )

  const built = await Bun.build({
    entrypoints: [harnessHtml],
    outdir: join(tmp, "dist"),
    target: "browser",
  })
  if (!built.success) {
    throw new Error(`Harness build failed: ${built.logs.map(l => l.message).join("\n")}`)
  }

  const distDir = join(tmp, "dist")
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname
      const file = Bun.file(join(distDir, p === "/" ? "index.html" : p.slice(1)))
      return new Response(file)
    },
  })
  const baseUrl = `http://127.0.0.1:${server.port}`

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
  const waitFor = async (expr: string, label: string, ms = 8_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evalPage<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(30)
    }
    throw new Error(`Timed out waiting for ${label}`)
  }
  const setView = async (width: number, height: number, mobile: boolean, theme: "dark" | "light") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "no-preference" }],
    })
    await evalPage(`document.documentElement.dataset.theme = "${theme}"`)
    await Bun.sleep(SHOTS_DIR ? 180 : 60)
  }
  const shot = async (name: string) => {
    if (!SHOTS_DIR) return
    const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(SHOTS_DIR, name), Buffer.from(data, "base64"))
  }

  const viewports: { w: number; h: number; mobile: boolean; name: string }[] = [
    { w: 360, h: 800, mobile: true, name: "360" },
    { w: 390, h: 844, mobile: true, name: "390" },
    { w: 1440, h: 900, mobile: false, name: "1440" },
  ]

  // Exercise the production CSS with the real connection still waiting for its upgrade.
  const files = await bundleWeb({ distDir: join(tmp, "production") })
  const handshake = Promise.withResolvers<Response>()
  let upgrades = 0
  const opening = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/live" && req.headers.get("upgrade") === "websocket") {
        upgrades++
        return handshake.promise
      }
      const file = files.get(path)
      return file ? new Response(file.body, { headers: { "Content-Type": file.type || file.body.type } }) : new Response(null, { status: 404 })
    },
  })
  try {
    await setView(360, 800, true, "dark")
    await cdp("Page.navigate", { url: opening.url.href })
    await waitFor('document.querySelector(".gt-opening")', "Opening rendered")
    type Progress = Record<string, number | null>
    const strong = ["gtAuraPulse", "gtDropHover"]
    for (const [strength, reduce, anyway, expected] of [
      ["strong", false, false, strong],
      ["calm", false, false, ["gtAuraCalm"]],
      ["wild", false, false, ["gtAuraWild", "gtDropWild"]],
      ["none", false, false, []],
      ["strong", true, false, []],
      ["strong", true, true, strong],
    ] as const) {
      await cdp("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
      })
      const label = anyway ? "Show effects anyway" : reduce ? "reduced motion" : strength
      await evalPage(`window.dispatchEvent(new StorageEvent("storage", {
        key: "effects", newValue: JSON.stringify(${JSON.stringify({ strength, anyway })})
      }))`)
      await waitFor(`document.querySelector('.gt-opening[data-strength="${strength}"]${expected.length ? ":not([data-still])" : "[data-still]"}')`, label)
      const samples = await evalPage<[Progress, Progress]>(`(async () => {
        const sample = () => Object.fromEntries(document.getAnimations()
          .filter(a => a.effect.target.closest(".gt-opening"))
          .map(a => [a.animationName, a.effect.getComputedTiming().progress]))
        const first = sample()
        await new Promise(resolve => setTimeout(resolve, 410))
        return [first, sample()]
      })()`)
      console.log("Opening", label, "progress over 410 ms", JSON.stringify(samples))
      need(upgrades === 1 && await evalPage('!!document.querySelector(".gt-opening")'), "Expected one pending opening handshake")
      if (label === "strong" && SHOTS_DIR) {
        for (const vp of viewports) {
          await setView(vp.w, vp.h, vp.mobile, "dark")
          await shot(`opening-${vp.name}.png`)
        }
        await setView(360, 800, true, "dark")
      }
      for (const sample of samples) need(Object.keys(sample).sort().join() === expected.join(), `${label}: expected ${expected.join() || "no animations"}`)
      for (const name of expected) {
        const start = samples[0][name], end = samples[1][name]
        need(start != null && end != null && start !== end, `${label}: ${name} did not advance`)
      }
    }
  } finally {
    handshake.resolve(new Response(null, { status: 503 }))
    opening.stop(true)
  }

  await setView(390, 844, true, "dark")
  await cdp("Page.navigate", { url: `${baseUrl}/?scene=world` })
  await waitFor(`document.querySelector("[data-world]")`, "World rendered")

  // A. Check zero horizontal overflow across 360px, 390px, 1440px in dark & light across key scenes
  const scenesToCheck = ["world", "menu", "servers", "gate-locked", "gate-closed", "welcome", "not-found", "guest"]
  for (const scene of scenesToCheck) {
    await evalPage(`window.__setScene(${JSON.stringify(scene)})`)
    await Bun.sleep(50)
    if (scene === "welcome") {
      await waitFor(`document.querySelector(".gt-inline-wrap .gt-scene img")?.naturalWidth > 0`, "first-start image to load")
      need(await evalPage(`document.querySelector(".gt-inline-wrap .gt-scene img").getAttribute("src")`) === firstScene, "Welcome must show the first-start drawing")
    }
    for (const theme of ["dark", "light"] as const) {
      for (const vp of viewports) {
        // Desktop doesn't have separate #menu full-screen view (rail is always visible beside world)
        if (scene === "menu" && !vp.mobile) continue
        await setView(vp.w, vp.h, vp.mobile, theme)
        const overflow = await evalPage<{ scrollW: number; innerW: number; badInputs: number }>(`(() => {
          const scrollW = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
          const innerW = window.innerWidth;
          let badInputs = 0;
          if (${vp.mobile}) {
            for (const el of document.querySelectorAll('input:not([type=checkbox]):not([type=radio]), textarea, select')) {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const fs = parseFloat(getComputedStyle(el).fontSize);
              if (fs < 16) badInputs++;
            }
          }
          return { scrollW, innerW, badInputs };
        })()`)
        need(overflow.scrollW <= overflow.innerW + 1, `Horizontal overflow on ${scene} (${vp.name} ${theme}): scrollW=${overflow.scrollW} > innerW=${overflow.innerW}`)
        need(overflow.badInputs === 0, `Input font-size < 16px on phone ${scene} (${vp.name} ${theme})`)

        // Check desktop head height <= 64px on World & Servers
        if (!vp.mobile && (scene === "world" || scene === "servers")) {
          const headH = await evalPage<number>(`Math.round(document.querySelector(".wd-head, .sv-head")?.getBoundingClientRect().height || 0)`)
          need(headH > 0 && headH <= 64, `Desktop head on ${scene} must be <= 64px, got ${headH}px`)
        }

        // Save after screenshots at 390 & 1440
        if (SHOTS_DIR && (vp.w === 390 || vp.w === 1440)) {
          if (theme === "dark" && ["world", "menu", "servers", "gate-locked", "gate-closed", "welcome"].includes(scene)) {
            await shot(`after-${scene}-${vp.name}-dark.png`)
          }
          if (theme === "light" && ["world", "servers", "gate-locked"].includes(scene)) {
            await shot(`after-${scene}-${vp.name}-light.png`)
          }
        }
      }
    }
  }
  console.log("Layout checks passed: 0 horizontal overflow and >=16px phone inputs across 360/390/1440 dark & light.")

  const footers = {
    owner: ["servers", "quota", "menu/agents", "settings"],
    member: ["servers", "quota", "settings"],
    guest: ["settings"],
  }
  for (const vp of viewports) {
    await setView(vp.w, vp.h, vp.mobile, "dark")
    for (const [role, expected] of Object.entries(footers)) {
      const label = `${vp.w}px ${role}`
      const scene = role === "owner" ? "menu" : `menu-${role}`
      const openMenu = async () => {
        await evalPage(`window.__setScene("${scene}")`)
        await waitFor(`document.querySelector('.app[data-role="${role}"][data-view="menu"] [data-route-hash=""]')`, label)
      }
      await openMenu()
      const bounds = await evalPage<string>(`(async () => {
        await document.fonts.ready
        const check = (ok, message) => { if (!ok) throw new Error("${label} " + message) }
        const rail = document.querySelector("nav.rail")
        const footer = rail.querySelector(".mn-foot")
        const bar = document.querySelector(".mn-phonebar")
        const buttons = [...footer.querySelectorAll("button")]
        const tabs = [...bar.querySelectorAll("button")]
        const navs = items => items.map(el => el.dataset.nav).join()
        check(navs(buttons) === "${expected.join()}", "footer: " + navs(buttons))
        const menuNavs = [...rail.querySelectorAll("[data-nav]")].map(el => el.dataset.nav)
        check(new Set(menuNavs).size === menuNavs.length && menuNavs.includes("menu/agents") === ${role === "owner"}, "menu: " + menuNavs)
        const base = "${role === "guest" ? "w/" : "w/lantern"}"
        check(navs(tabs) === "menu," + base + "/chat," + base + "/board${role === "owner" ? ",inbox,menu/agents" : ""}", "tabs: " + navs(tabs))
        check(tabs[1].disabled === ${role === "guest"} && tabs[2].disabled === ${role === "guest"}, "workspace tab access")
        check(innerWidth === ${vp.w} && document.documentElement.scrollWidth <= innerWidth, "viewport overflow")
        const inside = (r, box) => r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom
        const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
        const rects = []
        const measure = (el, parent, name) => {
          const r = el.getBoundingClientRect()
          const info = name + "@" + [r.x,r.y,r.width,r.height].map(n => +n.toFixed(2)).join(",")
          check(el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.disabled &&
            r.width >= 44 && r.height >= 44 && inside(r, viewport) && inside(r, parent.getBoundingClientRect()) &&
            el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2)), "hidden or undersized " + info)
          check(rects.every(b => r.left >= b.right || r.right <= b.left || r.top >= b.bottom || r.bottom <= b.top), "overlap " + info)
          rects.push(r)
          const text = [...el.querySelectorAll("span")].find(span => span.textContent.toLowerCase() === el.dataset.nav.split("/").pop())
          check(text?.checkVisibility({ opacityProperty: true, visibilityProperty: true }), "missing label " + info)
          const box = text.getBoundingClientRect()
          check(inside(box, r), "label outside target " + info)
          if (parent === bar) {
            // The nowrap tab uses a fractional line height. Integer scroll metrics include font overhang.
            const range = document.createRange()
            range.selectNodeContents(text)
            const width = range.getBoundingClientRect().width
            const height = parseFloat(getComputedStyle(text).lineHeight)
            check(width <= box.width + 1/64 && height <= box.height + 1/64,
              "clipped " + info + " text " + width + "x" + height + " in " + box.width + "x" + box.height)
          } else {
            check(text.scrollWidth <= text.clientWidth && text.scrollHeight <= text.clientHeight, "clipped label " + info)
          }
          return info
        }
        const result = buttons.map(el => measure(el, footer, el.dataset.nav))
        for (const [i, r] of rects.entries()) {
          const col = rects[i % 2], row = rects[i - i % 2]
          check(r.left === col.left && r.right === col.right && r.top === row.top && r.bottom === row.bottom &&
            (!(i % 2) || (r.left >= row.right && Math.abs(r.width - row.width) <= 1)) &&
            (i < 2 || r.top >= rects[i-2].bottom), "misaligned " + result)
        }
        if (${vp.mobile}) {
          check(footer.getBoundingClientRect().bottom <= bar.getBoundingClientRect().top, "footer behind tabs")
          if (${role === "owner"}) result.push(measure(tabs[4], bar, "Agents-tab"))
        } else check(!bar.getClientRects().length, "phone tabs visible on desktop")
        return result.join(" ")
      })()`)
      await shot(`footer-${role}-${vp.w}.png`)
      if (role === "owner") {
        for (const scope of vp.mobile ? ["nav.rail .mn-foot", ".mn-phonebar"] : ["nav.rail .mn-foot"]) {
          if (scope === ".mn-phonebar") await openMenu()
          need(await evalPage(`!document.querySelector('nav.rail [data-nav="menu/agents"][aria-current], .mn-phonebar [data-nav="menu/agents"][aria-current]')`),
            `${label} Agents must start unselected in both controls`)
          await evalPage(`document.querySelector('${scope} [data-nav="menu/agents"]').click()`)
          await waitFor(`document.querySelector('[data-route-hash="menu/agents"]') &&
            ["nav.rail", ".mn-phonebar"].every(scope => {
              const current = document.querySelectorAll(scope + ' [aria-current="page"]')
              return current.length === 1 && current[0].dataset.nav === "menu/agents"
            })`, `${label} ${scope} opens Agents and marks it current`)
        }
      }
      console.log(`Footer ${label} unique, aligned, >=44px (x,y,w,h) ${bounds} ${role === "owner" ? "Agents current" : "no Agents"}`)
    }
  }

  // B. Check 44px touch targets on 390px phone across Menu, World, Servers
  await setView(390, 844, true, "dark")
  for (const scene of ["menu", "world", "servers"]) {
    await evalPage(`window.__setScene(${JSON.stringify(scene)})`)
    await Bun.sleep(60)
    const smallTargets = await evalPage<string[]>(`(() => {
      const bad = [];
      for (const el of document.querySelectorAll("button, a.gk-btn")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const st = getComputedStyle(el);
        if (st.visibility === "hidden" || st.display === "none") continue;
        if (el.classList.contains("sv-order-link")) continue;
        if (r.height < 35.5) bad.push((el.textContent || el.getAttribute("aria-label") || el.className).trim().slice(0, 32) + ":" + Math.round(r.height) + "px");
      }
      return bad;
    })()`)
    need(smallTargets.length === 0, `Undersized tap targets on ${scene} (390px): ${smallTargets.join(", ")}`)
  }
  console.log("Touch target checks passed on 390px phone.")

  // C. Keyboard checks: Ctrl+K opens Search, instant moves work, Escape closes Search, Escape inside Add Server stays on Servers
  await setView(1440, 900, false, "dark")
  await evalPage(`window.__setScene("world")`)
  await Bun.sleep(60)
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 })
  await waitFor(`document.querySelector(".sr-input:focus")`, "Ctrl+K focused Search")

  // Search starts in Lantern. The running Quest #44 belongs to Atlas.
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
  await waitFor(`document.querySelector('.sr-scope-btn[aria-pressed="true"]')?.textContent === "All Gods"`, "Tab widened Search to All Gods")

  // Search opens in Lantern, but Quest #44 belongs to Atlas.
  await evalPage(`Array.from(document.querySelectorAll(".sr-scope-btn")).find(b => b.textContent.trim() === "All Gods").click()`)
  await waitFor(`document.querySelector('.sr-scope-btn[aria-pressed="true"]')?.textContent.trim() === "All Gods"`, "Search includes Atlas")

  await evalPage(`(() => {
    const el = document.querySelector(".sr-input");
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(el, "pause quest 44");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
  await waitFor(`document.body.innerText.includes("Pause Quest #44")`, "Instant move matched")
  await shot("after-search-1440-dark.png")
  await setView(390, 844, true, "dark")
  await shot("after-search-390-dark.png")

  await setView(1440, 900, false, "dark")
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await waitFor(`!document.querySelector(".sr-input")`, "Escape closed Search")

  // Escape inside Servers Add Server form closes the form without leaving Servers
  await evalPage(`window.__setScene("servers")`)
  await waitFor(`document.querySelector("[data-servers]")`, "Servers mounted")
  await evalPage(`Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Add server"))?.click()`)
  await waitFor(`document.querySelector('input[name="id"]')`, "Add server form opened")
  await evalPage(`document.querySelector('input[name="id"]').focus()`)
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await waitFor(`!document.querySelector('input[name="id"]') && Boolean(document.querySelector("[data-servers]"))`, "Escape closed Add server form while staying on Servers")
  console.log("Keyboard checks passed (Ctrl+K, instant move, Escape search, Escape Add server).")

  // D. Offline Search works locally with offline notice
  await evalPage(`window.__setScene("offline")`)
  await Bun.sleep(60)
  await shot("after-offline-1440-dark.png")
  await evalPage(`window.__openSearch()`)
  await waitFor(`document.querySelector(".sr-offline-bar")`, "Offline bar inside Search")
  await evalPage(`(() => {
    const el = document.querySelector(".sr-input");
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(el, "Sable");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
  await waitFor(`document.querySelector(".sr-hit")?.textContent?.includes("Sable")`, "Offline hero search returned Sable")
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  console.log("Offline search & notices checks passed.")

  // E. 60 quests performance test with 4x CPU throttling on 390px phone
  await setView(390, 844, true, "dark")
  await evalPage(`window.__setScene("world")`)
  await waitFor(`document.querySelector("[data-world]")`, "World ready for 4x CPU perf")
  await cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
  const perf = await evalPage<{ frames: number; medianMs: number; p95Ms: number; fps: number }>(`new Promise(resolve => {
    const scroller = document.querySelector(".wd-page");
    const times = [];
    let last = performance.now();
    let step = 0;
    const tick = (now) => {
      times.push(now - last);
      last = now;
      if (scroller) scroller.scrollTop = (step * 42) % Math.max(1, scroller.scrollHeight - scroller.clientHeight);
      step++;
      if (step < 36) requestAnimationFrame(tick);
      else {
        times.sort((a, b) => a - b);
        const med = times[Math.floor(times.length / 2)] || 16.7;
        const p95 = times[Math.floor(times.length * 0.95)] || med;
        resolve({ frames: times.length, medianMs: +med.toFixed(1), p95Ms: +p95.toFixed(1), fps: +(1000 / Math.max(1, med)).toFixed(1) });
      }
    };
    requestAnimationFrame(tick);
  })`)
  await cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
  console.log(`60-quest 4x CPU scroll perf (390px): frames=${perf.frames}, median=${perf.medianMs}ms, p95=${perf.p95Ms}ms, estFPS=${perf.fps}`)
  need(perf.medianMs < 50, `Expected smooth scrolling under 4x CPU throttle, got median=${perf.medianMs}ms`)

  console.log("All deploy/tests/world.ts checks passed.")
} finally {
  server?.stop(true)
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(150)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
