/**
 * Verification for the pre-"Go live" gold card (src/web/game/golive.tsx & golive.css):
 * - Renders the same GoLiveCard component on quest page, God's conversation, and board.
 * - Verifies all three plain answers from src/notice.ts across harmless, payments, stored data,
 *   unsure, still-reading, and long-words quests.
 * - Verifies Go live, Stop (asksFirst) and Change something appear exactly once per surface
 *   (and no-live workspaces keep "Update repository" on all three surfaces).
 * - Verifies no "safe" anywhere, no file names above closed Details, no green for "nothing found",
 *   no empty frame without a pair, pair pictures not duplicated among other pictures, Angel evidence
 *   stays readable once on the quest page, and guests/archived workspaces see no card.
 * - Verifies glance.ts buildYou returns noticeOf(q).line for push?.
 * - Verifies the folded push? row wraps its line, opening a row brings Go live on the screen, and in
 *   Details only a touched area and "cannot be taken back" are red.
 * - When Chromium is installed, verifies real browser touch layout at 360x640 and 390x664
 *   (all 3 answers + whole Go live button visible above bottom bar without scrolling, targets >= 44px,
 *   zero sideways overflow), tapping switches Before/After with zero height jump, missing picture
 *   shows a one-line message, Stop asks first, and nothing goes live without tapping Go live.
 */
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { noticeOf } from "../../src/notice.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
import { QuestCardView } from "../../src/web/game/board.tsx"
import { QuestLineView } from "../../src/web/game/chat.tsx"
import { questGlance } from "../../src/web/game/glance.ts"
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

/** Strips hidden bodies of closed `<details>` tags while keeping `<summary>...</summary>`. */
function visibleOutsideDetails(html: string): string {
  let out = ""
  let i = 0
  while (i < html.length) {
    const start = html.indexOf("<details", i)
    if (start < 0) {
      out += html.slice(i)
      break
    }
    out += html.slice(i, start)
    const openEnd = html.indexOf(">", start)
    if (openEnd < 0) break
    const openTag = html.slice(start, openEnd + 1)
    const isOpen = /\bopen(?:=|\s|>)/.test(openTag)
    let depth = 1
    let pos = openEnd + 1
    while (depth > 0 && pos < html.length) {
      const nextOpen = html.indexOf("<details", pos)
      const nextClose = html.indexOf("</details>", pos)
      if (nextClose < 0) { pos = html.length; break }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++
        pos = nextOpen + 8
      } else {
        depth--
        pos = nextClose + 10
      }
    }
    const block = html.slice(start, pos)
    if (isOpen) {
      out += block
    } else {
      const s0 = block.indexOf("<summary")
      const s1 = block.indexOf("</summary>")
      if (s0 >= 0 && s1 >= 0) out += block.slice(s0, s1 + 10)
    }
    i = pos
  }
  return out
}

// ==========================================================================
// 1. Architecture & source checks: one component, kit.tsx only, no global state
// ==========================================================================

