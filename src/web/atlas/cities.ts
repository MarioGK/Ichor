/**
 * Pure world-of-cities model and layout for a God's Blood Atlas:
 * sorts quests into cities by Leader field, keeps every city's slot fixed across updates,
 * computes non-overlapping cards and gutter-only non-crossing roads, and formats screen-reader words.
 * Pure TypeScript only — zero UI framework imports and zero runtime host globals.
 */
import type { Leader, Project, Quest } from "../../types.ts"
import type { ScopeCounts } from "../counts.ts"
import type { CityStage } from "../game/sigil/city.ts"
import type { Doing } from "../game/types.ts"
import { gridSpacing } from "./city-spacing.ts"
import type { AtlasModel } from "./model.ts"
import { textWidth } from "./text-width.ts"

export type CityTone = "you" | "run" | "calm"

export type Party = {
  id: string; n: number; title: string; hero: string; avatar: number
  state: Quest["state"]; status: string; progress: number; needs: boolean
  workers: Doing[]
}

export type City = {
  id: string
  key: string
  name: string
  slot: number
  founder: string
  tone: CityTone
  running: number
  waiting: number
  needs: number
  delivered: number
  stage: CityStage
  eta?: string
  party?: Party
  parties: Party[]
  leaders: string[]
  quests: string[]
  holds: string[]
}

export type CitadelPlace = {
  name: string
  tone: CityTone
  running: number
  waiting: number
  needs: number
  delivered: number
  stuck: number
  eta?: string
  quests: string[]
  wishes: string[]
  holds: string[]
}

export type WorldModel = {
  cities: City[]
  citadel: CitadelPlace
}

export type SlotMemory = Record<string, { slot: number; founder: string }>

export type Box = { x: number; y: number; w: number; h: number }

export type NumberPart = { kind: "needs" | "running" | "waiting" | "eta"; text: string }

type CardMetrics = {
  font: number
  lineH: number
  rowGap: number
  partGap: number
  iconGap: number
  iconSize: number
}

type CardLayout = CardMetrics & {
  box: Box
  // Both rectangles are relative to the outer corner of the card.
  art: Box
  body: Box
  border: number
  nameLines: string[]
  numbers: NumberPart[][]
}

export type CityLayout = CardLayout & {
  id: string
  partyLabel?: string
}

export type RoadLayout = {
  id: string
  d: string
  tone: CityTone
}

export type WorldLayout = {
  width: number
  height: number
  size: "tight" | "normal"
  whole: boolean
  fit: { x: number; y: number; z: number }
  citadel: CardLayout & { captionLines: string[] }
  cities: CityLayout[]
  roads: RoadLayout[]
}

export const CONTROLS_H = 52

const DAY_MS = 86_400_000

const RING1: readonly { col: -1 | 0 | 1; row: number }[] = [
  { col: 0, row: -1 },
  { col: -1, row: 0 },
  { col: 1, row: 0 },
  { col: 0, row: 1 },
  { col: -1, row: -1 },
  { col: 1, row: 1 },
  { col: 1, row: -1 },
  { col: -1, row: 1 },
]

function cleanField(raw: string | undefined): string {
  if (!raw) return ""
  return raw.replace(/\s+/g, " ").trim()
}

function fieldKey(raw: string | undefined): string {
  return cleanField(raw).toLowerCase()
}

function toneOf(needs: number, running: number): CityTone {
  if (needs > 0) return "you"
  if (running > 0) return "run"
  return "calm"
}

function cityStageFor(delivered: number): CityStage {
  if (delivered >= 20) return 5
  if (delivered >= 10) return 4
  if (delivered >= 5) return 3
  if (delivered >= 2) return 2
  return 1
}

/** Card form of the short estimate of status.ts eta(): "about 40 min" -> "~40 min", "at most 1 h 10" -> "<1h 10m". */
function cardEta(short: string): string {
  return short
    .replace(/^about /, "~")
    .replace(/^at most /, "<")
    .replace(/(\d+) h (\d+)$/, "$1h $2m")
    .replace(/(\d+) h$/, "$1h")
}

/** The soonest estimate among running quests, the same eta() that the board and the quest page show. */
function bestEtaFor(runningIds: readonly string[], model: AtlasModel): string | undefined {
  let bestVal = Infinity
  let best: string | undefined
  for (let i = 0; i < runningIds.length; i++) {
    const detail = model.byId[runningIds[i]!]
    if (!detail || detail.kind !== "quest" || !detail.eta?.short) continue
    const v = detail.eta.atMostOnly ? detail.eta.high : detail.eta.middle
    if (v < bestVal) {
      bestVal = v
      best = detail.eta.short
    }
  }
  return best === undefined ? undefined : cardEta(best)
}

