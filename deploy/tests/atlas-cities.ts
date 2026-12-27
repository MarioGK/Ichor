/**
 * Pure tests for src/web/atlas/cities.ts and deploy/made-up-worlds.ts:
 * - 0, 1, 7, 8 and 20 cities with 3, 32 and 150 quests at phone and desktop viewport and stage sizes
 * - every non-stopped quest is in exactly one place; counts sums match counts(...).forProject()
 * - zero overlaps among city cards and citadel; everything inside visible area above CONTROLS_H when whole
 * - full names preserved in nameLines without clipping or dots; building art strictly inside cards
 * - one straight gutter road per city, no road touches another card, no two roads cross
 * - slot stability across quest adds/finishes/shuffles, leader additions, field renames, city absence/return, and broken memory
 * - no ETA without an honest time; Angel words only; determinism and < 5 ms layout budget for 20 cities
 * - purity: src/web/atlas/cities.ts has no React imports and no browser globals
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Leader, Message, Quest } from "../../src/types.ts"
import {
  CONTROLS_H,
  placeWords,
  remember,
  slotAt,
  worldLayout,
  worldModel,
  type Box,
  type SlotMemory,
  type WorldLayout,
  type WorldModel,
} from "../../src/web/atlas/cities.ts"
import { growth } from "../../src/web/atlas/growth.ts"
import { landmarkLayout } from "../../src/web/atlas/landmarks.ts"
import { tradeRoads } from "../../src/web/atlas/trade-roads.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { counts } from "../../src/web/counts.ts"
import { NOW } from "../made-up.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { within } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function rectsOverlap(a: Box, b: Box): boolean {
  return !(
    a.x + a.w <= b.x
    || b.x + b.w <= a.x
    || a.y + a.h <= b.y
    || b.y + b.h <= a.y
  )
}

type Segment = { x1: number; y1: number; x2: number; y2: number }

function parseRoadSegments(d: string): Segment[] {
  const tokens = d.trim().split(/\s+/)
  const pts: { x: number; y: number }[] = []
  let i = 0
  while (i < tokens.length) {
    const cmd = tokens[i]!
    need(cmd === "M" || cmd === "L", `road path must only use M/L straight lines, saw "${cmd}" in "${d}"`)
    const x = Number(tokens[i + 1])
    const y = Number(tokens[i + 2])
    need(Number.isFinite(x) && Number.isFinite(y), `invalid coordinates in road "${d}"`)
    pts.push({ x, y })
    i += 3
  }
  const segs: Segment[] = []
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1]!
    const b = pts[k]!
    if (a.x === b.x && a.y === b.y) continue
    segs.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y })
  }
  return segs
}

function segmentIntersectsClosedRect(s: Segment, r: Box): boolean {
  const minX = Math.min(s.x1, s.x2)
  const maxX = Math.max(s.x1, s.x2)
  const minY = Math.min(s.y1, s.y2)
  const maxY = Math.max(s.y1, s.y2)
  // Axis-aligned segments: closed-box intersection is exact interval overlap on both axes.
  return maxX >= r.x && minX <= r.x + r.w && maxY >= r.y && minY <= r.y + r.h
}

function segmentEntersRectInterior(s: Segment, r: Box): boolean {
  const minX = Math.min(s.x1, s.x2)
  const maxX = Math.max(s.x1, s.x2)
  const minY = Math.min(s.y1, s.y2)
  const maxY = Math.max(s.y1, s.y2)
  const eps = 1e-6
  return maxX > r.x + eps && minX < r.x + r.w - eps && maxY > r.y + eps && minY < r.y + r.h - eps
}

function segmentsProperlyCross(a: Segment, b: Segment): boolean {
  const aHoriz = a.y1 === a.y2
  const bHoriz = b.y1 === b.y2
  if (aHoriz === bHoriz) return false
  const h = aHoriz ? a : b
  const v = aHoriz ? b : a
  const hx1 = Math.min(h.x1, h.x2)
  const hx2 = Math.max(h.x1, h.x2)
  const vy1 = Math.min(v.y1, v.y2)
  const vy2 = Math.max(v.y1, v.y2)
  const eps = 1e-6
  return hx1 + eps < v.x1 && v.x1 < hx2 - eps && vy1 + eps < h.y1 && h.y1 < vy2 - eps
}

function pointOnRectBoundary(x: number, y: number, r: Box): boolean {
  const eps = 0.25
  const onX = x >= r.x - eps && x <= r.x + r.w + eps
  const onY = y >= r.y - eps && y <= r.y + r.h + eps
  const edgeX = Math.abs(x - r.x) <= eps || Math.abs(x - (r.x + r.w)) <= eps
  const edgeY = Math.abs(y - r.y) <= eps || Math.abs(y - (r.y + r.h)) <= eps
  return (onX && edgeY) || (onY && edgeX)
}

function buildWorld(
  data: ReturnType<typeof madeUpWorld>,
  opts?: { messages?: Message[]; memory?: SlotMemory; now?: number },
): { world: WorldModel; scope: ReturnType<ReturnType<typeof counts>["forProject"]> } {
  const now = opts?.now ?? NOW
  const messages = opts?.messages ?? []
  const c = counts({
    projects: [data.project],
    quests: data.quests,
    tasks: data.tasks,
    messages,
    leaders: data.leaders,
    now,
  })
  const scope = c.forProject(data.project.id)
  const model = atlasModel({
    project: data.project,
    quests: data.quests,
    tasks: data.tasks,
    messages,
    sending: [],
    leaders: data.leaders,
    now,
  })
  const world = worldModel({
    project: data.project,
    quests: data.quests,
    leaders: data.leaders,
    scope,
    model,
    memory: opts?.memory,
    now,
  })
  return { world, scope }
}

function checkTargets(layout: WorldLayout, label: string) {
  if (!layout.whole) return
  for (const card of [layout.citadel, ...layout.cities]) {
    const width = card.box.w * layout.fit.z
    const height = card.box.h * layout.fit.z
    const id = "id" in card ? card.id : "citadel"
    need(width >= 44 && height >= 44, `${label} ${id}: screen target ${width}x${height} < 44x44`)
  }
}

function checkText(
  layout: WorldLayout,
  card: WorldLayout["citadel"] | WorldLayout["cities"][number],
  place: WorldModel["citadel"] | WorldModel["cities"][number],
  label: string,
) {
  const { body, art, box, border, numbers, font, lineH, iconSize, iconGap, partGap, rowGap } = card
  need(border === (place.tone === "you" ? 2 : 1), `${label}: incorrect border`)
  need(iconSize === 12 && lineH >= font && Math.min(iconGap, partGap, rowGap) > 0, `${label}: invalid text metrics`)
  for (const area of [art, body]) {
    need(
      area.w > 0 && area.h > 0 && area.x > border && area.y > border
      && area.x + area.w < box.w - border && area.y + area.h < box.h - border,
      `${label}: ${JSON.stringify(area)} lacks padding inside ${JSON.stringify(box)}`,
    )
  }
  need(art.x + art.w < body.x || art.y + art.h < body.y, `${label}: text touches art`)
  const lines = [...card.nameLines]
  let height = lines.length * lineH
  if ("stuck" in place) {
    const caption = place.stuck > 0 ? `${place.stuck} stuck` : `${place.delivered} delivered`
    need("captionLines" in card, `${label}: no caption`)
    need(card.captionLines.join("").replace(/ /g, "") === caption.replace(" ", ""), `${label}: incomplete caption ${card.captionLines.join("|")}`)
    lines.push(...card.captionLines)
    height += rowGap + card.captionLines.length * lineH
  }
  for (const line of lines) {
    need(textWidth(line, font) <= body.w, `${label}: "${line}" too wide for ${body.w}px`)
  }
  for (const row of numbers) {
    need(row.length, `${label}: empty number row`)
    let width = (row.length - 1) * partGap
    for (const part of row) width += 12 + iconGap + textWidth(part.text, font)
    need(width <= body.w, `${label}: ${JSON.stringify(row)} needs ${width}px in ${body.w}px`)
    height += rowGap + lineH
  }
  need(height <= body.h, `${label}: text needs ${height}px in ${body.h}px`)

  const tight = layout.size === "tight"
  const expected: string[] = []
  if (place.needs) expected.push("needs=" + (tight ? place.needs : place.needs === 1 ? "1 needs you" : `${place.needs} need you`))
  if (place.running) expected.push("running=" + (tight ? place.running : `${place.running} running`))
  if (place.waiting) expected.push("waiting=" + (tight ? place.waiting : `${place.waiting} waiting`))
  if (place.eta) expected.push("eta=" + (tight ? place.eta.replace(/ min$/, "m") : `Next live ${place.eta}`))
  const actual = numbers.flat().map(part => `${part.kind}=${part.text}`)
  need(actual.join("|") === expected.join("|"), `${label}: ${actual} != ${expected}`)
}

function checkLayoutInvariants(
  world: WorldModel,
  layout: WorldLayout,
  stage: { width: number; height: number },
  label: string,
): void {
  checkTargets(layout, label)
  checkText(layout, layout.citadel, world.citadel, `${label} citadel`)
  need(layout.cities.length === world.cities.length, `${label}: city layout count mismatch`)
  need(layout.roads.length === world.cities.length, `${label}: road count mismatch`)
  need(layout.citadel.box.w >= 44 && layout.citadel.box.h >= 44, `${label}: citadel card smaller than 44x44`)
  need(layout.citadel.art.x >= 0 && layout.citadel.art.y >= 0, `${label}: citadel art negative origin`)
  need(
    layout.citadel.art.x + layout.citadel.art.w <= layout.citadel.box.w
    && layout.citadel.art.y + layout.citadel.art.h <= layout.citadel.box.h,
    `${label}: citadel art overflows citadel card`,
  )
  need(layout.citadel.art.w <= 96 && layout.citadel.art.h <= 72, `${label}: citadel art exceeds 96x72`)
  if (layout.size === "tight") {
    need(layout.citadel.art.h >= 18, `${label}: tight citadel art < 18px`)
  }

  const cityById = new Map(world.cities.map(c => [c.id, c]))
  const allCards: { id: string; box: Box }[] = [{ id: "citadel", box: layout.citadel.box }]

  for (const cl of layout.cities) {
    const city = cityById.get(cl.id)
    need(city, `${label}: layout references unknown city ${cl.id}`)
    checkText(layout, cl, city, `${label} ${city.name}`)
    need(cl.box.w >= 44 && cl.box.h >= 44, `${label} ${cl.id}: card ${cl.box.w}x${cl.box.h} < 44x44`)
    need(cl.art.x >= 0 && cl.art.y >= 0, `${label} ${cl.id}: art negative origin`)
    need(
      cl.art.x + cl.art.w <= cl.box.w && cl.art.y + cl.art.h <= cl.box.h,
      `${label} ${cl.id}: art overflows card`,
    )
    need(cl.art.w <= 96 && cl.art.h <= 72, `${label} ${cl.id}: art exceeds 96x72`)
    if (layout.size === "tight") {
      need(cl.art.h >= 18, `${label} ${cl.id}: tight art height ${cl.art.h} < 18`)
    }

    // Full name preserved without dots or truncation.
    need(cl.nameLines.length > 0, `${label} ${cl.id}: empty nameLines`)
    const joinedNoSpace = cl.nameLines.join("").replace(/\s+/g, "")
    const origNoSpace = city.name.replace(/\s+/g, "")
    need(joinedNoSpace === origNoSpace, `${label} ${cl.id}: nameLines "${cl.nameLines.join("|")}" != "${city.name}"`)
    for (const line of cl.nameLines) {
      need(!line.includes("…") && !line.includes("..."), `${label} ${cl.id}: name line has dots: "${line}"`)
      need(!/\bjudg/i.test(line), `${label} ${cl.id}: forbidden word in "${line}"`)
    }

    // Numbers match city counts and omit zeros.
    const flatParts = cl.numbers.flat()
    const expectedKinds: string[] = []
    if (city.needs > 0) expectedKinds.push("needs")
    if (city.running > 0) expectedKinds.push("running")
    if (city.waiting > 0) expectedKinds.push("waiting")
    if (city.eta) expectedKinds.push("eta")
    need(
      flatParts.map(p => p.kind).join(",") === expectedKinds.join(","),
      `${label} ${cl.id}: number parts mismatch (${flatParts.map(p => p.kind).join(",")} vs ${expectedKinds.join(",")})`,
    )
    for (const p of flatParts) {
      need(!/\bjudg/i.test(p.text), `${label} ${cl.id}: forbidden word in number "${p.text}"`)
    }

    allCards.push({ id: cl.id, box: cl.box })
  }

  // Zero overlaps between any two cards (including citadel).
  for (let i = 0; i < allCards.length; i++) {
    for (let j = i + 1; j < allCards.length; j++) {
      need(
        !rectsOverlap(allCards[i]!.box, allCards[j]!.box),
        `${label}: cards ${allCards[i]!.id} and ${allCards[j]!.id} overlap`,
      )
    }
  }

  // Visible area & font size checks when whole.
  const availH = stage.height - CONTROLS_H
  if (layout.whole) {
    const { x: fx, y: fy, z } = layout.fit
    need(z > 0, `${label}: fit.z must be positive`)
    need(layout.citadel.font * z >= 12 - 1e-6, `${label}: citadel screen font ${layout.citadel.font * z} < 12`)
    for (const cl of layout.cities) {
      need(cl.font * z >= 12 - 1e-6, `${label} ${cl.id}: screen font ${cl.font * z} < 12`)
    }
    const eps = 0.5
    for (const card of allCards) {
      const sx1 = card.box.x * z + fx
      const sy1 = card.box.y * z + fy
      const sx2 = (card.box.x + card.box.w) * z + fx
      const sy2 = (card.box.y + card.box.h) * z + fy
      need(
        sx1 >= -eps && sy1 >= -eps && sx2 <= stage.width + eps && sy2 <= availH + eps,
        `${label} ${card.id}: screen box [${sx1.toFixed(1)}, ${sy1.toFixed(1)}, ${sx2.toFixed(1)}, ${sy2.toFixed(1)}] outside [0, ${stage.width}] x [0, ${availH}]`,
      )
    }
  }

  // Roads: one per city, straight axis-aligned segments, starts at citadel, ends at city, never touches other cards, never crosses.
  const roadSegs: { id: string; segs: Segment[] }[] = []
  const seenRoadIds = new Set<string>()
  const cityLayoutById = new Map(layout.cities.map(c => [c.id, c]))

  for (const r of layout.roads) {
    need(!seenRoadIds.has(r.id), `${label}: duplicate road for ${r.id}`)
    seenRoadIds.add(r.id)
    const target = cityLayoutById.get(r.id)
    need(target, `${label}: road for unknown city ${r.id}`)
    const city = cityById.get(r.id)!
    need(r.tone === city.tone, `${label}: road tone mismatch for ${r.id}`)

    const segs = parseRoadSegments(r.d)
    need(segs.length > 0, `${label}: empty road for ${r.id}`)
    for (const s of segs) {
      need(s.x1 === s.x2 || s.y1 === s.y2, `${label} ${r.id}: non-straight road segment`)
      need(!segmentEntersRectInterior(s, layout.citadel.box), `${label} ${r.id}: road enters citadel interior`)
      need(!segmentEntersRectInterior(s, target.box), `${label} ${r.id}: road enters own city interior`)
      for (const other of layout.cities) {
        if (other.id === r.id) continue
        need(!segmentIntersectsClosedRect(s, other.box), `${label} ${r.id}: road touches other city ${other.id}`)
      }
    }

    const first = segs[0]!
    const last = segs[segs.length - 1]!
    need(
      pointOnRectBoundary(first.x1, first.y1, layout.citadel.box),
      `${label} ${r.id}: road start (${first.x1},${first.y1}) not on citadel edge`,
    )
    need(
      pointOnRectBoundary(last.x2, last.y2, target.box),
      `${label} ${r.id}: road end (${last.x2},${last.y2}) not on city edge`,
    )
    roadSegs.push({ id: r.id, segs })
  }

  for (let i = 0; i < roadSegs.length; i++) {
    for (let j = i + 1; j < roadSegs.length; j++) {
      for (const sa of roadSegs[i]!.segs) {
        for (const sb of roadSegs[j]!.segs) {
          need(
            !segmentsProperlyCross(sa, sb),
            `${label}: roads ${roadSegs[i]!.id} and ${roadSegs[j]!.id} cross`,
          )
        }
      }
    }
  }
}

// ============================================================================
// 0. Static purity check: no React imports or browser globals in cities.ts
// ============================================================================
{
  const src = readFileSync(join(import.meta.dir, "../../src/web/atlas/cities.ts"), "utf8")
  need(!/from\s+["']react["']/.test(src), "cities.ts must not import react")
  for (const banned of ["window", "document", "localStorage", "sessionStorage", "navigator", "HTMLElement", "requestAnimationFrame"]) {
    need(!new RegExp(`\\b${banned}\\b`).test(src), `cities.ts must not reference browser global ${banned}`)
  }
  need(!/\bjudge\b/i.test(src), "cities.ts must not use the word judge")
}

// ============================================================================
// 1. slotAt exact coordinates for ring 1 (0..7) and rings r = 2, 3 (8..19)
// ============================================================================
{
  const expected: [number, number][] = [
    [0, -1], [-1, 0], [1, 0], [0, 1], [-1, -1], [1, 1], [1, -1], [-1, 1],
    [0, -2], [0, 2], [-1, -2], [1, 2], [1, -2], [-1, 2],
    [0, -3], [0, 3], [-1, -3], [1, 3], [1, -3], [-1, 3],
  ]
  const seen = new Set<string>()
  for (let s = 0; s < expected.length; s++) {
    const got = slotAt(s)
    const [ec, er] = expected[s]!
    need(got.col === ec && got.row === er, `slotAt(${s}) expected (${ec},${er}), got (${got.col},${got.row})`)
    const k = `${got.col},${got.row}`
    need(!seen.has(k) && k !== "0,0", `slotAt(${s}) collided at ${k}`)
    seen.add(k)
  }
}

// ============================================================================
// 2. Matrix: 0, 1, 7, 8, 20 cities x 3, 32, 150 quests x viewport and map sizes
// ============================================================================
// Give each requested field actual work, even in the small three-quest fixtures.
function populated(cities: number, quests: number) {
  const data = madeUpWorld({ cities, quests })
  for (const [i, q] of data.quests.entries()) q.hero ??= data.leaders[i % cities]!.id
  for (const leader of data.leaders.slice(0, cities)) {
    if (data.quests.some(q => q.hero === leader.id && q.state !== "delivered")) continue
    const n = data.quests.length + 1
    data.quests.push({
      id: `queued-${n}`, n, project: data.project.id, hero: leader.id, state: "posted",
      title: leader.field, goal: "Queued work", round: 1, at: NOW,
    })
  }
  return data
}

const CITY_COUNTS = [0, 1, 7, 8, 20] as const
const QUEST_COUNTS = [3, 32, 150] as const
const STAGES: readonly { width: number; height: number }[] = [
  { width: 360, height: 640 },
  { width: 390, height: 664 },
  { width: 1440, height: 900 },
  // Map alone after the surrounding navigation, overview and chat.
  { width: 360, height: 414 },
  { width: 390, height: 438 },
  { width: 390, height: 440 },
  { width: 390, height: 560 },
  { width: 788, height: 720 },
  { width: 1172, height: 760 },
]

// Exercise the original public geometry before loading the new measurement
// helper or inspecting new fields. Even one caption line must fit below
// centred art together with every number row, before accounting for gaps.
const busy = buildWorld(populated(7, 150)).world
busy.citadel = { ...busy.citadel, tone: "you", needs: 2, running: 10, waiting: 3, eta: "~45 min", stuck: 2 }
busy.cities[0]!.name = "Authentication"
{
  const crowded = buildWorld(populated(20, 150)).world
  const city = crowded.cities.find(c => c.name === "Conversations")
  // Allow for the taller Needs you strip on the full 360×640 page.
  for (const height of [393, 414]) {
    const compact = worldLayout(crowded, { width: 360, height })
    need(compact.whole, `20 cities, 150 quests must open whole at 360x${height}`)
    checkTargets(compact, `20 cities 360x${height}`)
    const lines = compact.cities.find(c => c.id === city?.id)?.nameLines
    need(lines?.length === 1 && lines[0] === "Conversations", `360x${height} Conversations split or missing: ${JSON.stringify(lines)}`)
  }
  for (const stage of STAGES) {
    checkTargets(worldLayout(crowded, stage), `20 cities ${stage.width}x${stage.height}`)
  }
  for (const stage of STAGES) {
    const { box, art, numbers, font } = worldLayout(busy, stage).citadel
    if (Math.abs(2 * art.x + art.w - box.w) > 1) continue
    const below = box.h - art.y - art.h
    const required = (1 + numbers.length) * font
    need(below >= required, `${stage.width}x${stage.height}: citadel caption and rows need >=${required}px below art, have ${below}px`)
  }
}

const { textWidth } = await import("../../src/web/atlas/text-width.ts")
for (const name of ["Ichor", "North Atlantic Observatory and Coastal Research Station"]) {
  const data = populated(7, 32)
  data.project.name = name
  const { world } = buildWorld(data)
  for (const stage of STAGES.slice(0, 3)) {
    let positions: string | undefined
    for (const tone of ["calm", "run", "you"] as const) {
      const label = `${name} ${tone} @ ${stage.width}`
      const counts = {
        tone, needs: tone === "you" ? 1 : 0, running: tone === "calm" ? 0 : 2,
        waiting: tone === "calm" ? 0 : 3, eta: tone === "calm" ? undefined : "~45 min",
      }
      Object.assign(world.citadel, counts, { delivered: 8, stuck: tone === "you" ? 1 : 0 })
      Object.assign(world.cities[0]!, counts)
      const layout = worldLayout(world, stage)
      const heading = `${name} Citadel`
      need(layout.citadel.nameLines?.join("").replace(/ /g, "") === heading.replace(/ /g, ""),
        `${label}: missing visible heading "${heading}" above the caption`)
      need(world.citadel.name === heading, `${label}: wrong citadel name`)
      need(layout.whole, `${label}: must open whole`)
      checkLayoutInvariants(world, layout, stage, label)
      const spots = JSON.stringify(layout.cities.map(c => [c.id, c.box.x, c.box.y]))
      positions ??= spots
      need(spots === positions, `${label}: cities moved when status changed`)
    }
  }
}

for (const stuck of [2, 0]) {
  busy.citadel.stuck = stuck
  for (const stage of STAGES) {
    const layout = worldLayout(busy, stage)
    const label = `busy citadel stuck=${stuck} ${stage.width}x${stage.height}`
    need(layout.whole, `${label}: must open whole`)
    checkLayoutInvariants(busy, layout, stage, label)
  }
}

// A time can fit across the card but be too wide beside the picture.
{
  const stage = { width: 360, height: 414 }
  const { world } = buildWorld(populated(1, 150))
  world.citadel.eta = "<12h 50m"
  world.cities[0]!.eta = "<12h 50m"
  const layout = worldLayout(world, stage)
  need(layout.whole, "long times must fit on the phone")
  checkLayoutInvariants(world, layout, stage, "long times")
}

for (const nCities of CITY_COUNTS) {
  for (const nQuests of QUEST_COUNTS) {
    const data = nCities ? populated(nCities, nQuests) : madeUpWorld({ cities: 0, quests: nQuests })

    // Verify madeUpWorld basics.
    need(data.project.id === "lantern", `madeUpWorld project id must be lantern`)
    if (nCities === 0) {
      need(data.leaders.length === 0, "cities=0 must have 0 leaders")
      need(data.quests.every(q => !q.hero), "cities=0 must have no hero on any quest")
    }
    if (nCities >= 3) {
      const byField = new Map<string, number>()
      for (const l of data.leaders) byField.set(l.field.toLowerCase(), (byField.get(l.field.toLowerCase()) ?? 0) + 1)
      need([...byField.values()].some(c => c >= 2), `cities=${nCities} must have a field with 2+ leaders`)
    }
    if (nCities >= 20) {
      need(data.leaders.some(l => l.field.length === 30), "cities=20 must include a 30-character field")
    }
    if (nQuests >= 32) {
      const deliv = data.quests.filter(q => q.state === "delivered").length
      need(deliv >= 5, `quests=${nQuests} must have at least 5 delivered quests, got ${deliv}`)
    }

    // Add a stopped quest to verify stopped quests stay out of all places.
    const stoppedQuest: Quest = {
      id: "q-stopped-extra",
      n: 9999,
      project: data.project.id,
      title: "Stopped experiment",
      goal: "Should not appear.",
      state: "stopped",
      hero: data.leaders[0]?.id,
      round: 1,
      at: NOW - 100_000,
    }
    const withStopped = { ...data, quests: [...data.quests, stoppedQuest] }
    const { world, scope } = buildWorld(withStopped)

    if (nCities) need(world.cities.length === nCities, `expected ${nCities} cities, got ${world.cities.length}`)

    // Every non-stopped quest is in exactly one place; stopped quest is in none.
    const seenQuests = new Set<string>()
    for (const c of world.historyCities ?? world.cities) {
      for (const qid of c.quests) {
        need(!seenQuests.has(qid), `quest ${qid} appeared in more than one place`)
        seenQuests.add(qid)
      }
    }
    for (const qid of world.citadel.quests) {
      need(!seenQuests.has(qid), `quest ${qid} appeared in both a city and the citadel`)
      seenQuests.add(qid)
    }
    need(!seenQuests.has(stoppedQuest.id), "stopped quest must not appear in any place")
    const expectedNonStopped = data.quests.filter(q => q.state !== "stopped")
    need(
      seenQuests.size === expectedNonStopped.length,
      `cities=${nCities}, quests=${nQuests}: placed ${seenQuests.size} quests, expected ${expectedNonStopped.length}`,
    )

    // Sums over all places equal scope.running, scope.waiting and scope.needsYou exactly.
    const sumRunning = world.citadel.running + world.cities.reduce((s, c) => s + c.running, 0)
    const sumWaiting = world.citadel.waiting + world.cities.reduce((s, c) => s + c.waiting, 0)
    const sumNeeds = world.citadel.needs + world.cities.reduce((s, c) => s + c.needs, 0)
    need(sumRunning === scope.running, `running sum ${sumRunning} != scope.running ${scope.running}`)
    need(sumWaiting === scope.waiting, `waiting sum ${sumWaiting} != scope.waiting ${scope.waiting}`)
    need(sumNeeds === scope.needsYou, `needs sum ${sumNeeds} != scope.needsYou ${scope.needsYou}`)

    // No ETA when there are 0 delivered quests (3-quest worlds have no honest time).
    if (nQuests === 3) {
      need(world.citadel.eta === undefined, `3-quest world citadel must not invent eta (${world.citadel.eta})`)
      for (const c of world.cities) {
        need(c.eta === undefined, `3-quest world city ${c.id} must not invent eta (${c.eta})`)
      }
    }
    // With >= 32 quests (and >= 5 delivered), at least one running place gets a real ETA.
    if (nQuests >= 32 && scope.running > 0) {
      const anyEta = Boolean(world.citadel.eta) || world.cities.some(c => Boolean(c.eta))
      need(anyEta, `cities=${nCities}, quests=${nQuests}: expected at least one honest ETA`)
    }

    // Check layout across all stages.
    for (const stage of STAGES) {
      const label = `c=${nCities} q=${nQuests} ${stage.width}x${stage.height}`
      const layout = worldLayout(world, stage)
      need(layout.whole === true, `${label}: MUST be whole`)
      checkLayoutInvariants(world, layout, stage, label)

      // Strict determinism: identical input yields identical output.
      const layout2 = worldLayout(world, stage)
      need(JSON.stringify(layout) === JSON.stringify(layout2), `${label}: non-deterministic layout`)
    }
  }
}

// ============================================================================
// 3. Cannot-fit cases: whole === false, readable text, centered on citadel
// ============================================================================
{
  const smallPhone = { width: 360, height: 414 }
  // 3a. Too many cities (26 cities = 9 rows on 360x414).
  const huge = populated(26, 150)
  const { world: hugeWorld } = buildWorld(huge)
  const hugeLayout = worldLayout(hugeWorld, smallPhone)
  need(hugeLayout.whole === false, "26 cities on 360x414 must have whole === false")
  need(hugeLayout.citadel.font * hugeLayout.fit.z >= 12 - 1e-6, "whole=false must keep readable >= 12px text")
  const citCx = hugeLayout.citadel.box.x + hugeLayout.citadel.box.w / 2
  const citCy = hugeLayout.citadel.box.y + hugeLayout.citadel.box.h / 2
  const screenCx = citCx * hugeLayout.fit.z + hugeLayout.fit.x
  const screenCy = citCy * hugeLayout.fit.z + hugeLayout.fit.y
  need(Math.abs(screenCx - smallPhone.width / 2) < 1, `whole=false not centered horizontally on citadel (${screenCx})`)
  need(
    Math.abs(screenCy - (smallPhone.height - CONTROLS_H) / 2) < 1,
    `whole=false not centered vertically on citadel (${screenCy})`,
  )
  checkLayoutInvariants(hugeWorld, hugeLayout, smallPhone, "26 cities overflow")

  // 3b. 80-character names on small phone.
  const longNames = populated(20, 60)
  const eighty = "Very long field name that stretches across eighty full characters for stress test"
  longNames.leaders = longNames.leaders.map((l, i) => ({ ...l, field: `${eighty.slice(0, 76)} ${String(i + 1).padStart(2, "0")}` }))
  const { world: longWorld } = buildWorld(longNames)
  const longLayout = worldLayout(longWorld, smallPhone)
  need(longLayout.whole === false, "20 cities with 80-char names on 360x414 must have whole === false")
  checkLayoutInvariants(longWorld, longLayout, smallPhone, "80-char names overflow")
}

// ============================================================================
// 4. Slot stability: quest adds/finishes/shuffles, leader add, rename, absence/return, broken memory
// ============================================================================
{
  const base = populated(8, 32)
  const { world: w0 } = buildWorld(base)
  const mem0 = remember(w0)
  const slotsOf = (w: WorldModel) => Object.fromEntries(w.cities.map(c => [c.key, c.slot]))
  const initialSlots = slotsOf(w0)

  // 4a. Shuffled quests and leaders + new quest added + a quest finishes.
  const shuffledQuests = [...base.quests].reverse().map((q, i) => (i === 0 ? { ...q, state: "delivered" as const, ended: NOW - 60_000 } : q))
  shuffledQuests.push({
    id: "q-added-new",
    n: 500,
    project: base.project.id,
    title: "Freshly added quest",
    goal: "Check slot stability.",
    state: "asking",
    hero: base.leaders[2]!.id,
    round: 1,
    at: NOW - 30_000,
  })
  const shuffledLeaders = [...base.leaders].reverse()
  const { world: w1 } = buildWorld({ ...base, quests: shuffledQuests, leaders: shuffledLeaders }, { memory: mem0 })
  need(
    JSON.stringify(slotsOf(w1)) === JSON.stringify(initialSlots),
    `slots changed after quest shuffle/add/deliver: ${JSON.stringify(slotsOf(w1))} vs ${JSON.stringify(initialSlots)}`,
  )

  // 4b. Adding a new Leader to an existing field AND adding a Leader in a brand-new field.
  const addedLeaders: Leader[] = [
    ...base.leaders,
    {
      id: "lead-extra-same",
      project: base.project.id,
      name: "Nils",
      field: "Reach",
      avatar: 4,
      xp: 10,
      level: 1,
      delivered: 0,
      memory: [],
      skills: [],
      at: NOW - 2_000,
    },
    {
      id: "lead-brand-new",
      project: base.project.id,
      name: "Yara",
      field: "Analytics",
      avatar: 9,
      xp: 10,
      level: 1,
      delivered: 0,
      memory: [],
      skills: [],
      at: NOW - 1_000,
    },
  ]
  const idle = buildWorld({ ...base, leaders: addedLeaders }, { memory: mem0 }).world
  need(!idle.cities.some(c => c.key === "analytics"), "adding an idle Leader must not create a destination")
  const analytics: Quest = {
    id: "analytics-work", n: 501, project: base.project.id, hero: "lead-brand-new",
    title: "Analytics", goal: "Measure usage", state: "working", round: 1, at: NOW,
  }
  const { world: w2 } = buildWorld({ ...base, leaders: addedLeaders, quests: [...base.quests, analytics] }, { memory: mem0 })
  for (const [k, s] of Object.entries(initialSlots)) {
    need(slotsOf(w2)[k] === s, `existing city ${k} moved from ${s} to ${slotsOf(w2)[k]} after adding leaders`)
  }
  need(slotsOf(w2)["analytics"] === 8, `new city analytics expected slot 8, got ${slotsOf(w2)["analytics"]}`)

  // 4c. Renaming a field: founder of "reach" (slot 2) changes field to "Growth" -> takes slot 2.
  const reachSlot = initialSlots["reach"]!
  const renamedLeaders = base.leaders.map(l => (l.field === "Reach" ? { ...l, field: "Growth" } : l))
  const { world: w3 } = buildWorld({ ...base, leaders: renamedLeaders }, { memory: mem0 })
  need(slotsOf(w3)["growth"] === reachSlot, `renamed field Growth expected slot ${reachSlot}, got ${slotsOf(w3)["growth"]}`)
  need(slotsOf(w3)["reach"] === undefined, "old field reach must not be shown after rename")
  const mem3 = remember(w3, mem0)
  need(mem3["growth"]?.slot === reachSlot && mem3["reach"] === undefined, "remember() must move renamed slot cleanly")

  // 4d. A sparse saved slot survives retirement, a cold reload, new neighbours and revival.
  const data = madeUpWorld({ cities: 3, quests: 0 })
  const [founder, neighbour, newcomer] = data.leaders
  need(founder && neighbour && newcomer, "missing lifecycle fixture Leaders")
  const empty = buildWorld(data).world
  need(empty.cities.length === 0 && empty.nextExpiry === undefined, "idle Leaders alone lit the map")
  for (const stage of STAGES) checkLayoutInvariants(empty, worldLayout(empty, stage), stage, "empty")

  const end = NOW - 60_000
  const expires = end + 86_400_000
  const deliveries: Quest[] = Array.from({ length: 5 }, (_, i) => ({
    ...analytics, id: `delivery-${i}`, n: i + 1, hero: founder.id, state: "delivered",
    at: end - 10_000, ended: end - i,
  }))
  const active = { ...analytics, id: "active", hero: neighbour.id }
  const saved = {
    interface: { slot: 2, founder: founder.id },
    "quest page": { slot: 12, founder: neighbour.id },
  }
  const finished = {
    ...data, project: { ...data.project, places: saved }, quests: [...deliveries, active],
    leaders: data.leaders.map(l => l.field === founder.field ? { ...l, archived: NOW } : l),
  }
  const before = buildWorld(finished, { now: expires - 1 }).world
  const original = before.cities.find(c => c.id === "city:interface")
  need(original?.slot === 2 && original.stage === 3 && original.party?.id === deliveries[0]!.id, "lost archived city before expiry")
  need(before.nextExpiry === expires, "wrong next retirement")
  const away = buildWorld(finished, { now: expires }).world
  const retired = away.historyCities?.find(c => c.id === original.id)
  need(retired && retired.quests.join() === original.quests.join(), "retirement lost historical membership")
  need(!retired.party && !retired.parties.length && !retired.holds.length, "retired city still has a party or hold")
  need(away.cities.length === 1 && away.cities[0]!.slot === 12 && away.nextExpiry === undefined, "neighbour moved or expiry remained")
  need(away.cities[0]!.parties[0]?.id === active.id, "neighbour lost its working party")
  need(away.citadel.delivered === 5 && !away.citadel.quests.length, "retired deliveries counted twice or moved")
  const ledger = growth(away, data.project)
  need(ledger.specialty === neighbour.field && ledger.cityLevels.find(c => c.id === retired.id)?.level === 3, "lost growth or promoted retired city")
  for (const stage of STAGES) {
    checkLayoutInvariants(away, worldLayout(away, stage), stage, "sparse retirement")
    const map = landmarkLayout(away, stage)
    need(map.roads.length === 1 && map.roads[0]!.id === away.cities[0]!.id && !tradeRoads(map).length, "retired road remained")
  }
  const cold = buildWorld({ ...finished, project: data.project }, { now: expires }).world
  const coldSlots = remember(cold)
  need(coldSlots.interface?.slot === 0 && slotsOf(cold)["quest page"] === 1, "cold start compacted away a retired city")
  const reserved = remember(away)
  need(reserved.interface?.slot === 2, "cold reload dropped retired slot")
  const added = { ...analytics, id: "new", n: 502, hero: newcomer.id, at: expires }
  const more = { ...finished, project: data.project, quests: [...finished.quests, added] }
  const other = buildWorld(more, { now: expires, memory: reserved }).world
  need(slotsOf(other).reach === 0 && slotsOf(other)["quest page"] === 12, "new city displaced a reservation")
  const returning = { ...analytics, id: "return", n: 503, hero: founder.id, at: expires + 1 }
  const back = buildWorld({ ...more, quests: [...more.quests, returning] }, { now: expires + 1, memory: remember(other) }).world
  const revived = back.cities.find(c => c.id === original.id)
  need(revived?.slot === original.slot && revived.founder === original.founder, "revival changed identity")
  need(revived.stage === original.stage && revived.delivered === 5 && revived.party?.id === returning.id, "revival lost progress or party")
  need(revived.quests.length === 6 && retired.quests.every(id => revived.quests.includes(id)), "revival lost or duplicated quests")
  need(slotsOf(back).reach === 0 && slotsOf(back)["quest page"] === 12, "revival displaced neighbours")

  // 4e. Broken memory (duplicate slots, negative slot, NaN slot): no two cities ever share a slot.
  const brokenMem: SlotMemory = {
    interface: { slot: 0, founder: "x" },
    "quest page": { slot: 0, founder: "y" },
    reach: { slot: -3, founder: "z" },
    engine: { slot: Number.NaN, founder: "w" },
  }
  const { world: wBroken } = buildWorld(base, { memory: brokenMem })
  const uniqueSlots = new Set(wBroken.cities.map(c => c.slot))
  need(uniqueSlots.size === wBroken.cities.length, "broken memory caused two cities to share a slot")
  for (const c of wBroken.cities) need(Number.isInteger(c.slot) && c.slot >= 0, `invalid slot ${c.slot} from broken memory`)
}

// ============================================================================
// 5. Special rules: leader without field, non-quest needs, wishes, holds (24h), stage 1..5, placeWords
// ============================================================================
{
  const base = madeUpWorld({ cities: 2, quests: 10 })
  const fieldlessLeader: Leader = {
    id: "lead-blank",
    project: base.project.id,
    name: "Blank",
    field: "   ",
    avatar: 2,
    xp: 0,
    level: 1,
    delivered: 0,
    memory: [],
    skills: [],
    at: NOW - 50_000,
  }
  const qFieldless: Quest = {
    id: "q-fieldless",
    n: 801,
    project: base.project.id,
    title: "Quest with fieldless leader",
    goal: "Keep this quest reachable.",
    state: "working",
    hero: fieldlessLeader.id,
    round: 1,
    at: NOW - 10_000,
  }
  const qRecentDeliv: Quest = {
    id: "q-recent-deliv",
    n: 802,
    project: base.project.id,
    title: "Recent delivery",
    goal: "Held for 24h.",
    state: "delivered",
    hero: base.leaders[0]!.id,
    round: 1,
    at: NOW - 7_200_000,
    ended: NOW - 3_600_000, // 1h ago -> in holds
  }
  const qOldDeliv: Quest = {
    id: "q-old-deliv",
    n: 803,
    project: base.project.id,
    title: "Old delivery",
    goal: "Not in holds.",
    state: "delivered",
    hero: base.leaders[0]!.id,
    round: 1,
    at: NOW - 200_000_000,
    ended: NOW - 100_000_000, // > 24h ago -> NOT in holds
  }
  const godQuestion: Message = {
    id: "msg-ask-1",
    project: base.project.id,
    from: "god",
    text: "Should we keep the old export?",
    at: NOW - 60_000,
    asks: true,
  }
  const openWish: Message = {
    id: "msg-wish-1",
    project: base.project.id,
    from: "you",
    text: "Add offline mode for notes",
    at: NOW - 120_000,
    note: "open",
  }

  const { world, scope } = buildWorld(
    { ...base, leaders: [...base.leaders, fieldlessLeader], quests: [...base.quests, qFieldless, qRecentDeliv, qOldDeliv] },
    { messages: [godQuestion, openWish] },
  )
  need([...world.cities, world.citadel].flatMap(c => c.quests).filter(id => id === qFieldless.id).length === 1,
    "fieldless quest must be reachable exactly once")
  const missing = buildWorld({ ...base, quests: [qFieldless] }).world
  need([...missing.cities, missing.citadel].flatMap(c => c.quests).join() === qFieldless.id, "missing Leader lost work")
  need(missing.cities.every(c => !c.party && !c.parties.length), "missing Leader produced a fictional party")
  need(world.citadel.wishes.includes("wish-msg-wish-1"), "citadel.wishes must include open wish from model.byId")

  const sumNeeds = world.citadel.needs + world.cities.reduce((s, c) => s + c.needs, 0)
  need(sumNeeds === scope.needsYou, `non-quest need must count at citadel (${sumNeeds} != ${scope.needsYou})`)
  need(world.citadel.needs >= 1, "citadel.needs must include the God question without a quest")

  const city0 = world.cities.find(c => c.key === "interface")!
  need(city0.holds.includes(qRecentDeliv.id), "quest delivered <24h ago must be in holds")
  need(!city0.holds.includes(qOldDeliv.id), "quest delivered >24h ago must not be in holds")

  // Stage thresholds: 0-1 -> 1, 2-4 -> 2, 5-9 -> 3, 10-19 -> 4, 20+ -> 5.
  for (const [count, expectedStage] of [[0, 1], [1, 1], [2, 2], [4, 2], [5, 3], [9, 3], [10, 4], [19, 4], [20, 5], [25, 5]] as const) {
    const stageData = madeUpWorld({ cities: 1, quests: 0 })
    const delivs: Quest[] = Array.from({ length: count }, (_, i) => ({
      id: `st-${i}`,
      n: i + 1,
      project: stageData.project.id,
      title: `Delivered ${i + 1}`,
      goal: "Done.",
      state: "delivered",
      hero: stageData.leaders[0]!.id,
      round: 1,
      at: NOW - (i + 10) * 60_000,
      ended: NOW - (i + 5) * 60_000,
    }))
    const queued = { ...qFieldless, hero: stageData.leaders[0]!.id }
    const { world: sw } = buildWorld({ ...stageData, quests: [...delivs, queued] })
    need(sw.cities[0]!.stage === expectedStage, `delivered=${count}: expected stage ${expectedStage}, got ${sw.cities[0]!.stage}`)
  }

  // placeWords exact formatting.
  need(
    placeWords({ needs: 1, running: 3, waiting: 2, eta: "~25 min" }) === "1 needs you, 3 running, 2 waiting. Next live in about 25 min.",
    `placeWords example mismatch: "${placeWords({ needs: 1, running: 3, waiting: 2, eta: "~25 min" })}"`,
  )
  need(
    placeWords({ needs: 3, running: 0, waiting: 1, eta: "<20 min" }) === "3 need you, 1 waiting. Next live in under 20 min.",
    `placeWords plural/under mismatch: "${placeWords({ needs: 3, running: 0, waiting: 1, eta: "<20 min" })}"`,
  )
  need(
    placeWords({ needs: 0, running: 0, waiting: 0 }) === "Nothing happens here now.",
    `placeWords calm mismatch: "${placeWords({ needs: 0, running: 0, waiting: 0 })}"`,
  )
}

// ============================================================================
// 6. Performance: worldLayout under 5 ms for 20 cities
// ============================================================================
{
  const data20 = populated(20, 150)
  const { world: world20 } = buildWorld(data20)
  // Warm up JIT once.
  worldLayout(world20, { width: 360, height: 414 })
  await within("worldLayout 20 cities", 5, () => {
    const t0 = performance.now()
    worldLayout(world20, { width: 360, height: 414 })
    return performance.now() - t0
  })
}

console.log("atlas-cities: all checks passed")
