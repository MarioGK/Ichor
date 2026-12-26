/**
 * Server-rendered checks for the city headers and the grouped list retained at the citadel:
 * - For 8 cities and 150 quests (madeUpWorld), every non-stopped quest appears in
 *   exactly one list (cities + citadel, with delivered ones counted in closed <details> and
 *   rendered only when opened).
 * - Group order is Needs you, Running, Waiting (empty groups omitted), then closed N delivered.
 * - Every quest row links to #w/lantern/quest/ID with data-place=ID, gold only in Needs you.
 * - City header tag equals formatCountLine of the city's counts.
 * - Without eta no time is written; with eta "Next live" shows the eta.
 * - An empty city says "Nothing happens here now." once.
 * - The word "judge" is nowhere in the rendered text; data-quest never appears.
 * - index.tsx no longer imports layout.ts or map.tsx.
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Quest } from "../../src/types.ts"
import { worldModel, type City } from "../../src/web/atlas/cities.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import {
  AtlasSheetView,
  buildCitadelHere,
  buildSheetQuestItems,
  CityQuestList,
  type CitadelOverview,
  type SheetQuestGroup,
} from "../../src/web/atlas/sheet.tsx"
import { counts, formatCountLine } from "../../src/web/counts.ts"
import { NOW } from "../made-up.ts"
import { madeUpWorld } from "../made-up-worlds.ts"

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

type RenderedRow = {
  place: string
  group: string | undefined
  href: string
}

function readFoldRows(html: string): RenderedRow[] {
  const out: RenderedRow[] = []
  const re = /<a\b([^>]*)class="atlas-fold-row"([^>]*)>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const attrs = `${m[1] ?? ""} ${m[2] ?? ""}`
    const place = attrs.match(/\bdata-place="([^"]+)"/)?.[1] ?? ""
    const group = attrs.match(/\bdata-group="([^"]+)"/)?.[1]
    const href = attrs.match(/\bhref="([^"]+)"/)?.[1] ?? ""
    out.push({ place, group, href })
  }
  return out
}

function extractTagText(html: string): string {
  const head = html.match(/<header class="atlas-sheet-head">([\s\S]*?)<\/header>/i)?.[1] ?? ""
  const tag = head.match(/<span class="gk-tag-text">([\s\S]*?)<\/span>/i)?.[1] ?? ""
  return stripTags(tag)
}

function extractDetailsOpenTag(html: string): string {
  return html.match(/<details\b[^>]*class="atlas-city-done"[^>]*>/i)?.[0] ?? ""
}

function extractDetailsSummary(html: string): string {
  const sum = html.match(/<summary\b[^>]*class="atlas-city-done-sum"[^>]*>([\s\S]*?)<\/summary>/i)?.[1] ?? ""
  return stripTags(sum)
}

const GROUP_RANK: Record<string, number> = { you: 0, run: 1, wait: 2 }

const noop = () => {}
const noopTell = () => true
const overview: CitadelOverview = {
  now: [], nowQuestByKey: {}, nextLive: [], liveToday: [], servers: [], stats: [],
}

// ==========================================================================
// 1. 8 cities & 150 quests: exact single-list coverage, ordering, links, tags, closed/open details
// ==========================================================================

const fx = madeUpWorld({ cities: 8, quests: 150 })
const { project, leaders, quests, tasks } = fx
const now = (fx as { now?: number }).now ?? NOW
need(project.id === "lantern", `Expected madeUpWorld project.id="lantern", got "${project.id}"`)

const allCounts = counts({ projects: [project], quests, tasks, leaders, guest: false, now })
const scope = allCounts.forProject(project.id)
const model = atlasModel({
  project,
  quests,
  tasks,
  messages: [],
  sending: [],
  leaders,
  now,
})
const world = worldModel({
  project,
  quests,
  leaders,
  scope,
  model,
  now,
})

need(world.cities.length === 8, `Expected 8 cities, got ${world.cities.length}`)

const questById = new Map<string, Quest>()
for (const q of quests) questById.set(q.id, q)

const openedFrom = new Map<string, string[]>()
const recordQuest = (id: string, where: string) => {
  const list = openedFrom.get(id) ?? []
  list.push(where)
  openedFrom.set(id, list)
}

for (const city of world.cities) {
  const items = buildSheetQuestItems(city.quests, {
    questById,
    modelById: model.byId,
    questGroup: allCounts.questGroup,
    archived: !!project.archived,
  })
  const openItems = items.filter(x => x.group !== "done")
  const doneItems = items.filter(x => x.group === "done")

  const html = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: {
      kind: "city",
      city,
      archived: !!project.archived,
      leaderNames: [],
      overview,
    },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))

  const text = stripTags(html)
  need(!html.includes("data-quest"), `City ${city.id} sheet must never output data-quest`)
  need(!/\bjudg/i.test(text), `City ${city.id} sheet must never contain the word judge: "${text.match(/\b\w*judg\w*/i)?.[0]}"`)
  need(html.includes(`data-kind="city"`), `City ${city.id} sheet missing data-kind="city"`)
  need(html.includes(`data-place="${city.id}"`), `City ${city.id} sheet missing data-place="${city.id}"`)
  need(text.includes(city.name), `City ${city.id} sheet missing heading "${city.name}"`)

  // Header tag equals city's count line
  const expectedTag = formatCountLine({
    needsYou: city.needs,
    forOwner: city.needs,
    running: city.running,
    waiting: city.waiting,
  })
  const actualTag = extractTagText(html)
  need(actualTag === expectedTag, `City ${city.id} tag="${actualTag}", expected "${expectedTag}"`)

  // ETA appears only when city.eta is present
  if (city.eta) {
    need(text.includes("Next live") && text.includes(city.eta), `City ${city.id} missing "Next live ${city.eta}"`)
  } else {
    need(!text.includes("Next live"), `City ${city.id} without eta must not write "Next live"`)
    need(!html.includes("atlas-sheet-eta"), `City ${city.id} without eta must not render .atlas-sheet-eta`)
  }

  // Exercise the retained citadel list with each city's mix of groups.
  need(!html.includes("atlas-city-groups"), "City panel must not repeat the grouped list")
  const list = renderToStaticMarkup(createElement(CityQuestList, {
    quests: items,
    archived: !!project.archived,
  }))
  // Open rows in strict group order: you -> run -> wait; links match #w/lantern/quest/ID
  const rows = readFoldRows(list)
  need(rows.length === openItems.length, `City ${city.id}: expected ${openItems.length} open rows (delivered closed), got ${rows.length}`)

  let lastRank = -1
  for (const row of rows) {
    need(row.href === `#w/lantern/quest/${row.place}`, `City ${city.id}: row href="${row.href}", expected "#w/lantern/quest/${row.place}"`)
    const rank = GROUP_RANK[row.group ?? ""]
    need(rank !== undefined, `City ${city.id}: unexpected open row group "${row.group}" for ${row.place}`)
    need(rank >= lastRank, `City ${city.id}: out-of-order group "${row.group}" after rank ${lastRank}`)
    lastRank = rank
    const item = items.find(x => x.quest.id === row.place)
    need(item && item.group === row.group, `City ${city.id}: row ${row.place} group mismatch`)
    recordQuest(row.place, city.id)
  }

  // Empty groups omitted
  for (const [grp, heading] of [["you", "Needs you"], ["run", "Running"], ["wait", "Waiting"]] as const) {
    const has = openItems.some(x => x.group === grp)
    const rendered = list.includes(`aria-label="${heading}"`)
    need(rendered === has, `City ${city.id}: group "${heading}" rendered=${rendered}, expected ${has}`)
  }

  // Delivered quests sit in closed <details> with "N delivered", rows created only when opened
  if (doneItems.length > 0) {
    const detailsTag = extractDetailsOpenTag(list)
    need(detailsTag !== "", `City ${city.id}: missing delivered <details>`)
    need(!/\bopen\b/.test(detailsTag), `City ${city.id}: delivered <details> must start closed`)
    const sumText = extractDetailsSummary(list)
    need(sumText === `${doneItems.length} delivered`, `City ${city.id}: delivered summary="${sumText}", expected "${doneItems.length} delivered"`)
    for (const d of doneItems) {
      need(!list.includes(`data-place="${d.quest.id}"`), `City ${city.id}: delivered quest ${d.quest.id} must not render while <details> is closed`)
    }

    // Now render CityQuestList with delivered <details> open
    const openedHtml = renderToStaticMarkup(createElement(CityQuestList, {
      quests: items,
      archived: !!project.archived,
      initialDeliveredOpen: true,
    }))
    const openedText = stripTags(openedHtml)
    need(!/\bjudg/i.test(openedText), `City ${city.id} opened delivered list must never contain judge`)
    need(/\bopen\b/.test(extractDetailsOpenTag(openedHtml)), `City ${city.id}: opened <details> must have open attribute`)
    const openedRows = readFoldRows(openedHtml)
    const deliveredRows = openedRows.filter(r => r.group === "done")
    need(deliveredRows.length === doneItems.length, `City ${city.id}: expected ${doneItems.length} delivered rows when open, got ${deliveredRows.length}`)
    for (const row of deliveredRows) {
      need(row.href === `#w/lantern/quest/${row.place}`, `City ${city.id}: delivered row href="${row.href}", expected "#w/lantern/quest/${row.place}"`)
      recordQuest(row.place, `${city.id}:delivered`)
    }
  } else {
    need(!list.includes("atlas-city-done"), `City ${city.id}: must not render delivered <details> when 0 delivered`)
  }
}

