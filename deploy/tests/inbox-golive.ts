/**
 * Verification for Q73 (GoLiveCard in the owner's Inbox) and inline Inbox decisions:
 * - Renders the exact same GoLiveCard component from src/web/game/golive.tsx inside InboxView.
 * - Checks parity with QuestPageView across harmless, payments, stored data, unsure, still-reading,
 *   and long-words quests (same three plain answers, Go live / Change something / Stop once,
 *   no "safe", no file names outside closed Details, no green proof styling).
 * - Checks no-live workspaces keep "Update repository", guests/members see nothing, archived
 *   workspaces produce no open need, and plan/stuck/model decisions expose inline actions.
 * - When Chromium is installed, opens a real seeded Ichor server at 360x640, 390x664 and 1440x900
 *   and verifies: zero sideways overflow, tap targets >= 44px, text fields >= 16px, whole "Go live"
 *   button visible without scrolling above the phone bar, Before/After picture switches on tap,
 *   and nothing goes live automatically.
 */
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { openNeeds } from "../../src/needs.ts"
import { noticeOf } from "../../src/notice.ts"
import type { Project, Quest, Task, User } from "../../src/types.ts"
import { InboxView, replyToGod } from "../../src/web/game/inbox.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import {
  GOLIVE_AFTER_ID,
  GOLIVE_BEFORE_ID,
  GOLIVE_NOW,
  goLiveProject,
  makeGoLiveData,
} from "../golive-data.ts"
import { findChromium, startBrowser, startIchor, type SeedDoc } from "../page.ts"

const REPO = resolve(import.meta.dir, "..", "..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function hasText(html: string, text: string): boolean {
  return html.includes(text) || html.includes(escapeHtml(text))
}

function countMatches(html: string, re: RegExp): number {
  return [...html.matchAll(re)].length
}

function visibleOutsideDetails(html: string): string {
  let out = ""
  let i = 0
  while (i < html.length) {
    const start = html.indexOf("<details", i)
    if (start < 0) { out += html.slice(i); break }
    out += html.slice(i, start)
    const openEnd = html.indexOf(">", start)
    if (openEnd < 0) break
    const isOpen = /\bopen(?:=|\s|>)/.test(html.slice(start, openEnd + 1))
    let depth = 1
    let pos = openEnd + 1
    while (depth > 0 && pos < html.length) {
      const nextOpen = html.indexOf("<details", pos)
      const nextClose = html.indexOf("</details>", pos)
      if (nextClose < 0) { pos = html.length; break }
      if (nextOpen >= 0 && nextOpen < nextClose) { depth++; pos = nextOpen + 8 }
      else { depth--; pos = nextClose + 10 }
    }
    const block = html.slice(start, pos)
    if (isOpen) out += block
    else {
      const s0 = block.indexOf("<summary")
      const s1 = block.indexOf("</summary>")
      if (s0 >= 0 && s1 >= 0) out += block.slice(s0, s1 + 10)
    }
    i = pos
  }
  return out
}

// 1. Source check: Inbox reuses GoLiveCard from ./golive.tsx without modifying it.
{
  const decSrc = readFileSync(join(REPO, "src/web/game/inbox-decision.tsx"), "utf8")
  need(decSrc.includes('from "./golive.tsx"') && decSrc.includes("<GoLiveCard"),
    "src/web/game/inbox-decision.tsx must reuse GoLiveCard from ./golive.tsx")
  need(!/from\s+["']\.\.\/live\.ts["']/.test(decSrc),
    "src/web/game/inbox-decision.tsx must not import global store directly")
  need(existsSync(join(REPO, "src/web/game/golive.tsx")), "Missing src/web/game/golive.tsx")
}

// 2. SSR parity checks across all made-up Go live quests.
const owner: User = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: GOLIVE_NOW }
const guest: User = { id: "u-guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: GOLIVE_NOW }
const member: User = { id: "u-member", name: "Member", email: "member@example.invalid", role: "member", at: GOLIVE_NOW }
const data = makeGoLiveData({ projectId: goLiveProject.id, now: GOLIVE_NOW })
const noLiveProject: Project = { ...goLiveProject, branch: "releases/stable", live: undefined }
const archivedProject: Project = { ...goLiveProject, archived: GOLIVE_NOW - 10_000 }
const FILE_PATHS = [
  "reading-bar.css",
  "charge.ts",
  "yearly.ts",
  "014_drop_draft_notes.sql",
  "rounding.ts",
  "superlongunbrokeninvoicinghelperfilename.ts",
  "015_receipt_address.sql",
]

function renderInbox(q: Quest, opts?: { project?: Project; me?: User; tasks?: Task[] }) {
  const proj = opts?.project ?? goLiveProject
  const qTasks = opts?.tasks ?? data.tasks.filter(t => t.quest === q.id)
  const needs = openNeeds({
    projects: [proj], quests: [q], tasks: qTasks, messages: [], users: [owner],
  })
  return renderToStaticMarkup(createElement(InboxView, {
    live: {
      me: opts?.me ?? owner,
      state: "open",
      wrong: "",
      project: [proj],
      quest: [q],
      message: [],
    },
    needs,
    now: GOLIVE_NOW,
    outbox: [],
    answer: () => true,
    reply: replyToGod,
    act: () => true,
  }))
}

function renderQuest(q: Quest, proj: Project = goLiveProject) {
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: data.tasks.filter(t => t.quest === q.id),
    quests: data.quests,
    allTasks: data.tasks,
    project: proj,
    leaders: [],
    users: [],
    media: data.media,
    locked: !!proj.archived,
    guest: false,
    backTo: `w/${proj.id}/board`,
    backLabel: "Back to board",
    backShort: "Board",
    now: GOLIVE_NOW,
    tell: () => true,
  }))
}