/** Fixed 3-column grid position for a city slot, symmetrical around the citadel at (0, 0). */
export function slotAt(slot: number): { col: -1 | 0 | 1; row: number } {
  const s = Number.isFinite(slot) ? Math.max(0, Math.floor(slot)) : 0
  if (s < RING1.length) return { ...RING1[s]! }
  const idx = s - RING1.length
  const r = 2 + Math.floor(idx / 6)
  const rem = idx % 6
  switch (rem) {
    case 0: return { col: 0, row: -r }
    case 1: return { col: 0, row: r }
    case 2: return { col: -1, row: -r }
    case 3: return { col: 1, row: r }
    case 4: return { col: 1, row: -r }
    default: return { col: -1, row: r }
  }
}

/** Builds the cities and citadel model for one workspace, reusing ScopeCounts without recounting. */
export function worldModel(input: {
  project: Project
  quests: readonly Quest[]
  leaders: readonly Leader[]
  scope: ScopeCounts
  model: AtlasModel
  memory?: SlotMemory
  now?: number
}): WorldModel {
  const { project, quests, leaders, scope, model, memory } = input
  const now = input.now ?? Date.now()
  const holdCutoff = now - DAY_MS

  // 1. Group leaders of this project by normalized field key.
  const projectLeaders: Leader[] = []
  for (let i = 0; i < leaders.length; i++) {
    const l = leaders[i]!
    if (l.project === project.id) projectLeaders.push(l)
  }

  const leaderById = new Map<string, Leader>()
  const groups = new Map<string, Leader[]>()
  for (let i = 0; i < projectLeaders.length; i++) {
    const l = projectLeaders[i]!
    leaderById.set(l.id, l)
    const key = fieldKey(l.field)
    if (!key) continue
    let arr = groups.get(key)
    if (!arr) {
      arr = []
      groups.set(key, arr)
    }
    arr.push(l)
  }

  // Sort each field's leaders by earliest `at`, then `id` so founder and name are deterministic.
  type CityDraft = {
    key: string
    name: string
    founder: string
    founderAt: number
    allArchived: boolean
    leaders: string[]
    quests: Quest[]
    runningIds: string[]
    running: number
    waiting: number
    needs: number
    delivered: number
    slot: number
  }

  const drafts = new Map<string, CityDraft>()
  const allLeaderKeys = new Set<string>()
  for (const [key, list] of groups) {
    allLeaderKeys.add(key)
    list.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    const first = list[0]!
    drafts.set(key, {
      key,
      name: cleanField(first.field),
      founder: first.id,
      founderAt: first.at,
      allArchived: list.every(l => !!l.archived),
      leaders: list.map(l => l.id),
      quests: [],
      runningIds: [],
      running: 0,
      waiting: 0,
      needs: 0,
      delivered: 0,
      slot: -1,
    })
  }

  // 2. Collect non-stopped quests of this project and find which archived-only fields have unfinished quests.
  const projectQuests: Quest[] = []
  const unfinishedKeys = new Set<string>()
  for (let i = 0; i < quests.length; i++) {
    const q = quests[i]!
    if (q.project !== project.id || q.state === "stopped") continue
    projectQuests.push(q)
    if (q.state !== "delivered" && q.hero) {
      const hero = leaderById.get(q.hero)
      const key = hero ? fieldKey(hero.field) : ""
      if (key) unfinishedKeys.add(key)
    }
  }

  // Determine which cities are shown: active leaders, or archived-only leaders with at least one unfinished quest.
  const shownDrafts = new Map<string, CityDraft>()
  for (const [key, draft] of drafts) {
    if (!draft.allArchived || unfinishedKeys.has(key)) {
      shownDrafts.set(key, draft)
    }
  }

  // 3. Assign every non-stopped project quest to exactly one place (shown city or citadel).
  const placeOfQuest = new Map<string, string>()
  const citadelQuests: Quest[] = []
  for (let i = 0; i < projectQuests.length; i++) {
    const q = projectQuests[i]!
    const hero = q.hero ? leaderById.get(q.hero) : undefined
    const key = hero ? fieldKey(hero.field) : ""
    const target = key ? shownDrafts.get(key) : undefined
    if (target) {
      target.quests.push(q)
      if (q.state === "delivered") target.delivered++
      placeOfQuest.set(q.id, key)
    } else {
      citadelQuests.push(q)
    }
  }

  // 4. NEVER COUNT AGAIN: group scope.runningQuests, scope.waitingQuests and scope.needs by place.
  const runningQuestIds = new Set<string>()
  const waitingQuestIds = new Set<string>()
  const youQuestIds = new Set<string>()
  const needQuestIds = new Set<string>()

  for (let i = 0; i < scope.youQuests.length; i++) {
    youQuestIds.add(scope.youQuests[i]!.id)
  }

  let citadelRunning = 0
  const citadelRunningIds: string[] = []
  for (let i = 0; i < scope.runningQuests.length; i++) {
    const q = scope.runningQuests[i]!
    runningQuestIds.add(q.id)
    const key = placeOfQuest.get(q.id)
    const target = key ? shownDrafts.get(key) : undefined
    if (target) {
      target.running++
      target.runningIds.push(q.id)
    } else {
      citadelRunning++
      citadelRunningIds.push(q.id)
    }
  }

  let citadelWaiting = 0
  for (let i = 0; i < scope.waitingQuests.length; i++) {
    const q = scope.waitingQuests[i]!
    waitingQuestIds.add(q.id)
    const key = placeOfQuest.get(q.id)
    const target = key ? shownDrafts.get(key) : undefined
    if (target) target.waiting++
    else citadelWaiting++
  }

  let citadelNeeds = 0
  for (let i = 0; i < scope.needs.length; i++) {
    const n = scope.needs[i]!
    if (n.quest) needQuestIds.add(n.quest)
    const key = n.quest ? placeOfQuest.get(n.quest) : undefined
    const target = key ? shownDrafts.get(key) : undefined
    if (target) target.needs++
    else citadelNeeds++
  }

  // 5. Assign fixed slots using memory (preserving known keys, handling renames, surviving broken memory).
  const validMemory = new Map<string, { slot: number; founder: string }>()
  if (memory && typeof memory === "object") {
    const entries = Object.entries(memory).sort((a, b) => a[0].localeCompare(b[0]))
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]!
      if (!v || typeof v !== "object") continue
      if (typeof v.slot !== "number" || !Number.isInteger(v.slot) || v.slot < 0) continue
      if (typeof v.founder !== "string") continue
      validMemory.set(k, { slot: v.slot, founder: v.founder })
    }
  }

  const orderedDrafts = [...shownDrafts.values()].sort(
    (a, b) => a.founderAt - b.founderAt || a.founder.localeCompare(b.founder) || a.key.localeCompare(b.key),
  )

  const usedSlots = new Set<number>()

  // Pass 1: known keys keep their remembered slot (unless duplicate in broken memory).
  for (let i = 0; i < orderedDrafts.length; i++) {
    const d = orderedDrafts[i]!
    const mem = validMemory.get(d.key)
    if (mem && !usedSlots.has(mem.slot)) {
      d.slot = mem.slot
      usedSlots.add(mem.slot)
    }
  }

  // Pass 2: a new key whose founder had a remembered key that no longer has any Leader (renamed field).
  const orphanedByFounder = new Map<string, { key: string; slot: number }[]>()
  for (const [k, mem] of validMemory) {
    if (allLeaderKeys.has(k) || usedSlots.has(mem.slot)) continue
    let list = orphanedByFounder.get(mem.founder)
    if (!list) {
      list = []
      orphanedByFounder.set(mem.founder, list)
    }
    list.push({ key: k, slot: mem.slot })
  }
  for (const list of orphanedByFounder.values()) {
    list.sort((a, b) => a.slot - b.slot || a.key.localeCompare(b.key))
  }

  for (let i = 0; i < orderedDrafts.length; i++) {
    const d = orderedDrafts[i]!
    if (d.slot >= 0) continue
    const orphans = orphanedByFounder.get(d.founder)
    if (!orphans) continue
    for (let j = 0; j < orphans.length; j++) {
      const cand = orphans[j]!
      if (!usedSlots.has(cand.slot)) {
        d.slot = cand.slot
        usedSlots.add(cand.slot)
        break
      }
    }
  }

  // Pass 3: every remaining new city gets the lowest slot not used and not remembered.
  const blockedSlots = new Set<number>(usedSlots)
  for (const mem of validMemory.values()) blockedSlots.add(mem.slot)

  let nextSlot = 0
  for (let i = 0; i < orderedDrafts.length; i++) {
    const d = orderedDrafts[i]!
    if (d.slot >= 0) continue
    while (blockedSlots.has(nextSlot)) nextSlot++
    d.slot = nextSlot
    usedSlots.add(nextSlot)
    blockedSlots.add(nextSlot)
    nextSlot++
  }

  // 6. Sort quests within each place: needs me -> running -> waiting -> delivered (newest first).
  const questRank = (q: Quest): number => {
    if (needQuestIds.has(q.id) || youQuestIds.has(q.id)) return 0
    if (runningQuestIds.has(q.id)) return 1
    if (waitingQuestIds.has(q.id)) return 2
    return 3
  }
  const sortQuests = (list: Quest[]): Quest[] =>
    list.sort(
      (a, b) =>
        questRank(a) - questRank(b)
        || (b.ended ?? b.at) - (a.ended ?? a.at)
        || b.n - a.n
        || a.id.localeCompare(b.id),
    )

  const holdsFor = (sorted: readonly Quest[]): string[] => {
    const ids: string[] = []
    for (let i = 0; i < sorted.length; i++) {
      const q = sorted[i]!
      if (q.state !== "delivered" || (q.ended ?? q.at) >= holdCutoff) ids.push(q.id)
    }
    return ids
  }

  // 7. Build final City list (ordered by slot) and CitadelPlace.
  const cities: City[] = orderedDrafts
    .sort((a, b) => a.slot - b.slot)
    .map(d => {
      const sorted = sortQuests(d.quests)
      const eta = bestEtaFor(d.runningIds, model)
      const parties: Party[] = []
      let delivered: Party | undefined
      for (const q of sorted) {
        if (q.state === "delivered" && (delivered || parties.length)) continue
        const detail = model.byId[q.id]
        const hero = q.hero && leaderById.get(q.hero)
        if (!hero || detail?.kind !== "quest") continue
        const group: Party = {
          id: q.id, n: q.n, hero: hero.name, avatar: hero.avatar, state: q.state,
          title: detail.title, status: detail.sub, progress: detail.glance.progress, needs: detail.needs,
          workers: detail.state === "waiting" ? [] : detail.glance.now.filter(member => member.kind !== "ichor"),
        }
        if (q.state === "delivered") delivered = group
        else parties.push(group)
      }
      // Keep a working party on the caption while another quest awaits the owner.
      const party = parties.find(p => runningQuestIds.has(p.id)) ?? parties[0] ?? delivered
      return {
        id: `city:${d.key}`,
        key: d.key,
        name: d.name,
        slot: d.slot,
        founder: d.founder,
        tone: toneOf(d.needs, d.running),
        running: d.running,
        waiting: d.waiting,
        needs: d.needs,
        delivered: d.delivered,
        stage: cityStageFor(d.delivered),
        ...(eta !== undefined ? { eta } : {}),
        parties,
        ...(party && { party }),
        leaders: d.leaders,
        quests: sorted.map(q => q.id),
        holds: holdsFor(sorted),
      }
    })

  const sortedCitadelQuests = sortQuests(citadelQuests)
  const citadelEta = bestEtaFor(citadelRunningIds, model)

  const wishEntries: { id: string; at: number }[] = []
  for (const detail of Object.values(model.byId)) {
    if (detail.kind === "wish") wishEntries.push({ id: detail.id, at: detail.at })
  }
  wishEntries.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))

  const citadel: CitadelPlace = {
    name: `${project.name} Citadel`,
    tone: toneOf(citadelNeeds, citadelRunning),
    running: citadelRunning,
    waiting: citadelWaiting,
    needs: citadelNeeds,
    delivered: model.citadel.delivered,
    stuck: model.citadel.stuck,
    ...(citadelEta !== undefined ? { eta: citadelEta } : {}),
    quests: sortedCitadelQuests.map(q => q.id),
    wishes: wishEntries.map(w => w.id),
    holds: holdsFor(sortedCitadelQuests),
  }

  return { cities, citadel }
}