// Citadel "At the citadel" list (quests without a Leader yet)
const citadelHere = buildCitadelHere(world.citadel, {
  projectId: project.id,
  questById,
  modelById: model.byId,
  questGroup: allCounts.questGroup,
  archived: !!project.archived,
})
const citadelOpenItems = citadelHere.quests.filter(x => x.group !== "done")
const citadelDoneItems = citadelHere.quests.filter(x => x.group === "done")

const citadelHtml = renderToStaticMarkup(createElement(AtlasSheetView, {
  data: {
    kind: "citadel",
    project,
    delivered: model.citadel.delivered,
    stuck: [],
    archived: !!project.archived,
    here: citadelHere,
  },
  open: true,
  canClose: true,
  onClose: noop,
  onTell: noopTell,
  onAct: noop,
  onSelectQuest: noop,
}))
const citadelText = stripTags(citadelHtml)
need(!citadelHtml.includes("data-quest"), "Citadel sheet must never output data-quest")
need(!/\bjudg/i.test(citadelText), `Citadel sheet must never contain judge: "${citadelText.match(/\b\w*judg\w*/i)?.[0]}"`)

if (citadelHere.quests.length > 0 || citadelHere.wishes.length > 0) {
  need(citadelText.includes("At the citadel"), "Citadel sheet must render 'At the citadel' section when it holds quests or wishes")
}

