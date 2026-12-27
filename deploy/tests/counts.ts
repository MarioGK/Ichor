/**
 * One count everywhere: renders Menu, World (start page), Board, Chat head,
 * Blood Atlas (head + needs strip + citadel panel), Servers (head + machines + serverGlance)
 * and History from the exact same data and moment, reads the rendered numbers out of the HTML
 * text, prints one comparison table, and asserts they agree with each other and with expected numbers.
 *
 * Designed so running this test against the code before this task fails because numbers differ,
 * never because an import is missing.
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { past } from "../../src/history.ts"
import type { Leader, Message, Project, Quest, Routine, Server, Task, User } from "../../src/types.ts"
import * as AtlasMod from "../../src/web/atlas/index.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { needsEntries, NeedsStripView } from "../../src/web/atlas/needs.tsx"
import { resolveView } from "../../src/web/workspace-view.ts"
import { AtlasSheetView, type CitadelOverview } from "../../src/web/atlas/sheet.tsx"
import * as BoardMod from "../../src/web/game/board.tsx"
import { collectGoldItems, GodHead, NeedsBar } from "../../src/web/game/chat.tsx"
import { serverGlance } from "../../src/web/game/glance.ts"
import { HistoryPage, HistoryTable } from "../../src/web/game/history.tsx"
import { Menu, PhoneBar } from "../../src/web/game/menu.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { Servers } from "../../src/web/game/servers.tsx"
import { loadAllBeings } from "../../src/web/game/sigil/being.ts"
import { projectGodGlance, World } from "../../src/web/game/world.tsx"
import type { State } from "../../src/web/live.ts"
import { liveNeeds } from "../../src/web/notify.tsx"
import { parseRoute } from "../../src/web/routes.ts"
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

function readNeedsBarNumbers(html: string): { needs: number; full: string; shortN: number; step: string } {
  if (!html) return { needs: 0, full: "", shortN: 0, step: "" }
  const full = html.match(/class="gchat-needs-badge-full"[^>]*>([^<]*)</)?.[1]?.trim() ?? ""
  const shortN = Number(html.match(/class="gchat-needs-badge-short"[^>]*>(\d+)</)?.[1] ?? 0)
  const step = html.match(/class="gchat-needs-step"[^>]*aria-label="([^"]+)"/)?.[1] ?? ""
  const m = full.match(/^(\d+)\s+needs?\s+you$/i)
  const needs = m ? Number(m[1]) : full === "Needs you" ? 1 : shortN
  return { needs, full, shortN, step }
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
    members: ["u-member"],
    god: { server: "north", thread: "th-lantern-god", link: "", model: "atelier/quill:high", started: ago(4) },
    memberGod: { server: "north", thread: "th-lantern-member-god", link: "", model: "atelier/quill:high", started: ago(3) },
    archived: undefined,
  }
  const forge: Project = {
    ...baseProject,
    id: "forge",
    name: "Forge Billing",
    url: "https://example.invalid/forge.git",
    live: undefined,
    god: undefined,
    memberGod: undefined,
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

  const users: User[] = [
    { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(5000) },
    { id: "u-guest", name: "Elena", email: "elena@example.com", role: "guest", at: ago(4000) },
    { id: "u-member", name: "Nadia", email: "nadia@example.com", role: "guest", at: ago(3500) },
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
      // Stuck quest that the God is waiting on (help.state === "waiting") -> NOT in openNeeds, must count as waiting everywhere
      id: "q-l-help-wait",
      n: 10,
      project: "lantern",
      title: "Wait for earlier quest to clear",
      goal: "Resume once earlier quest lands.",
      state: "stuck",
      help: { state: "waiting", n: 1, reasons: [], total: 1, after: 1 },
      round: 1,
      at: ago(400),
      events: [{ at: ago(400), what: "posted" }, { at: ago(390), what: "stuck", cause: "merge" }],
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
      // Second running quest on Forge
      id: "q-f-run",
      n: 2,
      project: "forge",
      title: "Unify invoice PDF margins",
      goal: "Fix PDF margins.",
      state: "working",
      hero: "lead-2",
      round: 1,
      at: ago(24),
      events: [{ at: ago(24), what: "posted" }, { at: ago(8), what: "begun", n: 1, server: "north" }],
    },
    {
      // Asking quest on Forge
      id: "q-f-ask",
      n: 3,
      project: "forge",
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
      title: "Archived running quest",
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
    // Forge q-f-run: 1 running builder
    {
      id: "t-f2-1",
      quest: "q-f-run",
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
    // Lantern God question addressed to a member (must NOT count for owner; MUST count for that member)
    {
      id: "m-l-member-ask",
      project: "lantern",
      from: "god",
      to: "u-member",
      text: "Should I sort your saved filters alphabetically?",
      at: ago(4),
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
    // Deliberately stale load.turns=9 on north: Servers and serverGlance must count real agents (5), not load.turns!
    { id: "north", ssh: null, on: true, load: { at: ago(0.2), online: true, cores: 16, load1: 4.2, freeGb: 24, totalGb: 64, diskGb: 120, turns: 9 } },
    { id: "south", ssh: "ops@south", on: true, load: { at: ago(0.2), online: true, cores: 8, load1: 2.1, freeGb: 16, totalGb: 32, diskGb: 90, turns: 1 } },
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
    room: [],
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
    schedule: [],
    todo: [],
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
  const suggestions = live.message.filter(m => m.project === project.id && m.suggest?.state === "open")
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
      me: live.me,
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
    const m = html.match(new RegExp(`data-group="${group}"[^>]*>(?:(?!<\\/button>)[\\s\\S])*?<span class="gb-ftab-n"[^>]*>(?:<[^>]+>)*(\\d+)<`, "i"))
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

function readGodHeadNumbers(html: string): {
  statusLine: string
  status: { needs: number; running: number; waiting: number }
  chipRunning: number
  chipWaiting: number | undefined
  chipNeeds: number
  questsBadge: number
} {
  const statusLine = stripTags(extractByClass(html, "gchat-head-line"))
  const chipVal = (name: string): number | undefined => {
    const m = html.match(new RegExp(`<span class="gchat-hud-chip-k">${name}</span><span class="gchat-hud-chip-v">(\\d+)</span>`, "i"))
    return m ? Number(m[1]) : undefined
  }
  const badgeMatch = html.match(/class="gchat-icon-btn gchat-board"[\s\S]*?<b class="count">(\d+)<\/b>/i)
  return {
    statusLine,
    status: parseWords(statusLine),
    chipRunning: chipVal("Running") ?? 0,
    chipWaiting: chipVal("Waiting"),
    chipNeeds: chipVal("Needs you") ?? 0,
    questsBadge: badgeMatch ? Number(badgeMatch[1]) : 0,
  }
}

function readNeedsBarCount(html: string): number {
  if (!html.includes("gchat-needs-bar")) return 0
  const shortM = html.match(/class="gchat-needs-badge-short"[^>]*>(\d+)</i)
  if (shortM) return Number(shortM[1])
  const fullM = html.match(/class="gchat-needs-badge-full"[^>]*>([^<]+)</i)
  if (!fullM) return 0
  const text = fullM[1]!.trim()
  const numM = text.match(/^(\d+)\s+needs?\s+you$/i)
  if (numM) return Number(numM[1])
  if (/^needs?\s+you$/i.test(text)) return 1
  return 0
}

function readServersNumbers(html: string): {
  headAgents: number
  headOther: number
  headLine: string
  byMachine: Record<string, { state: string; agents: number; other: number; rows: number; live: boolean; hasLiveDot: boolean }>
} {
  const headLine = stripTags(extractByClass(html, "sv-line"))
  const headAgents = parseCount(headLine, /(\d+)\s+active\s+threads?\b/i)
  const headOther = parseCount(headLine, /(\d+)\s+other\s+work\b/i)
  const byMachine: Record<string, { state: string; agents: number; other: number; rows: number; live: boolean; hasLiveDot: boolean }> = {}
  const cards = [...html.matchAll(/<article\b[^>]*class="sv-machine[^"]*"[\s\S]*?<\/article>/gi)].map(m => m[0])
  for (const card of cards) {
    const name = stripTags(card.match(/<h3 class="sv-mname">([\s\S]*?)<\/h3>/i)?.[1] ?? "")
    const stateMatch = card.match(/<span class="sv-mstate"([^>]*)>([\s\S]*?)<\/span>/i)
    const state = stripTags(stateMatch?.[2] ?? "")
    const live = !!(stateMatch?.[1] && /data-live="true"/.test(stateMatch[1]))
    const hasLiveDot = card.includes('class="sv-live-dot"')
    const rows = [...card.matchAll(/class="sv-m-agent"/g)].length
    byMachine[name] = {
      state,
      agents: parseCount(state, /(\d+)\s+threads?\b/i),
      other: parseCount(state, /(\d+)\s+other\s+work\b/i),
      rows,
      live,
      hasLiveDot,
    }
  }
  return { headAgents, headOther, headLine, byMachine }
}

function readHistoryNumbers(pageHtml: string, fullTableHtml: string): {
  notFinishedTab: number
  hasOldRunningTab: boolean
  hasOldStillRunning: boolean
  runBadges: number
  waitBadges: number
  youBadges: number
} {
  const tabCount = (label: string): number | undefined => {
    const m = pageHtml.match(new RegExp(`<button\\b[^>]*role="tab"[^>]*>[\\s\\S]*?${label}[\\s\\S]*?<span[^>]*>(\\d+)</span>[\\s\\S]*?</button>`, "i"))
    return m ? Number(m[1]) : undefined
  }
  const notFinishedTab = tabCount("Not finished") ?? 0
  const hasOldRunningTab = tabCount("Running") !== undefined
  const hasOldStillRunning = pageHtml.includes("Still running") || fullTableHtml.includes("Still running")
  const runBadges = [...fullTableHtml.matchAll(/class="hist-badge"[^>]*data-kind="run"/g)].length
  const waitBadges = [...fullTableHtml.matchAll(/class="hist-badge"[^>]*data-kind="wait"/g)].length
  const youBadges = [...fullTableHtml.matchAll(/class="hist-badge"[^>]*data-kind="you"/g)].length
  return { notFinishedTab, hasOldRunningTab, hasOldStillRunning, runBadges, waitBadges, youBadges }
}

await loadAllBeings()

// ==========================================================================
// 1. RENDER EVERY PAGE FOR THE EXACT SAME DATA & MOMENT
// ==========================================================================

const EXPECTED = {
  all: { needs: 7, running: 6, waiting: 7, agents: 8, openQuests: 18, questNeeds: 5, northAgents: 5, southAgents: 3 },
  lantern: { needs: 6, running: 4, waiting: 6, agents: 6, openQuests: 14, questNeeds: 4, suggestions: 1, northAgents: 4, southAgents: 2 },
  forge: { needs: 1, running: 2, waiting: 1, agents: 2, openQuests: 4, questNeeds: 1, suggestions: 0, northAgents: 1, southAgents: 1 },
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

const { counts, liveCounts } = await import("../../src/web/counts.ts")
const sharedCounts = liveCounts(live, tasks, NOW)

// Chat heads + gold bars (Lantern God, Forge God) — rendered without thinking so status line shows counts directly
const lanternMsgs = live.message.filter(m => m.project === lantern.id)
const forgeMsgs = live.message.filter(m => m.project === forge.id)
const lanternQuests = live.quest.filter(q => q.project === lantern.id)
const forgeQuests = live.quest.filter(q => q.project === forge.id)

const lanternGold = (collectGoldItems as any)({
  messages: lanternMsgs,
  quests: lanternQuests,
  projects: live.project,
  tasks,
  users: live.user,
  settings: live.settings[0],
  guest: false,
  meId: live.me?.id,
  now: NOW,
  scope: sharedCounts.forProject(lantern.id),
})
const lanternGoldNoScope = (collectGoldItems as any)({
  messages: lanternMsgs,
  quests: lanternQuests,
  projects: live.project,
  tasks,
  users: live.user,
  settings: live.settings[0],
  guest: false,
  meId: live.me?.id,
  now: NOW,
})
const forgeGold = (collectGoldItems as any)({
  messages: forgeMsgs,
  quests: forgeQuests,
  projects: live.project,
  tasks,
  users: live.user,
  settings: live.settings[0],
  guest: false,
  meId: live.me?.id,
  now: NOW,
  scope: sharedCounts.forProject(forge.id),
})

const chatBarLanternHtml = renderToStaticMarkup(createElement(NeedsBar as any, {
  items: lanternGold,
  total: sharedCounts.forProject(lantern.id).needsYou,
  onJump: () => {},
}))
// Simulate 1 gold item visible on screen (e.g. latest question at the bottom of Lantern chat):
// the gold bar badge must still show the shared total (6), never the off-screen subset (5).
const chatBarLanternOffscreenHtml = renderToStaticMarkup(createElement(NeedsBar as any, {
  items: lanternGold.slice(0, Math.max(1, EXPECTED.lantern.needs - 1)),
  total: sharedCounts.forProject(lantern.id).needsYou,
  onJump: () => {},
}))
const chatBarLanternUnscopedHtml = renderToStaticMarkup(createElement(NeedsBar as any, {
  items: lanternGold.slice(1),
  onJump: () => {},
}))
const chatBarForgeHtml = renderToStaticMarkup(createElement(NeedsBar as any, {
  items: forgeGold,
  total: sharedCounts.forProject(forge.id).needsYou,
  onJump: () => {},
}))
const chatBarLantern = readNeedsBarCount(chatBarLanternHtml)
const chatBarLanternOffscreen = readNeedsBarCount(chatBarLanternOffscreenHtml)
const chatBarForge = readNeedsBarCount(chatBarForgeHtml)
const barLantern = readNeedsBarNumbers(chatBarLanternHtml)
const barLanternOffscreen = readNeedsBarNumbers(chatBarLanternOffscreenHtml)
const barLanternUnscoped = readNeedsBarNumbers(chatBarLanternUnscopedHtml)
const barForge = readNeedsBarNumbers(chatBarForgeHtml)

const lanternOldWaiting = lanternGold.length
const forgeOldWaiting = forgeGold.length

const chatLanternHtml = renderToStaticMarkup(createElement(GodHead as any, {
  project: lantern,
  gods: [lantern],
  quests: lanternQuests,
  tasks,
  messages: lanternMsgs,
  users: live.user,
  leaders: live.leader,
  routines: live.routine,
  settings: live.settings[0],
  thinking: [],
  waiting: lanternOldWaiting,
  guest: false,
  onBack: () => {},
  onBoard: () => {},
  onSettings: () => {},
  now: NOW,
}))
const chatForgeHtml = renderToStaticMarkup(createElement(GodHead as any, {
  project: forge,
  gods: [forge],
  quests: forgeQuests,
  tasks,
  messages: forgeMsgs,
  users: live.user,
  leaders: live.leader,
  routines: live.routine,
  settings: live.settings[0],
  thinking: [],
  waiting: forgeOldWaiting,
  guest: false,
  onBack: () => {},
  onBoard: () => {},
  onSettings: () => {},
  now: NOW,
}))

// Blood Atlas (head + needs strip + citadel panel) for Lantern and Forge
const buildAtlasFor = (p: Project) => {
  const m = atlasModel({
    project: p,
    quests: live.quest,
    tasks,
    messages: live.message,
    sending: [],
    leaders: live.leader,
    servers: live.server,
    now: NOW,
  } as any)
  const buildOverview = (AtlasMod as Record<string, unknown>).buildAtlasOverview as
    | ((project: Project, live: State, tasks: readonly Task[], now: number, byId: typeof m.byId) => {
        citadelOverview: CitadelOverview
        runningCount: number
        agentsCount: number
        needsCount: number
      })
    | undefined
  const AtlasHeadComp = (AtlasMod as Record<string, unknown>).AtlasHead as
    | ((props: { project: Project; runningCount: number }) => ReturnType<typeof createElement>)
    | undefined

  const entries = (needsEntries as any)(p, live.quest, tasks, NOW, {
    messages: live.message,
    users: live.user,
    settings: live.settings[0],
  })
  const stripHtml = renderToStaticMarkup(createElement(NeedsStripView, {
    entries,
    onOpen: () => {},
    onAct: () => {},
  }))

  let overview: CitadelOverview
  let runningCount: number
  let headHtml: string
  if (buildOverview && AtlasHeadComp) {
    const built = buildOverview(p, live, tasks, NOW, m.byId)
    overview = built.citadelOverview
    runningCount = built.runningCount
    headHtml = renderToStaticMarkup(createElement(AtlasHeadComp, { project: p, runningCount }))
  } else {
    // Fallback for running this test against the code before this task: mirror old atlas/index.tsx
    const g = projectGodGlance(p, live, tasks, NOW)
    const nowItems = g.running.flatMap(qg => qg.now)
    const srvHits = new Map<string, number>()
    for (const d of nowItems) if (d.server) srvHits.set(d.server, (srvHits.get(d.server) ?? 0) + 1)
    overview = {
      now: nowItems,
      nowQuestByKey: {},
      nextLive: [],
      liveToday: [],
      servers: live.server.map(s => ({
        name: s.id,
        up: s.on && (s.load ? s.load.online : true),
        active: srvHits.get(s.id) ?? 0,
        busy: s.load?.turns ?? 0,
      })),
      stats: g.stats,
      clockNow: NOW,
    }
    runningCount = g.running.length
    headHtml = `<header class="atlas-head"><h1>${p.name}</h1><span>${runningCount} active</span></header>`
  }

  const sheetHtml = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: {
      kind: "citadel",
      project: p,
      delivered: m.citadel.delivered,
      stuck: [],
      archived: !!p.archived,
      overview,
    },
    open: true,
    canClose: false,
    onClose: () => {},
    onTell: () => true,
    onAct: () => {},
    onSelectQuest: () => {},
  }))
  const statAgents = Number(sheetHtml.match(/Agents<\/span><span[^>]*>(\d+)<\/span>/i)?.[1] ?? overview.stats.find(s => s.key === "agents")?.value ?? 0)
  const srvChipText = (srv: string) => {
    const m2 = sheetHtml.match(new RegExp(`<span class="atlas-srv-name">${srv}</span><span class="atlas-srv-meta[^"]*">([^<]*)</span>`, "i"))
    return m2 ? m2[1]! : ""
  }
  const headText = stripTags(headHtml)
  const stripNeeds = Number(stripHtml.match(/class="atlas-needs-count">(\d+)</)?.[1] ?? 0)
  return {
    model: m,
    headHtml,
    headText,
    headRunning: parseCount(headText, /(\d+)\s+running\b/i),
    hasOldActiveTag: /\b\d+\s+active\b/i.test(headText) || /\b\d+\s+active\b/i.test(stripTags(sheetHtml)),
    stripNeeds,
    overview,
    sheetHtml,
    statAgents,
    nowAgents: overview.now.length,
    northChip: srvChipText("north"),
    southChip: srvChipText("south"),
  }
}

const mapLantern = buildAtlasFor(lantern)
const mapForge = buildAtlasFor(forge)

// Servers page + serverGlance
const serversHtml = renderToStaticMarkup(createElement(Servers, { live, tasks, now: NOW }))
const serversRead = readServersNumbers(serversHtml)
const northGlance = serverGlance(live.server[0]!, {
  quests: live.quest,
  tasks,
  projects: live.project,
  leaders: live.leader,
  routines: live.routine,
  now: NOW,
} as any)
const southGlance = serverGlance(live.server[1]!, {
  quests: live.quest,
  tasks,
  projects: live.project,
  leaders: live.leader,
  routines: live.routine,
  now: NOW,
} as any)

// History pages (Lantern + Forge)
const renderHistoryFor = (p: Project) => {
  const pageHtml = renderToStaticMarkup(createElement(HistoryPage as any, {
    project: p,
    quests: live.quest,
    tasks,
    now: NOW,
  }))
  const sc = sharedCounts.forProject(p.id)
  const openQuests = [...sc.youQuests, ...sc.runningQuests, ...sc.waitingQuests]
  const pastRows = openQuests.map(q => past(q, tasks.filter(t => t.quest === q.id), NOW))
  const fullTableHtml = renderToStaticMarkup(createElement(HistoryTable as any, {
    projectId: p.id,
    rows: pastRows,
    questGroup: sharedCounts.questGroup,
    now: NOW,
    initialShown: 50,
  }))
  return { pageHtml, fullTableHtml, ...readHistoryNumbers(pageHtml, fullTableHtml) }
}

const histLantern = renderHistoryFor(lantern)
const histForge = renderHistoryFor(forge)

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

// Read per-God numbers from Menu row, World citadel, Board, and Chat head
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
const chatLantern = readGodHeadNumbers(chatLanternHtml)
const chatForge = readGodHeadNumbers(chatForgeHtml)

// Print unified comparison table across ALL pages for the exact same data
const cell = (v: number | undefined) => (v === undefined ? "   -   " : String(v).padStart(7))
const row = (scope: string, page: string, n: { needs?: number; running?: number; waiting?: number; agents?: number }) =>
  `| ${scope.padEnd(10)} | ${page.padEnd(12)} | ${cell(n.needs)} | ${cell(n.running)} | ${cell(n.waiting)} | ${cell(n.agents)} |`

console.log([
  "+------------+--------------+---------+---------+---------+---------+",
  "| Scope      | Page         | NeedsYu | Running | Waiting |  Agents |",
  "+------------+--------------+---------+---------+---------+---------+",
  row("All Gods", "Expected", EXPECTED.all),
  row("All Gods", "Menu", menuAll),
  row("All Gods", "Start", worldAll),
  row("All Gods", "Servers", { agents: serversRead.headAgents }),
  "+------------+--------------+---------+---------+---------+---------+",
  row("Lantern", "Expected", EXPECTED.lantern),
  row("Lantern", "Menu row", menuLantern),
  row("Lantern", "Citadel", citadelLantern),
  row("Lantern", "Board", boardLantern),
  row("Lantern", "Chat head", chatLantern.status),
  row("Lantern", "Chat bar", { needs: chatBarLantern }),
  row("Lantern", "Map head", { needs: mapLantern.stripNeeds, running: mapLantern.headRunning }),
  row("Lantern", "Map citadel", { agents: mapLantern.nowAgents }),
  row("Lantern", "History", { needs: histLantern.youBadges, running: histLantern.runBadges, waiting: histLantern.waitBadges }),
  "+------------+--------------+---------+---------+---------+---------+",
  row("Forge", "Expected", EXPECTED.forge),
  row("Forge", "Menu row", menuForge),
  row("Forge", "Citadel", citadelForge),
  row("Forge", "Board", boardForge),
  row("Forge", "Chat head", chatForge.status),
  row("Forge", "Chat bar", { needs: chatBarForge }),
  row("Forge", "Map head", { needs: mapForge.stripNeeds, running: mapForge.headRunning }),
  row("Forge", "Map citadel", { agents: mapForge.nowAgents }),
  row("Forge", "History", { needs: histForge.youBadges, running: histForge.runBadges, waiting: histForge.waitBadges }),
  "+------------+--------------+---------+---------+---------+---------+",
].join("\n"))

// Compare Menu, Start page & Servers totals vs Expected first (so old code fails on differing numbers)
for (const [name, actual] of [["Menu", menuAll], ["Start", worldAll]] as const) {
  need(actual.needs === EXPECTED.all.needs, `${name} All Gods needsYou=${actual.needs}, expected ${EXPECTED.all.needs}`)
  need(actual.running === EXPECTED.all.running, `${name} All Gods running=${actual.running}, expected ${EXPECTED.all.running}`)
  need(actual.waiting === EXPECTED.all.waiting, `${name} All Gods waiting=${actual.waiting}, expected ${EXPECTED.all.waiting}`)
  need(actual.agents === EXPECTED.all.agents, `${name} All Gods agents=${actual.agents}, expected ${EXPECTED.all.agents}`)
}
need(serversRead.headAgents === EXPECTED.all.agents, `Servers head agents=${serversRead.headAgents}, expected ${EXPECTED.all.agents}`)
need(serversRead.headOther === 0, `Owner Servers head must have 0 other work, got ${serversRead.headOther}`)
need(serversRead.byMachine.north?.agents === EXPECTED.all.northAgents, `Servers north agents=${serversRead.byMachine.north?.agents}, expected ${EXPECTED.all.northAgents} (must ignore stale load.turns=9)`)
need(serversRead.byMachine.south?.agents === EXPECTED.all.southAgents, `Servers south agents=${serversRead.byMachine.south?.agents}, expected ${EXPECTED.all.southAgents}`)
need(serversRead.byMachine.north?.state === "5 threads" && serversRead.byMachine.north.live && serversRead.byMachine.north.hasLiveDot, `Owner north label must stay "5 threads" and live, got ${JSON.stringify(serversRead.byMachine.north)}`)
need(serversRead.byMachine.south?.state === "3 threads" && serversRead.byMachine.south.live && serversRead.byMachine.south.hasLiveDot, `Owner south label must stay "3 threads" and live, got ${JSON.stringify(serversRead.byMachine.south)}`)
need(serversRead.byMachine.north?.rows === Math.min(6, EXPECTED.all.northAgents), `Servers north preview rows mismatch`)
need(serversRead.byMachine.south?.rows === EXPECTED.all.southAgents, `Servers south agent rows=${serversRead.byMachine.south?.rows}, expected ${EXPECTED.all.southAgents}`)
need(northGlance.running.length === EXPECTED.all.northAgents, `serverGlance(north).running.length=${northGlance.running.length}, expected ${EXPECTED.all.northAgents}`)
need(northGlance.stats.find(s => s.key === "agents")?.value === String(EXPECTED.all.northAgents), `serverGlance(north) Agents stat=${northGlance.stats.find(s => s.key === "agents")?.value}, expected ${EXPECTED.all.northAgents}`)
need(southGlance.running.length === EXPECTED.all.southAgents, `serverGlance(south).running.length=${southGlance.running.length}, expected ${EXPECTED.all.southAgents}`)
need(southGlance.stats.find(s => s.key === "agents")?.value === String(EXPECTED.all.southAgents), `serverGlance(south) Agents stat=${southGlance.stats.find(s => s.key === "agents")?.value}, expected ${EXPECTED.all.southAgents}`)

// No page may show a count called "N building" or "N active"
for (const [label, html] of [
  ["Menu", menuHtml],
  ["Start", worldHtml],
  ["Lantern Board", lanternBoardHtml],
  ["Forge Board", forgeBoardHtml],
  ["Lantern Chat head", chatLanternHtml],
  ["Forge Chat head", chatForgeHtml],
  ["Lantern Map head", mapLantern.headHtml],
  ["Lantern Map citadel", mapLantern.sheetHtml],
  ["Forge Map head", mapForge.headHtml],
  ["Forge Map citadel", mapForge.sheetHtml],
  ["Servers", serversHtml],
] as const) {
  const txt = stripTags(html)
  need(!/\b\d+\s+building\b/i.test(txt), `${label} must never say "N building": ${txt.match(/\b\d+\s+building\b/i)?.[0]}`)
}
need(!/\b\d+\s+active\b/i.test(menuServersText), `Menu Servers line must say "N agents", not "N active": "${menuServersText}"`)
need(!mapLantern.hasOldActiveTag, `Lantern Map must say "running"/"agents", not "N active": "${mapLantern.headText}"`)
need(!mapForge.hasOldActiveTag, `Forge Map must say "running"/"agents", not "N active": "${mapForge.headText}"`)

need(worldNeedsHeader === EXPECTED.all.needs, `Start page Needs you header=${worldNeedsHeader}, expected ${EXPECTED.all.needs}`)
need(worldNeedRows === worldNeedsHeader, `Start page Needs you rows (${worldNeedRows}) must equal header number (${worldNeedsHeader})`)
need(worldAgentChips === worldAgentsHeader, `Start page Agents at work chips (${worldAgentChips}) must equal header number (${worldAgentsHeader})`)
need(worldNeedsSec.includes("Should we keep the dark header on print?"), "Start page Needs you must show the God question")
need(worldNeedsSec.includes("Check invoice rounding on edge cases"), "Start page Needs you must show the unread note")

// Compare per-God Menu row, Citadel, Board, Chat head, Map head/citadel, and History against Expected
for (const [godName, exp, menuRow, citadel, board, boardHtml, chatHead, mapInfo, hist] of [
  ["Lantern", EXPECTED.lantern, menuLantern, citadelLantern, boardLantern, lanternBoardHtml, chatLantern, mapLantern, histLantern],
  ["Forge", EXPECTED.forge, menuForge, citadelForge, boardForge, forgeBoardHtml, chatForge, mapForge, histForge],
] as const) {
  for (const [surface, got] of [
    ["Menu row", menuRow],
    ["Citadel", citadel],
    ["Board tabs", board],
    ["Board summary", board.summary],
    ["Chat head status", chatHead.status],
  ] as const) {
    need(got.needs === exp.needs, `${godName} ${surface} needsYou=${got.needs}, expected ${exp.needs}`)
    need(got.running === exp.running, `${godName} ${surface} running=${got.running}, expected ${exp.running}`)
    need(got.waiting === exp.waiting, `${godName} ${surface} waiting=${got.waiting}, expected ${exp.waiting}`)
  }
  need(chatHead.chipRunning === exp.running, `${godName} Chat head Running chip=${chatHead.chipRunning}, expected ${exp.running}`)
  need(chatHead.chipWaiting === exp.waiting, `${godName} Chat head Waiting chip=${chatHead.chipWaiting}, expected ${exp.waiting}`)
  need(chatHead.chipNeeds === exp.needs, `${godName} Chat head Needs you chip=${chatHead.chipNeeds}, expected ${exp.needs}`)
  need(chatHead.questsBadge === exp.needs, `${godName} Chat head Quests badge=${chatHead.questsBadge}, expected ${exp.needs}`)

  need(mapInfo.headRunning === exp.running, `${godName} Map head running=${mapInfo.headRunning}, expected ${exp.running}`)
  need(mapInfo.model.citadel.active === exp.running, `${godName} atlasModel.citadel.active=${mapInfo.model.citadel.active}, expected ${exp.running}`)
  need(mapInfo.stripNeeds === exp.needs, `${godName} Map Needs strip=${mapInfo.stripNeeds}, expected ${exp.needs}`)
  need(mapInfo.statAgents === exp.agents, `${godName} Map Citadel Agents stat=${mapInfo.statAgents}, expected ${exp.agents}`)
  need(mapInfo.nowAgents === exp.agents, `${godName} Map Citadel Now list length (${mapInfo.nowAgents}) must equal Agents (${exp.agents})`)
  need(parseAgents(mapInfo.northChip) === exp.northAgents, `${godName} Map Citadel north agents="${mapInfo.northChip}", expected ${exp.northAgents}`)
  need(parseAgents(mapInfo.southChip) === exp.southAgents, `${godName} Map Citadel south agents="${mapInfo.southChip}", expected ${exp.southAgents}`)

  need(!hist.hasOldRunningTab, `${godName} History filter must be 'Not finished', not 'Running'`)
  need(!hist.hasOldStillRunning, `${godName} History must not show 'Still running' badge`)
  need(hist.notFinishedTab === exp.openQuests, `${godName} History Not finished tab=${hist.notFinishedTab}, expected ${exp.openQuests}`)
  need(hist.runBadges === exp.running, `${godName} History Running badges=${hist.runBadges}, expected ${exp.running}`)
  need(hist.waitBadges === exp.waiting, `${godName} History Waiting badges=${hist.waitBadges}, expected ${exp.waiting}`)
  need(hist.youBadges === exp.questNeeds, `${godName} History Needs you badges=${hist.youBadges}, expected ${exp.questNeeds}`)

  need(citadel.agents === exp.agents, `${godName} Citadel agents=${citadel.agents}, expected ${exp.agents}`)
  need(board.agents === exp.agents, `${godName} Board agents=${board.agents}, expected ${exp.agents}`)
  need(board.needRows === exp.needs, `${godName} Board Needs you rows (${board.needRows}) must equal number (${exp.needs})`)
  need(board.runRows === exp.running, `${godName} Board Running rows (${board.runRows}) must equal number (${exp.running})`)
  need(board.suggestionsCount === exp.suggestions, `${godName} Board Suggestions count=${board.suggestionsCount}, expected ${exp.suggestions}`)
  need(!stripTags(boardHtml).includes("Archived Vault"), `${godName} Board must not show archived workspace`)
}

// Map Citadel click targets: quest agents open their quest; God / memberGod / routine lead to chat
{
  const ov = mapLantern.overview
  need(ov.nowQuestByKey["task:t-l1-1"] === "q-l-run-1", "Map Citadel quest agent must map to its quest")
  need(ov.nowHrefByKey?.["god:lantern"] === "w/lantern/chat", `Map Citadel God agent must lead to chat, got ${ov.nowHrefByKey?.["god:lantern"]}`)
  need(ov.nowHrefByKey?.["god:lantern:members"] === "w/lantern/chat", `Map Citadel memberGod agent must lead to chat, got ${ov.nowHrefByKey?.["god:lantern:members"]}`)
  need(ov.nowHrefByKey?.["routine:rt-lantern"] === "w/lantern/chat", `Map Citadel routine agent must lead to chat, got ${ov.nowHrefByKey?.["routine:rt-lantern"]}`)
}

// Chat gold bar (collectGoldItems + NeedsBar) must match counts.ts everywhere:
// - exact items & count on Lantern (6, excluding open suggestion, member-addressed question, and waiting-help stuck quest; including unread note)
// - same shared total (6) even when 1 gold item is visible on screen (never "5 need you" beside 6)
// - unscoped off-screen NeedsBar never labels the off-screen subset count as 'need you'
// - matches Forge (1)
{
  need(lanternGold.length === EXPECTED.lantern.needs, `Lantern Chat gold bar items=${lanternGold.length}, expected ${EXPECTED.lantern.needs}`)
  need(lanternGoldNoScope.length === EXPECTED.lantern.needs, `Lantern collectGoldItems (without scope) items=${lanternGoldNoScope.length}, expected ${EXPECTED.lantern.needs}`)
  need(lanternGold.some((g: { kind: string; targetId: string }) => g.kind === "ask" && g.targetId === "m-l-question"), "Lantern Chat gold bar must include open God question")
  need(lanternGold.some((g: { kind: string; targetId: string }) => g.kind === "unread" && g.targetId === "m-l-unread"), "Lantern Chat gold bar must include unread failed note")
  need(!lanternGold.some((g: { targetId: string }) => g.targetId === "m-l-suggest"), "Lantern Chat gold bar must NOT count open suggestions as Needs you")
  need(!lanternGold.some((g: { targetId: string }) => g.targetId === "m-l-member-ask"), "Lantern Chat gold bar must NOT count member-addressed questions as owner Needs you")
  need(!lanternGold.some((g: { targetId: string }) => g.targetId === "q-l-help-wait"), "Lantern Chat gold bar must NOT count help-waiting quests as Needs you")
  need(chatBarLantern === EXPECTED.lantern.needs && barLantern.needs === EXPECTED.lantern.needs && barLantern.full === "6 need you" && barLantern.shortN === EXPECTED.lantern.needs, `Lantern Chat gold bar mismatch: count=${chatBarLantern} bar=${JSON.stringify(barLantern)}`)
  need(chatBarLanternOffscreen === EXPECTED.lantern.needs && barLanternOffscreen.needs === EXPECTED.lantern.needs && barLanternOffscreen.full === "6 need you" && barLanternOffscreen.shortN === EXPECTED.lantern.needs, `Lantern Chat gold bar with 1 item on screen must still show ${EXPECTED.lantern.needs} (not 5): ${JSON.stringify(barLanternOffscreen)}`)
  need(barLanternOffscreen.step.includes("1 of 5") && !stripTags(chatBarLanternOffscreenHtml).includes("1/5"), `Lantern off-screen NeedsBar stepper must announce 1 of 5, got "${barLanternOffscreen.step}"`)
  need(!/\b5\s+needs?\s+you\b/i.test(stripTags(chatBarLanternOffscreenHtml)), `Lantern off-screen NeedsBar must not label 5 off-screen items 'need you': ${stripTags(chatBarLanternOffscreenHtml)}`)
  need(barLanternUnscoped.full === "Needs you" && barLanternUnscoped.shortN === 0 && !/\b\d+\s+needs?\s+you\b/i.test(barLanternUnscoped.full), `Unscoped off-screen NeedsBar must not label off-screen count 'need you': ${JSON.stringify(barLanternUnscoped)}`)
  need(forgeGold.length === EXPECTED.forge.needs && chatBarForge === EXPECTED.forge.needs && barForge.needs === EXPECTED.forge.needs, `Forge Chat gold bar=${chatBarForge} (${forgeGold.length} items), expected ${EXPECTED.forge.needs}`)
}

// Quiet workspace where Board says nothing to do (only an open suggestion, 0 real needs):
// Chat gold bar must NOT show "Needs you"
{
  const quietProject: Project = {
    ...baseProject,
    id: "quiet",
    name: "Quiet Studio",
    url: "https://example.invalid/quiet.git",
    archived: undefined,
  }
  const quietMsgs: Message[] = [
    {
      id: "m-q-suggest",
      project: "quiet",
      from: "god",
      text: "Try a lighter model for checks.",
      at: ago(12),
      suggest: {
        key: "sug-q-1",
        kind: "model",
        tier: "judge",
        was: "atelier/quill:high",
        model: "atelier/reed:low",
        why: "Faster checks.",
        state: "open",
      },
    },
  ]
  const quietLive: State = {
    ...live,
    project: [quietProject],
    room: [],
    quest: [],
    task: [],
    message: quietMsgs,
    routine: [],
  }
  const quietScope = liveCounts(quietLive, [], NOW).forProject("quiet")
  const quietBoard = readBoardNumbers(renderGodBoard(quietLive, [], quietProject))
  const quietGold = (collectGoldItems as any)({
    messages: quietMsgs,
    quests: [],
    projects: quietLive.project,
    tasks: [],
    users: quietLive.user,
    settings: quietLive.settings[0],
    guest: false,
    meId: quietLive.me?.id,
    now: NOW,
    scope: quietScope,
  })
  const quietBarHtml = renderToStaticMarkup(createElement(NeedsBar as any, {
    items: quietGold,
    total: quietScope.needsYou,
    onJump: () => {},
  }))
  need(quietScope.needsYou === 0 && quietBoard.needs === 0, `Quiet workspace Board must have 0 needs, got scope=${quietScope.needsYou}, board=${quietBoard.needs}`)
  need(quietGold.length === 0, `Quiet workspace with only an open suggestion must have 0 gold bar items, got ${quietGold.length}`)
  need(quietBarHtml === "" && readNeedsBarCount(quietBarHtml) === 0 && !quietBarHtml.includes("Needs you"), `Quiet workspace Chat gold bar must stay hidden when Board says nothing to do, got: ${stripTags(quietBarHtml)}`)
}

// Away server: its agents stay in the total and appear as "Last assigned" on that machine
{
  const awayLive: State = {
    ...live,
    server: live.server.map(s =>
      s.id === "south"
        ? { ...s, load: { ...s.load!, online: false, error: "SSH connection timed out" } }
        : s,
    ),
  }
  const awayServersHtml = renderToStaticMarkup(createElement(Servers, { live: awayLive, tasks, now: NOW }))
  const awayRead = readServersNumbers(awayServersHtml)
  need(awayRead.headAgents === EXPECTED.all.agents, `Servers head total must keep away machine agents (${awayRead.headAgents} vs ${EXPECTED.all.agents})`)
  need(awayRead.byMachine.south?.state === "Away", `Offline machine must show 'Away', got "${awayRead.byMachine.south?.state}"`)
  need(awayServersHtml.includes(`Last assigned (${EXPECTED.all.southAgents})`), `Away machine must show 'Last assigned (${EXPECTED.all.southAgents})'`)
}

// Lantern board: unread note must appear ONCE (in Needs you), NOT duplicated in Open notes
{
  const unreadMatches = [...lanternBoardHtml.matchAll(/Check invoice rounding on edge cases/g)].length
  need(unreadMatches === 1, `Unread note must appear once on Lantern board (not duplicated in Open notes), found ${unreadMatches}`)
  need(lanternBoardHtml.includes("Also remember to tidy old bookmarks later"), "Normal open note must still appear in Open notes")
  need(lanternBoardHtml.includes("Should we keep the dark header on print?"), "God question must appear in Lantern board Needs you")
}

// ==========================================================================
// 2. DIRECT counts.ts VERIFICATION, MONEY NEED & GUESTS
// ==========================================================================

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

function checkBadge(button: string, className: string, expected: number, where: string) {
  need(button, `Missing ${where}`)
  const badge = extractByClass(button, className)
  if (!expected) {
    need(!badge, `${where} should have no badge, got ${badge}`)
    return
  }
  const label = expected === 1 ? "1 needs you" : `${expected} need you`
  need(stripTags(badge) === String(expected) && badge.includes('data-tone="you"') && badge.includes(`aria-label="${label}"`),
    `${where} expected gold ${label}, got ${badge}`)
}

function checkTabs(state: State, path: string, project: Project | undefined, gods: number, quests: number) {
  const route = parseRoute(path)
  const { view } = resolveView({
    route, project, seen: true, lastViews: new Map(),
    guest: state.me?.role === "guest", member: state.me?.role === "member",
    world: state.project.filter(p => !p.archived).length > 1,
  })
  const html = renderToStaticMarkup(createElement(PhoneBar, { route, view, project, live: state, tasks: state.task }))
  for (const [tab, expected] of [["Gods", gods], ["Quests", quests]] as const) {
    checkBadge(extractButtonsContaining(html, `>${tab}<`), "mn-ptab-badge", expected, `${path || "home"} (${view}) ${tab}`)
  }
}

function checkGodRow(state: State, project: Project, expected: number, more: number) {
  const html = renderToStaticMarkup(createElement(Menu, { route: parseRoute("menu"), live: state, tasks: state.task, now: NOW }))
  const row = extractButtonsContaining(html, `data-god="${project.id}"`)
  checkBadge(row, "mn-badge", expected, project.name)
  const line = stripTags(extractByClass(row, "mn-row-line"))
  const counts = stripTags(extractByClass(row, "mn-row-counts"))
  const label = expected === 1 ? "1 needs you" : `${expected} need you`
  need((counts || line) === label, `${project.name} expected visible "${label}", got "${line}" / "${counts}"`)
  need(more ? line.endsWith(`, and ${more} more`) : !line.includes(" more"), `${project.name} wrong remainder: ${line}`)
}

{
  const question = live.message.find(m => m.id === "m-l-question")!
  const lone: State = { ...live, project: [lantern], message: [question], quest: [], task: [], routine: [] }
  checkTabs(lone, "w/lantern", lantern, 0, 1)
  checkTabs(lone, "", lantern, 0, 1)
  checkGodRow(lone, lantern, 1, 0)

  const local: State = {
    ...lone,
    message: [question, { ...question, id: "second", text: "Keep the footer?", at: ago(3) }],
    quest: lanternQuests.filter(q => q.id === "q-l-asking"),
  }
  const both: State = {
    ...local,
    project: [lantern, forge],
    message: [...local.message, { ...question, id: "forge-question", project: forge.id, text: "Include tax?" }],
    quest: [...local.quest, ...forgeQuests.filter(q => q.id === "q-f-ask")],
  }
  for (const path of ["w/lantern", "w/lantern/chat", "w/lantern/board", "w/lantern/quest/q-l-asking"]) {
    checkTabs(local, path, lantern, 0, 3)
    checkTabs(both, path, lantern, 2, 3)
  }
  checkTabs(both, "w/forge", forge, 3, 2)
  for (const path of ["", "menu", "servers"]) checkTabs(both, path, lantern, 5, 3)
  checkTabs({ ...both, quest: [], message: [question] }, "w/forge", forge, 1, 0)
  checkGodRow(local, lantern, 3, 2)
  checkGodRow(both, lantern, 3, 2)
  checkGodRow(both, forge, 2, 1)
}

// Money need: counts ONLY in All Gods (not on any single God), shown in Start page Needs you with gold button to #servers
{
  const moneyFx = makeFixture(true)
  checkTabs(moneyFx.live, "w/lantern", lantern, 2, 6)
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

// Member consistency: a member sees their own quests (via may) and questions addressed to them (to === member.id),
// never owner-only questions, unread notes, or money — identically across counts, liveNeeds, Menu, Board, Chat head & NeedsBar.
{
  const memberMe: User = { ...live.user[2]!, role: "member" }
  const memberQuests: Quest[] = lanternQuests.map(q =>
    q.id === "q-l-asking"
      ? { ...q, by: memberMe.id, may: ["go"] }
      : q.state === "push?" || q.state === "stuck" || q.wants
        ? { ...q, may: [] }
        : q,
  )
  const memberLive: State = {
    ...live,
    me: memberMe,
    project: [lantern],
    quest: memberQuests,
    message: lanternMsgs,
  }
  checkTabs(memberLive, "", lantern, 0, 2)
  const mc = liveCounts(memberLive, tasks, NOW)
  const mScope = mc.forProject(lantern.id)
  const mNeeds = liveNeeds(memberLive)
  need(mScope.needsYou === 2 && mNeeds.length === 2, `Member must see 2 needs (own asking quest + member question), got counts=${mScope.needsYou}, liveNeeds=${mNeeds.length}`)
  need(mScope.running === EXPECTED.lantern.running, `Member running=${mScope.running}, expected ${EXPECTED.lantern.running}`)
  const mMenu = parseWords(stripTags(extractButtonsContaining(renderToStaticMarkup(createElement(Menu, { route: parseRoute("menu"), live: memberLive, tasks, now: NOW })), ">Lantern<")))
  const mBoard = readBoardNumbers(renderToStaticMarkup(createElement(BoardMod.BoardView, { project: lantern, view: "board", quest: "", live: memberLive, tasks, now: NOW })))
  const mChatHead = readGodHeadNumbers(renderToStaticMarkup(createElement(GodHead as any, {
    project: lantern,
    gods: [lantern],
    quests: memberQuests,
    tasks,
    messages: lanternMsgs,
    countsScope: mScope,
    thinking: [],
    guest: false,
    onBack: () => {},
    onBoard: () => {},
    now: NOW,
  })))
  const mGold = (collectGoldItems as any)({
    messages: lanternMsgs,
    quests: memberQuests,
    projects: memberLive.project,
    tasks,
    users: memberLive.user,
    settings: memberLive.settings[0],
    guest: false,
    meId: memberMe.id,
    mine: undefined,
    now: NOW,
  })
  need(mMenu.needs === 2 && mBoard.needs === 2 && mChatHead.status.needs === 2 && mGold.length === 2,
    `Member needs mismatch across pages: menu=${mMenu.needs}, board=${mBoard.needs}, chat=${mChatHead.status.needs}, gold=${mGold.length}`)
  need(mGold.some((g: { targetId: string }) => g.targetId === "m-l-member-ask") && !mGold.some((g: { targetId: string }) => g.targetId === "m-l-question"),
    "Member gold bar must include member-addressed question and exclude owner question")

  // Member Servers: agents and other work stay split on each machine and add up to the head
  const memberRoutines = live.routine.filter(r => r.project === lantern.id)
  const memberServers: Server[] = live.server.map(s => ({ ...s, ssh: null, other: 1 }))
  const memberServersLive: State = {
    ...memberLive,
    routine: memberRoutines,
    server: memberServers,
  }
  const mServersHtml = renderToStaticMarkup(createElement(Servers, { live: memberServersLive, tasks, now: NOW }))
  const mServersRead = readServersNumbers(mServersHtml)
  const mNorth = mServersRead.byMachine.north
  const mSouth = mServersRead.byMachine.south
  need(mServersRead.headAgents === EXPECTED.lantern.agents && mServersRead.headOther === 2 && mServersRead.headLine.includes("2 other work"),
    `Member Servers head must show ${EXPECTED.lantern.agents} agents and 2 other work, got: "${mServersRead.headLine}"`)
  need(mNorth?.state === `${EXPECTED.lantern.northAgents} threads · 1 other work` && mNorth.live && mNorth.hasLiveDot,
    `Member north label must be "${EXPECTED.lantern.northAgents} threads · 1 other work" and live, got ${JSON.stringify(mNorth)}`)
  need(mSouth?.state === `${EXPECTED.lantern.southAgents} threads · 1 other work` && mSouth.live && mSouth.hasLiveDot,
    `Member south label must be "${EXPECTED.lantern.southAgents} threads · 1 other work" and live, got ${JSON.stringify(mSouth)}`)
  need((mNorth?.agents ?? 0) + (mSouth?.agents ?? 0) === mServersRead.headAgents,
    `Member machine agents (${mNorth?.agents}+${mSouth?.agents}) must add up to head (${mServersRead.headAgents})`)
  need((mNorth?.other ?? 0) + (mSouth?.other ?? 0) === mServersRead.headOther,
    `Member machine other work (${mNorth?.other}+${mSouth?.other}) must add up to head (${mServersRead.headOther})`)

  // Member Servers edge cases: 1 agent + 1 other work, 1 agent only, only other work, idle (sg.state), away
  const forgeMemberServers: Server[] = [
    { ...live.server[0]!, ssh: null, other: 1 },
    { ...live.server[1]!, ssh: null },
    { id: "west", ssh: null, on: true, other: 1, load: { at: ago(0.2), online: true, cores: 8, load1: 1.2, freeGb: 16, totalGb: 32, diskGb: 90, turns: 1 } },
    { id: "east", ssh: null, on: true, load: { at: ago(0.2), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 90, turns: 0 } },
    { id: "down", ssh: null, on: true, load: { at: ago(0.2), online: false, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 90, turns: 0, error: "This server does not answer." } },
  ]
  const forgeMemberLive: State = {
    ...live,
    me: memberMe,
    project: [forge],
    quest: forgeQuests,
    message: forgeMsgs,
    routine: [],
    server: forgeMemberServers,
  }
  const fmRead = readServersNumbers(renderToStaticMarkup(createElement(Servers, { live: forgeMemberLive, tasks, now: NOW })))
  need(fmRead.byMachine.north?.state === "1 thread · 1 other work" && fmRead.byMachine.north.live && fmRead.byMachine.north.hasLiveDot,
    `Member 1 agent + 1 other work label mismatch: ${JSON.stringify(fmRead.byMachine.north)}`)
  need(fmRead.byMachine.south?.state === "1 thread" && fmRead.byMachine.south.live && fmRead.byMachine.south.hasLiveDot,
    `Member 1 agent only label mismatch: ${JSON.stringify(fmRead.byMachine.south)}`)
  need(fmRead.byMachine.west?.state === "1 other work" && fmRead.byMachine.west.live && fmRead.byMachine.west.hasLiveDot,
    `Member only-other-work machine must show "1 other work" and live dot, got ${JSON.stringify(fmRead.byMachine.west)}`)
  need(fmRead.byMachine.east?.state === "Free" && !fmRead.byMachine.east.live && !fmRead.byMachine.east.hasLiveDot,
    `Idle member machine must show sg.state ("Free") without live dot, got ${JSON.stringify(fmRead.byMachine.east)}`)
  need(fmRead.byMachine.down?.state === "Away" && !fmRead.byMachine.down.live && !fmRead.byMachine.down.hasLiveDot,
    `Away member machine must show "Away" without live dot, got ${JSON.stringify(fmRead.byMachine.down)}`)
  const fmAgentsSum = Object.values(fmRead.byMachine).reduce((n, m) => n + m.agents, 0)
  const fmOtherSum = Object.values(fmRead.byMachine).reduce((n, m) => n + m.other, 0)
  need(fmAgentsSum === fmRead.headAgents && fmRead.headAgents === EXPECTED.forge.agents,
    `Forge member machine agents sum (${fmAgentsSum}) must equal head (${fmRead.headAgents})`)
  need(fmOtherSum === fmRead.headOther && fmRead.headOther === 2,
    `Forge member machine other work sum (${fmOtherSum}) must equal head (${fmRead.headOther})`)
}

// Quest page Now section & Board LiveWorkers: say "agents", never "active"
{
  const runQuest = lanternQuests.find(q => q.id === "q-l-run-1")!
  const runTasks = tasks.filter(t => t.quest === runQuest.id)
  const questHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q: runQuest,
    tasks: runTasks,
    quests: lanternQuests,
    allTasks: tasks,
    hero: live.leader.find(l => l.id === runQuest.hero),
    project: lantern,
    leaders: live.leader,
    users: live.user,
    media: [],
    backTo: `w/${lantern.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    tell: () => true,
  }))
  const nowSec = extractByClass(questHtml, "gq-now")
  const nowText = stripTags(nowSec)
  need(nowSec.length > 0 && nowText.includes("2 agents"), `QuestPageView .gq-now must say "2 agents", got: "${nowText}"`)
  need(!/\b\d+\s+active\b/i.test(nowText), `QuestPageView .gq-now must never say "N active", got: "${nowText}"`)

  const makeManyAgents = (questId: string, n: number, count: number) => {
    const q: Quest = {
      id: questId,
      n,
      project: lantern.id,
      title: `Quest with ${count} agents`,
      goal: `Run ${count} agents at once.`,
      state: "working",
      hero: "lead-1",
      round: 1,
      at: ago(30),
      events: [{ at: ago(30), what: "posted" }, { at: ago(20), what: "begun", n: 1, server: "north" }],
    }
    const qTasks: Task[] = Array.from({ length: count }, (_, i): Task => ({
      id: `${questId}-t-${i + 1}`,
      quest: questId,
      n: i + 1,
      title: `Work part ${i + 1}`,
      brief: `Do part ${i + 1}.`,
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: {
        server: i % 2 === 0 ? "north" : "south",
        thread: `th-${questId}-${i + 1}`,
        link: "",
        model: "atelier/spark:medium",
        started: ago(10 - i),
      },
    }))
    return { q, qTasks }
  }

  const five = makeManyAgents("q-l-five", 20, 5)
  const six = makeManyAgents("q-l-six", 21, 6)
  const manyTasks = [...five.qTasks, ...six.qTasks]
  const manyLive: State = {
    ...live,
    project: [lantern],
    quest: [five.q, six.q],
    task: manyTasks,
    message: [],
    routine: [],
  }
  const fiveHtml = renderToStaticMarkup(createElement(BoardMod.BoardView, {
    project: lantern,
    view: "board",
    quest: five.q.id,
    live: manyLive,
    tasks: manyTasks,
    now: NOW,
  }))
  const sixHtml = renderToStaticMarkup(createElement(BoardMod.BoardView, {
    project: lantern,
    view: "board",
    quest: six.q.id,
    live: manyLive,
    tasks: manyTasks,
    now: NOW,
  }))
  const fiveWorkers = stripTags(extractByClass(fiveHtml, "gb-workers"))
  const sixWorkers = stripTags(extractByClass(sixHtml, "gb-workers"))
  need(fiveWorkers.includes("+1 more agent") && !fiveWorkers.includes("+1 more agents"), `Board with 5 agents must say "+1 more agent", got: "${fiveWorkers}"`)
  need(sixWorkers.includes("+2 more agents"), `Board with 6 agents must say "+2 more agents", got: "${sixWorkers}"`)
  need(!/more\s+active/i.test(stripTags(fiveHtml)) && !/more\s+active/i.test(stripTags(sixHtml)), `Board LiveWorkers must never say "more active"`)
}

// Guest privacy: never sees needsYou, agents, servers, or models; Board keeps "For owner"
{
  const guestLive: State = { ...live, me: live.user[1] }
  checkTabs(guestLive, "", undefined, 0, 0)
  const gc = counts({
    projects: guestLive.project,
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
  // For guests, say() hides server/limit/behind/model waits on working quests (4 owner-running + 4 hidden-wait working = 8 running; paused + posted = 2 waiting).
  const guestLantern = gc.forProject(lantern.id)
  need(guestLantern.running === 8 && guestLantern.waiting === 2 && guestLantern.needsYou === 0, `Guest Lantern counts wrong: running=${guestLantern.running}, waiting=${guestLantern.waiting}, needsYou=${guestLantern.needsYou}`)
  const guestMenuHtml = renderToStaticMarkup(createElement(Menu, { route: parseRoute("menu"), live: guestLive, tasks, now: NOW }))
  const guestMenu = stripTags(guestMenuHtml)
  need(!/\bneeds?\s+you\b|\bagents?\b/i.test(guestMenu), `Guest menu leaked owner counts: ${guestMenu}`)
  // Guests belong to no God, so Menu hides the Gods list and Servers entry.
  need(!extractButtonsContaining(guestMenuHtml, ">Lantern<") && !guestMenuHtml.includes(">Servers<"), `Guest menu must hide Gods and Servers: ${guestMenu}`)
  const guestBoardHtml = renderToStaticMarkup(
    createElement(BoardMod.BoardView, { project: lantern, view: "board", quest: "", live: guestLive, tasks, now: NOW }),
  )
  const guestBoardText = stripTags(guestBoardHtml)
  const guestBoard = readBoardNumbers(guestBoardHtml)
  need(guestBoardText.includes("For owner"), "Guest board must keep 'For owner'")
  need(!/\bneeds?\s+you\b|\bagents?\b/i.test(guestBoardText), `Guest board leaked owner counts/agents: ${guestBoardText}`)
  need(guestBoard.running === guestLantern.running && guestBoard.waiting === guestLantern.waiting, `Guest board Lantern counts mismatch: running=${guestBoard.running}, waiting=${guestBoard.waiting}`)
  const guestChatHead = stripTags(renderToStaticMarkup(createElement(GodHead as any, {
    project: lantern,
    gods: [lantern],
    projects: guestLive.project,
    quests: lanternQuests,
    tasks,
    messages: lanternMsgs,
    thinking: [],
    guest: true,
    onBack: () => {},
    onBoard: () => {},
    now: NOW,
  })))
  need(guestChatHead.includes(`${guestLantern.running} running · ${guestLantern.waiting} waiting`), `Guest chat head must show guest running & waiting counts: "${guestChatHead}"`)
  need(!/\bneeds?\s+you\b|\bagents?\b|for the owner/i.test(guestChatHead), `Guest chat head leaked owner counts: "${guestChatHead}"`)
  const guestGold = (collectGoldItems as any)({
    messages: lanternMsgs,
    quests: lanternQuests,
    projects: guestLive.project,
    tasks,
    users: guestLive.user,
    settings: guestLive.settings[0],
    guest: true,
    meId: guestLive.me?.id,
    now: NOW,
    scope: gc.forProject(lantern.id),
  })
  need(guestGold.length === 0, `Guest Chat gold bar must stay empty, got ${guestGold.length} items`)
}

console.log("All counts.ts checks passed (Menu, Start, Boards, Chat heads & gold bars, Map head & citadel, Servers, History, conservation, money need, away server, archived places, quiet workspace, member & guest privacy).")