/** Returns updated slot memory, keeping reserved slots of hidden cities while dropping reclaimed/broken duplicates. */
export function remember(world: WorldModel, before?: SlotMemory): SlotMemory {
  const out: SlotMemory = {}
  const takenSlots = new Set<number>()
  for (let i = 0; i < world.cities.length; i++) {
    const c = world.cities[i]!
    out[c.key] = { slot: c.slot, founder: c.founder }
    takenSlots.add(c.slot)
  }
  if (before && typeof before === "object") {
    const entries = Object.entries(before).sort((a, b) => a[0].localeCompare(b[0]))
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i]!
      if (k in out) continue
      if (!v || typeof v !== "object") continue
      if (typeof v.slot !== "number" || !Number.isInteger(v.slot) || v.slot < 0) continue
      if (typeof v.founder !== "string") continue
      if (takenSlots.has(v.slot)) continue
      out[k] = { slot: v.slot, founder: v.founder }
      takenSlots.add(v.slot)
    }
  }
  return out
}

// ============================================================================
// Screen-reader plain words
// ============================================================================

function etaWords(eta: string): string {
  const s = eta.trim()
  if (s.startsWith("~")) return `Next live in about ${s.slice(1).trim()}.`
  if (s.startsWith("<")) return `Next live in under ${s.slice(1).trim()}.`
  return `Next live in ${s}.`
}