{
  const golivePath = join(REPO, "src/web/game/golive.tsx")
  const goliveCssPath = join(REPO, "src/web/game/golive.css")
  need(existsSync(golivePath), "Missing src/web/game/golive.tsx")
  need(existsSync(goliveCssPath), "Missing src/web/game/golive.css")

  const glSrc = readFileSync(golivePath, "utf8")
  const glCode = glSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
  need(/export\s+const\s+GoLiveCard\b/.test(glCode), "src/web/game/golive.tsx must export GoLiveCard")
  need(!/from\s+["']\.\.\/live\.ts["']/.test(glCode), "golive.tsx must not import global store from live.ts")
  need(!/\buseLive\b|\border\s*\(/.test(glCode), "golive.tsx must use no global state")
  need(/from\s+["']\.\/kit\.tsx["']/.test(glCode), "golive.tsx must build from kit.tsx")
  need(/from\s+["']\.\.\/\.\.\/notice\.ts["']/.test(glCode), "golive.tsx must take words from src/notice.ts")

  for (const rel of ["src/web/game/quest.tsx", "src/web/game/chat.tsx", "src/web/game/board.tsx"]) {
    const src = readFileSync(join(REPO, rel), "utf8")
    need(src.includes("./golive.tsx") && src.includes("GoLiveCard"), `${rel} must import and use GoLiveCard from ./golive.tsx`)
  }

  const uiDoc = readFileSync(join(REPO, "docs/ui.md"), "utf8")
  need(uiDoc.includes("GoLiveCard") && /inbox/i.test(uiDoc), "docs/ui.md must document GoLiveCard and its props for the inbox")
}

// ==========================================================================
// 2. SSR checks across Quest page, Conversation, Board, and Glance
// ==========================================================================

const data = makeGoLiveData({ projectId: goLiveProject.id, now: GOLIVE_NOW })
const noLiveProject: Project = { ...goLiveProject, branch: "releases/stable", live: undefined }
const archivedProject: Project = { ...goLiveProject, archived: GOLIVE_NOW - 10_000 }
const noopTell = () => true

function renderQuestPage(q: Quest, opts?: { project?: Project; tasks?: Task[]; guest?: boolean; locked?: boolean }) {
  const proj = opts?.project ?? goLiveProject
  const qTasks = opts?.tasks ?? data.tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    quests: data.quests,
    allTasks: data.tasks,
    project: proj,
    leaders: [],
    users: [],
    media: data.media,
    locked: opts?.locked ?? !!proj.archived,
    guest: opts?.guest ?? false,
    backTo: `w/${proj.id}/board`,
    backLabel: "Back to board",
    backShort: "Board",
    now: GOLIVE_NOW,
    tell: noopTell,
  }))
}

function renderChatCard(q: Quest, opts?: { project?: Project; tasks?: Task[]; owner?: boolean; locked?: boolean }) {
  const proj = opts?.project ?? goLiveProject
  const qTasks = opts?.tasks ?? data.tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestLineView, {
    q,
    tasks: qTasks,
    project: proj,
    owner: opts?.owner ?? true,
    locked: opts?.locked ?? !!proj.archived,
    tell: noopTell,
    now: GOLIVE_NOW,
  }))
}

function renderBoardCard(q: Quest, opts?: { project?: Project; tasks?: Task[]; owner?: boolean; locked?: boolean }) {
  const proj = opts?.project ?? goLiveProject
  const qTasks = opts?.tasks ?? data.tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestCardView, {
    q,
    tasks: qTasks,
    project: proj,
    allQuests: data.quests,
    owner: opts?.owner ?? true,
    locked: opts?.locked ?? !!proj.archived,
    full: true,
    expandable: true,
    defaultExpanded: true,
    tell: noopTell,
    now: GOLIVE_NOW,
  }))
}

const FILE_PATHS = [
  "reading-bar.css",
  "charge.ts",
  "yearly.ts",
  "014_drop_draft_notes.sql",
  "rounding.ts",
  "superlongunbrokeninvoicinghelperfilename.ts",
  "015_receipt_address.sql",
]

