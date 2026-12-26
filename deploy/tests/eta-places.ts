/**
 * Verifies that the board card, the quest page, and (when present) the map all show the exact
 * same estimate from src/status.ts eta() across building, second round, waiting for another quest,
 * and too-early cases, while staying silent for guests and closed/paused/stuck quests.
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { eta, usual, type QuestEta, type Usual } from "../../src/status.ts"
import type { Quest } from "../../src/types.ts"
import { counts } from "../../src/web/counts.ts"
import { QuestCardView as GameBoardCardView } from "../../src/web/game/board.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { QuestCardView as PlainCardView } from "../../src/web/quest.tsx"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

const MAP_FAIL = "The map must show eta() from src/status.ts: add eta.short to the label and eta.text to the sheet."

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

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualFull = usual(quests, tasks, project.id, { live: !!project.live })
const usualEmpty: Usual = {}
const noopTell = () => true

function renderBoardCard(q: Quest, usualMap: Usual, owner: boolean): string {
  const qTasks = tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(GameBoardCardView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    allQuests: quests,
    usualMap,
    titleOf,
    owner,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
}

function renderPlainCard(q: Quest, usualMap: Usual, owner: boolean): string {
  const qTasks = tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(PlainCardView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    usualMap,
    titleOf,
    owner,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
}

function renderQuestPage(q: Quest, usualMap: Usual, guest: boolean): string {
  const qTasks = tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    quests,
    allTasks: tasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    leaders,
    users: [],
    media: [],
    usualMap,
    titleOf,
    guest,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    tell: noopTell,
  }))
}

function assertEtaInHtml(html: string, expected: QuestEta, label: string) {
  need(html.includes('class="eta-line"'), `${label}: missing EtaLine`)
  need(!/class="eta-line"[^>]*aria-live/.test(html), `${label}: EtaLine must not set aria-live`)
  need(hasText(html, expected.text), `${label}: missing exact eta().text "${expected.text}"`)
  if (expected.stepText) {
    need(hasText(html, expected.stepText), `${label}: missing exact eta().stepText "${expected.stepText}"`)
  }
  if (expected.longer) {
    need(hasText(html, expected.longer), `${label}: missing exact eta().longer "${expected.longer}"`)
    need(html.includes('class="eta-line-mark"'), `${label}: longer reason must include non-colour mark`)
  }
  need(!expected.text.includes("%"), `${label}: eta().text must not contain percentages`)
  if (expected.stepText) need(!expected.stepText.includes("%"), `${label}: eta().stepText must not contain percentages`)
}

// 1. Required cases: building, second round, waiting for another quest, too early.
const cases: { name: string; q: Quest; usualMap: Usual; expectKnown: boolean; expectLonger?: boolean }[] = [
  { name: "building", q: byKey.working_tasks!, usualMap: usualFull, expectKnown: true },
  { name: "second-round", q: byKey.judging_round2!, usualMap: usualFull, expectKnown: true, expectLonger: true },
  { name: "waiting-for-quest", q: byKey.working_behind!, usualMap: usualFull, expectKnown: true, expectLonger: true },
  { name: "too-early", q: byKey.working_tasks!, usualMap: usualEmpty, expectKnown: false },
]

for (const c of cases) {
  const qTasks = tasks.filter(t => t.quest === c.q.id)
  const expected = eta(c.q, qTasks, c.usualMap, { now: NOW, live: !!project.live })
  need(expected !== undefined, `${c.name}: expected eta() result`)
  need(expected.known === c.expectKnown, `${c.name}: expected known=${c.expectKnown}, got ${expected.known} (${expected.text})`)
  if (!c.expectKnown) {
    need(expected.text === "Too early to say", `${c.name}: expected "Too early to say", got "${expected.text}"`)
  }
  if (c.expectLonger) {
    need(Boolean(expected.longer), `${c.name}: expected a longer reason from eta()`)
  }

  const boardHtml = renderBoardCard(c.q, c.usualMap, true)
  const plainHtml = renderPlainCard(c.q, c.usualMap, true)
  const pageHtml = renderQuestPage(c.q, c.usualMap, false)

  assertEtaInHtml(boardHtml, expected, `board[${c.name}]`)
  assertEtaInHtml(plainHtml, expected, `card[${c.name}]`)
  assertEtaInHtml(pageHtml, expected, `questpage[${c.name}]`)

  // Guests must see NO estimate anywhere.
  const guestBoard = renderBoardCard(c.q, c.usualMap, false)
  const guestPlain = renderPlainCard(c.q, c.usualMap, false)
  const guestPage = renderQuestPage(c.q, c.usualMap, true)
  for (const [where, html] of [["board", guestBoard], ["card", guestPlain], ["questpage", guestPage]] as const) {
    need(!html.includes('class="eta-line"'), `${where}[${c.name},guest]: guest must not see EtaLine`)
    need(!hasText(html, expected.text), `${where}[${c.name},guest]: guest leaked eta().text "${expected.text}"`)
    if (expected.short) need(!hasText(html, expected.short), `${where}[${c.name},guest]: guest leaked eta().short "${expected.short}"`)
  }
}

// 2. Closed, paused, and stuck quests show NO estimate on board card or quest page.
for (const key of ["delivered", "stopped", "stuck_rounds", "paused_working"] as const) {
  const q = byKey[key]!
  const qTasks = tasks.filter(t => t.quest === q.id)
  need(eta(q, qTasks, usualFull, { now: NOW, live: !!project.live }) === undefined, `${key}: eta() must return undefined`)
  need(!renderBoardCard(q, usualFull, true).includes('class="eta-line"'), `board[${key}]: must not render EtaLine`)
  need(!renderPlainCard(q, usualFull, true).includes('class="eta-line"'), `card[${key}]: must not render EtaLine`)
  need(!renderQuestPage(q, usualFull, false).includes('class="eta-line"'), `questpage[${key}]: must not render EtaLine`)
}

// 3. Map (src/web/atlas/model.ts) loaded by computed path when present.
const atlasDir = join(import.meta.dir, "..", "..", "src", "web", ["at", "las"].join(""))
const modelPath = join(atlasDir, ["mo", "del.ts"].join(""))
const sheetPath = join(atlasDir, ["sh", "eet.tsx"].join(""))
const mapPath = join(atlasDir, ["world", "-map.tsx"].join(""))
const citiesPath = join(atlasDir, ["cit", "ies.ts"].join(""))

if (existsSync(modelPath)) {
  const modelMod = await import(pathToFileURL(modelPath).href)
  const sheetMod = await import(pathToFileURL(sheetPath).href)
  const mapMod = await import(pathToFileURL(mapPath).href)
  const citiesMod = await import(pathToFileURL(citiesPath).href)

  const mFull = modelMod.atlasModel({
    project,
    quests,
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })

  // The map shows cities, not quests: each card carries the soonest eta() of the quests running there.
  const scope = counts({ projects: [project], quests, tasks, leaders, now: NOW }).forProject(project.id)
  const world = citiesMod.worldModel({ project, quests, leaders, scope, model: mFull, now: NOW })
  const mapHtml = renderToStaticMarkup(createElement(mapMod.WorldView, {
    project,
    world,
    layout: citiesMod.worldLayout(world, { width: 1172, height: 760 }),
    selectedId: null,
    onSelectCity: () => {},
    onSelectCitadel: () => {},
  }))
  const runningIds = new Set(scope.runningQuests.map(q => q.id))
  let placesWithEta = 0
  for (const place of [world.citadel, ...world.cities] as { name?: string; quests: string[]; eta?: string }[]) {
    const where = place.name ?? "citadel"
    const soonest = quests
      .filter(q => runningIds.has(q.id) && place.quests.includes(q.id))
      .map(q => eta(q, tasks.filter(t => t.quest === q.id), usualFull, { now: NOW, live: !!project.live }))
      .filter((e): e is QuestEta => !!e?.short)
      .sort((a, b) => (a.atMostOnly ? a.high : a.middle) - (b.atMostOnly ? b.high : b.middle))[0]
    if (!soonest) {
      need(place.eta === undefined, `${where}: the map invented a time (${place.eta})`)
      continue
    }
    placesWithEta++
    const sign = soonest.atMostOnly ? "<" : "~"
    const numbers = (text: string) => (text.match(/\d+/g) ?? []).join(":")
    need(place.eta !== undefined && place.eta.startsWith(sign) && numbers(place.eta) === numbers(soonest.short!), `${where}: the map shows "${place.eta}", eta() says "${soonest.short}"`)
    need(hasText(mapHtml, place.eta), `${where}: "${place.eta}" missing on the map`)
  }
  need(placesWithEta > 0, "No place on the map shows an estimate")

  for (const c of cases.filter(x => x.expectKnown)) {
    const qTasks = tasks.filter(t => t.quest === c.q.id)
    const expected = eta(c.q, qTasks, usualFull, { now: NOW, live: !!project.live })!
    const place = mFull.places.find((p: { id: string }) => p.id === c.q.id)
    const detail = mFull.byId[c.q.id]
    const listEntry = mFull.list.find((e: { id: string }) => e.id === c.q.id)

    need(place && expected.short && place.sub.includes(expected.short), `${MAP_FAIL} (case=${c.name}, sub=${place?.sub})`)
    need(detail?.kind === "quest" && detail.eta?.text === expected.text, `${MAP_FAIL} (case=${c.name}, detail.eta=${detail?.eta?.text})`)
    if (expected.longer) {
      need(detail.eta?.longer === expected.longer, `${MAP_FAIL} (case=${c.name}, missing longer)`)
    }
    need(listEntry && listEntry.summary.includes(expected.text), `${MAP_FAIL} (case=${c.name}, list missing eta.text)`)
    if (expected.longer) {
      need(listEntry.summary.includes(expected.longer), `${MAP_FAIL} (case=${c.name}, list missing eta.longer)`)
    }

    const sheetHtml = renderToStaticMarkup(createElement(sheetMod.AtlasSheetView, {
      data: {
        kind: "quest",
        quest: c.q,
        status: detail.status,
        glance: detail.glance,
        eta: detail.eta,
        archived: false,
      },
      open: true,
      canClose: true,
      onClose: () => {},
      onTell: noopTell,
      onAct: () => {},
      onSelectQuest: () => {},
    }))
    need(hasText(sheetHtml, expected.text), `${MAP_FAIL} (case=${c.name}, sheet missing eta.text)`)
    if (expected.stepText) need(hasText(sheetHtml, expected.stepText), `${MAP_FAIL} (case=${c.name}, sheet missing eta.stepText)`)
    if (expected.longer) need(hasText(sheetHtml, expected.longer), `${MAP_FAIL} (case=${c.name}, sheet missing eta.longer)`)
  }

  // Too early on map (< 5 delivered quests): label has no invented time, sheet & list show "Too early to say".
  const mTooEarly = modelMod.atlasModel({
    project,
    quests: [byKey.working_tasks!, byKey.delivered!],
    tasks,
    messages: [],
    sending: [],
    leaders,
    now: NOW,
  })
  const tePlace = mTooEarly.places.find((p: { id: string }) => p.id === byKey.working_tasks!.id)
  const teDetail = mTooEarly.byId[byKey.working_tasks!.id]
  const teEntry = mTooEarly.list.find((e: { id: string }) => e.id === byKey.working_tasks!.id)
  need(tePlace && !tePlace.sub.includes("about ") && !tePlace.sub.includes("min"), `${MAP_FAIL} (too-early label invented time: ${tePlace?.sub})`)
  need(teDetail?.eta?.text === "Too early to say", `${MAP_FAIL} (too-early detail missing Too early to say)`)
  need(teEntry?.summary.includes("Too early to say"), `${MAP_FAIL} (too-early list missing Too early to say)`)

  const teSheetHtml = renderToStaticMarkup(createElement(sheetMod.AtlasSheetView, {
    data: {
      kind: "quest",
      quest: byKey.working_tasks!,
      status: teDetail.status,
      glance: teDetail.glance,
      eta: teDetail.eta,
      archived: false,
    },
    open: true,
    canClose: true,
    onClose: () => {},
    onTell: noopTell,
    onAct: () => {},
    onSelectQuest: () => {},
  }))
  need(hasText(teSheetHtml, "Too early to say"), `${MAP_FAIL} (too-early sheet missing Too early to say)`)

  console.log("eta-places checks passed (board card, quest page, and map all match eta() from src/status.ts).")
} else {
  console.log("Map skipped: src/web/atlas/model.ts not present.")
  console.log("eta-places checks passed (board card and quest page match eta() from src/status.ts).")
}