/** Plain sentence describing a city or citadel for screen readers. */
export function placeWords(place: { needs: number; running: number; waiting: number; eta?: string }): string {
  const parts: string[] = []
  if (place.needs > 0) parts.push(place.needs === 1 ? "1 needs you" : `${place.needs} need you`)
  if (place.running > 0) parts.push(`${place.running} running`)
  if (place.waiting > 0) parts.push(`${place.waiting} waiting`)
  if (!parts.length) return place.eta ? etaWords(place.eta) : "Nothing happens here now."
  const head = `${parts.join(", ")}.`
  return place.eta ? `${head} ${etaWords(place.eta)}` : head
}

// ============================================================================
// Pure layout engine (cards, wrapping, fit, gutter roads)
// ============================================================================

export function citadelCaption(delivered: number, stuck: number): { text: string; damaged: boolean } {
  const s = Math.max(0, stuck)
  const d = Math.max(0, delivered)
  if (s > 0) return { text: `${s} stuck`, damaged: true }
  return { text: `${d} delivered`, damaged: false }
}

export function wrapName(name: string, maxW: number, font: number): { lines: string[]; brokeWord: boolean } {
  const clean = name.replace(/\s+/g, " ").trim()
  if (!clean) return { lines: [], brokeWord: false }
  const limit = Math.max(font, maxW)
  const words = clean.split(" ")
  const lines: string[] = []
  let current = ""
  let brokeWord = false

  const pushBroken = (word: string) => {
    brokeWord = true
    let chunk = ""
    for (const ch of word) {
      const next = chunk + ch
      if (chunk && textWidth(next, font) > limit) {
        lines.push(chunk)
        chunk = ch
      } else {
        chunk = next
      }
    }
    if (chunk) current = chunk
  }

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (!current) {
      if (textWidth(w, font) <= limit) current = w
      else pushBroken(w)
    } else {
      const joined = `${current} ${w}`
      if (textWidth(joined, font) <= limit) {
        current = joined
      } else {
        lines.push(current)
        current = ""
        if (textWidth(w, font) <= limit) current = w
        else pushBroken(w)
      }
    }
  }
  if (current) lines.push(current)
  return { lines, brokeWord }
}

