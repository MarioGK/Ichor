/**
 * SSR checks for the Blood Atlas map, citadel, signs, labels, screen-reader list, and sheet:
 * - pure views render with renderToStaticMarkup and zero live store access
 * - for deploy/made-up.ts, every non-stopped quest is in the SVG (as own sign or inside a fold) and in the SR list
 * - every QuestState renders its sign, SR list entry, and sheet with say()'s now/next/you, status.act button, and quest page link
 * - sheet buttons sit in a dedicated .atlas-sheet-foot outside the scrolling .atlas-sheet-body (and archived shows only Open)
 * - exact SVG layer draw order: rings -> veins -> cracks -> leaders -> citadel -> signs -> labels
 * - SVG is aria-hidden="true"; hero signs use Leader sigil images (never letters); 44x44 tap areas on every sign
 * - no font-size below 12 px anywhere in SVG or CSS
 * - citadel renders in all 3 sizes (young 0..3, rising 4..9, grown 10+), whole and cracked, with external caption >= 12 px
 * - folded pieces render count and sheet rows of quest links; wishes render dashed '?' sign and all wish sheet states
 * - empty map renders young citadel and prompt to write below
 * - data-place used everywhere, data-quest never appears; atlas.css has prefers-reduced-motion and hidden pause rules
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say } from "../../src/status.ts"
import type { Message, Project } from "../../src/types.ts"
import { Citadel, citadelCaption, citadelStage } from "../../src/web/atlas/citadel.tsx"
import { layoutAtlas, type AtlasState, type PlaceLayout } from "../../src/web/atlas/layout.ts"
import { AtlasMapView } from "../../src/web/atlas/map.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { needsEntries, NeedsStripView } from "../../src/web/atlas/needs.tsx"
import { AtlasSheetView, type SheetData, type WishStatusKind } from "../../src/web/atlas/sheet.tsx"
import { PlaceSign } from "../../src/web/atlas/sign.tsx"
import type { OutboxItem } from "../../src/web/outbox.ts"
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

function assertNoTinyFonts(html: string, label: string) {
  for (const m of html.matchAll(/font-size="([0-9.]+)"/g)) {
    const n = Number(m[1])
    need(n >= 12, `${label}: found SVG font-size="${m[1]}" below 12 px`)
  }
  for (const m of html.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    const n = Number(m[1])
    need(n >= 12, `${label}: found inline font-size ${m[1]}px below 12 px`)
  }
}

const leaderAvatars: Record<string, number> = Object.fromEntries(leaders.map(l => [l.id, l.avatar]))
const noop = () => {}
const noopTell = () => true

// =========================================================================
// 1. Full made-up.ts map: SVG places/folds, SR list, draw order, tap targets, hero sigils, no tiny fonts
// =========================================================================

{
  const model = atlasModel({
    project,
    quests,
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  const layout = layoutAtlas({
    width: 390,
    height: 560,
    campaigns: model.campaigns,
    places: model.places,
    links: model.links,
  })

  const html = renderToStaticMarkup(createElement(AtlasMapView, {
    project,
    model,
    layout,
    leaderAvatars,
    selectedId: null,
    focusedId: null,
    onSelectPlace: noop,
    onSelectEntry: noop,
    onSelectCitadel: noop,
    onClearSelection: noop,
    onFocusPlace: noop,
  }))

  need(!html.includes("data-quest"), "AtlasMapView must never output data-quest.")
  need(html.includes('<svg class="atlas-svg" aria-hidden="true"'), "SVG must be aria-hidden=\"true\".")
  assertNoTinyFonts(html, "made-up map")

  // Exact SVG layer order: rings -> veins -> cracks -> leaders -> citadel -> signs -> labels
  const orderMarkers = [
    'class="atlas-rings"',
    'class="atlas-veins"',
    'class="atlas-cracks"',
    'class="atlas-leaders"',
    'class="atlas-citadel"',
    'class="atlas-places"',
    'class="atlas-labels"',
  ]
  let lastIdx = -1
  for (const marker of orderMarkers) {
    const idx = html.indexOf(marker)
    need(idx > lastIdx, `SVG draw order violated at ${marker} (idx ${idx}, prev ${lastIdx})`)
    lastIdx = idx
  }

  // Every non-stopped quest is either directly in SVG as data-place OR inside a folded SVG place, AND in the SR list
  const svgPlaceIds = new Set<string>()
  for (const p of layout.places) {
    need(html.includes(`data-place="${p.id}"`), `Missing SVG node data-place="${p.id}"`)
    for (const id of p.ids) svgPlaceIds.add(id)
  }
  for (const q of quests) {
    if (q.state === "stopped") {
      need(!svgPlaceIds.has(q.id), `Stopped quest ${q.id} must not be on the map`)
      continue
    }
    need(svgPlaceIds.has(q.id), `Quest ${q.id} missing from SVG places/folds`)
    need(html.includes(`data-sr-place="${q.id}"`), `Quest ${q.id} missing from SR list`)
    const detail = model.byId[q.id]!
    need(detail.kind === "quest", `Detail for ${q.id} must be quest`)
    need(hasText(html, detail.title), `SR list missing title for ${q.id}`)
    need(hasText(html, detail.sub), `SR list missing state word for ${q.id}`)
    need(hasText(html, detail.status.now), `SR list missing now sentence for ${q.id}`)
    if (detail.eta) {
      need(hasText(html, detail.eta.text), `SR list missing eta.text for ${q.id}`)
      if (detail.eta.longer) need(hasText(html, detail.eta.longer), `SR list missing eta.longer for ${q.id}`)
    }
  }

  // 44x44 tap target on every SVG sign
  const tapCount = [...html.matchAll(/class="atlas-tap" x="-22" y="-22" width="44" height="44"/g)].length
  need(tapCount === layout.places.length, `Expected ${layout.places.length} 44x44 sign tap rects, got ${tapCount}`)
}

// 1b. Active workspace with Leaders at work: hero signs use Leader sigil <image>, never letters
{
  const activeSubset = quests.filter(q =>
    ["q-asking", "q-working", "q-judging", "q-stuck-rounds", "q-push-ask", "q-deliv-1", "q-deliv-2", "q-working-behind"].includes(q.id),
  )
  const subModel = atlasModel({
    project,
    quests: activeSubset,
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  const subLayout = layoutAtlas({
    width: 960,
    height: 680,
    campaigns: subModel.campaigns,
    places: subModel.places,
    links: subModel.links,
  })
  const subHtml = renderToStaticMarkup(createElement(AtlasMapView, {
    project,
    model: subModel,
    layout: subLayout,
    leaderAvatars,
    selectedId: null,
    focusedId: null,
    onSelectPlace: noop,
    onSelectEntry: noop,
    onSelectCitadel: noop,
    onClearSelection: noop,
    onFocusPlace: noop,
  }))
  // Active subset: quest sigil images + Angel badge + Hero being badge + real mapGround
  const heroPlaces = subLayout.places.filter(p => p.hero)
  need(heroPlaces.length >= 2, `Expected >= 2 active places with heroes, got ${heroPlaces.length}`)
  need(subHtml.includes('class="atlas-quest-sigil"'), "Missing forged quest sigil artwork on places.")
  need(subHtml.includes('data-badge="angel"'), "Judging place must render distinct Angel corner badge.")
  need(subHtml.includes('class="atlas-hero-badge"'), "Missing hero sigil badge.")
  need(subHtml.includes("<image href="), "Hero badge must render Leader sigil <image>, not text.")
  need(!/class="atlas-hero-badge"[^>]*>(?:(?!<\/g>)[\s\S])*<text/.test(subHtml), "Hero badge must not contain a letter <text>.")
  need(subHtml.includes('data-flow="link"'), "Linked waiting quests must render a link vein.")
  need(!/\bJudging\b/.test(subHtml), "AtlasMap must say Angel, never Judging.")
  assertNoTinyFonts(subHtml, "active subset map")
}

// =========================================================================
// 2. Every AtlasState sign renders cleanly (including all 10 states + folded live/planned)
// =========================================================================

{
  const allStates: AtlasState[] = [
    "live",
    "building",
    "judging",
    "stuck",
    "needs-plan",
    "needs-live",
    "needs-model",
    "waiting",
    "planned",
    "unknown",
  ]
  for (const st of allStates) {
    const place: PlaceLayout = {
      id: `p-${st}`,
      kind: "quest",
      state: st,
      needs: st === "stuck" || st === "needs-plan" || st === "needs-live" || st === "needs-model",
      x: 100,
      y: 100,
      r: 15,
      tap: { x: 78, y: 78, w: 44, h: 44 },
      count: 1,
      ids: [`p-${st}`],
      title: `Place ${st}`,
      sub: st,
      ...(st === "building" ? { hero: "lead-sable" } : {}),
    }
    const html = renderToStaticMarkup(createElement("svg", null, createElement(PlaceSign, {
      place,
      heroAvatar: st === "building" ? 1 : undefined,
      selected: false,
      focused: false,
      onSelect: noop,
    })))
    need(html.includes(`data-place="p-${st}"`) && html.includes(`data-state="${st}"`), `Sign failed for state ${st}`)
    need(html.includes('width="44" height="44"'), `Sign ${st} missing 44x44 tap target`)
    if (st === "unknown") {
      need(html.includes(">?<") && html.includes("stroke-dasharray"), "Unknown wish sign must be dashed with '?'")
    }
    assertNoTinyFonts(html, `sign ${st}`)
  }

  // Folded live & planned pieces carry their count at >= 12 px
  for (const [st, count, expected] of [["live", 5, ">5<"], ["planned", 4, ">+4<"]] as const) {
    const fold: PlaceLayout = {
      id: `fold-${st}`,
      kind: "folded",
      state: st,
      needs: false,
      x: 120,
      y: 120,
      r: 13,
      tap: { x: 98, y: 98, w: 44, h: 44 },
      count,
      ids: ["q1", "q2"],
      title: `${count} ${st}`,
      sub: st,
    }
    const html = renderToStaticMarkup(createElement("svg", null, createElement(PlaceSign, {
      place: fold,
      selected: false,
      focused: false,
      onSelect: noop,
    })))
    need(html.includes(expected), `Folded ${st} missing count ${expected}: ${html}`)
    assertNoTinyFonts(html, `folded ${st}`)
  }
}

// =========================================================================
// 3. Sheet for EVERY quest in deploy/made-up.ts: now/next/you, status.act button, Open link, foot outside body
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
// 4. Citadel in its three sizes (young <=3, rising 4..9, grown 10+), whole and cracked, caption >= 12 px
// =========================================================================

{
  const layout = layoutAtlas({ width: 390, height: 560, campaigns: [], places: [], links: [] })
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

    const html = renderToStaticMarkup(createElement("svg", null, createElement(Citadel, {
      citadel: layout.citadel,
      delivered,
      stuck,
      selected: false,
      focused: false,
      onSelect: noop,
    })))
    need(html.includes(`data-stage="${expectedStage}"`), `Citadel missing data-stage="${expectedStage}"`)
    need(html.includes('data-citadel-stage="'), `Citadel missing data-citadel-stage`)
    need(html.includes('class="atlas-citadel-art"'), `Citadel missing forged sigil/world.ts artwork`)
    need(html.includes('data-place="citadel"'), "Citadel missing data-place=\"citadel\"")
    need(hasText(html, expectedCap), `Citadel missing external caption "${expectedCap}"`)
    if (stuck > 0) {
      need(html.includes('data-cracked="true"'), `Cracked citadel ${delivered}/${stuck} missing data-cracked`)
      need(html.includes('data-citadel-state="cracked"'), `Cracked citadel ${delivered}/${stuck} must pass cracked state to world.ts citadel()`)
      need(html.includes('data-damaged="true"'), `Cracked citadel caption missing data-damaged`)
    } else {
      need(!html.includes("data-cracked"), `Whole citadel ${delivered}/${stuck} must not have data-cracked`)
    }
    assertNoTinyFonts(html, `citadel ${delivered}/${stuck}`)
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
// 5. Empty map, Folded sheet, Needs sheet, and Wish (map sign + all sheet states)
// =========================================================================

{
  // Empty map: young citadel + sentence to write below
  const emptyModel = atlasModel({ project, quests: [], tasks: [], messages: [], sending: [], leaders, now: NOW })
  const emptyLayout = layoutAtlas({ width: 390, height: 520, campaigns: [], places: [], links: [] })
  const emptyHtml = renderToStaticMarkup(createElement(AtlasMapView, {
    project,
    model: emptyModel,
    layout: emptyLayout,
    leaderAvatars,
    selectedId: null,
    focusedId: null,
    onSelectPlace: noop,
    onSelectEntry: noop,
    onSelectCitadel: noop,
    onClearSelection: noop,
    onFocusPlace: noop,
  }))
  need(emptyHtml.includes('data-stage="young"'), "Empty map must show young citadel")
  need(emptyHtml.includes("0 delivered"), "Empty map must show 0 delivered caption")
  need(emptyHtml.includes("Write below what you want"), "Empty map missing write-below hint")
  assertNoTinyFonts(emptyHtml, "empty map")

  // Wish on map (open message + outbox sending)
  const openMsg: Message = {
    id: "m-wish-1",
    project: project.id,
    from: "you",
    text: "Add keyboard shortcuts for reading mode",
    at: NOW - 5_000,
    note: "open",
  }
  const sendingItem: OutboxItem = {
    id: "000000000001abcdef123456",
    person: "owner",
    chat: project.id,
    target: { project: project.id },
    text: "Export bookmarks as Markdown",
    at: NOW - 1_000,
  }
  const wishModel = atlasModel({
    project,
    quests: [],
    tasks: [],
    messages: [openMsg],
    sending: [sendingItem],
    leaders,
    now: NOW,
  })
  const wishLayout = layoutAtlas({
    width: 390,
    height: 520,
    campaigns: wishModel.campaigns,
    places: wishModel.places,
    links: wishModel.links,
  })
  const wishMapHtml = renderToStaticMarkup(createElement(AtlasMapView, {
    project,
    model: wishModel,
    layout: wishLayout,
    leaderAvatars,
    selectedId: null,
    focusedId: null,
    onSelectPlace: noop,
    onSelectEntry: noop,
    onSelectCitadel: noop,
    onClearSelection: noop,
    onFocusPlace: noop,
  }))
  need(wishMapHtml.includes('data-place="wish-m-wish-1"'), "Open wish missing from SVG")
  need(wishMapHtml.includes(`data-place="wish-${sendingItem.id}"`), "Outbox wish missing from SVG")
  need(wishMapHtml.includes('data-state="unknown"') && wishMapHtml.includes(">?<"), "Wish sign must render unknown dashed '?'")
  assertNoTinyFonts(wishMapHtml, "wish map")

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

  // Folded piece sheet renders 44px rows linking to each quest page
  const deliveredQs = quests.filter(q => q.state === "delivered").slice(0, 3)
  const foldHtml = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: {
      kind: "folded",
      foldId: "fold-live",
      title: "3 Delivered",
      state: "live",
      quests: deliveredQs.map(q => ({ quest: q, sub: "Delivered" })),
      wishes: [],
    },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  for (const q of deliveredQs) {
    need(foldHtml.includes(`href="#w/${project.id}/quest/${q.id}"`), `Folded sheet missing quest link for ${q.id}`)
    need(hasText(foldHtml, q.title), `Folded sheet missing title for ${q.id}`)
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
// 6. CSS hygiene: reduced-motion rule, hidden-page pause, no tiny fonts, no data-quest in src/web/atlas/
// =========================================================================

{
  const repo = resolve(import.meta.dir, "../..")
  const atlasDir = join(repo, "src/web/atlas")
  const css = readFileSync(join(atlasDir, "atlas.css"), "utf8")

  need(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/.test(css), "atlas.css must include @media (prefers-reduced-motion: reduce)")
  need(css.includes("animation: none !important"), "atlas.css reduced-motion must disable animations")
  need(css.includes(".atlas[data-hidden]"), "atlas.css must stop/pause animations while page is hidden")
  need(!/\bfilter\s*:/.test(css), "atlas.css must not use blur or filter")
  need(!/stroke-dashoffset/.test(css), "atlas.css must animate only transform and opacity, not stroke-dashoffset")
  for (const m of css.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    const n = Number(m[1])
    need(n >= 12, `atlas.css has font-size ${m[1]}px below 12 px`)
  }

  const files = readdirSync(atlasDir).filter(f => /\.(ts|tsx|css)$/.test(f))
  for (const f of files) {
    const src = readFileSync(join(atlasDir, f), "utf8")
    need(!src.includes("data-quest"), `src/web/atlas/${f} must never use data-quest`)
    need(!src.includes("<animate"), `src/web/atlas/${f} must not use SMIL animations`)
  }
}

console.log("All atlas-map checks passed.")
