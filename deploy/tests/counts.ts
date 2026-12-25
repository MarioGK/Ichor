/**
 * One count everywhere: renders Menu, World (start page) and each God's Board from the
 * exact same data and moment, reads the rendered numbers out of the HTML text, prints a
 * comparison table, and asserts they agree with each other and with hand-written numbers.
 *
 * Imports src/web/counts.ts LATE (after checking the rendered pages) so running this test
 * against the old code fails because the rendered numbers differ, not because a file is missing.
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Leader, Message, Project, Quest, Room, Routine, Server, Task, User } from "../../src/types.ts"
import type { State } from "../../src/web/live.ts"
import { parseRoute } from "../../src/web/routes.ts"
import * as BoardMod from "../../src/web/game/board.tsx"
import { Menu } from "../../src/web/game/menu.tsx"
import { loadAllBeings } from "../../src/web/game/sigil/being.ts"
import { World } from "../../src/web/game/world.tsx"
import { project as baseProject } from "../made-up.ts"

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&middot;", "·")
    .replace(/\s+/g, " ")
    .trim()
}

function parseCount(text: string, re: RegExp): number {
  const m = text.match(re)
  return m ? Number(m[1]) : 0
}

function parseWords(text: string): { needs: number; running: number; waiting: number } {
  const needs = parseCount(text, /(\d+)\s+needs?\s+you\b/i)
  const running = parseCount(text, /(\d+)\s+running\b/i)
  const waiting = parseCount(text, /(\d+)\s+waiting\b/i)
  return { needs, running, waiting }
}

function parseAgents(text: string): number {
  return parseCount(text, /(\d+)\s+agents?\b/i)
}

function extractByClass(html: string, className: string): string {
  const idx = html.indexOf(`class="${className}"`)
  if (idx < 0) return ""
  const openTagStart = html.lastIndexOf("<", idx)
  const tagMatch = /^<([a-z0-9]+)/i.exec(html.slice(openTagStart))
  if (!tagMatch) return ""
  const tag = tagMatch[1]!
  let depth = 0
  const re = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi")
  re.lastIndex = openTagStart
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    if (m[0].startsWith(`</`)) depth--
    else if (!m[0].endsWith("/>")) depth++
    if (depth === 0) return html.slice(openTagStart, re.lastIndex)
  }
  return ""
}

function extractButtonsContaining(html: string, needle: string): string {
  const re = /<button\b[\s\S]*?<\/button>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    if (m[0].includes(needle)) return m[0]
  }
  return ""
}

const NOW = Date.parse("2026-06-15T14:00:00Z")
const M = 60_000
const ago = (m: number) => NOW - m * M

function makeFixture(withMoney = false): { live: State; tasks: Task[] } {
  const lantern: Project = {
    ...baseProject,
    id: "lantern",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    live: "https://lantern.example.invalid/health",
    god: { server: "north", thread: "th-lantern-god", link: "", model: "atelier/quill:high", started: ago(4) },
    halls: {
      "r-hall": { server: "north", thread: "th-lantern-hall", link: "", model: "atelier/quill:high", started: ago(3) },
    },
    archived: undefined,
  }
  const forge: Project = {
    ...baseProject,
    id: "forge",
    name: "Forge Billing",
    url: "https://example.invalid/forge.git",
    live: undefined,
    god: undefined,
    halls: undefined,
    archived: undefined,
  }
  const vault: Project = {
    ...baseProject,
    id: "vault",
    name: "Archived Vault",
    url: "https://example.invalid/vault.git",
    god: { server: "north", thread: "th-vault-god", link: "", model: "atelier/quill:high", started: ago(9) },
    archived: ago(500),
  }

  const rooms: Room[] = [
    { id: "r-hall", name: "Guild Hall", owner: "u-owner", members: ["u-owner", "u-guest"], gods: ["lantern", "forge"], at: ago(1200) },
    { id: "r-old", name: "Old Hall", owner: "u-owner", members: ["u-owner"], gods: ["lantern"], at: ago(2000), archived: ago(300) },
  ]

  const users: User[] = [
    { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(5000) },
    { id: "u-guest", name: "Elena", email: "elena@example.com", role: "guest", at: ago(4000) },
  ]

  const leaders: Leader[] = [
    { id: "lead-1", project: "lantern", name: "Sable", field: "UI", avatar: 1, xp: 300, level: 3, delivered: 4, memory: [], skills: [], at: ago(8000) },
    { id: "lead-2", project: "forge", name: "Kestrel", field: "Billing", avatar: 3, xp: 200, level: 2, delivered: 2, memory: [], skills: [], at: ago(7000) },
  ]

  const quests: Quest[] = [
    // --- Lantern (4 running, 6 waiting, 4 quest needs, 2 done) ---
    {
      id: "q-l-run-1",
      n: 1,
      project: "lantern",
      title: "Faster search indexing",
      goal: "Speed up search indexing.",
      state: "working",
      hero: "lead-1",
      round: 1,
      at: ago(45),
      events: [{ at: ago(45), what: "posted" }, { at: ago(40), what: "begun", n: 1, server: "north" }],
    },
    {
      // Short check whose thread is also q.judge -> must count ONCE as 1 agent
      id: "q-l-short",
      n: 2,
      project: "lantern",
      title: "Tighten mobile header",
      goal: "Keep header compact on 360px.",
      state: "judging",
      hero: "lead-1",
      round: 1,
      at: ago(40),
      judge: { server: "north", thread: "th-short-dup", link: "", model: "atelier/reed:low", started: ago(6) },
      short: {
        judged: "abc1234",
        by: { server: "north", thread: "th-short-dup", link: "", model: "atelier/reed:low", started: ago(6) },
      },
      events: [{ at: ago(40), what: "posted" }, { at: ago(6), what: "judge", server: "north" }],
    },
    {
      // Ichor only prepares the Angel (no q.judge run) -> running quest, 0 agents
      id: "q-l-prep",
      n: 3,
      project: "lantern",
      title: "Prepare release notes",
      goal: "Prepare release notes.",
      state: "judging",
      round: 1,
      at: ago(38),
      events: [{ at: ago(38), what: "posted" }, { at: ago(2), what: "step", step: "join" }],
    },
    {
      // Going quest (even with leftover unended judge run) -> running quest, 0 agents
      id: "q-l-going",
      n: 4,
      project: "lantern",
      title: "Deploy updated icons",
      goal: "Update icons on live.",
      state: "going",
      round: 1,
      at: ago(35),
      pushed: ago(2),
      judge: { server: "north", thread: "th-going-stale", link: "", model: "atelier/quill:high", started: ago(15) },
      events: [{ at: ago(35), what: "posted" }, { at: ago(2), what: "pushing" }],
    },
    {
      // Waiting behind another quest
      id: "q-l-behind",
      n: 5,
      project: "lantern",
      title: "Add search highlights",
      goal: "Highlight matched terms.",
      state: "working",
      behind: [1],
      round: 1,
      at: ago(30),
      events: [{ at: ago(30), what: "posted" }, { at: ago(28), what: "waits", cause: "quest" }],
    },
    {
      // Waiting for a server
      id: "q-l-server",
      n: 6,
      project: "lantern",
      title: "Compress archive exports",
      goal: "Shrink export size.",
      state: "working",
      why: "All servers are full.",
      round: 1,
      at: ago(28),
      events: [{ at: ago(28), what: "posted" }, { at: ago(20), what: "waits", cause: "room", why: "All servers are full." }],
    },
    {
      // Waiting for a model limit (all allowed models limited)
      id: "q-l-limit",
      n: 7,
      project: "lantern",
      title: "Add dark mode contrast check",
      goal: "Verify contrast ratios.",
      state: "working",
      wants: { tier: "party", model: "atelier/spark:medium", models: [{ model: "foundry/anvil:high", until: NOW + 20 * M }] },
      round: 1,
      at: ago(25),
      events: [{ at: ago(25), what: "posted" }, { at: ago(18), what: "waits", cause: "limit" }],
    },
    {
      // Paused quest (even with leftover unended leader run -> waiting, 0 agents)
      id: "q-l-paused",
      n: 8,
      project: "lantern",
      title: "Refactor print stylesheet",
      goal: "Clean print layout.",
      state: "paused",
      before: "working",
      round: 1,
      at: ago(50),
      leader: { server: "south", thread: "th-paused-stale", link: "", model: "atelier/quill:high", started: ago(45) },
      events: [{ at: ago(50), what: "posted" }, { at: ago(19), what: "paused" }],
    },
    {
      // Posted (not yet started)
      id: "q-l-posted",
      n: 9,
      project: "lantern",
      title: "Show reading time on cards",
      goal: "Show estimated minutes.",
      state: "posted",
      round: 1,
      at: ago(10),
      events: [{ at: ago(10), what: "posted" }],
    },
    {
      // Asking quest in an ARCHIVED room -> NOT in openNeeds, must count as waiting everywhere
      id: "q-l-arch-room",
      n: 10,
      project: "lantern",
      room: "r-old",
      title: "Archived room plan review",
      goal: "Old room plan.",
      state: "asking",
      round: 1,
      at: ago(400),
      plan: { summary: "Old plan.", tests: [], risks: [], assumed: [] },
      events: [{ at: ago(400), what: "posted" }, { at: ago(390), what: "planned" }],
    },
    {
      // Plan to approve
      id: "q-l-asking",
      n: 11,
      project: "lantern",
      title: "Add keyboard shortcut sheet",
      goal: "Show shortcuts on ?.",
      state: "asking",
      round: 1,
      at: ago(22),
      plan: { summary: "Open shortcut sheet on ?.", tests: [], risks: [], assumed: [] },
      events: [{ at: ago(22), what: "posted" }, { at: ago(16), what: "planned" }],
    },
    {
      // Ready to go live
      id: "q-l-push",
      n: 12,
      project: "lantern",
      title: "Cache avatar thumbnails",
      goal: "Cache avatars locally.",
      state: "push?",
      round: 1,
      built: "Avatars are cached and verified.",
      at: ago(60),
      events: [{ at: ago(60), what: "posted" }, { at: ago(12), what: "passed" }],
    },
    {
      // Stuck (even with leftover unended judge run -> needs you, 0 agents)
      id: "q-l-stuck",
      n: 13,
      project: "lantern",
      title: "Fix Safari audio chime",
      goal: "Play chime on iPhone.",
      state: "stuck",
      why: "Did not pass in 6 rounds.",
      round: 6,
      at: ago(90),
      judge: { server: "south", thread: "th-stuck-stale", link: "", model: "atelier/quill:high", started: ago(25) },
      events: [{ at: ago(90), what: "posted" }, { at: ago(14), what: "stuck", cause: "rounds" }],
    },
    {
      // Model choice (free alternative available)
      id: "q-l-model",
      n: 14,
      project: "lantern",
      title: "Rewrite markdown parser",
      goal: "Speed up markdown rendering.",
      state: "working",
      wants: {
        tier: "party",
        model: "atelier/spark:medium",
        models: [{ model: "foundry/anvil:high" }, { model: "atelier/reed:low", until: NOW + 15 * M }],
      },
      round: 1,
      at: ago(33),
      events: [{ at: ago(33), what: "posted" }, { at: ago(11), what: "waits", cause: "owner" }],
    },
    {
      id: "q-l-done",
      n: 15,
      project: "lantern",
      title: "Delivered theme tokens",
      goal: "Ship dark tokens.",
      state: "delivered",
      round: 1,
      at: ago(120),
      ended: ago(20),
    },
    {
      id: "q-l-stopped",
      n: 16,
      project: "lantern",
      title: "Stopped experiment",
      goal: "Unused experiment.",
      state: "stopped",
      round: 1,
      at: ago(150),
      ended: ago(100),
    },

    // --- Forge Billing (2 running, 1 waiting, 1 quest need, 1 done) ---
    {
      id: "q-f-plan",
      n: 1,
      project: "forge",
      title: "Prorate annual invoices",
      goal: "Calculate mid-cycle proration.",
      state: "planning",
      hero: "lead-2",
      round: 1,
      at: ago(18),
      leader: { server: "south", thread: "th-f1-lead", link: "", model: "atelier/quill:high", started: ago(5) },
      events: [{ at: ago(18), what: "posted" }, { at: ago(5), what: "leader", server: "south" }],
    },
    {
      // Running quest in Guild Hall room
      id: "q-f-room-run",
      n: 2,
      project: "forge",
      room: "r-hall",
      title: "Unify invoice PDF margins",
      goal: "Fix PDF margins.",
      state: "working",
      hero: "lead-2",
      round: 1,
      at: ago(24),
      events: [{ at: ago(24), what: "posted" }, { at: ago(8), what: "begun", n: 1, server: "north" }],
    },
    {
      // Asking quest in Guild Hall room
      id: "q-f-room-ask",
      n: 3,
      project: "forge",
      room: "r-hall",
      title: "Approve tax receipt copy",
      goal: "Update tax receipt wording.",
      state: "asking",
      round: 1,
      at: ago(17),
      plan: { summary: "Update wording on receipts.", tests: [], risks: [], assumed: [] },
      events: [{ at: ago(17), what: "posted" }, { at: ago(15), what: "planned" }],
    },
    {
      // Waiting for model limit
      id: "q-f-wait",
      n: 4,
      project: "forge",
      title: "Export quarterly ledger",
      goal: "Add CSV export.",
      state: "planning",
      round: 1,
      at: ago(21),
      events: [{ at: ago(21), what: "posted" }, { at: ago(19), what: "waits", cause: "limit" }],
    },
    {
      id: "q-f-done",
      n: 5,
      project: "forge",
      title: "Retry webhook delivery",
      goal: "Retry failed webhooks.",
      state: "delivered",
      round: 1,
      at: ago(95),
      ended: ago(30),
    },

    // --- Archived Vault (must count NOWHERE) ---
    {
      id: "q-v-ask",
      n: 1,
      project: "vault",
      title: "Archived asking quest",
      goal: "Ignored.",
      state: "asking",
      round: 1,
      at: ago(600),
    },
    {
      id: "q-v-run",
      n: 2,
      project: "vault",
      room: "r-hall",
      title: "Archived running quest in room",
      goal: "Ignored everywhere.",
      state: "working",
      round: 1,
      at: ago(600),
    },
  ]

  const tasks: Task[] = [
    // Lantern q-l-run-1: 2 running agents (builder + checker)
    {
      id: "t-l1-1",
      quest: "q-l-run-1",
      n: 1,
      title: "Build prefix index",
      brief: "Build prefix index.",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: { server: "north", thread: "th-l1-t1", link: "", model: "atelier/spark:medium", started: ago(9) },
    },
    {
      id: "t-l1-2",
      quest: "q-l-run-1",
      n: 2,
      title: "Check query speed",
      brief: "Verify query latency.",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: { server: "north", thread: "th-l1-t2", link: "", model: "atelier/spark:medium", started: ago(14), ended: ago(5) },
      check: { server: "south", thread: "th-l1-t2c", link: "", model: "atelier/reed:low", started: ago(5) },
    },
    // Forge q-f-room-run: 1 running builder
    {
      id: "t-f2-1",
      quest: "q-f-room-run",
      n: 1,
      title: "Adjust page margins",
      brief: "Set 12mm margins.",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: { server: "north", thread: "th-f2-t1", link: "", model: "atelier/spark:medium", started: ago(8) },
    },
    // Archived vault running task: must NOT count as agent
    {
      id: "t-v2-1",
      quest: "q-v-run",
      n: 1,
      title: "Archived builder",
      brief: "Ignored.",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: { server: "north", thread: "th-v2-t1", link: "", model: "atelier/spark:medium", started: ago(500) },
    },
  ]

  const messages: Message[] = [
    // Lantern God question (non-quest need, newer than latest person message so it stays open)
    {
      id: "m-l-question",
      project: "lantern",
      from: "god",
      text: "Should we keep the dark header on print?",
      at: ago(5),
      asks: true,
    },
    // Lantern failed unread note (non-quest need, must not show twice on board!)
    {
      id: "m-l-unread",
      project: "lantern",
      from: "you",
      by: "u-owner",
      text: "Check invoice rounding on edge cases",
      at: ago(15),
      note: "open",
      state: "failed",
    },
    // Lantern normal open note (not failed -> stays in Open notes, not Needs you)
    {
      id: "m-l-open-ok",
      project: "lantern",
      from: "you",
      by: "u-owner",
      text: "Also remember to tidy old bookmarks later",
      at: ago(7),
      note: "open",
    },
    // Lantern open suggestion (NOT in Needs you; shown under Suggestions)
    {
      id: "m-l-suggest",
      project: "lantern",
      from: "god",
      text: "Try stronger model for Angel.",
      at: ago(16),
      suggest: {
        key: "sug-l-1",
        kind: "model",
        tier: "judge",
        was: "atelier/spark:medium",
        model: "atelier/quill:high",
        why: "Fewer round-2 retries.",
        state: "open",
      },
    },
    // Archived workspace question (must NOT count)
    {
      id: "m-v-ask",
      project: "vault",
      from: "god",
      text: "Archived question?",
      at: ago(500),
      asks: true,
    },
  ]

  const routines: Routine[] = [
    {
      id: "rt-lantern",
      project: "lantern",
      kind: "tidy",
      state: "running",
      at: ago(7),
      run: { server: "south", thread: "th-rt-lantern", link: "", model: "atelier/reed:low", started: ago(7) },
    },
    {
      id: "rt-vault",
      project: "vault",
      kind: "tidy",
      state: "running",
      at: ago(500),
      run: { server: "south", thread: "th-rt-vault", link: "", model: "atelier/reed:low", started: ago(500) },
    },
  ]

  const servers: Server[] = [
    { id: "north", ssh: null, on: true, load: { at: ago(0.2), online: true, cores: 16, load1: 4.2, freeGb: 24, totalGb: 64, diskGb: 120 } },
    { id: "south", ssh: "ops@south", on: true, load: { at: ago(0.2), online: true, cores: 8, load1: 2.1, freeGb: 16, totalGb: 32, diskGb: 90 } },
  ]

  const live: State = {
    state: "open",
    seen: true,
    wrong: "",
    note: "",
    me: users[0],
    store: { kind: "terrascale", ok: true },
    speech: true,
    here: {},
    update: false,
    first: {},
    version: "counts-test",
    hellos: 1,
    project: [lantern, forge, vault],
    room: rooms,
    quest: quests,
    task: tasks,
    leader: leaders,
    tavern: [],
    user: users,
    message: messages,
    media: [],
    server: servers,
    routine: routines,
    habit: [],
    settings: [
      {
        id: "main",
        rent: { ...rentDefaults, on: withMoney },
        ...(withMoney
          ? {
              rent_state: {
                at: ago(1),
                balance_usd: 0,
                day_usd: 0,
                month_usd: 0,
                why: "Balance is too low for a new server.",
                owner: true,
                since: ago(10),
              },
            }
          : {}),
      },
    ],
  }

  return { live, tasks }
}

function renderGodBoard(live: State, tasks: Task[], project: Project): string {
  const BoardView = (BoardMod as Record<string, unknown>).BoardView as
    | ((props: { project: Project; view: string; quest: string; live: State; tasks: Task[]; now: number }) => ReturnType<typeof createElement>)
    | undefined
  if (BoardView) {
    return renderToStaticMarkup(createElement(BoardView, { project, view: "board", quest: "", live, tasks, now: NOW }))
  }
  const boardQuests = live.quest.filter(q => q.project === project.id)
  const notes = live.message.filter(m => m.from === "you" && m.note === "open" && !m.wake && m.project === project.id)
  const suggestions = live.message.filter(m => m.project === project.id && !m.room && m.suggest?.state === "open")
  return renderToStaticMarkup(
    createElement(BoardMod.QuestsView, {
      quests: boardQuests,
      allQuests: live.quest,
      tasks,
      leaders: live.leader.filter(l => l.project === project.id),
      projects: live.project,
      servers: live.server,
      notes,
      suggestions,
      users: live.user,
      rooms: live.room,
      me: live.me,
      inRoom: false,
      chosen: "",
      guest: false,
      project,
      connected: true,
      now: NOW,
    }),
  )
}

function readBoardNumbers(html: string): {
  needs: number
  running: number
  waiting: number
  agents: number
  summary: { needs: number; running: number; waiting: number }
  needRows: number
  runRows: number
  suggestionsCount: number
} {
  const tabCount = (group: string) => {
    const m = html.match(new RegExp(`data-group="${group}"[^>]*>[\\s\\S]*?<span class="gb-ftab-n"[^>]*>(\\d+)<`, "i"))
    return m ? Number(m[1]) : 0
  }
  const summaryText = stripTags(extractByClass(html, "gb-summary-line"))
  const devText = stripTags(extractByClass(html, "gb-dev-line"))
  const needsSecMatch = html.match(/<section class="gb-section" aria-label="Needs you">([\s\S]*?)<\/section>/i)
  const needsSecHtml = needsSecMatch ? needsSecMatch[1]! : ""
  const needRows = [...needsSecHtml.matchAll(/<article\b[^>]*class="gb-row\b/g)].length
  const runSecMatch = html.match(/<section class="gb-section" aria-label="Running">([\s\S]*?)<\/section>/i)
  const runRows = runSecMatch ? [...runSecMatch[1]!.matchAll(/<article\b[^>]*class="gb-row\b/g)].length : 0
  const sugSecMatch = html.match(/<section class="gb-section" aria-label="Suggestions">([\s\S]*?)<\/section>/i)
  const suggestionsCount = sugSecMatch ? parseCount(stripTags(sugSecMatch[1]!), /Suggestions\s+(\d+)/i) : 0

  return {
    needs: tabCount("you"),
    running: tabCount("run"),
    waiting: tabCount("wait"),
    agents: parseAgents(devText),
    summary: parseWords(summaryText),
    needRows,
    runRows,
    suggestionsCount,
  }
}

await loadAllBeings()

// ==========================================================================
// 1. RENDER MENU, WORLD, AND BOTH GOD BOARDS BEFORE IMPORTING src/web/counts.ts
// ==========================================================================

const EXPECTED = {
  all: { needs: 7, running: 6, waiting: 7, agents: 8, openQuests: 18, questNeeds: 5 },
  lantern: { needs: 6, running: 4, waiting: 6, agents: 6, openQuests: 14, questNeeds: 4, suggestions: 1 },
  forge: { needs: 1, running: 2, waiting: 1, agents: 2, openQuests: 4, questNeeds: 1, suggestions: 0 },
  hall: { needs: 1, running: 1, waiting: 0, agents: 2, openQuests: 2, questNeeds: 1 },
} as const

const { live, tasks } = makeFixture(false)
const lantern = live.project.find(p => p.id === "lantern")!
const forge = live.project.find(p => p.id === "forge")!

const menuHtml = renderToStaticMarkup(createElement(Menu, { route: parseRoute(""), live, tasks, now: NOW }))
const worldHtml = renderToStaticMarkup(
  createElement(World as any, {
    live,
    tasks,
    now: NOW,
    autoRedirectSingle: false,
    initialShowAllYou: true,
    initialShowAllAgents: true,
  }),
)
const lanternBoardHtml = renderGodBoard(live, tasks, lantern)
const forgeBoardHtml = renderGodBoard(live, tasks, forge)

// Read All Gods totals from Menu & World
const menuWorldText = stripTags(extractButtonsContaining(menuHtml, ">All Gods<"))
const menuServersText = stripTags(extractButtonsContaining(menuHtml, ">Servers<"))
const menuAll = { ...parseWords(menuWorldText), agents: parseAgents(menuServersText) }

const worldHeadText = stripTags(extractByClass(worldHtml, "wd-head"))
const worldNeedsSec = worldHtml.match(/<section class="wd-sec" aria-label="Needs you across all Gods">([\s\S]*?)<\/section>/i)?.[1] ?? ""
const worldAgentsSec = worldHtml.match(/<section class="wd-sec" aria-label="Agents at work">([\s\S]*?)<\/section>/i)?.[1] ?? ""
const worldNeedsHeader = parseCount(stripTags(worldNeedsSec), /Needs you\s+(\d+)/i)
const worldNeedRows = [...worldNeedsSec.matchAll(/class="wd-need-row"/g)].length
const worldAgentsHeader = parseCount(stripTags(worldAgentsSec), /Agents at work\s+(\d+)/i)
const worldAgentChips = [...worldAgentsSec.matchAll(/class="wd-being-chip"/g)].length
const worldAll = { ...parseWords(worldHeadText), agents: worldAgentsHeader }

// Read per-God numbers from Menu row, World citadel, and God's Board
const menuLanternText = stripTags(extractButtonsContaining(menuHtml, ">Lantern<"))
const menuForgeText = stripTags(extractButtonsContaining(menuHtml, ">Forge Billing<"))
const worldLanternText = stripTags(extractButtonsContaining(worldHtml, ">Lantern<"))
const worldForgeText = stripTags(extractButtonsContaining(worldHtml, ">Forge Billing<"))

const menuLantern = parseWords(menuLanternText)
const menuForge = parseWords(menuForgeText)
const citadelLantern = { ...parseWords(worldLanternText), agents: parseAgents(worldLanternText) }
const citadelForge = { ...parseWords(worldForgeText), agents: parseAgents(worldForgeText) }
const boardLantern = readBoardNumbers(lanternBoardHtml)
const boardForge = readBoardNumbers(forgeBoardHtml)

// Print comparison table
const row = (scope: string, page: string, n: { needs: number; running: number; waiting: number; agents?: number }) =>
  `| ${scope.padEnd(9)} | ${page.padEnd(10)} | ${String(n.needs).padStart(8)} | ${String(n.running).padStart(7)} | ${String(n.waiting).padStart(7)} | ${n.agents === undefined ? "   -  " : String(n.agents).padStart(6)} |`

console.log([
  "+-----------+------------+----------+---------+---------+--------+",
  "| Scope     | Page       | NeedsYou | Running | Waiting | Agents |",
  "+-----------+------------+----------+---------+---------+--------+",
  row("All Gods", "Expected", EXPECTED.all),
  row("All Gods", "Menu", menuAll),
  row("All Gods", "Start", worldAll),
  "+-----------+------------+----------+---------+---------+--------+",
  row("Lantern", "Expected", EXPECTED.lantern),
  row("Lantern", "Menu row", menuLantern),
  row("Lantern", "Citadel", citadelLantern),
  row("Lantern", "Board", boardLantern),
  "+-----------+------------+----------+---------+---------+--------+",
  row("Forge", "Expected", EXPECTED.forge),
  row("Forge", "Menu row", menuForge),
  row("Forge", "Citadel", citadelForge),
  row("Forge", "Board", boardForge),
  "+-----------+------------+----------+---------+---------+--------+",
].join("\n"))

// No page may show a count called "building" or "N active"
for (const [label, html] of [
  ["Menu", menuHtml],
  ["Start", worldHtml],
  ["Lantern Board", lanternBoardHtml],
  ["Forge Board", forgeBoardHtml],
] as const) {
  const txt = stripTags(html)
  need(!/\b\d+\s+building\b/i.test(txt), `${label} must never say "N building": ${txt.match(/\b\d+\s+building\b/i)?.[0]}`)
}
need(!/\b\d+\s+active\b/i.test(menuServersText), `Menu Servers line must say "N agents", not "N active": "${menuServersText}"`)

// Compare Menu vs Start page totals vs Expected
for (const [name, actual] of [["Menu", menuAll], ["Start", worldAll]] as const) {
  need(actual.needs === EXPECTED.all.needs, `${name} All Gods needsYou=${actual.needs}, expected ${EXPECTED.all.needs}`)
  need(actual.running === EXPECTED.all.running, `${name} All Gods running=${actual.running}, expected ${EXPECTED.all.running}`)
  need(actual.waiting === EXPECTED.all.waiting, `${name} All Gods waiting=${actual.waiting}, expected ${EXPECTED.all.waiting}`)
  need(actual.agents === EXPECTED.all.agents, `${name} All Gods agents=${actual.agents}, expected ${EXPECTED.all.agents}`)
}
need(worldNeedsHeader === EXPECTED.all.needs, `Start page Needs you header=${worldNeedsHeader}, expected ${EXPECTED.all.needs}`)
need(worldNeedRows === worldNeedsHeader, `Start page Needs you rows (${worldNeedRows}) must equal header number (${worldNeedsHeader})`)
need(worldAgentChips === worldAgentsHeader, `Start page Agents at work chips (${worldAgentChips}) must equal header number (${worldAgentsHeader})`)
need(worldNeedsSec.includes("Should we keep the dark header on print?"), "Start page Needs you must show the God question")
need(worldNeedsSec.includes("Check invoice rounding on edge cases"), "Start page Needs you must show the unread note")

// Compare per-God Menu row, Citadel, and Board against Expected
for (const [godName, exp, menuRow, citadel, board, boardHtml] of [
  ["Lantern", EXPECTED.lantern, menuLantern, citadelLantern, boardLantern, lanternBoardHtml],
  ["Forge", EXPECTED.forge, menuForge, citadelForge, boardForge, forgeBoardHtml],
] as const) {
  for (const [surface, got] of [["Menu row", menuRow], ["Citadel", citadel], ["Board tabs", board], ["Board summary", board.summary]] as const) {
    need(got.needs === exp.needs, `${godName} ${surface} needsYou=${got.needs}, expected ${exp.needs}`)
    need(got.running === exp.running, `${godName} ${surface} running=${got.running}, expected ${exp.running}`)
    need(got.waiting === exp.waiting, `${godName} ${surface} waiting=${got.waiting}, expected ${exp.waiting}`)
  }
  need(citadel.agents === exp.agents, `${godName} Citadel agents=${citadel.agents}, expected ${exp.agents}`)
  need(board.agents === exp.agents, `${godName} Board agents=${board.agents}, expected ${exp.agents}`)
  need(board.needRows === exp.needs, `${godName} Board Needs you rows (${board.needRows}) must equal number (${exp.needs})`)
  need(board.runRows === exp.running, `${godName} Board Running rows (${board.runRows}) must equal number (${exp.running})`)
  need(board.suggestionsCount === exp.suggestions, `${godName} Board Suggestions count=${board.suggestionsCount}, expected ${exp.suggestions}`)
  need(!stripTags(boardHtml).includes("Archived Vault"), `${godName} Board must not show archived workspace`)
}

// Lantern board: unread note must appear ONCE (in Needs you), NOT duplicated in Open notes
{
  const unreadMatches = [...lanternBoardHtml.matchAll(/Check invoice rounding on edge cases/g)].length
  need(unreadMatches === 1, `Unread note must appear once on Lantern board (not duplicated in Open notes), found ${unreadMatches}`)
  need(lanternBoardHtml.includes("Also remember to tidy old bookmarks later"), "Normal open note must still appear in Open notes")
  need(lanternBoardHtml.includes("Should we keep the dark header on print?"), "God question must appear in Lantern board Needs you")
}

// ==========================================================================
// 2. LATE IMPORT OF src/web/counts.ts — DIRECT VERIFICATION, MONEY NEED & GUESTS
// ==========================================================================

const { counts, liveCounts } = await import("../../src/web/counts.ts")

{
  const c = liveCounts(live, tasks, NOW)
  // Cache returns exact same reference on unchanged inputs
  need(liveCounts(live, tasks, NOW) === c, "liveCounts must return cached object on unchanged inputs")

  // Conservation: running + waiting + quests that need you === all open quests
  const openAll = live.quest.filter(q => q.project !== "vault" && q.state !== "delivered" && q.state !== "stopped").length
  need(c.all.running + c.all.waiting + c.all.youQuests.length === openAll, `All Gods conservation failed: ${c.all.running}+${c.all.waiting}+${c.all.youQuests.length} !== ${openAll}`)
  need(openAll === EXPECTED.all.openQuests, `Expected ${EXPECTED.all.openQuests} open quests, got ${openAll}`)

  for (const [id, exp, scope] of [
    ["all", EXPECTED.all, c.all],
    ["lantern", EXPECTED.lantern, c.forProject("lantern")],
    ["forge", EXPECTED.forge, c.forProject("forge")],
    ["r-hall", EXPECTED.hall, c.forRoom("r-hall")],
  ] as const) {
    need(scope.needsYou === exp.needs && scope.needs.length === exp.needs, `${id}: needs mismatch`)
    need(scope.running === exp.running && scope.runningQuests.length === exp.running, `${id}: running mismatch`)
    need(scope.waiting === exp.waiting && scope.waitingQuests.length === exp.waiting, `${id}: waiting mismatch`)
    need(scope.agentsCount === exp.agents && scope.agents.length === exp.agents, `${id}: agents mismatch`)
    need(scope.youQuests.length === exp.questNeeds, `${id}: questNeeds mismatch`)
    need(scope.running + scope.waiting + scope.youQuests.length === exp.openQuests, `${id}: open quests conservation failed`)
  }

  // Archived workspace counts nowhere
  const vc = c.forProject("vault")
  need(vc.needsYou === 0 && vc.running === 0 && vc.waiting === 0 && vc.agentsCount === 0, "Archived workspace must have 0 counts everywhere")
}

// Money need: counts ONLY in All Gods (not on any single God), shown in Start page Needs you with gold button to #servers
{
  const moneyFx = makeFixture(true)
  const mc = liveCounts(moneyFx.live, moneyFx.tasks, NOW)
  need(mc.hasMoney === true, "Money need must set hasMoney")
  need(mc.all.needsYou === EXPECTED.all.needs + 1, `Money need must increment All Gods needsYou to ${EXPECTED.all.needs + 1}, got ${mc.all.needsYou}`)
  need(mc.forProject("lantern").needsYou === EXPECTED.lantern.needs, "Money need must NOT count on Lantern")
  need(mc.forProject("forge").needsYou === EXPECTED.forge.needs, "Money need must NOT count on Forge")

  const moneyMenu = renderToStaticMarkup(createElement(Menu, { route: parseRoute(""), live: moneyFx.live, tasks: moneyFx.tasks, now: NOW }))
  const moneyWorld = renderToStaticMarkup(
    createElement(World as any, {
      live: moneyFx.live,
      tasks: moneyFx.tasks,
      now: NOW,
      autoRedirectSingle: false,
      initialShowAllYou: true,
      initialShowAllAgents: true,
    }),
  )
  const moneyMenuAll = parseWords(stripTags(extractButtonsContaining(moneyMenu, ">All Gods<")))
  const moneyWorldHead = parseWords(stripTags(extractByClass(moneyWorld, "wd-head")))
  need(moneyMenuAll.needs === EXPECTED.all.needs + 1, `Menu All Gods must include money need (${moneyMenuAll.needs})`)
  need(moneyWorldHead.needs === EXPECTED.all.needs + 1, `Start page head must include money need (${moneyWorldHead.needs})`)
  need(moneyWorld.includes('data-need-kind="money"') && moneyWorld.includes('data-need-url="/#servers"'), "Start page Needs you must show money need row leading to /#servers")
}

// Guest privacy: never sees needsYou, agents, servers, or models; Board keeps "For owner"
{
  const guestLive: State = { ...live, me: live.user[1] }
  const gc = counts({
    projects: guestLive.project,
    rooms: guestLive.room,
    quests: guestLive.quest,
    tasks,
    messages: guestLive.message,
    users: guestLive.user,
    leaders: guestLive.leader,
    routines: guestLive.routine,
    settings: guestLive.settings[0],
    guest: true,
    now: NOW,
  })
  need(gc.all.needsYou === 0 && gc.all.agentsCount === 0, "Guest counts must have 0 needsYou and 0 agents")
  const hall = guestLive.room.find(r => r.id === "r-hall")!
  const guestMenu = stripTags(renderToStaticMarkup(createElement(Menu, { route: parseRoute("menu"), live: guestLive, tasks, now: NOW })))
  need(!/\bneeds?\s+you\b|\bagents?\b/i.test(guestMenu), `Guest menu leaked owner counts: ${guestMenu}`)
  const guestBoardHtml = renderToStaticMarkup(
    createElement(BoardMod.BoardView, { room: hall, view: "board", quest: "", live: guestLive, tasks, now: NOW }),
  )
  const guestBoardText = stripTags(guestBoardHtml)
  need(guestBoardText.includes("For owner"), "Guest room board must keep 'For owner'")
  need(!/\bneeds?\s+you\b|\bagents?\b/i.test(guestBoardText), `Guest room board leaked owner counts/agents: ${guestBoardText}`)
}

console.log("All counts.ts checks passed (Menu, Start page, Boards, conservation, money need, archived places, guest privacy).")