const citadelRows = readFoldRows(citadelHtml)
need(citadelRows.length === citadelOpenItems.length + citadelHere.wishes.length,
  `Citadel: expected ${citadelOpenItems.length + citadelHere.wishes.length} open rows, got ${citadelRows.length}`)
{
  let lastRank = -1
  for (const row of citadelRows) {
    if (row.place.startsWith("wish-")) continue
    need(row.href === `#w/lantern/quest/${row.place}`, `Citadel row href="${row.href}", expected "#w/lantern/quest/${row.place}"`)
    const rank = GROUP_RANK[row.group ?? ""]
    need(rank !== undefined && rank >= lastRank, `Citadel open rows out of order at ${row.place} (${row.group})`)
    lastRank = rank
    recordQuest(row.place, "citadel")
  }
}

if (citadelDoneItems.length > 0) {
  const detailsTag = extractDetailsOpenTag(citadelHtml)
  need(detailsTag !== "" && !/\bopen\b/.test(detailsTag), "Citadel delivered <details> must start closed")
  need(extractDetailsSummary(citadelHtml) === `${citadelDoneItems.length} delivered`, "Citadel delivered summary mismatch")
  const openedCitHtml = renderToStaticMarkup(createElement(CityQuestList, {
    quests: citadelHere.quests,
    wishes: citadelHere.wishes,
    archived: !!project.archived,
    initialDeliveredOpen: true,
  }))
  const openedCitRows = readFoldRows(openedCitHtml).filter(r => r.group === "done")
  need(openedCitRows.length === citadelDoneItems.length, `Citadel delivered rows mismatch: ${openedCitRows.length} vs ${citadelDoneItems.length}`)
  for (const row of openedCitRows) {
    need(row.href === `#w/lantern/quest/${row.place}`, `Citadel delivered row href="${row.href}"`)
    recordQuest(row.place, "citadel:delivered")
  }
}