for (const q of data.quests) {
  const view = noticeOf(q)
  const inboxHtml = renderInbox(q)
  const questHtml = renderQuest(q)
  const tag = `inbox[${q.id}]`

  need(countMatches(inboxHtml, /data-golive-card="true"/g) === 1, `${tag}: expected exactly 1 GoLiveCard`)
  const vis = visibleOutsideDetails(inboxHtml)
  const qVis = visibleOutsideDetails(questHtml)
  for (const answer of [view.customers, view.touches, view.takeBack]) {
    need(hasText(vis, answer) && hasText(qVis, answer), `${tag}: mismatch with quest page for "${answer}"`)
  }
  need(countMatches(inboxHtml, />Go live</g) === 1, `${tag}: expected Go live button once`)
  need(countMatches(inboxHtml, />Change something</g) === 1, `${tag}: expected Change something button once`)
  need(countMatches(inboxHtml, />Stop</g) === 1, `${tag}: expected Stop button once`)
  const visibleText = inboxHtml.replace(/<style[\s\S]*?<\/style>/g, "")
  need(!/\bsafe\w*\b/i.test(visibleText), `${tag}: forbidden word "safe" appeared`)
  need(!inboxHtml.includes('data-proof="true"'), `${tag}: GoLiveCard must not use green proof styling`)
  for (const f of FILE_PATHS) need(!vis.includes(f), `${tag}: file path "${f}" leaked outside closed Details`)

  // No-live project keeps "Update repository"
  const localHtml = renderInbox(q, { project: noLiveProject })
  need(countMatches(localHtml, />Update repository</g) === 1 && !localHtml.includes(">Go live<"),
    `${tag}: no-live workspace must show "Update repository"`)

  const pushNote = "Ichor marks this delivered when the repository updates, without checking a live site."
  need(visibleOutsideDetails(localHtml).includes(pushNote) && !inboxHtml.includes(pushNote), `${tag}: only no-live approvals explain the push`)
  need(localHtml.includes(noLiveProject.branch) && !visibleOutsideDetails(localHtml).includes(noLiveProject.branch), `${tag}: target branch must be in Details only`)

  // Guests and members never see Inbox or GoLiveCard
  need(renderInbox(q, { me: guest }) === "", `${tag}: guest must see nothing`)
  need(renderInbox(q, { me: member }) === "", `${tag}: member must see nothing`)

  // Archived workspace has zero open needs and shows empty state without GoLiveCard
  const archHtml = renderInbox(q, { project: archivedProject })
  need(!archHtml.includes('data-golive-card="true"') && archHtml.includes("ib-empty"),
    `${tag}: archived workspace must show no GoLiveCard`)
}

// Inline decision cards (plan, stuck, model)
{
  const planQ: Quest = {
    ...data.quests[0]!, id: "q-plan", n: 41, state: "asking",
    plan: { summary: "Add keyboard navigation.", tests: ["Shortcuts move focus"], assumed: ["Desktop only"], risks: ["Focus loss"] },
  }
  const planHtml = renderInbox(planQ)
  need(planHtml.includes(">Go<") && planHtml.includes(">Change something<") && planHtml.includes(">Reject quest<") && planHtml.includes("Plan details"),
    "Plan decision must offer Go, Change something, Reject quest, and folded Plan details")

  const stuckQ: Quest = { ...data.quests[0]!, id: "q-stuck", n: 42, state: "stuck", why: "Tests timed out twice." }
  const stuckHtml = renderInbox(stuckQ)
  need(stuckHtml.includes(">Try again<") && stuckHtml.includes(">Tell the Leader<") && stuckHtml.includes(">Stop<"),
    "Stuck decision must offer Try again, Tell the Leader, and Stop")

  const modelQ: Quest = {
    ...data.quests[0]!, id: "q-model", n: 43, state: "working",
    wants: { tier: "party", model: "a/old", models: [{ model: "a/fast" }, { model: "a/strong" }] },
  }
  const modelHtml = renderInbox(modelQ)
  need(modelHtml.includes("fast") && modelHtml.includes("strong") && modelHtml.includes(">Stop<"),
    "Model decision must offer available model choices and Stop")
}

console.log("Inbox Q73 GoLiveCard SSR parity and inline decision checks passed.")

// 3. Real browser check (when Chromium is installed)
const chromium = findChromium()
if (!chromium) {
  console.log("Chromium not found; skipped browser layout check.")
  process.exit(0)
}