function shortEta(eta: string): string {
  return eta.replace(/\s+min$/, "m")
}

function buildNumberParts(
  place: { needs: number; running: number; waiting: number; eta?: string },
  size: "tight" | "normal",
): NumberPart[] {
  const parts: NumberPart[] = []
  if (place.needs > 0) {
    parts.push({
      kind: "needs",
      text: size === "tight" ? String(place.needs) : (place.needs === 1 ? "1 needs you" : `${place.needs} need you`),
    })
  }
  if (place.running > 0) {
    parts.push({
      kind: "running",
      text: size === "tight" ? String(place.running) : `${place.running} running`,
    })
  }
  if (place.waiting > 0) {
    parts.push({
      kind: "waiting",
      text: size === "tight" ? String(place.waiting) : `${place.waiting} waiting`,
    })
  }
  if (place.eta) {
    parts.push({
      kind: "eta",
      text: size === "tight" ? shortEta(place.eta) : `Next live ${place.eta}`,
    })
  }
  return parts
}

type MeasuredPart = { part: NumberPart; width: number }

function wrapNumbers(parts: MeasuredPart[], maxW: number, gap: number): NumberPart[][] {
  const rows: NumberPart[][] = []
  let row: NumberPart[] = []
  let used = 0
  for (const { part, width } of parts) {
    if (row.length && used + gap + width > maxW) {
      rows.push(row)
      row = []
      used = 0
    }
    used += (row.length ? gap : 0) + width
    row.push(part)
  }
  if (row.length) rows.push(row)
  return rows
}

function fmtCoord(n: number): string {
  const r = Math.round(n * 10) / 10
  return Number.isInteger(r) ? String(r) : String(r)
}

type Placement = {
  nameLines: string[]
  captionLines: string[]
  numbers: NumberPart[][]
  brokeWord: boolean
  width: number
  textH: number
  height: number
}

type MeasuredCard = {
  border: number
  side?: Placement
  stacked: Placement
}

type PlanAttempt = {
  size: WorldLayout["size"]
  metrics: CardMetrics
  zTarget: number
  gapX: number
  gapY: number
  padX: number
  padY: number
  inX: number
  inY: number
  artGapX: number
  artGapY: number
  artW: number
  artH: number
  colW: number
  worldW: number
  maxAbsRow: number
  rowCount: number
  minRowH: number[]
  minTotalH: number
  fitsWhole: boolean
  brokeWords: number
  measuredCities: { city: City; col: -1 | 0 | 1; row: number; card: MeasuredCard }[]
  citadel: MeasuredCard
  citadelName: string
}