// Verify EVERY non-stopped quest is openable from EXACTLY ONE list (cities + citadel), and stopped quests from 0
let nonStoppedCount = 0
for (const q of quests) {
  const places = openedFrom.get(q.id) ?? []
  if (q.state === "stopped") {
    need(places.length === 0, `Stopped quest ${q.id} appeared in lists: ${places.join(", ")}`)
  } else {
    nonStoppedCount++
    need(places.length === 1, `Quest ${q.id} (${q.state}) expected in exactly 1 list, found in ${places.length}: [${places.join(", ")}]`)
  }
}
need(nonStoppedCount > 0, "Expected non-stopped quests in madeUpWorld(8, 150)")

// ==========================================================================
// 2. City without eta, city with eta, empty city, wishes at citadel, archived God, Angel wording
// ==========================================================================

const sampleCity = world.cities[0]!

// City without eta: no time written
{
  const noEtaCity: City = { ...sampleCity, eta: undefined }
  const html = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: { kind: "city", city: noEtaCity, archived: false, leaderNames: [], overview },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  const headText = stripTags(html.match(/<header class="atlas-sheet-head">([\s\S]*?)<\/header>/i)?.[1] ?? "")
  need(!headText.includes("Next live"), `City without eta wrote "Next live": "${headText}"`)
  need(!html.includes("atlas-sheet-eta"), "City without eta must not render .atlas-sheet-eta")
  need(!/\b(?:min|h)\b|~|<[0-9]/.test(headText), `City without eta wrote a time in header: "${headText}"`)
}

// City with eta: "Next live" + eta shown
{
  const etaCity: City = { ...sampleCity, eta: "~18 min" }
  const html = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: { kind: "city", city: etaCity, archived: false, leaderNames: [], overview },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  const headText = stripTags(html.match(/<header class="atlas-sheet-head">([\s\S]*?)<\/header>/i)?.[1] ?? "")
  need(headText.includes("Next live ~18 min"), `City with eta expected "Next live ~18 min", got "${headText}"`)
}

// Empty city has one quiet message.
{
  const emptyCity: City = {
    ...sampleCity,
    id: "city:quiet",
    name: "Quiet Harbor",
    tone: "calm",
    running: 0,
    waiting: 0,
    needs: 0,
    delivered: 0,
    eta: undefined,
    quests: [],
  }
  const html = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: { kind: "city", city: emptyCity, archived: false, leaderNames: [], overview },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  const text = stripTags(html)
  need(text.split("Nothing happens here now.").length === 2, `Expected one empty message: "${text}"`)
  need(!text.includes("No quests here yet."), "No second empty message")
  need(!text.includes("Next live"), "Empty city must not mention Next live")
  need(!text.includes("Needs you") && !text.includes("Running") && !text.includes("Waiting"), "Empty city must omit empty groups")
}

