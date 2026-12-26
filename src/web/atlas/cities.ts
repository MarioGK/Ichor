/**
 * Pure world-of-cities model and layout for a God's Blood Atlas:
 * sorts quests into cities by Leader field, keeps every city's slot fixed across updates,
 * computes non-overlapping cards and gutter-only non-crossing roads, and formats screen-reader words.
 * Pure TypeScript only — zero UI framework imports and zero runtime host globals.
 */
import type { Leader, Project, Quest } from "../../types.ts"
import type { ScopeCounts } from "../counts.ts"
import type { CityStage } from "../game/sigil/city.ts"
import type { AtlasModel } from "./model.ts"

export type CityTone = "you" | "run" | "calm"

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
  leaders: string[]
  quests: string[]
  holds: string[]
}

export type CitadelPlace = {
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

export type CityLayout = {
  id: string
  box: Box
  art: Box
  nameLines: string[]
  numbers: NumberPart[][]
  font: number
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
  citadel: { box: Box; art: Box; numbers: NumberPart[][]; font: number }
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

function charEm(ch: string): number {
  if (ch === " ") return 0.34
  if (ch === "W" || ch === "M") return 0.95
  if (ch === "w" || ch === "m") return 0.86
  if (ch >= "A" && ch <= "Z") return 0.75
  if (ch === "i" || ch === "l" || ch === "I" || ch === "!" || ch === "." || ch === "," || ch === ":" || ch === ";" || ch === "|") return 0.38
  if (ch === "t" || ch === "f" || ch === "r" || ch === "j" || ch === "-") return 0.48
  const code = ch.charCodeAt(0)
  if (code > 0x2e7f) return 1.0
  if (code > 127) return 0.68
  return 0.62
}

function textWidth(text: string, font: number): number {
  let em = 0
  for (let i = 0; i < text.length; i++) em += charEm(text[i]!)
  return em * font
}

function wrapName(name: string, maxW: number, font: number): { lines: string[]; brokeWord: boolean } {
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

function wrapNumbers(
  parts: readonly NumberPart[],
  maxW: number,
  font: number,
  size: "tight" | "normal",
): NumberPart[][] {
  if (!parts.length) return []
  const iconW = size === "tight" ? 14 : 0 // 11 px icon + 3 px gap
  const gap = size === "tight" ? 4 : 10
  const lines: NumberPart[][] = []
  let line: NumberPart[] = []
  let lineW = 0
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!
    const pw = iconW + textWidth(p.text, font)
    if (!line.length) {
      line.push(p)
      lineW = pw
    } else if (lineW + gap + pw <= maxW) {
      line.push(p)
      lineW += gap + pw
    } else {
      lines.push(line)
      line = [p]
      lineW = pw
    }
  }
  if (line.length) lines.push(line)
  return lines
}

function fmtCoord(n: number): string {
  const r = Math.round(n * 10) / 10
  return Number.isInteger(r) ? String(r) : String(r)
}

type TightMode = "art-top" | "art-bottom"

type MeasuredCity = {
  city: City
  col: -1 | 0 | 1
  row: number
  minH: number
  nameLines: string[]
  numbers: NumberPart[][]
  parts: NumberPart[]
  brokeWord: boolean
  tightMode: TightMode
  sideArtW: number
  sideArtH: number
}

type PlanAttempt = {
  size: "tight" | "normal"
  font: number
  zTarget: number
  gapX: number
  gapY: number
  padX: number
  padY: number
  inX: number
  inY: number
  vGap: number
  hGap: number
  lineH: number
  minCardH: number
  colW: number
  worldW: number
  maxAbsRow: number
  rowCount: number
  minRowH: number[]
  minTotalH: number
  zFit: number
  fitsWhole: boolean
  brokeWords: number
  measuredCities: MeasuredCity[]
  citadelParts: NumberPart[]
  citadelNumbers: NumberPart[][]
  citadelMinH: number
  citadelArtW: number
  citadelArtH: number
}

function measureAttempt(
  world: WorldModel,
  stageW: number,
  availH: number,
  maxAbsRow: number,
  size: "tight" | "normal",
  font: number,
  zTarget: number,
): PlanAttempt {
  const rowCount = maxAbsRow * 2 + 1
  const gapX = size === "normal" ? 12 : 8
  const gapY = size === "normal" ? 12 : 8
  const padX = size === "normal" ? 12 : 4
  const padY = size === "normal" ? 12 : 4
  const inX = size === "normal" ? 8 : 3
  const inY = size === "normal" ? 6 : 3
  const vGap = size === "normal" ? 4 : 2
  const hGap = size === "normal" ? 8 : 4
  const lineH = size === "normal" ? Math.ceil(font * 1.25) : Math.ceil(font * 1.125)
  const minCardH = size === "tight" && zTarget < 1 ? Math.max(44, Math.ceil(font * 3)) : 44

  const worldTargetW = Math.floor(stageW / zTarget)
  const colW = Math.max(44, Math.floor((worldTargetW - 2 * padX - 2 * gapX) / 3))
  const worldW = 2 * padX + 3 * colW + 2 * gapX
  const innerW = Math.max(24, colW - 2 * inX)

  const minRowH = new Array<number>(rowCount).fill(minCardH)
  const measuredCities: MeasuredCity[] = []
  let brokeWords = 0

  const tightArtH = 18
  const tightArtW = 24
  const normalArtW = Math.min(56, Math.max(36, Math.round(colW * 0.22)))
  const normalArtH = Math.min(72, Math.round(normalArtW * 0.75))

  for (let i = 0; i < world.cities.length; i++) {
    const city = world.cities[i]!
    const pos = slotAt(city.slot)
    const parts = buildNumberParts(city, size)

    if (size === "tight") {
      // Compare Placement 1 (art beside name, numbers full-width below) vs Placement 2 (name full-width, art beside numbers).
      const nameW1 = Math.max(24, innerW - tightArtW - hGap)
      const w1 = wrapName(city.name, nameW1, font)
      const n1 = wrapNumbers(parts, innerW, font, "tight")
      const topH1 = Math.max(tightArtH, w1.lines.length * lineH)
      const h1 = Math.max(minCardH, inY * 2 + topH1 + (n1.length ? vGap + n1.length * lineH : 0))

      const w2 = wrapName(city.name, innerW, font)
      const numW2 = Math.max(24, innerW - tightArtW - hGap)
      const n2 = wrapNumbers(parts, numW2, font, "tight")
      const botH2 = Math.max(tightArtH, n2.length * lineH)
      const h2 = Math.max(minCardH, inY * 2 + w2.lines.length * lineH + vGap + botH2)

      // Prefer avoiding mid-word breaks; otherwise pick the shorter card.
      const use2 = (w1.brokeWord && !w2.brokeWord) || (w1.brokeWord === w2.brokeWord && h2 < h1)
      const chosenW = use2 ? w2 : w1
      const chosenN = use2 ? n2 : n1
      const minH = use2 ? h2 : h1
      if (chosenW.brokeWord) brokeWords++

      const rIdx = pos.row + maxAbsRow
      if (minH > minRowH[rIdx]!) minRowH[rIdx] = minH
      measuredCities.push({
        city,
        col: pos.col,
        row: pos.row,
        minH,
        nameLines: chosenW.lines,
        numbers: chosenN,
        parts,
        brokeWord: chosenW.brokeWord,
        tightMode: use2 ? "art-bottom" : "art-top",
        sideArtW: tightArtW,
        sideArtH: tightArtH,
      })
    } else {
      const textW = Math.max(60, innerW - normalArtW - hGap)
      const wrapped = wrapName(city.name, textW, font)
      const nums = wrapNumbers(parts, textW, font, "normal")
      const textH = wrapped.lines.length * lineH + (nums.length ? vGap + nums.length * lineH : 0)
      const minH = Math.max(minCardH, inY * 2 + Math.max(normalArtH, textH))
      if (wrapped.brokeWord) brokeWords++

      const rIdx = pos.row + maxAbsRow
      if (minH > minRowH[rIdx]!) minRowH[rIdx] = minH
      measuredCities.push({
        city,
        col: pos.col,
        row: pos.row,
        minH,
        nameLines: wrapped.lines,
        numbers: nums,
        parts,
        brokeWord: wrapped.brokeWord,
        tightMode: "art-top",
        sideArtW: normalArtW,
        sideArtH: normalArtH,
      })
    }
  }

  // Citadel at (col: 0, row: 0)
  const citadelParts = buildNumberParts(world.citadel, size)
  const cArtW = size === "normal" ? normalArtW : tightArtW
  const cArtH = size === "normal" ? normalArtH : tightArtH
  const cNumW = Math.max(24, innerW - cArtW - hGap)
  const citadelNumbers = wrapNumbers(citadelParts, cNumW, font, size)
  const citadelMinH = Math.max(minCardH, inY * 2 + Math.max(cArtH, citadelNumbers.length * lineH))
  if (citadelMinH > minRowH[maxAbsRow]!) minRowH[maxAbsRow] = citadelMinH

  let sumRowH = 0
  for (let i = 0; i < rowCount; i++) sumRowH += minRowH[i]!
  const minTotalH = padY * 2 + sumRowH + (rowCount - 1) * gapY

  const zFit = Math.min(stageW / worldW, availH / minTotalH, 1)
  const fitsWhole = availH > 0 && stageW > 0 && font * zFit >= 12 - 1e-9

  return {
    size,
    font,
    zTarget,
    gapX,
    gapY,
    padX,
    padY,
    inX,
    inY,
    vGap,
    hGap,
    lineH,
    minCardH,
    colW,
    worldW,
    maxAbsRow,
    rowCount,
    minRowH,
    minTotalH,
    zFit,
    fitsWhole,
    brokeWords,
    measuredCities,
    citadelParts,
    citadelNumbers,
    citadelMinH,
    citadelArtW: cArtW,
    citadelArtH: cArtH,
  }
}

function finalizePlan(plan: PlanAttempt, stageW: number, availH: number, whole: boolean): WorldLayout {
  const {
    size, font, zTarget, gapX, gapY, padX, padY, inX, inY, vGap, lineH,
    colW, worldW, maxAbsRow, rowCount, minRowH,
  } = plan
  const innerW = Math.max(24, colW - 2 * inX)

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
  }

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

  // Finalize citadel box and art.
  const citRowIdx = maxAbsRow
  const citH = rowH[citRowIdx]!
  const citBox: Box = { x: colX(0), y: rowY[citRowIdx]!, w: colW, h: citH }
  const citFullNums = wrapNumbers(plan.citadelParts, innerW, font, size)
  const citFullNumsH = citFullNums.length * lineH
  const citAvailTopArtH = citH - inY * 2 - (citFullNumsH > 0 ? vGap + citFullNumsH : 0)
  let citArt: Box
  let citNumbers: NumberPart[][]
  if (citAvailTopArtH >= (size === "normal" ? 32 : 20)) {
    const maxArtH = Math.min(72, Math.floor(citAvailTopArtH))
    const artW = Math.min(96, Math.min(innerW, Math.round(maxArtH * 4 / 3)))
    const artH = Math.max(18, Math.min(maxArtH, Math.round(artW * 3 / 4)))
    const artY = citFullNumsH > 0 ? inY : Math.round((citH - artH) / 2)
    citArt = { x: Math.floor((colW - artW) / 2), y: Math.max(0, artY), w: artW, h: artH }
    citNumbers = citFullNums
  } else {
    const artH = Math.max(18, Math.min(72, Math.min(citH - inY * 2, plan.citadelArtH)))
    const artW = Math.min(96, plan.citadelArtW)
    citArt = { x: inX, y: Math.max(0, Math.round((citH - artH) / 2)), w: artW, h: artH }
    citNumbers = plan.citadelNumbers
  }

  // Finalize each city box, art, nameLines, and numbers.
  const cityLayouts: CityLayout[] = []
  const cityBoxById = new Map<string, { box: Box; col: -1 | 0 | 1; row: number; tone: CityTone }>()

  for (let i = 0; i < plan.measuredCities.length; i++) {
    const mc = plan.measuredCities[i]!
    const rIdx = mc.row + maxAbsRow
    const h = rowH[rIdx]!
    const box: Box = { x: colX(mc.col), y: rowY[rIdx]!, w: colW, h }
    cityBoxById.set(mc.city.id, { box, col: mc.col, row: mc.row, tone: mc.city.tone })

    // Check if there is enough vertical room to place the building cleanly above the text.
    const fullName = wrapName(mc.city.name, innerW, font)
    const fullNums = wrapNumbers(mc.parts, innerW, font, size)
    const fullTextH = fullName.lines.length * lineH + (fullNums.length ? vGap + fullNums.length * lineH : 0)
    const availTopArtH = h - inY * 2 - vGap - fullTextH
    const topThreshold = size === "normal" ? 36 : 24

    let art: Box
    let nameLines: string[]
    let numbers: NumberPart[][]

    if (availTopArtH >= topThreshold) {
      const maxArtH = Math.min(72, Math.floor(availTopArtH))
      const artW = Math.min(96, Math.min(innerW, Math.round(maxArtH * 4 / 3)))
      const artH = Math.max(18, Math.min(maxArtH, Math.round(artW * 3 / 4)))
      art = { x: Math.floor((colW - artW) / 2), y: inY, w: artW, h: artH }
      nameLines = fullName.lines
      numbers = fullNums
    } else if (size === "normal") {
      const maxSideH = Math.min(72, Math.max(18, h - inY * 2))
      const artW = Math.min(96, mc.sideArtW)
      const artH = Math.max(18, Math.min(maxSideH, Math.round(artW * 3 / 4)))
      art = { x: inX, y: Math.max(0, Math.round((h - artH) / 2)), w: artW, h: artH }
      nameLines = mc.nameLines
      numbers = mc.numbers
    } else if (mc.tightMode === "art-top") {
      const topAreaH = Math.max(mc.sideArtH, mc.nameLines.length * lineH)
      const artW = mc.sideArtW
      const artH = Math.max(18, Math.min(72, Math.min(h - inY * 2, mc.sideArtH)))
      const artY = inY + Math.max(0, Math.floor((topAreaH - artH) / 2))
      art = { x: inX, y: Math.min(h - artH, Math.max(0, artY)), w: artW, h: artH }
      nameLines = mc.nameLines
      numbers = mc.numbers
    } else {
      const nameH = mc.nameLines.length * lineH
      const botStart = inY + nameH + vGap
      const botAreaH = Math.max(mc.sideArtH, h - botStart - inY)
      const artW = mc.sideArtW
      const artH = Math.max(18, Math.min(72, Math.min(h - botStart, mc.sideArtH)))
      const artY = botStart + Math.max(0, Math.floor((botAreaH - artH) / 2))
      art = { x: inX, y: Math.min(h - artH, Math.max(0, artY)), w: artW, h: artH }
      nameLines = mc.nameLines
      numbers = mc.numbers
    }

    cityLayouts.push({
      id: mc.city.id,
      box,
      art,
      nameLines,
      numbers,
      font,
    })
  }

  // Build straight gutter-only roads from citadel to each city; roads share trunks and never cross or touch other cards.
  const cx = citBox.x + citBox.w / 2
  const cyBottom = citBox.y + citBox.h
  const yTrunk = cyBottom + gapY / 2
  const xLeft = colX(-1) + colW + gapX / 2
  const xRight = colX(0) + colW + gapX / 2

  const roads: RoadLayout[] = []
  for (let i = 0; i < plan.measuredCities.length; i++) {
    const mc = plan.measuredCities[i]!
    const info = cityBoxById.get(mc.city.id)!
    const b = info.box
    const midY = b.y + b.h / 2
    let d: string

    if (info.col === -1) {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(xLeft)} ${fmtCoord(yTrunk)} L ${fmtCoord(xLeft)} ${fmtCoord(midY)} L ${fmtCoord(b.x + b.w)} ${fmtCoord(midY)}`
    } else if (info.col === 1) {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(midY)} L ${fmtCoord(b.x)} ${fmtCoord(midY)}`
    } else if (info.row === 1) {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(cx)} ${fmtCoord(b.y)}`
    } else {
      d = `M ${fmtCoord(cx)} ${fmtCoord(cyBottom)} L ${fmtCoord(cx)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(yTrunk)} L ${fmtCoord(xRight)} ${fmtCoord(midY)} L ${fmtCoord(b.x + b.w)} ${fmtCoord(midY)}`
    }

    roads.push({ id: mc.city.id, d, tone: info.tone })
  }

  // Compute initial camera transform `fit`.
  let fit: { x: number; y: number; z: number }
  if (whole) {
    const z = Math.min(stageW / worldW, availH / worldH, 1)
    fit = {
      x: Math.round(((stageW - worldW * z) / 2) * 100) / 100,
      y: Math.round(((availH - worldH * z) / 2) * 100) / 100,
      z,
    }
  } else {
    const z = Math.min(1, 12 / font)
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
    citadel: {
      box: citBox,
      art: citArt,
      numbers: citNumbers,
      font,
    },
    cities: cityLayouts,
    roads,
  }
}

/** Computes world coordinates, cards, gutter roads, and initial fit transform for the stage. */
export function worldLayout(world: WorldModel, stage: { width: number; height: number }): WorldLayout {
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
    // 1. Wide stages: prefer "normal" at zoom 1 with the largest clean font (16 down to 12).
    if (stageW >= 560) {
      let fallbackNormal: PlanAttempt | undefined
      for (const font of [16, 15, 14, 13, 12]) {
        const attempt = measureAttempt(world, stageW, availH, maxAbsRow, "normal", font, 1)
        if (attempt.minTotalH <= availH && attempt.worldW <= stageW) {
          if (attempt.brokeWords === 0) return finalizePlan(attempt, stageW, availH, true)
          if (!fallbackNormal) fallbackNormal = attempt
        }
      }
      if (fallbackNormal) return finalizePlan(fallbackNormal, stageW, availH, true)
    }

    // 2. Try "tight" at zoom 1 with the largest font (16 down to 12) that fits without breaking words if possible.
    let fallbackTight1: PlanAttempt | undefined
    for (const font of [16, 15, 14, 13, 12]) {
      const attempt = measureAttempt(world, stageW, availH, maxAbsRow, "tight", font, 1)
      if (attempt.minTotalH <= availH && attempt.worldW <= stageW) {
        if (attempt.brokeWords === 0) return finalizePlan(attempt, stageW, availH, true)
        if (!fallbackTight1) fallbackTight1 = attempt
      }
    }
    if (fallbackTight1) return finalizePlan(fallbackTight1, stageW, availH, true)

    // 3. Zoomed-out "tight" where screen font remains >= 12 px (font * zFit >= 12).
    let fallbackZoomed: PlanAttempt | undefined
    for (const font of [13, 14, 15, 16]) {
      const zTarget = 12 / font
      const attempt = measureAttempt(world, stageW, availH, maxAbsRow, "tight", font, zTarget)
      if (attempt.fitsWhole) {
        if (attempt.brokeWords === 0) return finalizePlan(attempt, stageW, availH, true)
        if (!fallbackZoomed) fallbackZoomed = attempt
      }
    }
    if (fallbackZoomed) return finalizePlan(fallbackZoomed, stageW, availH, true)
  }

  // 4. Cannot fit whole with >= 12 px text: lay out at readable 12 px and center on the citadel.
  const fallbackSize: "tight" | "normal" = stageW >= 560 ? "normal" : "tight"
  const unzoomed = measureAttempt(world, stageW, availH, maxAbsRow, fallbackSize, 12, 1)
  return finalizePlan(unzoomed, stageW, availH, false)
}
