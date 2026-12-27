/**
 * Focused checks for ETA observations from the Blood Atlas:
 * - view models keep the exact quest, form and text from presentation/shortPresentation
 * - visible atlas labels (compact sheet rows, next-live rows, quest sheet short label, full city cards) acknowledge
 * - aggregate city summaries, delivery dates, unknown/fallback estimates, hidden labels, closed sheets,
 *   guest models and non-owner views never post an observation
 * - revised estimates render the current wording and never acknowledge the old wording again
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { Quest, User } from "../../src/types.ts"
import { worldModel } from "../../src/web/atlas/cities.ts"
import { cityCards } from "../../src/web/atlas/city-model.ts"
import { buildAtlasOverview } from "../../src/web/atlas/index.tsx"
import * as atlasModelModule from "../../src/web/atlas/model.ts"
import { buildSheetQuestItems } from "../../src/web/atlas/sheet.tsx"
import { counts } from "../../src/web/counts.ts"
import { liveSnapshot } from "../../src/web/live.ts"
import { findChromium, serveModule, withPage, type Page } from "../page-kit.ts"
import { madeUpWorld } from "../made-up-worlds.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const atlasModel = atlasModelModule.atlasModel
need(
  typeof atlasModelModule.shortEtaSeen === "function",
  "Atlas model must export shortEtaSeen for visible ETA evidence",
)
const shortEtaSeen = atlasModelModule.shortEtaSeen

const NOW = Date.parse("2026-06-15T12:00:00Z")
const owner: User = { id: "owner", name: "Owner", email: "owner@example.test", role: "owner", at: 1 }

function buildWorld(now: number, guest = false) {
  const base = madeUpWorld({ cities: 3, quests: 40 })
  const { project, leaders, quests, tasks } = base
  const allCounts = counts({ projects: [project], quests, tasks, leaders, guest, now })
  const model = atlasModel({ project, quests, tasks, leaders, messages: [], sending: [], now, guest })
  const scope = allCounts.forProject(project.id)
  const world = worldModel({ project, quests, leaders, scope, model, now })
  const live = { ...liveSnapshot(), project: [project], quest: quests, leader: leaders }
  const questById = new Map(quests.map(q => [q.id, q]))
  return { project, leaders, quests, tasks, allCounts, model, world, live, questById, now }
}
type Built = ReturnType<typeof buildWorld>

function detailOf(b: Built, id: string) {
  const detail = b.model.byId[id]
  return detail?.kind === "quest" ? detail : undefined
}

function pickTargets(b: Built) {
  const moving = new Set(["working", "judging", "planning", "pushing", "going"])
  for (const city of b.world.cities) {
    const cards = cityCards(city, b.questById, b.model.byId, b.allCounts.questGroup, false, b.world)
    const fullCards = cards.filter(card =>
      card.group !== "done" && card.etaSeen?.form === "full" && card.etaSeen.text === card.eta
      && detailOf(b, card.quest.id)?.eta?.known)
    const fullCard = fullCards.find(card => moving.has(card.quest.state)) ?? fullCards[0]
    if (!fullCard) continue
    const items = buildSheetQuestItems(city.quests, {
      questById: b.questById,
      modelById: b.model.byId,
      questGroup: b.allCounts.questGroup,
      archived: false,
    })
    const shortItems = items.filter(item =>
      item.group !== "done" && item.etaSeen?.form === "short"
      && detailOf(b, item.quest.id)?.eta?.short === item.etaSeen.text)
      .sort((a, c) => Number(moving.has(c.quest.state)) - Number(moving.has(a.quest.state)))
    const rowItem = shortItems[0]
    const sheetItem = shortItems.find(item => item.quest.id !== rowItem?.quest.id) ?? shortItems[0]
    if (!rowItem || !sheetItem) continue
    const overview = buildAtlasOverview(b.project, b.live, b.tasks, b.now, b.model.byId, city).citadelOverview
    const nextItem = overview.nextLive.find(item =>
      item.etaSeen?.form === "short" && item.etaSeen.text === item.eta)
    if (!nextItem) continue
    const panelEntry = b.model.list.find(entry => {
      const detail = detailOf(b, entry.id)
      return entry.group !== "finished" && detail && !detail.needs
        && ["building", "judging", "waiting", "planned"].includes(detail.state)
        && detail.eta?.short && shortEtaSeen(detail.eta, detail.id)?.text === detail.eta.short
        && detail.sub.includes(detail.eta.short)
    })
    if (!panelEntry) continue
    const delivered = b.quests.find(q => q.state === "delivered" && q.ended !== undefined && q.project === b.project.id)
    if (!delivered) continue
    return { city, cards, items, fullCard, rowItem, sheetItem, nextItem, overview, panelEntry, delivered }
  }
  throw new Error("Could not find atlas ETA fixture targets")
}

type Targets = ReturnType<typeof pickTargets>

function displayFixture(b: Built, t: Targets, cityOverride?: Targets["city"]) {
  const city = cityOverride ?? t.city
  const sheetDetail = detailOf(b, t.sheetItem.quest.id)!
  const rowDetail = detailOf(b, t.rowItem.quest.id)!
  const fullDetail = detailOf(b, t.fullCard.quest.id)!
  const panelDetail = detailOf(b, t.panelEntry.id)!
  const overview = t.overview
  const oneNext = { ...overview, nextLive: [t.nextItem] }
  const aggregateEta = city.eta ?? "Next live ~18 min"

  const sheetQuest = {
    kind: "quest" as const,
    quest: t.sheetItem.quest,
    tasks: b.tasks.filter(task => task.quest === t.sheetItem.quest.id),
    status: sheetDetail.status,
    glance: sheetDetail.glance,
    ...(sheetDetail.eta ? { eta: sheetDetail.eta } : {}),
    archived: false,
  }
  const rowItem = buildSheetQuestItems([t.rowItem.quest.id], {
    questById: b.questById,
    modelById: b.model.byId,
    questGroup: b.allCounts.questGroup,
    archived: false,
  })[0] ?? { ...t.rowItem, sub: rowDetail.sub }
  const citadel = {
    kind: "citadel" as const,
    project: b.project,
    delivered: b.model.citadel.delivered,
    stuck: [],
    archived: false,
    overview: oneNext,
    here: { quests: [rowItem], wishes: [] },
  }
  const citySheet = {
    kind: "city" as const,
    city: { ...city, eta: aggregateEta },
    archived: false,
    leaderNames: [],
    overview: oneNext,
  }
  const aggregateSheet = {
    ...citySheet,
    overview: { ...oneNext, nextLive: [] },
  }

  const unknown: Quest = { ...t.fullCard.quest, id: "mw-unknown-eta", n: 999, state: "working", title: "Unknown estimate" }
  const pairById = new Map(b.questById)
  pairById.set(unknown.id, unknown)
  const pairCity = { ...city, quests: [t.fullCard.quest.id, t.delivered.id, unknown.id] }
  const activeCards = cityCards(pairCity, pairById, b.model.byId, b.allCounts.questGroup, false)
  const aggregateCity = { ...city, quests: [t.delivered.id, unknown.id] }
  const aggregateCards = cityCards(aggregateCity, pairById, b.model.byId, b.allCounts.questGroup, false)

  const minimalModel = {
    ...b.model,
    byId: { [t.panelEntry.id]: panelDetail },
    places: b.model.places.filter(place => place.id === t.panelEntry.id),
    needs: [],
    list: [t.panelEntry],
    campaigns: [],
    links: [],
  }
  return {
    sheetQuest,
    citadel,
    citySheet,
    aggregateSheet,
    cityContent: {
      projectId: b.project.id,
      city: pairCity,
      cards: activeCards,
      hidden: false,
      owner: true,
    },
    aggregateContent: {
      projectId: b.project.id,
      city: aggregateCity,
      cards: aggregateCards,
      hidden: false,
      owner: true,
    },
    map: {
      project: b.project,
      model: minimalModel,
      needs: [],
      todos: [],
      quests: [],
      connected: true,
      me: owner,
    },
    progressModel: minimalModel,
    ids: {
      sheet: t.sheetItem.quest.id,
      row: t.rowItem.quest.id,
      next: t.nextItem.id,
      full: t.fullCard.quest.id,
      panel: t.panelEntry.id,
      delivered: t.delivered.id,
      unknown: unknown.id,
    },
    texts: {
      sheetShort: sheetDetail.eta!.short!,
      sheetFull: sheetDetail.eta!.text,
      rowShort: rowDetail.eta!.short!,
      nextShort: t.nextItem.eta!,
      fullText: fullDetail.eta!.text,
      panelShort: panelDetail.eta!.short!,
      aggregate: aggregateEta,
      delivered: aggregateCards.find(card => card.quest.id === t.delivered.id)?.eta ?? "",
      fallback: aggregateCards.find(card => card.quest.id === unknown.id)?.eta ?? "",
    },
  }
}

function makeGuestFixture(ownerB: Built, base: ReturnType<typeof displayFixture>) {
  const guestB = buildWorld(NOW, true)
  const t = spot(ownerB)
  const guestCity = guestB.world.cities.find(city => city.key === t.city.key) ?? t.city
  const guestDetail = (id: string) => {
    const detail = guestB.model.byId[id]
    return detail?.kind === "quest" ? detail : undefined
  }
  const guestQuest = guestB.quests.find(q => q.id === t.sheetItem.quest.id) ?? t.sheetItem.quest
  const guestRowQuest = guestB.quests.find(q => q.id === t.rowItem.quest.id) ?? t.rowItem.quest
  const sheetDetail = guestDetail(guestQuest.id)
  const guestOverview = buildAtlasOverview(guestB.project, guestB.live, guestB.tasks, guestB.now, guestB.model.byId, guestCity).citadelOverview
  const guestNext = guestOverview.nextLive.find(item => item.id === t.nextItem.id)
    ?? { ...t.nextItem, eta: undefined, etaSeen: undefined }
  const guestOverviewOne = { ...guestOverview, nextLive: [guestNext] }
  const guestItems = buildSheetQuestItems([guestRowQuest.id], {
    questById: guestB.questById,
    modelById: guestB.model.byId,
    questGroup: guestB.allCounts.questGroup,
    archived: false,
  })
  const pairCity = { ...guestCity, quests: base.cityContent.city.quests }
  const guestPairById = new Map(guestB.questById)
  for (const id of pairCity.quests) if (!guestPairById.has(id)) guestPairById.set(id, ownerB.questById.get(id)!)
  const guestCards = cityCards(pairCity, guestPairById, guestB.model.byId, guestB.allCounts.questGroup, false)
  const panelDetail = guestDetail(t.panelEntry.id)
  const minimalModel = panelDetail ? {
    ...guestB.model,
    byId: { [t.panelEntry.id]: panelDetail },
    places: guestB.model.places.filter(place => place.id === t.panelEntry.id),
    needs: [],
    list: guestB.model.list.filter(entry => entry.id === t.panelEntry.id),
    campaigns: [],
    links: [],
  } : base.map.model
  return {
    sheetQuest: {
      kind: "quest", quest: guestQuest, tasks: [], status: sheetDetail?.status ?? { now: "", next: "", you: "", needs: false, group: "run" },
      glance: sheetDetail?.glance, eta: sheetDetail?.eta, archived: false,
    },
    citadel: {
      ...base.citadel,
      project: guestB.project,
      overview: guestOverviewOne,
      here: { quests: guestItems, wishes: [] },
    },
    citySheet: {
      ...base.citySheet,
      city: { ...guestCity, eta: guestCity.eta },
      overview: guestOverviewOne,
    },
    cityContent: {
      projectId: guestB.project.id,
      city: pairCity,
      cards: guestCards,
      hidden: false,
      owner: true,
    },
    map: { ...base.map, project: guestB.project, model: minimalModel, quests: [] },
    progressModel: minimalModel,
    ids: base.ids,
    texts: base.texts,
  }
}

function spot(b: Built) {
  return pickTargets(b)
}

// 1. Pure view-model evidence and exclusions, independent of a browser.
const ownerBuilt = buildWorld(NOW)
const targets = pickTargets(ownerBuilt)
const baseFixture = displayFixture(ownerBuilt, targets)
{
  need(baseFixture.sheetQuest.eta?.shortPresentation?.quest === baseFixture.ids.sheet,
    "Quest sheet keeps the short presentation quest id")
  need(baseFixture.sheetQuest.eta?.short === baseFixture.texts.sheetShort,
    "Quest sheet keeps the displayed short text")
  need(baseFixture.citadel.here.quests[0]?.etaSeen?.quest === baseFixture.ids.row,
    "Compact sheet row keeps its quest id")
  need(baseFixture.citadel.here.quests[0]?.etaSeen?.form === "short",
    "Compact sheet row uses the short presentation")
  need(baseFixture.citadel.here.quests[0]?.etaSeen?.text === baseFixture.texts.rowShort,
    "Compact sheet row keeps the displayed short text")
  need(baseFixture.citadel.overview.nextLive[0]?.etaSeen?.quest === baseFixture.ids.next,
    "Next-live row keeps its quest id")
  need(baseFixture.citadel.overview.nextLive[0]?.etaSeen?.text === baseFixture.texts.nextShort,
    "Next-live row keeps the displayed short text")
  const fullCard = baseFixture.cityContent.cards.find(card => card.quest.id === baseFixture.ids.full)
  need(fullCard?.etaSeen?.quest === baseFixture.ids.full, "Full city card keeps its quest id")
  need(fullCard?.etaSeen?.form === "full", "Full city card uses the full presentation")
  need(fullCard?.etaSeen?.text === baseFixture.texts.fullText,
    "Full city card keeps the displayed full text")
  need(fullCard?.etaSeen?.text === fullCard?.eta, "Full city card evidence matches visible text")
  const deliveredCard = baseFixture.aggregateContent.cards.find(card => card.quest.id === baseFixture.ids.delivered)
  need(deliveredCard && !deliveredCard.etaSeen, "Delivery dates have no ETA evidence")
  const fallbackCard = baseFixture.aggregateContent.cards.find(card => card.quest.id === baseFixture.ids.unknown)
  need(fallbackCard?.eta === "Too early to say" && !fallbackCard.etaSeen,
    "Unknown fallback estimates have no ETA evidence")
  const tooEarly = { known: false, middle: 0, low: 0, high: 0, text: "Too early to say" }
  need(!shortEtaSeen(tooEarly, "too-early"), "Too-early estimate has no short evidence")
  const withoutPromise = { known: true, middle: 60_000, low: 60_000, high: 60_000, text: "Live in about 1 min", short: "about 1 min" }
  need(!shortEtaSeen(withoutPromise, "missing-presentation"),
    "Known text without a matching presentation claims no evidence")
}

const guestBuilt = buildWorld(NOW, true)
const guestFixture = makeGuestFixture(ownerBuilt, baseFixture)
{
  const guestDetail = guestBuilt.model.byId[baseFixture.ids.sheet]
  need(guestDetail?.kind === "quest" && guestDetail.eta === undefined, "Guest atlas model exposes no estimate")
  need(guestFixture.cityContent.cards.every(card => !card.etaSeen), "Guest city cards carry no ETA evidence")
  need(guestFixture.citadel.overview.nextLive.length > 0
    && guestFixture.citadel.overview.nextLive.every(item => !item.etaSeen), "Guest next-live rows carry no ETA evidence")
  need(guestFixture.citadel.here.quests.length > 0
    && guestFixture.citadel.here.quests.every(item => !item.etaSeen), "Guest compact rows carry no ETA evidence")
}

// 2. Real browser rendering, including visibility and fetch acknowledgement at the page boundary.
const chromeBin = findChromium()
if (!chromeBin) {
  console.log("ETA atlas seen passed model checks; browser checks skipped (no Chromium found).")
  process.exit(0)
}

// Find a later forecast time where the selected full and short labels both change wording.
let revisedBuilt: Built | undefined
let revisedTargets: Targets | undefined
for (const minutes of [1, 2, 3, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720]) {
  const candidate = buildWorld(NOW + minutes * 60_000)
  const city = candidate.world.cities.find(item => item.key === targets.city.key)
  if (!city) continue
  const nextTargets = { ...targets, city }
  const sheet = detailOf(candidate, baseFixture.ids.sheet)
  const full = detailOf(candidate, baseFixture.ids.full)
  if (!sheet?.eta?.short || !full?.eta?.known) continue
  if (full.eta.text === baseFixture.texts.fullText) continue
  revisedBuilt = candidate
  revisedTargets = findRevisedTargets(candidate, baseFixture.ids)
  break
}
need(revisedBuilt && revisedTargets, "Could not find a revised forecast fixture")
const revisedFixture = displayFixture(revisedBuilt!, revisedTargets!, revisedTargets!.city)

function findRevisedTargets(b: Built, ids: ReturnType<typeof displayFixture>["ids"]): Targets {
  const base = targets
  const city = b.world.cities.find(item => item.key === base.city.key) ?? base.city
  const items = buildSheetQuestItems(city.quests, {
    questById: b.questById,
    modelById: b.model.byId,
    questGroup: b.allCounts.questGroup,
    archived: false,
  })
  const row = items.find(item => item.quest.id === ids.row) ?? items[0]!
  const sheet = items.find(item => item.quest.id === ids.sheet) ?? items[0]!
  const cards = cityCards(city, b.questById, b.model.byId, b.allCounts.questGroup, false, b.world)
  const full = cards.find(card => card.quest.id === ids.full) ?? base.fullCard
  const overview = buildAtlasOverview(b.project, b.live, b.tasks, b.now, b.model.byId, city).citadelOverview
  const next = overview.nextLive.find(item => item.id === ids.next) ?? overview.nextLive[0] ?? base.nextItem
  const panelEntry = b.model.list.find(entry => entry.id === ids.panel) ?? base.panelEntry
  return { ...base, city, items, cards, rowItem: row, sheetItem: sheet, fullCard: full, overview, nextItem: next, panelEntry }
}

const seen: { quest?: string; form?: string; text?: string }[] = []
const tmp = mkdtempSync(join(tmpdir(), "ichor-eta-atlas-"))
const harness = join(tmp, "harness.tsx")
const repo = resolve(import.meta.dir, "../..")
const modules = (path: string) => JSON.stringify(join(repo, path))
const source = `
import { createRoot } from "react-dom/client"
import { useState } from "react"
import { AtlasSheetView } from ${modules("src/web/atlas/sheet.tsx")}
import { CityContent } from ${modules("src/web/atlas/city-view.tsx")}
import { MapPrioritiesView } from ${modules("src/web/atlas/map-priorities.tsx")}
import { QuestProgress } from ${modules("src/web/atlas/quest-progress.tsx")}
import { useLiveStore } from ${modules("src/web/live.ts")}

const fixtures = ${JSON.stringify({
  base: baseFixture,
  aggregate: {
    sheet: baseFixture.aggregateSheet,
    content: baseFixture.aggregateContent,
  },
  guest: guestFixture,
  revised: revisedFixture,
})}

let visible = true
Object.defineProperty(document, "hidden", { configurable: true, get: () => !visible })
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible ? "visible" : "hidden" })
const owner = { id: "owner-atlas", name: "Owner", email: "owner@example.test", role: "owner", at: 1 }
const current = useLiveStore.getState()
useLiveStore.setState({
  ...current,
  me: owner,
  state: "open",
  seen: true,
  snap: { ...(current.snap ?? {}), me: owner, state: "open", seen: true },
})

const observers: any[] = []
class FakeObserver {
  cb: any
  targets: Element[] = []
  disconnected = false
  constructor(cb: any) { this.cb = cb; observers.push(this) }
  observe(el: Element) { if (!this.targets.includes(el)) this.targets.push(el) }
  unobserve(el: Element) { this.targets = this.targets.filter(target => target !== el) }
  disconnect() { this.disconnected = true; this.targets = [] }
  takeRecords() { return [] }
}
;(window as any).IntersectionObserver = FakeObserver
function intersection(target: Element, visible: boolean) {
  const rect = target.getBoundingClientRect()
  return [{
    target,
    isIntersecting: visible,
    intersectionRatio: visible ? 1 : 0,
    boundingClientRect: rect,
    intersectionRect: rect,
    rootBounds: null,
    time: performance.now(),
  }]
}
;(window as any).__fireAll = (visible = true) => {
  for (const observer of [...observers]) {
    if (observer.disconnected || !observer.targets.length) continue
    const targets = observer.targets.filter((target: Element) => target.isConnected)
    if (targets.length) observer.cb(targets.flatMap((target: Element) => intersection(target, visible)), observer)
  }
}
;(window as any).__fire = (selector: string) => {
  const el = document.querySelector(selector)
  if (!el) return false
  let fired = false
  for (const observer of [...observers]) {
    if (observer.disconnected || !observer.targets.includes(el)) continue
    observer.cb(intersection(el, true), observer)
    fired = true
  }
  return fired
}

const noop = () => {}
const noopTell = () => true

function QuestSheet({ data, open = true, owner: isOwner = true }: any) {
  return <AtlasSheetView data={data} open={open} owner={isOwner} canClose={true}
    onClose={noop} onTell={noopTell} onAct={noop} onSelectQuest={noop} />
}

function PlaceSheet({ data, open = true, owner: isOwner = true }: any) {
  return <AtlasSheetView data={data} open={open} owner={isOwner} canClose={true}
    onClose={noop} onTell={noopTell} onAct={noop} onSelectQuest={noop} />
}

function AllBase() {
  const f = fixtures.base
  return <>
    <div id="quest-sheet"><QuestSheet data={f.sheetQuest} /></div>
    <div id="citadel-sheet"><PlaceSheet data={f.citadel} /></div>
    <div id="city-sheet"><PlaceSheet data={f.citySheet} /></div>
    <div id="city-view"><CityContent {...f.cityContent} /></div>
    <div id="priorities"><MapPrioritiesView {...f.map} onSelectQuest={noop} /></div>
    <div id="progress"><QuestProgress model={f.progressModel} owner={true} select={noop} /></div>
  </>
}

function App() {
  const scenario = new URLSearchParams(location.search).get("case") ?? "sheet"
  const [later, setLater] = useState(false)
  if (typeof window !== "undefined") (window as any).__revise = () => setLater(true)
  const f = fixtures.base
  if (scenario === "sheet") return <main className="atlas"><QuestSheet data={f.sheetQuest} /></main>
  if (scenario === "row") return <main className="atlas">
    <PlaceSheet data={{ ...f.citadel, overview: { ...f.citadel.overview, nextLive: [] } }} />
  </main>
  if (scenario === "next-sheet") return <main className="atlas">
    <PlaceSheet data={{ ...f.citadel, here: { quests: [], wishes: [] } }} />
  </main>
  if (scenario === "next-panel") return <main className="atlas"><PlaceSheet data={f.citySheet} /></main>
  if (scenario === "city") return <main className="atlas"><CityContent {...f.cityContent} /></main>
  if (scenario === "priorities") return <main className="atlas">
    <MapPrioritiesView {...f.map} onSelectQuest={noop} />
  </main>
  if (scenario === "progress") return <main className="atlas">
    <QuestProgress model={f.progressModel} owner={true} select={noop} />
  </main>
  if (scenario === "aggregate") return <main className="atlas">
    <div id="aggregate-sheet"><PlaceSheet data={fixtures.aggregate.sheet} /></div>
    <div id="aggregate-view"><CityContent {...fixtures.aggregate.content} /></div>
  </main>
  if (scenario === "hidden") return <main className="atlas">
    <div style={{ display: "none" }}><AllBase /></div>
    <CityContent {...f.cityContent} hidden={true} />
  </main>
  if (scenario === "guest") return <main className="atlas">
    <QuestSheet data={fixtures.guest.sheetQuest} />
    <PlaceSheet data={fixtures.guest.citadel} />
    <CityContent {...fixtures.guest.cityContent} />
    <MapPrioritiesView {...fixtures.guest.map} onSelectQuest={noop} />
    <QuestProgress model={fixtures.guest.progressModel} owner={true} select={noop} />
    <div id="non-owner-citadel"><PlaceSheet data={f.citadel} owner={false} /></div>
    <div id="non-owner-city-sheet"><PlaceSheet data={f.citySheet} owner={false} /></div>
    <div id="non-owner-city"><CityContent {...f.cityContent} owner={false} /></div>
    <MapPrioritiesView {...f.map} me={{ ...owner, role: "member" }} onSelectQuest={noop} />
    <QuestProgress model={f.progressModel} owner={false} select={noop} />
  </main>
  if (scenario === "revised") return <main className="atlas">
    <div id="revised-quest-sheet"><QuestSheet data={(later ? fixtures.revised : f).sheetQuest} /></div>
    <div id="revised-city-view"><CityContent {...(later ? fixtures.revised : f).cityContent} /></div>
  </main>
  return <main className="atlas" />
}

createRoot(document.getElementById("app")!).render(<App />)
`
writeFileSync(harness, source)

const server = await serveModule({
  entry: harness,
  bodyHtml: '<div id="app"></div>',
  fetch: async req => {
    if (req.method === "POST" && new URL(req.url).pathname === "/eta/seen") {
      const body = await req.json() as { quest?: string; form?: string; text?: string }
      seen.push(body)
      return new Response(null, { status: 204 })
    }
  },
})

const keyOf = (body: { quest?: string; form?: string; text?: string }) => `${body.quest}|${body.form}|${body.text}`
const allowed = new Map<string, Set<string>>()
function allow(id: string) {
  const detail = ownerBuilt.model.byId[id]
  if (detail?.kind !== "quest") return
  const set = new Set<string>()
  if (detail.eta?.presentation?.quest === id) set.add(`${id}|full|${detail.eta.text}`)
  if (detail.eta?.shortPresentation?.quest === id && detail.eta.short) set.add(`${id}|short|${detail.eta.short}`)
  allowed.set(id, set)
}
for (const id of Object.values(baseFixture.ids)) allow(id)

async function settle(ms = 400) {
  await Bun.sleep(ms)
}
async function open(page: Page, scenario: string) {
  await Bun.sleep(100)
  seen.length = 0
  await page.goto(`${server.url}/?case=${scenario}`)
  await page.waitFor('!!document.querySelector("#app") && document.querySelector("#app").children.length > 0', { label: `mount ${scenario}` })
}
async function fireTarget(page: Page, selector: string, label: string) {
  await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, { label: `${label} target` })
  const fired = await page.eval<boolean>(`window.__fire(${JSON.stringify(selector)})`)
  need(fired, `${label}: no visible ETA observer attached to ${selector}`)
}
async function observations(count: number, label: string) {
  const end = Date.now() + 5_000
  while (seen.length < count && Date.now() < end) await Bun.sleep(30)
  await settle(120)
  assert.ok(seen.length >= count, `${label}: expected at least ${count} ETA observations, got ${seen.length} (${JSON.stringify(seen)})`)
}
function assertAllowed(label: string) {
  for (const body of seen) {
    const id = body.quest ?? ""
    need(allowed.has(id), `${label}: unexpected quest observation ${JSON.stringify(body)}`)
    need(allowed.get(id)!.has(keyOf(body)),
      `${label}: observation text/form does not match the displayed presentation: ${JSON.stringify(body)}`)
    need(id !== baseFixture.ids.delivered && id !== baseFixture.ids.unknown,
      `${label}: delivery date or unknown estimate claimed an observation: ${JSON.stringify(body)}`)
  }
}

try {
  await withPage({ chromeBin, viewport: "desktop" }, async page => {
    // Each visible atlas label acknowledges its exact quest/form/text.
    const labels = [
      { name: "sheet", selector: ".atlas-sheet-eta span", key: `${baseFixture.ids.sheet}|short|${baseFixture.texts.sheetShort}` },
      { name: "row", selector: ".atlas-fold-sub span", key: `${baseFixture.ids.row}|short|${baseFixture.texts.rowShort}` },
      { name: "next-sheet", selector: ".atlas-next-eta", key: `${baseFixture.ids.next}|short|${baseFixture.texts.nextShort}` },
      { name: "next-panel", selector: ".atlas-next-eta", key: `${baseFixture.ids.next}|short|${baseFixture.texts.nextShort}` },
      { name: "city", selector: `[data-place="${baseFixture.ids.full}"] .atlas-city-when`, key: `${baseFixture.ids.full}|full|${baseFixture.texts.fullText}` },
      { name: "priorities", selector: `[data-place="${baseFixture.ids.panel}"] .atlas-priority-meta > span > span`, key: `${baseFixture.ids.panel}|short|${baseFixture.texts.panelShort}` },
      { name: "progress", selector: ".atlas-focus-title small span", key: `${baseFixture.ids.panel}|short|${baseFixture.texts.panelShort}` },
    ]
    for (const label of labels) {
      await open(page, label.name)
      await fireTarget(page, label.selector, label.name)
      await observations(1, label.name)
      assertAllowed(label.name)
      need(seen.some(body => keyOf(body) === label.key),
        `${label.name}: expected ${label.key}, got ${JSON.stringify(seen)}`)
    }

    // Aggregate city summary, delivery dates and fallback estimates never post.
    await open(page, "aggregate")
    await page.eval("window.__fireAll(true)")
    await settle()
    assert.deepEqual(seen, [], "Aggregate summary, delivery date or fallback estimate claimed an observation")
    assert.ok(await page.eval(`document.querySelector("#aggregate-sheet")?.textContent?.includes(${JSON.stringify(baseFixture.texts.aggregate)})`),
      "Aggregate city summary was not rendered for the negative check")

    // Hidden elements (even when an intersection is reported) never post.
    await open(page, "hidden")
    await page.eval("window.__fireAll(true)")
    await settle()
    assert.deepEqual(seen, [], "Hidden ETA elements claimed an observation")

    // Guest model and non-owner atlas views never post.
    await open(page, "guest")
    await page.eval("window.__fireAll(true)")
    await settle()
    assert.deepEqual(seen, [], "Guest or non-owner atlas view claimed an observation")

    // Revised estimates update the visible labels and never acknowledge stale wording.
    seen.length = 0
    await page.goto(`${server.url}/?case=revised`)
    await page.waitFor('!!document.querySelector("#revised-city-view .atlas-city-when")', { label: "revised fixture mounted" })
    await page.eval("window.__fireAll(true)")
    await observations(1, "revised initial")
    const initial = seen.map(keyOf)
    const revisedFull = detailOf(revisedBuilt!, baseFixture.ids.full)?.eta?.text ?? ""
    const revisedShort = detailOf(revisedBuilt!, baseFixture.ids.sheet)?.eta?.short ?? ""
    need(revisedFull && revisedFull !== baseFixture.texts.fullText, "Revised full text must differ")
    need(revisedShort, "Revised short text must be present")
    const beforeRevision = seen.length
    await page.eval("window.__revise()")
    await page.waitFor(`(() => {
      const card = [...document.querySelectorAll("#revised-city-view .atlas-city-card")].find(el => el.dataset.place === ${JSON.stringify(baseFixture.ids.full)})
      const sheet = document.querySelector("#revised-quest-sheet .atlas-sheet-eta")
      return card?.querySelector(".atlas-city-when")?.textContent === ${JSON.stringify(revisedFull)}
        && sheet?.textContent === ${JSON.stringify(revisedShort)}
    })()`, { label: "revised ETA labels" })
    await page.eval("window.__fireAll(true)")
    await settle(250)
    const revisedAllowed = new Set<string>()
    for (const id of [baseFixture.ids.sheet, baseFixture.ids.full]) {
      const detail = detailOf(revisedBuilt!, id)
      if (detail?.eta?.presentation?.quest === id) revisedAllowed.add(`${id}|full|${detail.eta.text}`)
      if (detail?.eta?.shortPresentation?.quest === id && detail.eta.short) revisedAllowed.add(`${id}|short|${detail.eta.short}`)
    }
    const after = seen.slice(beforeRevision)
    for (const body of after) {
      need(revisedAllowed.has(keyOf(body)),
        `Revision acknowledged stale wording ${JSON.stringify(body)}; allowed ${[...revisedAllowed].join(", ")}`)
    }
    need(initial.length >= 1, "Revised fixture must first acknowledge a visible label")
  })
} finally {
  server.close()
  rmSync(tmp, { recursive: true, force: true })
}

console.log("ETA atlas visible labels, aggregate/date/unknown exclusions, hidden states, guests and revised estimates passed.")