// Citadel with open wish + "Judge" subline sanitization
{
  const sampleQuest = quests.find(q => q.state !== "stopped")!
  const html = renderToStaticMarkup(createElement(AtlasSheetView, {
    data: {
      kind: "citadel",
      project,
      delivered: 2,
      stuck: [],
      archived: false,
      here: {
        quests: [{ quest: sampleQuest, sub: "Judge, round 2", group: "run" as SheetQuestGroup }],
        wishes: [{ messageId: "m-wish-42", projectId: project.id, title: "Add calm harbor", sub: "With the God" }],
      },
    },
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
  const text = stripTags(html)
  need(text.includes("At the citadel"), "Citadel with wish must show 'At the citadel'")
  need(html.includes('href="#w/lantern/chat/m-wish-42"') && html.includes('data-place="wish-m-wish-42"'), "Citadel wish row must link to chat")
  need(text.includes("Angel, round 2"), `Subline must say Angel, got "${text}"`)
  need(!/\bjudg/i.test(text), `Citadel sheet must never contain judge: "${text}"`)
}

// Archived God: delivered quests -> 'done', all other quests -> 'wait', never gold 'you'
{
  const nonStopped = quests.filter(q => q.state !== "stopped")
  const archivedItems = buildSheetQuestItems(nonStopped.map(q => q.id), {
    questById,
    modelById: model.byId,
    questGroup: new Map(),
    archived: true,
  })
  for (const item of archivedItems) {
    const expected: SheetQuestGroup = item.quest.state === "delivered" ? "done" : "wait"
    need(item.group === expected, `Archived quest ${item.quest.id} (${item.quest.state}) expected group "${expected}", got "${item.group}"`)
  }
  const archHtml = renderToStaticMarkup(createElement(CityQuestList, {
    quests: archivedItems,
    archived: true,
  }))
  need(!archHtml.includes('data-group="you"'), "Archived list must never render gold Needs you rows")
  need(readFoldRows(archHtml).every(row => row.group === "wait"), "Archived open rows must wait")
}

// ==========================================================================
// 3. Static source & CSS checks
// ==========================================================================

{
  const repo = resolve(import.meta.dir, "../..")
  const atlasDir = join(repo, "src/web/atlas")
  const indexSrc = readFileSync(join(atlasDir, "index.tsx"), "utf8")
  const sheetSrc = readFileSync(join(atlasDir, "sheet.tsx"), "utf8")
  const cssSrc = readFileSync(join(atlasDir, "atlas.css"), "utf8")

  need(!/from\s+["']\.\/layout\.ts["']/.test(indexSrc), "index.tsx must no longer import layout.ts")
  need(!/from\s+["']\.\/map\.tsx["']/.test(indexSrc), "index.tsx must no longer import map.tsx")
  need(!/from\s+["']\.\/sign\.tsx["']/.test(indexSrc), "index.tsx must no longer import sign.tsx")
  need(/from\s+["']\.\/world-map\.tsx["']/.test(indexSrc), "index.tsx must import WorldMap from world-map.tsx")
  need(/from\s+["']\.\/cities\.ts["']/.test(indexSrc), "index.tsx must import from cities.ts")
  need(!/from\s+["']\.\/layout\.ts["']/.test(sheetSrc), "sheet.tsx must no longer import layout.ts")
  need(!sheetSrc.includes('kind: "folded"'), 'sheet.tsx must remove kind "folded" from SheetData')

  for (const [name, src] of [["index.tsx", indexSrc], ["sheet.tsx", sheetSrc], ["atlas.css", cssSrc]] as const) {
    need(!src.includes("data-quest"), `src/web/atlas/${name} must never contain data-quest`)
  }

  for (const keep of [
    ".atlas-vein-pulse",
    ".atlas-beacon",
    ".atlas-live-wave",
    ".atlas-fresh-ring",
    "@keyframes atlasVeinPulse",
    "@keyframes atlasLiveWave",
    "@keyframes atlasGoldPing",
    "@keyframes atlasFreshGlow",
    ".atlas[data-hidden]",
    "prefers-reduced-motion: reduce",
    ".atlas-map-host",
    ".atlas-map",
    ".atlas-sr-only",
    ".atlas-empty-note",
  ]) {
    need(cssSrc.includes(keep), `atlas.css must keep ${keep}`)
  }

  need(!/\bfilter\s*:/.test(cssSrc), "atlas.css must not use filter")
  need(!/prefers-color-scheme:\s*light|data-theme=["']?light|color-scheme:\s*light/.test(cssSrc), "atlas.css must have no light styles")
  for (const m of cssSrc.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    need(Number(m[1]) >= 12, `atlas.css font-size ${m[1]}px is below 12px`)
  }
}

console.log(`atlas-city-sheet passed: ${world.cities.length} cities, ${nonStoppedCount} non-stopped quests verified across cities + citadel.`)