function measureAttempt(
  world: WorldModel,
  stageW: number,
  availH: number,
  maxAbsRow: number,
  size: WorldLayout["size"],
  font: number,
  zTarget: number,
  compact = false,
): PlanAttempt {
  const normal = size === "normal"
  const gapX = compact ? 3 : normal ? 12 : 8
  // Seven rows share the space left by the phone header, composer and controls.
  const gapY = compact ? 2 : gapX
  const padX = compact ? 2 : normal ? 12 : 4
  const padY = compact ? 1 : padX
  const inX = compact ? 1 : normal ? 8 : 3
  const inY = compact ? 1 : normal ? 6 : 3
  const artGapX = compact ? 1 : normal ? 8 : 4
  // Bold glyphs can rise two pixels above their line box. Keep a pixel clear.
  const artGapY = compact ? 3 : artGapX
  const metrics = {
    font,
    lineH: compact ? font + 1 : Math.ceil(font * (normal ? 1.25 : 1.125)),
    rowGap: compact ? 1 : normal ? 4 : 2,
    partGap: compact ? 2 : normal ? 10 : 7,
    iconGap: compact ? 1 : 3,
    iconSize: 12,
  }
  const { lineH, rowGap, partGap, iconGap, iconSize } = metrics
  const minCard = Math.ceil(44 / zTarget)
  // Keep even an indivisible time with its glyph. If it needs more than a
  // column, this attempt cannot open whole, but remains safe for panning.
  let colW = Math.max(minCard, Math.floor((stageW / zTarget - 2 * padX - 2 * gapX) / 3))
  function prepare(place: City | CitadelPlace) {
    const border = place.tone === "you" ? 2 : 1
    const caption = "stuck" in place ? citadelCaption(place.delivered, place.stuck).text : ""
    let widest = 0
    const parts = buildNumberParts(place, size).map(part => {
      const width = iconSize + iconGap + textWidth(part.text, font)
      widest = Math.max(widest, width)
      return { part, width }
    })
    colW = Math.max(colW, Math.ceil(widest) + 2 * (inX + border))
    return { heading: place.name, caption, border, parts, widest }
  }
  const center = prepare(world.citadel)
  const cities = world.cities.map(prepare)
  const worldW = 2 * padX + 3 * colW + 2 * gapX
  const artW = normal ? Math.min(56, Math.max(36, Math.round(colW * 0.22))) : 24
  const artH = Math.round(artW * 0.75)
  const rowCount = maxAbsRow * 2 + 1
  const minRowH = new Array<number>(rowCount).fill(minCard)

  function measure({ heading, caption, parts, border, widest }: ReturnType<typeof prepare>, row: number): MeasuredCard {
    const inner = colW - 2 * (border + inX)
    const sideW = inner - artW - artGapX
    function placement(width: number, stacked: boolean): Placement {
      const name = wrapName(heading, width, font)
      const status = caption ? wrapName(caption, width, font) : undefined
      const captionLines = status?.lines ?? []
      const numbers = wrapNumbers(parts, width, partGap)
      const gaps = numbers.length + (status ? 1 : 0)
      const textH = (name.lines.length + captionLines.length + numbers.length) * lineH + gaps * rowGap
      const height = 2 * (border + inY) + (stacked ? artH + artGapY + textH : Math.max(artH, textH))
      return {
        nameLines: name.lines, captionLines, brokeWord: name.brokeWord || !!status?.brokeWord,
        numbers, width, textH, height,
      }
    }
    const stacked = placement(inner, true)
    const side = sideW >= Math.max(2 * font, widest) ? placement(sideW, false) : undefined
    const best = side && side.height < stacked.height ? side : stacked
    const index = row + maxAbsRow
    minRowH[index] = Math.max(minRowH[index]!, best.height)
    return { border, side, stacked }
  }

  const citadel = measure(center, 0)
  const measuredCities = world.cities.map((city, i) => {
    const { col, row } = slotAt(city.slot)
    return { city, col, row, card: measure(cities[i]!, row) }
  })
  const minTotalH = padY * 2 + minRowH.reduce((sum, h) => sum + h, 0) + (rowCount - 1) * gapY
  const fitsWhole = worldW * zTarget <= stageW && minTotalH * zTarget <= availH
  const plan: PlanAttempt = {
    size, metrics, zTarget, gapX, gapY, padX, padY, inX, inY, artGapX, artGapY, artW, artH,
    colW, worldW, maxAbsRow, rowCount, minRowH, minTotalH, fitsWhole, brokeWords: 0, measuredCities, citadel,
    citadelName: center.heading,
  }
  // Score the placement that will actually be drawn. Extra row height can
  // move a heading from beside the picture to the full width below it.
  if (fitsWhole) {
    const heights = rowHeights(plan, availH, true)
    if (placementAt(citadel, heights[maxAbsRow]!).brokeWord) plan.brokeWords++
    for (const { card, row } of measuredCities) {
      if (placementAt(card, heights[row + maxAbsRow]!).brokeWord) plan.brokeWords++
    }
  }
  return plan
}