for (const q of data.quests) {
  const view = noticeOf(q)

  // glance.ts buildYou returns noticeOf(q).line for push?
  const g = questGlance(q, { tasks: data.tasks.filter(t => t.quest === q.id), project: goLiveProject, now: GOLIVE_NOW })
  need(g.you?.text === view.line, `glance.you.text mismatch for ${q.id}: got "${g.you?.text}", expected "${view.line}"`)

  const surfaces = [
    { name: "quest", html: renderQuestPage(q) },
    { name: "chat", html: renderChatCard(q) },
    { name: "board", html: renderBoardCard(q) },
  ]

  for (const s of surfaces) {
    const tag = `${s.name}[${q.id}]`

    // Same GoLiveCard component rendered once per surface
    need(countMatches(s.html, /data-golive-card="true"/g) === 1, `${tag}: expected exactly 1 GoLiveCard`)

    // All three plain answers from src/notice.ts appear in order inside the GoLiveCard
    const vis = visibleOutsideDetails(s.html)
    const cardStart = vis.indexOf('data-golive-card="true"')
    need(cardStart >= 0, `${tag}: missing visible GoLiveCard`)
    const cardVis = vis.slice(cardStart)
    need(hasText(cardVis, view.customers), `${tag}: missing customers answer "${view.customers}"`)
    need(hasText(cardVis, view.touches), `${tag}: missing touches answer "${view.touches}"`)
    need(hasText(cardVis, view.takeBack), `${tag}: missing takeBack answer "${view.takeBack}"`)
    const iCust = cardVis.indexOf(escapeHtml(view.customers))
    const iTouch = cardVis.indexOf(escapeHtml(view.touches))
    const iBack = cardVis.indexOf(escapeHtml(view.takeBack))
    need(iCust >= 0 && iTouch >= 0 && iBack >= 0, `${tag}: failed to locate three answers`)
    if (view.ready) {
      need(iCust < iTouch && iTouch < iBack, `${tag}: answers out of order (${iCust}, ${iTouch}, ${iBack})`)
    }

    // Go live, Change something, Stop each appear exactly once
    need(countMatches(s.html, />Go live</g) === 1, `${tag}: expected Go live button once, got ${countMatches(s.html, />Go live</g)}`)
    need(countMatches(s.html, />Stop</g) === 1, `${tag}: expected Stop button once, got ${countMatches(s.html, />Stop</g)}`)
    need(countMatches(s.html, />Change something</g) === 1, `${tag}: expected Change something button once, got ${countMatches(s.html, />Change something</g)}`)

    // Buttons come after the 3 answers and (when present) before the picture pair
    const iBtn = cardVis.indexOf(">Go live<")
    need(iBtn > iBack, `${tag}: Go live button must appear after the three answers`)
    if (view.pair) {
      const iPair = cardVis.indexOf('class="gl-pair"')
      need(iPair > iBtn, `${tag}: Before/After picture must appear below Go live button`)
      need(cardVis.includes(">Before<") && cardVis.includes(">After<"), `${tag}: missing Before/After tabs`)
    } else {
      need(!s.html.includes('class="gl-pair"'), `${tag}: must render no empty picture frame without a pair`)
    }

    // Never says "safe" anywhere
    need(!/\bsafe\w*\b/i.test(s.html), `${tag}: forbidden word "safe" appeared in rendered HTML`)

    // Never green for "nothing found"
    need(!s.html.includes('data-proof="true"'), `${tag}: GoLiveCard / push? card must not use green proof styling`)

    // No file names visible above closed Details
    for (const f of FILE_PATHS) {
      need(!vis.includes(f), `${tag}: file name "${f}" leaked above closed Details`)
    }
    if (q.notice) {
      need(s.html.includes('class="gl-details"'), `${tag}: missing folded Details section`)
      need(!/<details class="gl-details"[^>]*\bopen\b/.test(s.html), `${tag}: Details must start closed`)
      const noticeFiles = Object.values(q.notice.areas).flatMap(a => a.files ?? [])
      for (const f of noticeFiles) {
        need(s.html.includes(f), `${tag}: changed file "${f}" missing inside folded Details`)
      }
    }

    // Still being read: Go live button stays enabled (not disabled)
    if (!view.ready) {
      need(!/<button[^>]*data-main-button=""[^>]*\bdisabled\b/.test(s.html), `${tag}: Go live button must still work while reading`)
    }
  }

  // Quest page keeps "What the Angel saw" readable once, and never duplicates pair pictures in otherShots
  const qpHtml = renderQuestPage(q)
  if (q.evidence?.length) {
    const ev = escapeHtml(q.evidence[0]!)
    need(countMatches(qpHtml, new RegExp(ev.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) === 1,
      `quest[${q.id}]: Angel evidence must stay readable exactly once on quest page`)
  }
  if (view.pair) {
    need(!qpHtml.includes("jf-shots-wrap"), `quest[${q.id}]: pair pictures must not be duplicated in ProofShots`)
    need(countMatches(qpHtml, new RegExp(`<img[^>]+${GOLIVE_BEFORE_ID}`, "g")) === 1, `quest[${q.id}]: before picture must appear once as an <img>`)
    need(countMatches(qpHtml, new RegExp(`<img[^>]+${GOLIVE_AFTER_ID}`, "g")) === 0, `quest[${q.id}]: only one picture from the pair may be rendered at a time`)
  }

  // The no-live action explains what a successful push means. The branch stays folded.
  for (const [label, html] of [
    ["quest", renderQuestPage(q, { project: noLiveProject })],
    ["chat", renderChatCard(q, { project: noLiveProject })],
    ["board", renderBoardCard(q, { project: noLiveProject })],
  ] as const) {
    need(countMatches(html, />Update repository</g) === 1, `${label} no-live[${q.id}]: must keep "Update repository"`)
    need(visibleOutsideDetails(html).includes("Ichor marks this delivered when the repository updates, without checking a live site."), `${label} no-live[${q.id}]: missing push explanation`)
    need(html.includes(noLiveProject.branch) && !visibleOutsideDetails(html).includes(noLiveProject.branch), `${label} no-live[${q.id}]: target branch must be in Details only`)
    need(!/>Go live</.test(html), `${label} no-live[${q.id}]: must not offer Go live without a live address`)
  }

  // Guest and archived workspaces see NO card and NO buttons
  for (const [label, html] of [
    ["quest guest", renderQuestPage(q, { guest: true })],
    ["quest archived", renderQuestPage(q, { project: archivedProject, locked: true })],
    ["chat guest", renderChatCard(q, { owner: false })],
    ["chat archived", renderChatCard(q, { project: archivedProject, locked: true })],
    ["board guest", renderBoardCard(q, { owner: false })],
    ["board archived", renderBoardCard(q, { project: archivedProject, locked: true })],
  ] as const) {
    need(!html.includes('data-golive-card="true"'), `${label}[${q.id}]: must show no GoLiveCard`)
    need(!/>Go live</.test(html) && !/>Update repository</.test(html), `${label}[${q.id}]: must show no Go live button`)
  }
}

// Details and the folded row: what is red, and the line that wraps
{
  const html = renderBoardCard(data.byKey.data)
  const items = [...html.matchAll(/class="(gl-details-item[^"]*)"/g)].map(m => m[1]!)
  need(items.length === 5, `Details must have 5 rows, got ${items.length}`)
  need(items.filter(c => c.includes("gl-details-back")).length === 1 && items[4]!.includes("gl-details-back"),
    `only the take-back row (the last) may have gl-details-back: ${JSON.stringify(items)}`)

  const rules = (rel: string) =>
    [...readFileSync(join(REPO, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map(m => ({ selectors: m[1]!.split(",").map(s => s.trim()), body: m[2]! }))
  const redForNo = rules("src/web/game/golive.css")
    .filter(r => r.body.includes("--blood-bright"))
    .flatMap(r => r.selectors)
    .filter(s => s.includes(".gl-details") && s.includes('[data-state="no"]') && !s.includes(".gl-details-back"))
  need(redForNo.length === 0, `golive.css must not make an area row with "no" red: ${redForNo.join(", ")}`)
  need(
    rules("src/web/game/board.css").some(r =>
      r.selectors.includes('.gb-row[data-state="push?"][data-needs] .gb-row-why') && /white-space:\s*normal/.test(r.body)),
    "board.css must let the line of a folded push? row wrap",
  )
}

console.log(`SSR checks passed (${data.quests.length} quests x 3 surfaces, guest/archived hidden, no "safe", no leaked files, pair deduped).`)

// ==========================================================================
// 3. Real browser checks at 360x640 and 390x664 with touch (skipped if no Chromium)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Skipped browser checks in deploy/tests/golive-card.ts: Chromium is not installed in this environment.")
  process.exit(0)
}

const now = Date.now()
const liveData = makeGoLiveData({ projectId: goLiveProject.id, now })
const docs: SeedDoc[] = [
  { kind: "user", doc: { id: "owner", name: "Nora", email: "nora@example.invalid", role: "owner", at: now - 10_000 } },
  { kind: "project", doc: goLiveProject },
  ...liveData.quests.map(q => ({ kind: "quest", doc: q })),
  { kind: "quest", doc: liveData.byKey.missingShot },
  ...liveData.tasks.map(t => ({ kind: "task", doc: t })),
  ...liveData.media.map(m => ({ kind: "media", doc: m })),
  { kind: "media", doc: { id: "golive_missing_before_png", name: "missing-before.png", type: "image/png", size: 12, by: "owner", project: goLiveProject.id, at: now } },
  { kind: "media", doc: { id: "golive_missing_after_png", name: "missing-after.png", type: "image/png", size: 12, by: "owner", project: goLiveProject.id, at: now } },
  ...liveData.messages.map(m => ({ kind: "message", doc: m })),
  { kind: "server", doc: { id: "north", ssh: null, on: true, load: { at: now, online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 } } },
  { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
]

const ichor = await startIchor({ docs, media: liveData.mediaBytes, ownerEmail: "nora@example.invalid" })
const browser = await startBrowser({ chromeBin })

try {
  const page = await browser.newPage({ width: 360, height: 640, mobile: true, theme: "dark" })
  await page.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
  await page.waitFor(`document.querySelector(".app")`, "app mounted")

  type FitReport = {
    overflowX: boolean
    scrollWidth: number
    clientWidth: number
    barTop: number
    rowsVisible: boolean
    btnTop: number
    btnBottom: number
    btnHeight: number
    minTargetH: number
  }

  const measureFit = async (cardSelector: string): Promise<FitReport> =>
    page.eval<FitReport>(`(() => {
      const card = document.querySelector(${JSON.stringify(cardSelector)});
      const tabbar = document.querySelector(".tabbar");
      const composer = document.querySelector(".say");
      const barTopCandidates = [window.innerHeight];
      if (tabbar) { const r = tabbar.getBoundingClientRect(); if (r.height > 0 && r.top > 100) barTopCandidates.push(r.top); }
      if (composer) { const r = composer.getBoundingClientRect(); if (r.height > 0 && r.top > 100) barTopCandidates.push(r.top); }
      const barTop = Math.min(...barTopCandidates);
      const rows = [...card.querySelectorAll(".gl-row")];
      const rowsVisible = rows.length === 3 && rows.every(el => {
        const r = el.getBoundingClientRect();
        return r.top >= -1 && r.bottom <= barTop + 1;
      });
      const btn = card.querySelector('[data-main-button=""]');
      const br = btn.getBoundingClientRect();
      const targets = [...card.querySelectorAll('button, summary, [role="tab"]')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const minTargetH = Math.min(...targets.map(el => el.getBoundingClientRect().height));
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        barTop: Math.round(barTop),
        rowsVisible,
        btnTop: Math.round(br.top),
        btnBottom: Math.round(br.bottom),
        btnHeight: Math.round(br.height),
        minTargetH: Math.round(minTargetH),
      };
    })()`)

  // 3a. Quest page visibility at 360x640 and 390x664 across harmless, payments, data, longWords
  for (const vp of [{ width: 360, height: 640 }, { width: 390, height: 664 }] as const) {
    await page.setViewport({ width: vp.width, height: vp.height, mobile: true, theme: "dark" })
    for (const q of [liveData.byKey.harmless, liveData.byKey.payments, liveData.byKey.data, liveData.byKey.longWords]) {
      await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/quest/${q.id}`)}`)
      await page.waitFor(
        `document.querySelector(".gq-page")?.getAttribute("data-quest") === ${JSON.stringify(q.id)} && Boolean(document.querySelector('[data-golive-card="true"] [data-main-button=""]'))`,
        `quest ${q.id} at ${vp.width}x${vp.height}`,
      )
      await page.eval(`(() => { const s = document.querySelector(".gq-scroll"); if (s) s.scrollTop = 0; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`)
      const fit = await measureFit('[data-golive-card="true"]')
      const context = await page.eval<boolean>(`[".gq-summary", ".gq-priority"].every(selector => {
        const rows = document.querySelectorAll(".gq-page " + selector);
        return rows.length === 1 && rows[0].getClientRects().length > 0 && !rows[0].closest("details:not([open])");
      })`)
      need(context, `${q.id} @ ${vp.width}: summary and priority must each remain visible once outside closed folds`)
      need(!fit.overflowX, `${q.id} @ ${vp.width}x${vp.height}: horizontal overflow (${fit.scrollWidth} > ${fit.clientWidth})`)
      need(fit.rowsVisible, `${q.id} @ ${vp.width}x${vp.height}: all 3 answers must be visible above ${fit.barTop}px without scrolling (${JSON.stringify(fit)})`)
      need(fit.btnTop >= 0 && fit.btnBottom <= fit.barTop + 1, `${q.id} @ ${vp.width}x${vp.height}: Go live button (${fit.btnTop}..${fit.btnBottom}) must be fully visible above ${fit.barTop}px`)
      need(fit.minTargetH >= 44, `${q.id} @ ${vp.width}x${vp.height}: interactive control < 44px (${fit.minTargetH}px)`)
    }

    // 3b. Conversation card visibility at 360x640 and 390x664
    await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/chat`)}`)
    await page.waitFor(
      `Boolean(document.querySelector('.gchat-qcard[data-quest="${liveData.byKey.harmless.id}"][data-golive-card="true"] [data-main-button=""]'))`,
      `chat card at ${vp.width}x${vp.height}`,
    )
    await page.eval(`(() => {
      const card = document.querySelector('.gchat-qcard[data-quest="${liveData.byKey.harmless.id}"]');
      card.scrollIntoView({ block: "start" });
      return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`)
    const chatFit = await measureFit(`.gchat-qcard[data-quest="${liveData.byKey.harmless.id}"]`)
    need(!chatFit.overflowX, `chat card @ ${vp.width}x${vp.height}: horizontal overflow`)
    need(chatFit.rowsVisible, `chat card @ ${vp.width}x${vp.height}: all 3 answers must fit above composer/bar (${JSON.stringify(chatFit)})`)
    need(chatFit.btnTop >= 0 && chatFit.btnBottom <= chatFit.barTop + 1, `chat card @ ${vp.width}x${vp.height}: Go live button (${chatFit.btnTop}..${chatFit.btnBottom}) must fit above ${chatFit.barTop}px`)
  }

  await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
  await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/quest/${liveData.byKey.harmless.id}`)}`)
  await page.waitFor(`document.querySelector(".gq-page .gq-hud .gq-summary") && document.querySelector(".gq-page [data-golive-card]")`, "desktop decision")
  const desktop = await measureFit('[data-golive-card="true"]')
  need(desktop.rowsVisible && desktop.btnTop >= 0 && desktop.btnBottom <= desktop.barTop && !desktop.overflowX,
    `desktop release decision must fit alongside the summary (${JSON.stringify(desktop)})`)
  // 3c. Tap picture switches Before -> After without height jump; tap Before tab switches back
  await page.setViewport({ width: 390, height: 664, mobile: true, theme: "dark" })
  await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/quest/${liveData.byKey.harmless.id}`)}`)
  await page.waitFor(`document.querySelector(".gl-pair-img")?.complete && document.querySelector(".gl-pair-img")?.naturalWidth > 0`, "before image loaded")

  const beforeState = await page.eval<{ src: string; stageH: number; pairH: number; side: string; tapX: number; tapY: number; text: string }>(`(() => {
    const pair = document.querySelector(".gl-pair");
    const stage = pair.querySelector(".gl-pair-stage");
    stage.scrollIntoView({ block: "center" });
    const r = stage.getBoundingClientRect();
    return {
      src: pair.querySelector(".gl-pair-img").getAttribute("src"),
      stageH: Math.round(r.height),
      pairH: Math.round(pair.getBoundingClientRect().height),
      side: pair.getAttribute("data-side"),
      tapX: Math.round(r.left + r.width / 2),
      tapY: Math.round(r.top + r.height / 2),
      text: pair.querySelector(".gl-pair-state").textContent,
    };
  })()`)
  need(beforeState.side === "before" && beforeState.src.includes(GOLIVE_BEFORE_ID), `Initial picture should be Before: ${JSON.stringify(beforeState)}`)

  await page.touchTap(beforeState.tapX, beforeState.tapY)
  await page.waitFor(`document.querySelector(".gl-pair")?.getAttribute("data-side") === "after" && document.querySelector(".gl-pair-img")?.complete && document.querySelector(".gl-pair-img")?.naturalWidth > 0`, "after image loaded after tap")

  const afterState = await page.eval<{ src: string; stageH: number; pairH: number; side: string; text: string; beforeTabX: number; beforeTabY: number; afterSelected: string | null }>(`(() => {
    const pair = document.querySelector(".gl-pair");
    const stage = pair.querySelector(".gl-pair-stage");
    const tabs = [...pair.querySelectorAll('[role="tab"]')];
    const br = tabs[0].getBoundingClientRect();
    return {
      src: pair.querySelector(".gl-pair-img").getAttribute("src"),
      stageH: Math.round(stage.getBoundingClientRect().height),
      pairH: Math.round(pair.getBoundingClientRect().height),
      side: pair.getAttribute("data-side"),
      text: pair.querySelector(".gl-pair-state").textContent,
      beforeTabX: Math.round(br.left + br.width / 2),
      beforeTabY: Math.round(br.top + br.height / 2),
      afterSelected: tabs[1].getAttribute("aria-selected"),
    };
  })()`)
  need(afterState.side === "after" && afterState.src.includes(GOLIVE_AFTER_ID), `Tap must switch to After: ${JSON.stringify(afterState)}`)
  need(afterState.afterSelected === "true" && afterState.text.includes("After"), `Screen-reader/tab state must say After: ${JSON.stringify(afterState)}`)
  need(Math.abs(afterState.stageH - beforeState.stageH) <= 1 && Math.abs(afterState.pairH - beforeState.pairH) <= 1,
    `Picture height jumped on switch: stage ${beforeState.stageH}->${afterState.stageH}, pair ${beforeState.pairH}->${afterState.pairH}`)

  await page.touchTap(afterState.beforeTabX, afterState.beforeTabY)
  await page.waitFor(`document.querySelector(".gl-pair")?.getAttribute("data-side") === "before"`, "Before tab switches back")

  // 3d. Stop asks first (first tap arms, does not stop the quest)
  const stopPos = await page.eval<{ x: number; y: number }>(`(() => {
    const btn = document.querySelector('[data-golive-card="true"] [data-move="stop"]');
    btn.scrollIntoView({ block: "center" });
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`)
  await page.touchTap(stopPos.x, stopPos.y)
  await page.waitFor(`document.querySelector('[data-golive-card="true"] [data-move="stop"]')?.getAttribute("data-armed") === "true"`, "Stop asks first")
  const stillPush = await page.eval<string | null>(`document.querySelector(".gq-page")?.getAttribute("data-state")`)
  need(stillPush === "push?", `First tap on Stop must not stop quest: state=${stillPush}`)

  // 3e. Missing picture shows one-line fallback message
  await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/quest/${liveData.byKey.missingShot.id}`)}`)
  await page.waitFor(`Boolean(document.querySelector(".gl-pair-missing"))`, "missing picture fallback shown")
  const missText = await page.eval<string>(`document.querySelector(".gl-pair-missing").textContent.trim()`)
  need(missText.length > 0 && !missText.includes("\n"), `Missing picture fallback must be one line: "${missText}"`)

  // 3f. The board: the folded line is whole, and a tap that opens a row brings Go live on the screen
  const twoFrames = `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`
  const rowSel = (id: string) => `.gb-row[data-quest="${id}"]`

  /** Scrolls the folded line of a row to `block`, then taps it. */
  const tapRow = async (id: string, block: "start" | "end", open: boolean) => {
    const at = await page.eval<{ x: number; y: number }>(`(async () => {
      const main = document.querySelector(${JSON.stringify(`${rowSel(id)} .gb-row-main`)});
      main.scrollIntoView({ block: ${JSON.stringify(block)}, behavior: "instant" });
      await ${twoFrames};
      const r = main.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`)
    await page.touchTap(at.x, at.y)
    await page.waitFor(
      `document.querySelector(${JSON.stringify(rowSel(id))})?.hasAttribute("data-expanded") === ${open}`,
      `row ${id} ${open ? "opens" : "closes"}`,
    )
  }

  /** Waits until the button of the opened row has not moved for 15 frames. */
  const settle = (id: string) =>
    page.eval(`new Promise(done => {
      let last, still = 0, frames = 0;
      const look = () => {
        const top = document.querySelector(${JSON.stringify(`${rowSel(id)} [data-golive-card="true"] [data-main-button]`)})?.getBoundingClientRect().top;
        still = top !== undefined && top === last ? still + 1 : 0;
        last = top;
        if (still >= 15 || ++frames > 300) done(true);
        else requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    })`)

  for (const vp of [{ width: 360, height: 640 }, { width: 390, height: 664 }] as const) {
    const size = `${vp.width}x${vp.height}`
    await page.setViewport({ width: vp.width, height: vp.height, mobile: true, theme: "dark" })
    await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/board`)}`)
    await page.waitFor(`document.querySelector(${JSON.stringify(`${rowSel(liveData.byKey.data.id)} .gb-row-why`)})`, `board at ${size}`)

    const lines = await page.eval<{ id: string; text: string; scroll: number; client: number }[]>(
      `[...document.querySelectorAll('.gb-row[data-state="push?"]')].map(row => {
        const why = row.querySelector(".gb-row-why");
        return { id: row.getAttribute("data-quest"), text: why.textContent, scroll: why.scrollWidth, client: why.clientWidth };
      })`,
    )
    need(lines.length >= 2, `board @ ${size}: expected push? rows, got ${lines.length}`)
    for (const l of lines) need(l.scroll <= l.client + 1, `board @ ${size}: line of ${l.id} is cut (${l.scroll} > ${l.client}): "${l.text}"`)
    const dataLine = lines.find(l => l.id === liveData.byKey.data.id)
    need(dataLine?.text.endsWith("Cannot be taken back."), `board @ ${size}: data line must end with the take-back answer: "${dataLine?.text}"`)

    for (const [id, block] of [[lines[0]!.id, "start"], [lines[lines.length - 1]!.id, "end"]] as const) {
      await tapRow(id, block, true)
      await settle(id)
      const seen = await page.eval<{ button: boolean; hit: boolean; rows: boolean; sideways: boolean; where: string }>(`(() => {
        const row = document.querySelector(${JSON.stringify(rowSel(id))});
        const panel = row.closest(".gb-panel");
        const bar = document.querySelector(".tabbar")?.getBoundingClientRect();
        const bottom = bar && bar.height > 0 ? Math.min(innerHeight, bar.top) : innerHeight;
        const top = panel ? Math.max(0, panel.getBoundingClientRect().top) : 0;
        const on = el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= top - 1 && r.bottom <= bottom + 1; };
        const btn = row.querySelector('[data-golive-card="true"] [data-main-button]');
        const r = btn.getBoundingClientRect();
        const answers = [...row.querySelectorAll(".gl-row")];
        return {
          button: on(btn),
          hit: btn.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
          rows: answers.length === 3 && answers.every(on),
          sideways: [document.documentElement, panel].some(el => el && el.scrollWidth > el.clientWidth + 1),
          where: "button " + Math.round(r.top) + ".." + Math.round(r.bottom) + ", screen " + Math.round(top) + ".." + Math.round(bottom),
        };
      })()`)
      need(seen.button && seen.hit, `board @ ${size}: Go live of ${id} must be on the screen and not covered after opening (${seen.where})`)
      need(seen.rows, `board @ ${size}: the three answers of ${id} must be on the screen after opening (${seen.where})`)
      need(!seen.sideways, `board @ ${size}: sideways scroll after opening ${id}`)
      await tapRow(id, "start", false)
    }
  }

  // 3g. Details: red only for a touched area and for work that cannot be taken back
  await tapRow(liveData.byKey.data.id, "start", true)
  const colours = await page.eval<{ state: string; back: boolean; color: string }[]>(`(async () => {
    const card = document.querySelector(${JSON.stringify(`${rowSel(liveData.byKey.data.id)} [data-golive-card="true"]`)});
    card.querySelector("details.gl-details").open = true;
    await ${twoFrames};
    return [...card.querySelectorAll(".gl-details-item")].map(item => ({
      state: item.getAttribute("data-state"),
      back: item.classList.contains("gl-details-back"),
      color: getComputedStyle(item.querySelector(".gl-details-state")).color,
    }));
  })()`)
  const areaYes = colours.find(c => !c.back && c.state === "yes")
  const areaNo = colours.find(c => !c.back && c.state === "no")
  const backNo = colours.find(c => c.back && c.state === "no")
  need(areaYes && areaNo && backNo, `data quest must have a touched area, an untouched one and take-back "no": ${JSON.stringify(colours)}`)
  need(areaNo.color !== areaYes.color, `"Nothing found" must not be coloured like "Touched": ${JSON.stringify(colours)}`)
  need(backNo.color === areaYes.color, `take-back "no" must be the same red as "Touched": ${JSON.stringify(colours)}`)

  await page.close()
  console.log("Browser checks passed (360x640 & 390x664 touch visibility, 44px targets, tap switch with 0px height jump, Stop asks first, missing picture fallback).")
} finally {
  await browser.close()
  await ichor.close()
}