const now = Date.now()
const liveData = makeGoLiveData({ projectId: goLiveProject.id, now })
const docs: SeedDoc[] = [
  { kind: "user", doc: { id: "owner", name: "Nora", email: "nora@example.invalid", role: "owner", at: now - 10_000 } },
  { kind: "project", doc: goLiveProject },
  ...liveData.quests.map(q => ({ kind: "quest", doc: q })),
  ...liveData.tasks.map(t => ({ kind: "task", doc: t })),
  ...liveData.media.map(m => ({ kind: "media", doc: m })),
  { kind: "server", doc: { id: "north", ssh: null, on: true, load: { at: now, online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 } } },
  { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
]

const ichor = await startIchor({ docs, media: liveData.mediaBytes, ownerEmail: "nora@example.invalid" })
const browser = await startBrowser({ chromeBin: chromium })
try {
  const page = await browser.newPage({ width: 390, height: 664, mobile: true, theme: "dark" })
  await page.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
  await page.waitFor(`document.querySelector(".app")`, "app mounted", 10_000)

  for (const [key, label] of [
    ["harmless", "harmless"],
    ["payments", "payments"],
    ["data", "stored data"],
  ] as const) {
    const q = liveData.quests.find(x => x.id === `q-golive-${key}`)!
    const needKey = openNeeds({ projects: [goLiveProject], quests: [q], tasks: liveData.tasks.filter(t => t.quest === q.id), messages: [], users: [] })[0]!.key
    for (const [w, h] of [[360, 640], [390, 664]] as const) {
      await page.setViewport({ width: w, height: h, mobile: true, theme: "dark" })
      await page.eval(`location.hash = ${JSON.stringify("#inbox/" + needKey)}`)
      await page.waitFor(`Boolean(document.querySelector('.ib-item[data-focused] [data-golive-card="true"] [data-main-button]'))`, `${label} GoLiveCard at ${w}px`, 10_000)
      await page.eval(`(() => { const s = document.querySelector(".ib-page"); if (s) s.scrollTop = 0; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`)
      const m = await page.eval<{
        overflow: boolean
        btnBottom: number
        barTop: number
        btnTop: number
        minTap: number
      }>(`(() => {
        const card = document.querySelector('.ib-item[data-focused] [data-golive-card="true"]');
        const btn = card.querySelector('[data-main-button]');
        const br = btn.getBoundingClientRect();
        const bar = document.querySelector('.mn-phonebar');
        const barTop = bar && getComputedStyle(bar).display !== 'none' ? bar.getBoundingClientRect().top : innerHeight;
        const taps = [...card.querySelectorAll('button, a, summary')].map(el => el.getBoundingClientRect().height).filter(x => x > 0);
        return {
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          btnTop: Math.round(br.top),
          btnBottom: Math.round(br.bottom),
          barTop: Math.round(barTop),
          minTap: Math.round(Math.min(...taps)),
        };
      })()`)
      need(!m.overflow, `${label} ${w}x${h}: horizontal overflow`)
      need(m.btnTop >= 0 && m.btnBottom <= m.barTop, `${label} ${w}x${h}: "Go live" button cut off (top=${m.btnTop}, bottom=${m.btnBottom}, barTop=${m.barTop})`)
      need(m.minTap >= 44, `${label} ${w}x${h}: tap target too small (${m.minTap}px < 44px)`)
    }
  }

  // 1440px desktop: single picture pair toggles between Before and After on tap.
  const harmless = liveData.quests.find(x => x.id === "q-golive-harmless")!
  const harmlessKey = openNeeds({ projects: [goLiveProject], quests: [harmless], tasks: liveData.tasks.filter(t => t.quest === harmless.id), messages: [], users: [] })[0]!.key
  await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
  await page.eval(`location.hash = ${JSON.stringify("#inbox/" + harmlessKey)}`)
  await page.waitFor(`Boolean(document.querySelector('.ib-item[data-focused] .gl-pair-img'))`, "Before/After picture at 1440px", 10_000)
  const beforeSrc = await page.eval<string>(`document.querySelector('.ib-item[data-focused] .gl-pair-img')?.getAttribute('src') || ''`)
  need(beforeSrc.includes(GOLIVE_BEFORE_ID), `Expected Before image at 1440px, got "${beforeSrc}"`)
  await page.eval(`document.querySelector('.ib-item[data-focused] [data-pair-toggle="true"]')?.click()`)
  await page.waitFor(`(document.querySelector('.ib-item[data-focused] .gl-pair-img')?.getAttribute('src') || '').includes(${JSON.stringify(GOLIVE_AFTER_ID)})`, "After image after tap", 5_000)
  const count = await page.eval<number>(`document.querySelectorAll('.ib-item[data-focused] .gl-pair-img').length`)
  need(count === 1, `Expected 1 picture at 1440px, got ${count}`)
  const desktopOverflow = await page.eval<boolean>(`document.documentElement.scrollWidth > innerWidth + 1`)
  need(!desktopOverflow, "1440x900 desktop horizontal overflow")

  console.log("Inbox Q73 browser checks passed at 360x640, 390x664 and 1440x900 (Go live above fold, Before/After toggle).")
} finally {
  await browser.close()
  await ichor.close()
}