function placementAt({ side, stacked }: MeasuredCard, height: number): Placement {
  return side && stacked.height > height ? side : stacked
}

function placeCard(plan: PlanAttempt, card: MeasuredCard, box: Box) {
  const { border, stacked } = card
  const inset = border + plan.inY
  const chosen = placementAt(card, box.h)
  const above = chosen === stacked
  const { nameLines, captionLines, numbers, width, textH } = chosen
  const room = box.h - 2 * inset - textH - plan.artGapY
  const w = above ? Math.min(96, width, Math.floor(room * 4 / 3)) : plan.artW
  const h = above ? Math.round(w * 0.75) : plan.artH
  const y = Math.floor((box.h - h - (above ? plan.artGapY + textH : 0)) / 2)
  const art = { x: above ? Math.floor((box.w - w) / 2) : border + plan.inX, y, w, h }
  const body = {
    x: above ? border + plan.inX : art.x + w + plan.artGapX,
    y: above ? art.y + h + plan.artGapY : Math.floor((box.h - textH) / 2),
    w: width,
    h: textH,
  }
  return { captionLines, layout: { ...plan.metrics, box, border, art, body, nameLines, numbers } }
}

function rowHeights(plan: PlanAttempt, availH: number, whole: boolean) {
  const { size, zTarget, colW, maxAbsRow, rowCount, minRowH } = plan

  // Grow rows to share out remaining vertical room when whole, without exceeding availH / zTarget.
  const rowH = minRowH.slice()
  if (whole) {
    const targetH = Math.floor(availH / zTarget)
    const maxRowCap = size === "normal" ? 184 : 140
    let remaining = Math.max(0, targetH - plan.minTotalH)
    if (remaining > 0) {
      // Distribute evenly across rows that are still below maxRowCap.
      for (let pass = 0; pass < 4 && remaining > 0; pass++) {
        let growable = 0
        for (let r = 0; r < rowCount; r++) if (rowH[r]! < maxRowCap) growable++
        if (!growable) break
        const share = Math.floor(remaining / growable)
        if (share <= 0) {
          for (let r = 0; r < rowCount && remaining > 0; r++) {
            if (rowH[r]! < maxRowCap) {
              rowH[r] = rowH[r]! + 1
              remaining--
            }
          }
          break
        }
        for (let r = 0; r < rowCount; r++) {
          if (rowH[r]! < maxRowCap) {
            const add = Math.min(share, maxRowCap - rowH[r]!)
            rowH[r] = rowH[r]! + add
            remaining -= add
          }
        }
      }
    }
    // Use spare space for long headings after the ordinary rows reach their caps.
    // Reserve at the largest font and border so status changes keep the same slots.
    if (remaining > 0) {
      const width = colW - 2 * (plan.inX + 2)
      const extraLines = Math.max(0, wrapName(plan.citadelName, width, 16).lines.length - 2)
      const cap = maxRowCap + extraLines * (size === "normal" ? 20 : 18)
      const height = rowH[maxAbsRow]!
      rowH[maxAbsRow] = height + Math.min(remaining, Math.max(0, cap - height))
    }
  }

  return rowH
}

