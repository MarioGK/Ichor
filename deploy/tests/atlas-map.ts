/**
 * SSR checks for the Blood Atlas sheets (quest, wish, citadel, needs), citadelStage/citadelCaption,
 * and CSS/source hygiene across atlas.css and world-map.css:
 * - every QuestState renders its sheet with say()'s now/next/you, eta()'s estimate, status.act button, and quest page link
 * - sheet buttons sit in a dedicated .atlas-sheet-foot outside the scrolling .atlas-sheet-body (and archived shows only Open)
 * - citadelStage and citadelCaption cover young (0..3), rising (4..9), grown (10+), whole and cracked
 * - citadel sheet shows stuck quests and the 1440px developer overview (Now, Next to go live, Live today, Servers, Stats)
 * - wish sheet renders all states and chat link; needs sheet lists every needing quest
 * - data-place for map targets, data-quest only on party buttons and motion captions; atlas.css and world-map.css obey reduced-motion,
 *   hidden-pause, no-filter, no-stroke-dashoffset, and >= 12 px font rules
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say } from "../../src/status.ts"
import type { Message } from "../../src/types.ts"
import { citadelCaption, citadelStage } from "../../src/web/atlas/citadel.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { needsEntries, NeedsStripView } from "../../src/web/atlas/needs.tsx"
import { AtlasSheetView, type SheetData, type WishStatusKind } from "../../src/web/atlas/sheet.tsx"
import { textWidth } from "../../src/web/atlas/text-width.ts"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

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

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))

const noop = () => {}
const noopTell = () => true

// Whole-string advances read from DejaVu Sans Bold's Unicode cmap and hmtx
// independently of the layout tables, in font units at 2048 units per em.
{
  const references: [string, number][] = [
    ["Authentication", 17150],
    ["Payments", 11397],
    ["São Paulo", 11427],
    ["Sa\u0303o Paulo", 11427],
    ["Łódź", 5380],
    ["WWWmmm", 13179],
    ["A/B: 5%", 8903],
    ["150", 4275],
    ["1 stuck", 8370],
    ["12 delivered", 14411],
    ["10 running", 12573],
    ["1 needs you", 13972],
    ["3 waiting", 10719],
    ["Next live ~45 min", 20530],
  ]
  for (const digit of "0123456789") references.push([digit, 1425])
  for (const font of [12, 13.5, 16]) {
    for (const [label, units] of references) {
      const expected = units * font / 2048
      const actual = textWidth(label, font)
      need(actual === expected, `${label} at ${font}px measured ${actual}px, expected ${expected}px`)
    }
    const unknown = textWidth("\u{20000}", font)
    need(unknown >= font && unknown < 2 * font, "Reserve a wide glyph once per supplementary code point")
  }

  const source = readFileSync(resolve(import.meta.dir, "../../src/web/atlas/text-width.ts"), "utf8")
  const host = /\b(import|require|Bun|process|globalThis|window|document|navigator|fetch|OffscreenCanvas|FontFace|measureText|React)\b/
  need(!host.test(source), "Map text measurement must stay independent of imports and host APIs")
}

// =========================================================================
// 1. Sheet for EVERY quest in deploy/made-up.ts: now/next/you, status.act button, Open link, foot outside body
// =========================================================================

{
  const sheetModel = atlasModel({
    project,
    quests,
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  for (const q of quests) {
    const qTasks = tasks.filter(t => t.quest === q.id)
    const status = say(q, qTasks, {
      ask: project.push === "ask",
      live: !!project.live,
      archived: false,
      title: titleOf,
      now: NOW,
    })
    const detail = sheetModel.byId[q.id]
    const questEta = detail?.kind === "quest" ? detail.eta : undefined
    const data: SheetData = {
      kind: "quest",
      quest: q,
      status,
      eta: questEta,
      archived: false,
    }
    const html = renderToStaticMarkup(createElement(AtlasSheetView, {
      data,
      open: true,
      canClose: true,
      onClose: noop,
      onTell: noopTell,
      onAct: noop,
      onSelectQuest: noop,
    }))
    const tag = `sheet[${q.id}/${q.state}]`

    need(!html.includes("data-quest"), `${tag}: must never use data-quest`)
    need(html.includes(`data-place="${q.id}"`), `${tag}: missing data-place`)
    need(hasText(html, q.title), `${tag}: missing title`)
    need(html.includes(`#${q.n}`), `${tag}: missing quest number`)
    need(hasText(html, status.now), `${tag}: missing say().now`)
    need(hasText(html, status.next), `${tag}: missing say().next`)
    need(hasText(html, status.you), `${tag}: missing say().you`)
    if (questEta) {
      need(hasText(html, questEta.text), `${tag}: missing eta().text (${questEta.text})`)
      if (questEta.stepText) need(hasText(html, questEta.stepText), `${tag}: missing eta().stepText`)
      if (questEta.longer) need(hasText(html, questEta.longer), `${tag}: missing eta().longer`)
    } else {
      need(!html.includes('class="eta-line"'), `${tag}: closed/stuck/paused quest must not show EtaLine`)
    }
    need(html.includes(`href="#w/${project.id}/quest/${q.id}"`), `${tag}: missing quest page link`)
    need(html.includes(">Open<"), `${tag}: missing Open link`)

    // Foot must sit strictly outside the scrolling body
    const bodyStart = html.indexOf('class="atlas-sheet-body"')
    const footStart = html.indexOf('class="atlas-sheet-foot"')
    need(bodyStart > 0 && footStart > bodyStart, `${tag}: sheet-foot must follow sheet-body`)
    const bodyHtml = html.slice(bodyStart, footStart)
    const footHtml = html.slice(footStart)
    need(!bodyHtml.includes("data-main-button"), `${tag}: main button must live in sheet-foot, not scrolling body`)
    need(footHtml.includes(`href="#w/${project.id}/quest/${q.id}"`), `${tag}: Open link must live in sheet-foot`)

    if (status.act) {
      need(footHtml.includes("data-main-button"), `${tag}: missing MainButton in sheet-foot for ${status.act.what}`)
      need(hasText(footHtml, status.act.label), `${tag}: missing action label "${status.act.label}" in sheet-foot`)
    }
  }

  // Archived workspace quest sheet shows ONLY 'Open' in foot (no MainButton, no Orders)
  const askingQ = quests.find(q => q.state === "asking")!
  const archivedStatus = say(askingQ, [], { ask: true, live: true, archived: true, title: titleOf, now: NOW })
  const archivedHtml = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: { kind: "quest", quest: askingQ, status: archivedStatus, archived: true },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  const archFoot = archivedHtml.slice(archivedHtml.indexOf('class="atlas-sheet-foot"'))
  need(archFoot.includes(`href="#w/${project.id}/quest/${askingQ.id}"`), "Archived sheet foot missing Open link")
  need(!archFoot.includes("<button"), `Archived sheet foot must contain only Open link, got: ${archFoot}`)
}

// =========================================================================
// 2. citadelStage, citadelCaption, and Citadel sheet with developer overview
// =========================================================================

{
  const cases: [number, number, "young" | "rising" | "grown", string][] = [
    [0, 0, "young", "0 delivered"],
    [3, 0, "young", "3 delivered"],
    [2, 1, "young", "1 stuck"],
    [6, 0, "rising", "6 delivered"],
    [6, 2, "rising", "2 stuck"],
    [12, 0, "grown", "12 delivered"],
    [12, 1, "grown", "1 stuck"],
  ]
  for (const [delivered, stuck, expectedStage, expectedCap] of cases) {
    need(citadelStage(delivered) === expectedStage, `Wrong stage for ${delivered}`)
    const cap = citadelCaption(delivered, stuck)
    need(cap.text === expectedCap && cap.damaged === (stuck > 0), `Wrong caption for ${delivered}/${stuck}: ${JSON.stringify(cap)}`)
  }

  // Citadel sheet with stuck quests + 1440px developer overview shows Now, Next to go live, Live today, Servers, Stats
  const stuckQ = quests.find(q => q.state === "stuck")!
  const stuckStatus = say(stuckQ, [], { ask: true, live: true, title: titleOf, now: NOW })
  const citSheetHtml = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: {
      kind: "citadel",
      project,
      delivered: 12,
      stuck: [{ quest: stuckQ, status: stuckStatus }],
      archived: false,
      overview: {
        now: [{ key: "d1", who: "Sable", kind: "leader", does: "Joins it with what went live", since: NOW - 120_000, server: "north" }],
        nowQuestByKey: { d1: "q-working" },
        nextLive: [{ id: "q-judging", n: 28, title: "Long essay TOC", state: "judging", stateText: "Angel, round 2", eta: "~9 min", etaMin: 9 }],
        liveToday: [{ id: "q-deliv-1", n: 12, title: "Print-ready notes", at: NOW - 3600_000, href: "w/p1/quest/q-deliv-1" }],
        servers: [{ name: "north", up: true, active: 2, busy: 2 }],
        stats: [{ key: "delivered", name: "Delivered", value: "12", tip: "12 quests delivered" }],
        clockNow: NOW,
      },
    },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  need(citSheetHtml.includes("12 quests delivered"), "Citadel sheet missing delivered count")
  need(citSheetHtml.includes("Next to go live") && citSheetHtml.includes("~9 min"), "Citadel overview missing Next to go live ETA")
  need(citSheetHtml.includes("Live today") && citSheetHtml.includes("Print-ready notes"), "Citadel overview missing Live today")
  need(citSheetHtml.includes("Servers") && citSheetHtml.includes("2 agents"), "Citadel overview missing Servers")
  need(!citSheetHtml.includes("data-quest"), "Citadel overview must never output data-quest")
  need(hasText(citSheetHtml, stuckQ.title), "Citadel sheet missing stuck quest title")
  if (stuckStatus.act) {
    need(hasText(citSheetHtml, stuckStatus.act.label), "Citadel sheet missing stuck quest action button")
  }
}

// =========================================================================
// 3. Wish sheet (all states) and Needs sheet
// =========================================================================

{
  const openMsg: Message = {
    id: "m-wish-1",
    project: project.id,
    from: "you",
    text: "Add keyboard shortcuts for reading mode",
    at: NOW - 5_000,
    note: "open",
  }

  // Wish sheet in all states: sending, with-god, answered, dropped
  const wishStates: [WishStatusKind, string][] = [
    ["sending", "Still being sent"],
    ["with-god", "The God has this"],
    ["answered", "answered this in chat"],
    ["dropped", "set this aside"],
  ]
  for (const [statusKind, expectedPhrase] of wishStates) {
    const html = renderToStaticMarkup(createElement(AtlasSheetView, {
      data: {
        kind: "wish",
        messageId: "m-wish-1",
        projectId: project.id,
        text: openMsg.text,
        statusKind,
      },
      open: true,
      canClose: true,
      onClose: noop,
      onTell: noopTell,
      onAct: noop,
      onSelectQuest: noop,
    }))
    need(hasText(html, openMsg.text), `Wish sheet ${statusKind} missing wish words`)
    need(html.includes(expectedPhrase), `Wish sheet ${statusKind} missing "${expectedPhrase}"`)
    need(html.includes(`href="#w/${project.id}/chat/m-wish-1"`), `Wish sheet ${statusKind} missing chat link`)
  }

  // Full needs sheet (behind '+N more') renders every needing quest with its button
  const entries = needsEntries(project, quests, tasks, NOW)
  const needsHtml = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: { kind: "needs", entries },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  for (const e of entries) {
    need(needsHtml.includes(`data-place="${e.id}"`), `Needs sheet missing ${e.id}`)
    need(hasText(needsHtml, e.title), `Needs sheet missing title ${e.title}`)
  }

  // Strip at the top of the map says Go live (not Put it live) for a push? quest with a live address
  const pushAsk = byKey.push_ask!
  const pushEntries = needsEntries(project, [pushAsk], tasks, NOW)
  need(pushEntries.length === 1 && pushEntries[0]!.act?.label === "Go live",
    `Needs strip entry for push? with live address must have label "Go live", got ${JSON.stringify(pushEntries[0]?.act)}`)
  const stripHtml = renderToStaticMarkup(createElement(NeedsStripView, {
    entries: pushEntries,
    onOpen: noop,
    onAct: noop,
  }))
  need(stripHtml.includes(">Go live<"), `NeedsStripView for push? missing "Go live": ${stripHtml}`)
  need(!stripHtml.includes("Put it live"), `NeedsStripView for push? must not say "Put it live": ${stripHtml}`)
}

// =========================================================================
// 4. CSS and source hygiene: reduced motion, hidden-page pause, no tiny fonts, quest markers
// =========================================================================

{
  const repo = resolve(import.meta.dir, "../..")
  const atlasDir = join(repo, "src/web/atlas")

  for (const cssName of ["atlas.css", "world-map.css"]) {
    const css = readFileSync(join(atlasDir, cssName), "utf8")

    need(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/.test(css), `${cssName} must include @media (prefers-reduced-motion: reduce)`)
    need(/animation\s*:\s*none\s*!important/.test(css), `${cssName} reduced-motion must disable animations`)
    need(css.includes(".atlas[data-hidden]"), `${cssName} must stop/pause animations while page is hidden`)
    need(!/\bfilter\s*:/.test(css), `${cssName} must not use blur or filter`)
    need(!/stroke-dashoffset/.test(css), `${cssName} must animate only transform and opacity, not stroke-dashoffset`)
    for (const m of css.matchAll(/font-size:\s*([0-9.]+)px/g)) {
      const n = Number(m[1])
      need(n >= 12, `${cssName} has font-size ${m[1]}px below 12 px`)
    }
  }

  const files = readdirSync(atlasDir).filter(f => /\.(ts|tsx|css)$/.test(f))
  for (const f of files) {
    const src = readFileSync(join(atlasDir, f), "utf8")
    const caption = f === "party-journey.tsx" ? "party" : f === "quest-progress.tsx" ? "progress" : null
    let rest = caption ? src.replace(new RegExp(`data-motion-caption="${caption}"\\s+data-quest=\\{id\\}`), "") : src
    if (caption === "party") rest = rest.replace(/data-quest=\{id\}\s+data-party=\{id\}/, "")
    need(!rest.includes("data-quest"), `src/web/atlas/${f} must only use data-quest on party buttons and motion captions (otherwise use data-place).`)
    need(!src.includes("<animate"), `src/web/atlas/${f} must not use SMIL animations`)
  }
}

console.log("All atlas-map checks passed.")
