/**
 * Real-browser proof script for "One count everywhere":
 * Starts one throwaway Ichor with startIchor and headless Chromium from deploy/page.ts,
 * seeds one made-up data set (including long God names, three-part count lines, and stale
 * server load.turns), captures Menu, Start page, Board, Chat head, Map (with Citadel panel)
 * and Servers at the same moment at 360 & 390 px (touch, dark & light) and at 1440 px,
 * verifies zero horizontal overflow and identical numbers across all pages, and composes
 * proof sheets below 5 MB.
 *
 * Usage: bun deploy/counts-shots.ts [--out FOLDER]
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { defaults as rentDefaults } from "../src/elastic.ts"
import type { Leader, Message, Project, Quest, Room, Routine, Server, Task, User } from "../src/types.ts"
import { project as baseProject } from "./made-up.ts"
import { startBrowser, startIchor, type BrowserPage, type SeedDoc } from "./page.ts"

const MAX_SHEET_BYTES = 5 * 1024 * 1024

function parseOutDir(): string {
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) return resolve(args[i + 1]!)
    if (args[i]?.startsWith("--out=")) return resolve(args[i]!.slice("--out=".length))
  }
  return join(process.env.HOME || homedir(), "ichor", "shots")
}

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function buildSeedDocs(now: number): SeedDoc[] {
  const M = 60_000
  const ago = (m: number) => now - m * M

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
    name: "Forge Billing & Customer Subscriptions",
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
    { id: "lead-1", project: "lantern", name: "Sable", field: "Interface", avatar: 1, xp: 300, level: 3, delivered: 4, memory: [], skills: [], at: ago(8000) },
    { id: "lead-2", project: "forge", name: "Kestrel", field: "Billing", avatar: 3, xp: 200, level: 2, delivered: 2, memory: [], skills: [], at: ago(7000) },
  ]

  const quests: Quest[] = [
    // Lantern: 4 running, 6 waiting, 4 quest needs, 2 done
    {
      id: "q-l-run-1", n: 1, project: "lantern", title: "Faster search indexing", goal: "Speed up search indexing.",
      state: "working", hero: "lead-1", round: 1, at: ago(45),
      events: [{ at: ago(45), what: "posted" }, { at: ago(40), what: "begun", n: 1, server: "north" }],
    },
    {
      id: "q-l-short", n: 2, project: "lantern", title: "Tighten mobile header", goal: "Keep header compact.",
      state: "judging", hero: "lead-1", round: 1, at: ago(40),
      judge: { server: "north", thread: "th-short-dup", link: "", model: "atelier/reed:low", started: ago(6) },
      short: { judged: "abc1234", by: { server: "north", thread: "th-short-dup", link: "", model: "atelier/reed:low", started: ago(6) } },
      events: [{ at: ago(40), what: "posted" }, { at: ago(6), what: "judge", server: "north" }],
    },
    {
      id: "q-l-prep", n: 3, project: "lantern", title: "Prepare release notes", goal: "Prepare release notes.",
      state: "judging", round: 1, at: ago(38),
      events: [{ at: ago(38), what: "posted" }, { at: ago(2), what: "step", step: "join" }],
    },
    {
      id: "q-l-going", n: 4, project: "lantern", title: "Deploy updated icons", goal: "Update icons on live.",
      state: "going", round: 1, at: ago(35), pushed: ago(2),
      judge: { server: "north", thread: "th-going-stale", link: "", model: "atelier/quill:high", started: ago(15) },
      events: [{ at: ago(35), what: "posted" }, { at: ago(2), what: "pushing" }],
    },
    {
      id: "q-l-behind", n: 5, project: "lantern", title: "Add search highlights", goal: "Highlight matched terms.",
      state: "working", behind: [1], round: 1, at: ago(30),
      events: [{ at: ago(30), what: "posted" }, { at: ago(28), what: "waits", cause: "quest" }],
    },
    {
      id: "q-l-server", n: 6, project: "lantern", title: "Compress archive exports", goal: "Shrink export size.",
      state: "working", why: "All servers are full.", round: 1, at: ago(28),
      events: [{ at: ago(28), what: "posted" }, { at: ago(20), what: "waits", cause: "room", why: "All servers are full." }],
    },
    {
      id: "q-l-limit", n: 7, project: "lantern", title: "Add dark mode contrast check", goal: "Verify contrast ratios.",
      state: "working",
      wants: { tier: "party", model: "atelier/spark:medium", models: [{ model: "foundry/anvil:high", until: now + 20 * M }] },
      round: 1, at: ago(25),
      events: [{ at: ago(25), what: "posted" }, { at: ago(18), what: "waits", cause: "limit" }],
    },
    {
      id: "q-l-paused", n: 8, project: "lantern", title: "Refactor print stylesheet", goal: "Clean print layout.",
      state: "paused", before: "working", round: 1, at: ago(50),
      leader: { server: "south", thread: "th-paused-stale", link: "", model: "atelier/quill:high", started: ago(45) },
      events: [{ at: ago(50), what: "posted" }, { at: ago(19), what: "paused" }],
    },
    {
      id: "q-l-posted", n: 9, project: "lantern", title: "Show reading time on cards", goal: "Show estimated minutes.",
      state: "posted", round: 1, at: ago(10),
      events: [{ at: ago(10), what: "posted" }],
    },
    {
      id: "q-l-arch-room", n: 10, project: "lantern", room: "r-old", title: "Archived room plan review", goal: "Old room plan.",
      state: "asking", round: 1, at: ago(400),
      plan: { summary: "Old plan.", tests: [], risks: [], assumed: [] },
      events: [{ at: ago(400), what: "posted" }, { at: ago(390), what: "planned" }],
    },
    {
      id: "q-l-asking", n: 11, project: "lantern", title: "Add keyboard shortcut sheet", goal: "Show shortcuts on ?.",
      state: "asking", round: 1, at: ago(22),
      plan: { summary: "Open shortcut sheet on ?.", tests: [], risks: [], assumed: [] },
      events: [{ at: ago(22), what: "posted" }, { at: ago(16), what: "planned" }],
    },
    {
      id: "q-l-push", n: 12, project: "lantern", title: "Cache avatar thumbnails", goal: "Cache avatars locally.",
      state: "push?", round: 1, built: "Avatars are cached and verified.", at: ago(60),
      events: [{ at: ago(60), what: "posted" }, { at: ago(12), what: "passed" }],
    },
    {
      id: "q-l-stuck", n: 13, project: "lantern", title: "Fix Safari audio chime", goal: "Play chime on iPhone.",
      state: "stuck", why: "Did not pass in 6 rounds.", round: 6, at: ago(90),
      judge: { server: "south", thread: "th-stuck-stale", link: "", model: "atelier/quill:high", started: ago(25) },
      events: [{ at: ago(90), what: "posted" }, { at: ago(14), what: "stuck", cause: "rounds" }],
    },
    {
      id: "q-l-model", n: 14, project: "lantern", title: "Rewrite markdown parser", goal: "Speed up markdown rendering.",
      state: "working",
      wants: { tier: "party", model: "atelier/spark:medium", models: [{ model: "foundry/anvil:high" }, { model: "atelier/reed:low", until: now + 15 * M }] },
      round: 1, at: ago(33),
      events: [{ at: ago(33), what: "posted" }, { at: ago(11), what: "waits", cause: "owner" }],
    },
    {
      id: "q-l-done", n: 15, project: "lantern", title: "Delivered theme tokens", goal: "Ship dark tokens.",
      state: "delivered", round: 1, at: ago(120), ended: ago(20),
    },
    {
      id: "q-l-stopped", n: 16, project: "lantern", title: "Stopped experiment", goal: "Unused experiment.",
      state: "stopped", round: 1, at: ago(150), ended: ago(100),
    },

    // Forge: 2 running, 1 waiting, 1 quest need, 1 done
    {
      id: "q-f-plan", n: 1, project: "forge", title: "Prorate annual invoices", goal: "Calculate mid-cycle proration.",
      state: "planning", hero: "lead-2", round: 1, at: ago(18),
      leader: { server: "south", thread: "th-f1-lead", link: "", model: "atelier/quill:high", started: ago(5) },
      events: [{ at: ago(18), what: "posted" }, { at: ago(5), what: "leader", server: "south" }],
    },
    {
      id: "q-f-room-run", n: 2, project: "forge", room: "r-hall", title: "Unify invoice PDF margins", goal: "Fix PDF margins.",
      state: "working", hero: "lead-2", round: 1, at: ago(24),
      events: [{ at: ago(24), what: "posted" }, { at: ago(8), what: "begun", n: 1, server: "north" }],
    },
    {
      id: "q-f-room-ask", n: 3, project: "forge", room: "r-hall", title: "Approve tax receipt copy", goal: "Update tax receipt wording.",
      state: "asking", round: 1, at: ago(17),
      plan: { summary: "Update wording on receipts.", tests: [], risks: [], assumed: [] },
      events: [{ at: ago(17), what: "posted" }, { at: ago(15), what: "planned" }],
    },
    {
      id: "q-f-wait", n: 4, project: "forge", title: "Export quarterly ledger", goal: "Add CSV export.",
      state: "planning", round: 1, at: ago(21),
      events: [{ at: ago(21), what: "posted" }, { at: ago(19), what: "waits", cause: "limit" }],
    },
    {
      id: "q-f-done", n: 5, project: "forge", title: "Retry webhook delivery", goal: "Retry failed webhooks.",
      state: "delivered", round: 1, at: ago(95), ended: ago(30),
    },

    // Archived Vault: counts nowhere
    { id: "q-v-ask", n: 1, project: "vault", title: "Archived asking quest", goal: "Ignored.", state: "asking", round: 1, at: ago(600) },
    { id: "q-v-run", n: 2, project: "vault", room: "r-hall", title: "Archived running quest", goal: "Ignored.", state: "working", round: 1, at: ago(600) },
  ]

  const tasks: Task[] = [
    {
      id: "t-l1-1", quest: "q-l-run-1", n: 1, title: "Build prefix index", brief: "Build prefix index.",
      role: "builder", after: [], state: "running", tries: 1,
      run: { server: "north", thread: "th-l1-t1", link: "", model: "atelier/spark:medium", started: ago(9) },
    },
    {
      id: "t-l1-2", quest: "q-l-run-1", n: 2, title: "Check query speed", brief: "Verify query latency.",
      role: "builder", after: [], state: "running", tries: 1,
      run: { server: "north", thread: "th-l1-t2", link: "", model: "atelier/spark:medium", started: ago(14), ended: ago(5) },
      check: { server: "south", thread: "th-l1-t2c", link: "", model: "atelier/reed:low", started: ago(5) },
    },
    {
      id: "t-f2-1", quest: "q-f-room-run", n: 1, title: "Adjust page margins", brief: "Set 12mm margins.",
      role: "builder", after: [], state: "running", tries: 1,
      run: { server: "north", thread: "th-f2-t1", link: "", model: "atelier/spark:medium", started: ago(8) },
    },
    {
      id: "t-v2-1", quest: "q-v-run", n: 1, title: "Archived builder", brief: "Ignored.",
      role: "builder", after: [], state: "running", tries: 1,
      run: { server: "north", thread: "th-v2-t1", link: "", model: "atelier/spark:medium", started: ago(500) },
    },
  ]

  const messages: Message[] = [
    { id: "m-l-question", project: "lantern", from: "god", text: "Should we keep the dark header on print?", at: ago(5), asks: true },
    { id: "m-l-unread", project: "lantern", from: "you", by: "u-owner", text: "Check invoice rounding on edge cases", at: ago(15), note: "open", state: "failed" },
    { id: "m-l-open-ok", project: "lantern", from: "you", by: "u-owner", text: "Also remember to tidy old bookmarks later", at: ago(7), note: "open" },
    {
      id: "m-l-suggest", project: "lantern", from: "god", text: "Try stronger model for Angel.", at: ago(16),
      suggest: { key: "sug-l-1", kind: "model", tier: "judge", was: "atelier/spark:medium", model: "atelier/quill:high", why: "Fewer round-2 retries.", state: "open" },
    },
    { id: "m-v-ask", project: "vault", from: "god", text: "Archived question?", at: ago(500), asks: true },
  ]

  const routines: Routine[] = [
    { id: "rt-lantern", project: "lantern", kind: "tidy", state: "running", at: ago(7), run: { server: "south", thread: "th-rt-lantern", link: "", model: "atelier/reed:low", started: ago(7) } },
    { id: "rt-vault", project: "vault", kind: "tidy", state: "running", at: ago(500), run: { server: "south", thread: "th-rt-vault", link: "", model: "atelier/reed:low", started: ago(500) } },
  ]

  const servers: Server[] = [
    { id: "north", ssh: null, on: true, load: { at: ago(0.1), online: true, cores: 16, load1: 4.2, freeGb: 24, totalGb: 64, diskGb: 120, turns: 9 } },
    { id: "south", ssh: "ops@south", on: true, load: { at: ago(0.1), online: true, cores: 8, load1: 2.1, freeGb: 16, totalGb: 32, diskGb: 90, turns: 1 } },
  ]

  const docs: SeedDoc[] = [
    ...([lantern, forge, vault]).map(doc => ({ kind: "project", doc })),
    ...rooms.map(doc => ({ kind: "room", doc })),
    ...users.map(doc => ({ kind: "user", doc })),
    ...leaders.map(doc => ({ kind: "leader", doc })),
    ...quests.map(doc => ({ kind: "quest", doc })),
    ...tasks.map(doc => ({ kind: "task", doc })),
    ...messages.map(doc => ({ kind: "message", doc })),
    ...routines.map(doc => ({ kind: "routine", doc })),
    ...servers.map(doc => ({ kind: "server", doc })),
    { kind: "settings", doc: { id: "main", rent: { ...rentDefaults, on: false } } },
  ]
  return docs
}

type ReadCounts = { needs: number; running: number; waiting: number; agents?: number }

function parseCountsFromText(text: string): ReadCounts {
  const num = (re: RegExp) => {
    const m = text.match(re)
    return m ? Number(m[1]) : 0
  }
  const am = text.match(/(\d+)\s+agents?\b/i)
  return {
    needs: num(/(\d+)\s+needs?\s+you\b/i),
    running: num(/(\d+)\s+running\b/i),
    waiting: num(/(\d+)\s+waiting\b/i),
    ...(am ? { agents: Number(am[1]) } : {}),
  }
}

async function checkNoOverflow(page: BrowserPage, label: string) {
  const res = await page.eval<{ overflow: number; building: string | null }>(`(() => {
    const vw = window.innerWidth;
    const sw = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
    const txt = (document.body.innerText || "").replace(/\\s+/g, " ");
    const bm = txt.match(/\\b\\d+\\s+building\\b/i);
    return { overflow: sw - vw, building: bm ? bm[0] : null };
  })()`)
  need(res.overflow <= 1, `${label}: horizontal overflow of ${res.overflow}px`)
  need(!res.building, `${label}: found forbidden count "${res.building}"`)
}

async function readMenuDom(page: BrowserPage): Promise<{ all: ReadCounts; lantern: ReadCounts; forge: ReadCounts }> {
  const raw = await page.eval<{ world: string; servers: string; lantern: string; forge: string }>(`(() => {
    const clean = el => (el?.innerText || el?.textContent || "").replace(/\\s+/g, " ").trim();
    const rowText = sel => {
      const el = document.querySelector(sel);
      if (!el) return "";
      return [...el.querySelectorAll(".mn-row-line, .mn-row-counts")].map(clean).join(" · ");
    };
    return {
      world: clean(document.querySelector(".mn-world-sub")),
      servers: clean([...document.querySelectorAll(".mn-foot-btn")].find(b => b.textContent?.includes("Servers"))?.querySelector(".mn-foot-meta")),
      lantern: rowText('.mn-row[data-god="lantern"]'),
      forge: rowText('.mn-row[data-god="forge"]'),
    };
  })()`)
  need(!/\b\d+\s+active\b/i.test(raw.servers), `Menu Servers line must say agents, not active: "${raw.servers}"`)
  const allWords = parseCountsFromText(raw.world)
  const srv = parseCountsFromText(raw.servers)
  return {
    all: { ...allWords, agents: srv.agents ?? 0 },
    lantern: parseCountsFromText(raw.lantern),
    forge: parseCountsFromText(raw.forge),
  }
}

async function readStartDom(page: BrowserPage): Promise<{ all: ReadCounts; lantern: ReadCounts; forge: ReadCounts; headWrappedCleanly: boolean }> {
  const raw = await page.eval<{
    head: string
    agentsHeader: number
    lantern: string
    forge: string
    headOverflow: boolean
  }>(`(() => {
    const clean = el => (el?.innerText || el?.textContent || "").replace(/\\s+/g, " ").trim();
    const placeText = sel => {
      const el = document.querySelector(sel);
      if (!el) return "";
      return [...el.querySelectorAll(".wd-place-line, .wd-place-meta")].map(clean).join(" · ");
    };
    const headEl = document.querySelector(".wd-head");
    const head = clean(document.querySelector(".wd-head-summary"));
    const agentsSec = clean(document.querySelector('section[aria-label="Agents at work"] .wd-sec-count'));
    const lantern = placeText('.wd-place[data-god="lantern"]');
    const forge = placeText('.wd-place[data-god="forge"]');
    const headOverflow = headEl ? headEl.scrollWidth > headEl.clientWidth + 1 : false;
    return { head, agentsHeader: Number(agentsSec) || 0, lantern, forge, headOverflow };
  })()`)
  const headCounts = parseCountsFromText(raw.head)
  return {
    all: { ...headCounts, agents: raw.agentsHeader },
    lantern: parseCountsFromText(raw.lantern),
    forge: parseCountsFromText(raw.forge),
    headWrappedCleanly: !raw.headOverflow,
  }
}

async function readBoardDom(page: BrowserPage): Promise<ReadCounts & { summary: ReadCounts }> {
  const raw = await page.eval<{ you: number; run: number; wait: number; dev: string; summary: string }>(`(() => {
    const tab = g => Number(document.querySelector('.gb-ftab[data-group="' + g + '"] .gb-ftab-n')?.textContent?.trim() ?? "0") || 0;
    return {
      you: tab("you"),
      run: tab("run"),
      wait: tab("wait"),
      dev: document.querySelector(".gb-dev-line")?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
      summary: document.querySelector(".gb-summary-line")?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
    };
  })()`)
  const dev = parseCountsFromText(raw.dev)
  return {
    needs: raw.you,
    running: raw.run,
    waiting: raw.wait,
    agents: dev.agents ?? 0,
    summary: parseCountsFromText(raw.summary),
  }
}

async function readChatHeadDom(page: BrowserPage): Promise<{ line: string; counts: ReadCounts }> {
  const line = await page.eval<string>(`(document.querySelector(".gchat-head-line")?.textContent || "").replace(/\\s+/g, " ").trim()`)
  return { line, counts: parseCountsFromText(line) }
}

async function readChatBarDom(page: BrowserPage): Promise<{ present: boolean; count: number; label: string }> {
  const raw = await page.eval<{ present: boolean; full: string; short: string }>(`(() => {
    const clean = el => (el?.innerText || el?.textContent || "").replace(/\\s+/g, " ").trim();
    const bar = document.querySelector(".gchat-needs-bar");
    if (!bar) return { present: false, full: "", short: "" };
    return {
      present: true,
      full: clean(bar.querySelector(".gchat-needs-badge-full")),
      short: clean(bar.querySelector(".gchat-needs-badge-short")),
    };
  })()`)
  if (!raw.present) return { present: false, count: 0, label: "" }
  const shortN = Number(raw.short)
  const fullM = raw.full.match(/^(\d+)\s+needs?\s+you$/i)
  const count = Number.isFinite(shortN) && shortN > 0
    ? shortN
    : fullM
      ? Number(fullM[1])
      : /^needs?\s+you$/i.test(raw.full)
        ? 1
        : 0
  return { present: true, count, label: raw.full || raw.short }
}

async function readMapDom(page: BrowserPage): Promise<{ headText: string; running: number; needs: number; agents?: number; northAgents?: number; southAgents?: number }> {
  const raw = await page.eval<{ head: string; needs: number; sheet: string; agentsStat: number; north: string; south: string }>(`(() => {
    const clean = el => (el?.innerText || el?.textContent || "").replace(/\\s+/g, " ").trim();
    const head = clean(document.querySelector(".atlas-head"));
    const needs = Number(clean(document.querySelector(".atlas-needs-count"))) || 0;
    const sheet = clean(document.querySelector(".atlas-sheet"));
    let agentsStat = -1;
    for (const st of document.querySelectorAll(".atlas-sheet .gk-stat")) {
      const k = clean(st.querySelector(".gk-stat-name")).toLowerCase();
      if (k === "agents") agentsStat = Number(clean(st.querySelector(".gk-stat-val"))) || 0;
    }
    const srv = name => {
      for (const li of document.querySelectorAll(".atlas-srv-chip")) {
        if (clean(li.querySelector(".atlas-srv-name")).toLowerCase() === name) return clean(li.querySelector(".atlas-srv-meta"));
      }
      return "";
    };
    return { head, needs, sheet, agentsStat, north: srv("north"), south: srv("south") };
  })()`)
  need(!/\b\d+\s+active\b/i.test(raw.head), `Map head must say "N running", not "N active": "${raw.head}"`)
  need(!/\b\d+\s+active\b/i.test(raw.sheet), `Map Citadel sheet must say "N agents", not "N active": "${raw.sheet}"`)
  const hc = parseCountsFromText(raw.head)
  return {
    headText: raw.head,
    running: hc.running,
    needs: raw.needs,
    ...(raw.agentsStat >= 0 ? { agents: raw.agentsStat } : {}),
    ...(raw.north ? { northAgents: parseCountsFromText(raw.north).agents ?? 0 } : {}),
    ...(raw.south ? { southAgents: parseCountsFromText(raw.south).agents ?? 0 } : {}),
  }
}

async function readServersDom(page: BrowserPage): Promise<{ totalAgents: number; northAgents: number; southAgents: number }> {
  const raw = await page.eval<{ line: string; north: string; south: string }>(`(() => {
    const clean = el => (el?.innerText || el?.textContent || "").replace(/\\s+/g, " ").trim();
    const line = clean(document.querySelector(".sv-line"));
    const machineState = id => {
      for (const m of document.querySelectorAll(".sv-machine")) {
        if (clean(m.querySelector(".sv-mname")) === id) return clean(m.querySelector(".sv-mstate"));
      }
      return "";
    };
    return { line, north: machineState("north"), south: machineState("south") };
  })()`)
  return {
    totalAgents: parseCountsFromText(raw.line).agents ?? 0,
    northAgents: parseCountsFromText(raw.north).agents ?? 0,
    southAgents: parseCountsFromText(raw.south).agents ?? 0,
  }
}

const fmtLine = (c: ReadCounts) =>
  `${c.needs} need you · ${c.running} running · ${c.waiting} waiting${c.agents !== undefined ? ` · ${c.agents} agents` : ""}`

type SheetTile = { title: string; caption: string; file: string; width: number; height: number }

async function composeSheet(
  browser: Awaited<ReturnType<typeof startBrowser>>,
  heading: string,
  rows: SheetTile[][],
  outPath: string,
  tmpDir: string,
): Promise<number> {
  const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
  const pad = 18
  const gap = 12
  const headH = 38
  const captionH = 44
  const rowWidths = rows.map(r => r.reduce((s, t) => s + t.width, 0) + Math.max(0, r.length - 1) * gap)
  const totalW = pad * 2 + Math.max(...rowWidths)
  const totalH = pad * 2 + headH + rows.reduce((s, r) => s + Math.max(...r.map(t => t.height)) + captionH + gap, 0)

  const html = `<!doctype html><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { background: #0c0d10; color: #eceef3; font: 12px/1.35 system-ui, sans-serif; overflow: hidden; }
    body { width: ${totalW}px; height: ${totalH}px; padding: ${pad}px; display: grid; gap: ${gap}px; align-content: start; }
    h1 { font-size: 16px; font-weight: 700; height: 28px; display: flex; align-items: center; color: #f5f6fa; }
    .row { display: flex; gap: ${gap}px; align-items: flex-start; }
    figure { display: grid; gap: 6px; }
    .shot-frame { border: 1px solid #2b2f3a; border-radius: 6px; overflow: hidden; background: #000; }
    img { display: block; object-fit: cover; object-position: top left; }
    figcaption { font-size: 11.5px; line-height: 1.3; color: #c7ccd8; }
    figcaption b { color: #ffffff; display: block; font-weight: 650; }
    figcaption span { color: #e2b95b; font-variant-numeric: tabular-nums; }
  </style><body>
    <h1>${esc(heading)}</h1>
    ${rows.map(r => `<div class="row">${r.map(t => `
      <figure style="width:${t.width}px">
        <div class="shot-frame"><img src="${pathToFileURL(t.file).href}" style="width:${t.width}px;height:${t.height}px"></div>
        <figcaption><b>${esc(t.title)}</b><span>${esc(t.caption)}</span></figcaption>
      </figure>
    `).join("")}</div>`).join("")}
  </body>`

  const htmlFile = join(tmpDir, `${outPath.replace(/[^a-z0-9]/gi, "_")}.html`)
  writeFileSync(htmlFile, html)

  const page = await browser.newPage({ width: totalW, height: totalH, mobile: false, theme: "dark" })
  try {
    await page.goto(pathToFileURL(htmlFile).href)
    await page.waitFor(`Array.from(document.images).every(i => i.complete && i.naturalWidth > 0)`, "sheet images loaded", 12_000)
    await page.eval(`Promise.all(Array.from(document.images).map(i => i.decode().catch(() => {}))).then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))`)
    mkdirSync(dirname(outPath), { recursive: true })
    await page.screenshot(outPath)
    const size = statSync(outPath).size
    need(size <= MAX_SHEET_BYTES, `Sheet ${outPath} is ${(size / 1048576).toFixed(2)} MB (> 5 MB limit)`)
    return size
  } finally {
    await page.close()
  }
}

const outDir = parseOutDir()
mkdirSync(outDir, { recursive: true })
const tmpDir = mkdtempSync("/tmp/ichor-counts-shots-")

const app = await startIchor({ docs: buildSeedDocs(Date.now()) })
const browser = await startBrowser()

const EXPECTED_ALL: ReadCounts = { needs: 7, running: 6, waiting: 7, agents: 8 }
const EXPECTED_LANTERN: ReadCounts = { needs: 6, running: 4, waiting: 6, agents: 6 }
const EXPECTED_FORGE: ReadCounts = { needs: 1, running: 2, waiting: 1 }

function assertEqualCounts(label: string, got: ReadCounts, exp: ReadCounts) {
  need(got.needs === exp.needs, `${label}: needs=${got.needs}, expected ${exp.needs}`)
  need(got.running === exp.running, `${label}: running=${got.running}, expected ${exp.running}`)
  need(got.waiting === exp.waiting, `${label}: waiting=${got.waiting}, expected ${exp.waiting}`)
  if (exp.agents !== undefined) {
    need(got.agents === exp.agents, `${label}: agents=${got.agents}, expected ${exp.agents}`)
  }
}

try {
  const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark" })
  await page.goto(`${app.url}/open/${encodeURIComponent(app.key)}`)
  await page.waitFor(`document.querySelector("[data-world]") || document.querySelector(".mn-row")`, "app booted", 12_000)

  const phoneRows: SheetTile[][] = []
  const phoneSpecs: { width: number; height: number; theme: "dark" | "light" }[] = [
    { width: 360, height: 760, theme: "dark" },
    { width: 360, height: 760, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]

  for (const spec of phoneSpecs) {
    const tag = `${spec.width}px-${spec.theme}`
    await page.setViewport({ width: spec.width, height: spec.height, mobile: true, theme: spec.theme })

    // 1. Menu
    await page.eval(`location.hash = "#menu"`)
    await page.waitFor(`document.querySelector('.app[data-view="menu"] .mn-row[data-god="lantern"]')`, `${tag} menu`)
    await Bun.sleep(100)
    await checkNoOverflow(page, `${tag} menu`)
    const menuCounts = await readMenuDom(page)
    assertEqualCounts(`${tag} Menu All`, menuCounts.all, EXPECTED_ALL)
    assertEqualCounts(`${tag} Menu Lantern`, menuCounts.lantern, { ...EXPECTED_LANTERN, agents: undefined })
    assertEqualCounts(`${tag} Menu Forge`, menuCounts.forge, EXPECTED_FORGE)
    const menuFile = join(tmpDir, `${tag}-menu.png`)
    await page.screenshot(menuFile)

    // 2. Start page (World)
    await page.eval(`location.hash = ""`)
    await page.waitFor(`document.querySelector('[data-world] .wd-place[data-god="lantern"]')`, `${tag} start`)
    await Bun.sleep(100)
    await checkNoOverflow(page, `${tag} start`)
    const startCounts = await readStartDom(page)
    need(startCounts.headWrappedCleanly, `${tag} Start page head did not wrap cleanly`)
    assertEqualCounts(`${tag} Start All`, startCounts.all, EXPECTED_ALL)
    assertEqualCounts(`${tag} Start Lantern`, startCounts.lantern, EXPECTED_LANTERN)
    assertEqualCounts(`${tag} Start Forge`, startCounts.forge, { ...EXPECTED_FORGE, agents: 2 })
    const startFile = join(tmpDir, `${tag}-start.png`)
    await page.screenshot(startFile)

    // 3. Board of Lantern
    await page.eval(`location.hash = "#w/lantern/board"`)
    await page.waitFor(`document.querySelector('.gb-root .gb-ftab[data-group="you"]')`, `${tag} board`)
    await Bun.sleep(100)
    await checkNoOverflow(page, `${tag} board`)
    const boardCounts = await readBoardDom(page)
    assertEqualCounts(`${tag} Board Lantern tabs`, boardCounts, EXPECTED_LANTERN)
    assertEqualCounts(`${tag} Board Lantern summary`, boardCounts.summary, { ...EXPECTED_LANTERN, agents: undefined })
    const boardFile = join(tmpDir, `${tag}-board.png`)
    await page.screenshot(boardFile)

    // 4. Chat head of Forge (no god run active, so status line shows exact counts on phone & desktop)
    await page.eval(`location.hash = "#w/forge/chat"`)
    await page.waitFor(`document.querySelector('.gchat-head-line') && document.querySelector('.gchat-head-title')?.textContent?.includes("Forge")`, `${tag} chat`)
    await Bun.sleep(100)
    await checkNoOverflow(page, `${tag} chat`)
    const chatRead = await readChatHeadDom(page)
    assertEqualCounts(`${tag} Chat head Forge`, chatRead.counts, EXPECTED_FORGE)
    const chatBarRead = await readChatBarDom(page)
    if (chatBarRead.present) {
      need(chatBarRead.count === EXPECTED_FORGE.needs, `${tag} Chat gold bar Forge=${chatBarRead.count} ("${chatBarRead.label}"), expected ${EXPECTED_FORGE.needs}`)
    }
    const chatFile = join(tmpDir, `${tag}-chat.png`)
    await page.screenshot(chatFile)

    // 5. Map of Lantern (head "4 running" + Needs strip "6 Needs you")
    await page.eval(`location.hash = "#w/lantern"`)
    await page.waitFor(`document.querySelector('.atlas-head') && document.querySelector('.atlas-needs-count')`, `${tag} map`)
    await Bun.sleep(150)
    await checkNoOverflow(page, `${tag} map`)
    const mapRead = await readMapDom(page)
    need(mapRead.running === EXPECTED_LANTERN.running, `${tag} Map head running=${mapRead.running}, expected ${EXPECTED_LANTERN.running}`)
    need(mapRead.needs === EXPECTED_LANTERN.needs, `${tag} Map needs strip=${mapRead.needs}, expected ${EXPECTED_LANTERN.needs}`)
    const mapFile = join(tmpDir, `${tag}-map.png`)
    await page.screenshot(mapFile)

    // 6. Servers (head "8 agents", north "5 agents", south "3 agents")
    await page.eval(`location.hash = "#servers"`)
    await page.waitFor(`document.querySelector('[data-servers] .sv-machine')`, `${tag} servers`)
    await Bun.sleep(100)
    await checkNoOverflow(page, `${tag} servers`)
    const srvRead = await readServersDom(page)
    need(srvRead.totalAgents === EXPECTED_ALL.agents, `${tag} Servers head agents=${srvRead.totalAgents}, expected ${EXPECTED_ALL.agents}`)
    need(srvRead.northAgents === 5, `${tag} Servers north agents=${srvRead.northAgents}, expected 5`)
    need(srvRead.southAgents === 3, `${tag} Servers south agents=${srvRead.southAgents}, expected 3`)
    const srvFile = join(tmpDir, `${tag}-servers.png`)
    await page.screenshot(srvFile)

    const scale = 0.52
    const tw = Math.round(spec.width * scale)
    const th = Math.round(spec.height * scale)
    phoneRows.push([
      { title: `${spec.width}px ${spec.theme} · Menu`, caption: `All: ${fmtLine(menuCounts.all)}`, file: menuFile, width: tw, height: th },
      { title: `${spec.width}px ${spec.theme} · Start`, caption: `All: ${fmtLine(startCounts.all)}`, file: startFile, width: tw, height: th },
      { title: `${spec.width}px ${spec.theme} · Board (Lantern)`, caption: `Lantern: ${fmtLine(boardCounts)}`, file: boardFile, width: tw, height: th },
      { title: `${spec.width}px ${spec.theme} · Chat head (Forge)`, caption: `Forge: ${fmtLine(chatRead.counts)}`, file: chatFile, width: tw, height: th },
      { title: `${spec.width}px ${spec.theme} · Map (Lantern)`, caption: `Lantern: ${mapRead.needs} need you · ${mapRead.running} running`, file: mapFile, width: tw, height: th },
      { title: `${spec.width}px ${spec.theme} · Servers`, caption: `${srvRead.totalAgents} agents (north ${srvRead.northAgents}, south ${srvRead.southAgents})`, file: srvFile, width: tw, height: th },
    ])
  }

  // 1440px desktop: Menu rail sits beside Start, Board, Chat, Map (with Citadel panel), and Servers
  await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
  await page.eval(`location.hash = ""`)
  await page.waitFor(`document.querySelector('[data-world] .wd-place[data-god="lantern"]') && document.querySelector('.mn-row[data-god="lantern"]')`, "1440 start + menu")
  await Bun.sleep(120)
  await checkNoOverflow(page, "1440 start")
  const deskMenuCounts = await readMenuDom(page)
  const deskStartCounts = await readStartDom(page)
  assertEqualCounts("1440 Menu All", deskMenuCounts.all, EXPECTED_ALL)
  assertEqualCounts("1440 Menu Lantern", deskMenuCounts.lantern, { ...EXPECTED_LANTERN, agents: undefined })
  assertEqualCounts("1440 Start All", deskStartCounts.all, EXPECTED_ALL)
  assertEqualCounts("1440 Start Lantern", deskStartCounts.lantern, EXPECTED_LANTERN)
  const deskStartFile = join(tmpDir, "1440-start.png")
  await page.screenshot(deskStartFile)

  await page.eval(`location.hash = "#w/lantern/board"`)
  await page.waitFor(`document.querySelector('.gb-root .gb-ftab[data-group="you"]')`, "1440 board")
  await Bun.sleep(180)
  await checkNoOverflow(page, "1440 board")
  const deskBoardCounts = await readBoardDom(page)
  assertEqualCounts("1440 Board Lantern tabs", deskBoardCounts, EXPECTED_LANTERN)
  assertEqualCounts("1440 Board Lantern summary", deskBoardCounts.summary, { ...EXPECTED_LANTERN, agents: undefined })
  const deskLanternBar = await readChatBarDom(page)
  if (deskLanternBar.present) {
    need(deskLanternBar.count === EXPECTED_LANTERN.needs, `1440 Lantern Chat gold bar=${deskLanternBar.count} ("${deskLanternBar.label}"), expected ${EXPECTED_LANTERN.needs}`)
  }
  const deskBoardFile = join(tmpDir, "1440-board.png")
  await page.screenshot(deskBoardFile)

  await page.eval(`location.hash = "#w/forge/chat"`)
  await page.waitFor(`document.querySelector('.gchat-head-line') && document.querySelector('.gchat-head-title')?.textContent?.includes("Forge")`, "1440 chat")
  await Bun.sleep(120)
  await checkNoOverflow(page, "1440 chat")
  const deskChat = await readChatHeadDom(page)
  assertEqualCounts("1440 Chat head Forge", deskChat.counts, EXPECTED_FORGE)
  const deskForgeBar = await readChatBarDom(page)
  if (deskForgeBar.present) {
    need(deskForgeBar.count === EXPECTED_FORGE.needs, `1440 Forge Chat gold bar=${deskForgeBar.count} ("${deskForgeBar.label}"), expected ${EXPECTED_FORGE.needs}`)
  }
  const deskChatFile = join(tmpDir, "1440-chat.png")
  await page.screenshot(deskChatFile)

  await page.eval(`location.hash = "#w/lantern"`)
  await page.waitFor(`document.querySelector('.atlas-head') && document.querySelector('.atlas-citadel')`, "1440 map")
  await Bun.sleep(150)
  await page.eval(`document.querySelector('.atlas-citadel')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
  await page.waitFor(`document.querySelector('.atlas-sheet[data-kind="citadel"]')`, "1440 map citadel panel")
  await Bun.sleep(120)
  await checkNoOverflow(page, "1440 map")
  const deskMap = await readMapDom(page)
  need(deskMap.running === EXPECTED_LANTERN.running, `1440 Map head running=${deskMap.running}, expected ${EXPECTED_LANTERN.running}`)
  need(deskMap.needs === EXPECTED_LANTERN.needs, `1440 Map needs=${deskMap.needs}, expected ${EXPECTED_LANTERN.needs}`)
  need(deskMap.agents === EXPECTED_LANTERN.agents, `1440 Map Citadel agents=${deskMap.agents}, expected ${EXPECTED_LANTERN.agents}`)
  need(deskMap.northAgents === 4 && deskMap.southAgents === 2, `1440 Map Citadel server agents mismatch: north=${deskMap.northAgents}, south=${deskMap.southAgents}`)
  const deskMapFile = join(tmpDir, "1440-map.png")
  await page.screenshot(deskMapFile)

  await page.eval(`location.hash = "#servers"`)
  await page.waitFor(`document.querySelector('[data-servers] .sv-machine')`, "1440 servers")
  await Bun.sleep(120)
  await checkNoOverflow(page, "1440 servers")
  const deskSrv = await readServersDom(page)
  need(deskSrv.totalAgents === EXPECTED_ALL.agents, `1440 Servers head agents=${deskSrv.totalAgents}, expected ${EXPECTED_ALL.agents}`)
  need(deskSrv.northAgents === 5 && deskSrv.southAgents === 3, `1440 Servers machine agents mismatch: north=${deskSrv.northAgents}, south=${deskSrv.southAgents}`)
  const deskSrvFile = join(tmpDir, "1440-servers.png")
  await page.screenshot(deskSrvFile)

  const phoneSheetPath = join(outDir, "counts-sheet.png")
  const deskSheetPath = join(outDir, "counts-1440.png")

  const phoneBytes = await composeSheet(
    browser,
    `One Count Everywhere — Phone (360 & 390 px, dark & light) · All: ${fmtLine(EXPECTED_ALL)} · Lantern: ${fmtLine(EXPECTED_LANTERN)} · Forge: ${fmtLine(EXPECTED_FORGE)}`,
    phoneRows,
    phoneSheetPath,
    tmpDir,
  )

  const deskBytes = await composeSheet(
    browser,
    `One Count Everywhere — Desktop 1440 px · All: ${fmtLine(EXPECTED_ALL)} · Lantern: ${fmtLine(EXPECTED_LANTERN)} · Forge: ${fmtLine(EXPECTED_FORGE)}`,
    [
      [
        {
          title: "1440px · Menu + Start page",
          caption: `Menu: ${fmtLine(deskMenuCounts.all)} | Start: ${fmtLine(deskStartCounts.all)}`,
          file: deskStartFile,
          width: 600,
          height: 375,
        },
        {
          title: "1440px · Menu + Lantern Board",
          caption: `Menu Lantern: ${fmtLine(deskMenuCounts.lantern)} | Board: ${fmtLine(deskBoardCounts)}`,
          file: deskBoardFile,
          width: 600,
          height: 375,
        },
        {
          title: "1440px · Menu + Forge Chat & Board",
          caption: `Menu Forge: ${fmtLine(deskMenuCounts.forge)} | Chat head: ${fmtLine(deskChat.counts)}`,
          file: deskChatFile,
          width: 600,
          height: 375,
        },
      ],
      [
        {
          title: "1440px · Menu + Lantern Map & Citadel",
          caption: `Map: ${deskMap.needs} need you · ${deskMap.running} running · Citadel: ${deskMap.agents} agents (north ${deskMap.northAgents}, south ${deskMap.southAgents})`,
          file: deskMapFile,
          width: 906,
          height: 566,
        },
        {
          title: "1440px · Menu + Servers",
          caption: `Servers: ${deskSrv.totalAgents} agents (north ${deskSrv.northAgents}, south ${deskSrv.southAgents})`,
          file: deskSrvFile,
          width: 906,
          height: 566,
        },
      ],
    ],
    deskSheetPath,
    tmpDir,
  )

  console.log(`Saved ${phoneSheetPath} (${(phoneBytes / 1024).toFixed(0)} KB)`)
  console.log(`Saved ${deskSheetPath} (${(deskBytes / 1024).toFixed(0)} KB)`)
  console.log(`Verified identical counts everywhere: All (${fmtLine(EXPECTED_ALL)}), Lantern (${fmtLine(EXPECTED_LANTERN)}), Forge (${fmtLine(EXPECTED_FORGE)}).`)
} finally {
  await browser.close()
  await app.close()
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