function finalizePlan(plan: PlanAttempt, stageW: number, availH: number, whole: boolean, spread: boolean): WorldLayout {
  const { size, zTarget, padX, padY, colW, maxAbsRow, rowCount } = plan
  const { gapX, gapY } = spread ? gridSpacing(plan) : plan
  const worldW = plan.worldW + 2 * (gapX - plan.gapX)
  const rowH = rowHeights(plan, availH, whole)

  // Compute Y offsets for each row.
  const rowY = new Array<number>(rowCount)
  let curY = padY
  for (let r = 0; r < rowCount; r++) {
    rowY[r] = curY
    curY += rowH[r]! + (r < rowCount - 1 ? gapY : 0)
  }
  const worldH = curY + padY

  // Column X offsets for col = -1, 0, +1.
  const colX = (col: -1 | 0 | 1): number => padX + (col + 1) * (colW + gapX)

  const boxAt = (col: -1 | 0 | 1, row: number): Box => ({
    x: colX(col), y: rowY[row + maxAbsRow]!, w: colW, h: rowH[row + maxAbsRow]!,
  })
  const citBox = boxAt(0, 0)
  const center = placeCard(plan, plan.citadel, citBox)
  const cityLayouts = plan.measuredCities.map(({ city, col, row, card }) => {
    const { layout } = placeCard(plan, card, boxAt(col, row))
    return { ...layout, id: city.id }
  })

  // Build straight gutter-only roads from citadel to each city; roads share trunks and never cross or touch other cards.
  const cx = citBox.x + citBox.w / 2
  const cyBottom = citBox.y + citBox.h
  const yTrunk = cyBottom + gapY / 2
  const xLeft = colX(-1) + colW + gapX / 2
  const xRight = colX(0) + colW + gapX / 2

  const roads: RoadLayout[] = []
  for (let i = 0; i < plan.measuredCities.length; i++) {
    const mc = plan.measuredCities[i]!
    const b = cityLayouts[i]!.box
    const midY = b.y + b.h / 2
    let d: string

    if (mc.col === -1) {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(xLeft)} ${fmtCoord(yTrunk)} L ${fmtCoord(xLeft)} ${fmtCoord(midY)} L ${fmtCoord(b.x + b.w)} ${fmtCoord(midY)}`
    } else if (mc.col === 1) {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(midY)} L ${fmtCoord(b.x)} ${fmtCoord(midY)}`
    } else if (mc.row === 1) {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(cx)} ${fmtCoord(b.y)}`
    } else {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(midY)} L ${fmtCoord(b.x + b.w)} ${fmtCoord(midY)}`
    }

    roads.push({ id: mc.city.id, d, tone: mc.city.tone })
  }

  // A larger grid can need panning even when its measured cards fit whole.
  if (spread && (worldW * zTarget > stageW || worldH * zTarget > availH)) whole = false
  // Compute initial camera transform `fit`.
  let fit: { x: number; y: number; z: number }
  if (whole) {
    // Use the same scale that set the minimum card size and the row budget.
    const z = zTarget
    fit = {
      x: Math.round(((stageW - worldW * z) / 2) * 100) / 100,
      y: Math.round(((availH - worldH * z) / 2) * 100) / 100,
      z,
    }
  } else {
    const z = zTarget
    const citCx = citBox.x + citBox.w / 2
    const citCy = citBox.y + citBox.h / 2
    fit = {
      x: Math.round((stageW / 2 - citCx * z) * 100) / 100,
      y: Math.round((availH / 2 - citCy * z) * 100) / 100,
      z,
    }
  }

  return {
    width: worldW,
    height: worldH,
    size,
    whole,
    fit,
    citadel: { ...center.layout, captionLines: center.captionLines },
    cities: cityLayouts,
    roads,
  }
}

/** Computes world coordinates, cards, gutter roads, and initial fit transform for the stage. */
export function worldLayout(world: WorldModel, stage: { width: number; height: number }): WorldLayout {
  return planGrid(world, stage, false)
}

/** The Atlas can pan beyond the measured three-column frame. */
export function renderedGrid(world: WorldModel, stage: { width: number; height: number }): WorldLayout {
  return planGrid(world, stage, world.cities.length > 1)
}

function planGrid(world: WorldModel, stage: { width: number; height: number }, spread: boolean): WorldLayout {
  const stageW = Math.max(160, stage.width)
  const rawAvailH = stage.height - CONTROLS_H
  const availH = Math.max(44, rawAvailH)
  const canFitStage = rawAvailH >= 44 && stage.width >= 160

  let maxAbsRow = 1
  for (let i = 0; i < world.cities.length; i++) {
    const r = Math.abs(slotAt(world.cities[i]!.slot).row)
    if (r > maxAbsRow) maxAbsRow = r
  }

  if (canFitStage) {
    let fallback: PlanAttempt | undefined
    for (const size of ["normal", "tight"] as const) {
      if (size === "normal" && stageW < 560) continue
      for (const font of [16, 15, 14, 13, 12]) {
        const attempt = measureAttempt(world, stageW, availH, maxAbsRow, size, font, 1)
        if (!attempt.fitsWhole) continue
        if (!attempt.brokeWords) return finalizePlan(attempt, stageW, availH, true, spread)
        if (!fallback || attempt.brokeWords < fallback.brokeWords) fallback = attempt
      }
    }

    // Spend less space on gaps before shrinking the map. Scale up the
    // minimum card and type together so both survive the final transform.
    for (const font of [12, 13, 14, 15, 16, 18]) {
      const attempt = measureAttempt(world, stageW, availH, maxAbsRow, "tight", font, 12 / font, true)
      if (!attempt.fitsWhole) continue
      if (!attempt.brokeWords) return finalizePlan(attempt, stageW, availH, true, spread)
      if (!fallback || attempt.brokeWords < fallback.brokeWords) fallback = attempt
    }
    if (fallback) return finalizePlan(fallback, stageW, availH, true, spread)
  }

  // Cannot fit whole with >= 12 px text: lay out at readable 12 px and center on the citadel.
  const fallbackSize: "tight" | "normal" = stageW >= 560 ? "normal" : "tight"
  const unzoomed = measureAttempt(world, stageW, availH, maxAbsRow, fallbackSize, 12, 1)
  return finalizePlan(unzoomed, stageW, availH, false, spread)
}
