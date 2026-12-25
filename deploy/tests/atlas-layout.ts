/**
 * Stress-tests layoutAtlas() across all explicit edge cases and 250+ seeded random workspaces
 * at 360x260, 360x400, 390x560, 768x700, and 1172x760.
 * Checks:
 * - zero overlaps among signs, 44x44 tap areas, citadel, caption, and labels
 * - everything strictly inside [0, width] x [0, height]
 * - real height preserved down to 360x260 (never forced to 320)
 * - font sizes >= 13 px for titles and >= 12 px for sublines and citadel caption
 * - no invented subline text
 * - every input quest appears in exactly one place or fold
 * - every needing own place (kind === "quest" && needs) has a label
 * - active maps never silently drop all labels
 * - leader lines avoid other label boxes (and output explicitly flags leadersUnderLabels)
 * - links join lone places with a vein and keep them near each other
 * - strict determinism (same input twice gives identical output)
 * - incremental stability (+1 quest on 14 moves existing places little, both with and without campaigns)
 * - performance for 60 quests at 390x560 <= 60 ms
 * - purity: src/web/atlas/layout.ts has no React imports and no browser globals
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  layoutAtlas,
  type AtlasLayout,
  type AtlasLayoutInput,
  type AtlasState,
  type Box,
  type CampaignIn,
  type LinkIn,
  type PlaceIn,
} from "../../src/web/atlas/layout.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function rectsOverlap(a: Box, b: Box): boolean {
  return !(
    a.x + a.w <= b.x ||
    b.x + b.w <= a.x ||
    a.y + a.h <= b.y ||
    b.y + b.h <= a.y
  )
}

function inside(r: Box, W: number, H: number): boolean {
  return r.x >= 0 && r.y >= 0 && r.x + r.w <= W && r.y + r.h <= H
}

function segmentIntersectsRect(x1: number, y1: number, x2: number, y2: number, r: Box): boolean {
  const minX = r.x
  const maxX = r.x + r.w
  const minY = r.y
  const maxY = r.y + r.h
  const dx = x2 - x1
  const dy = y2 - y1
  let t0 = 0
  let t1 = 1
  const checks: [number, number][] = [
    [-dx, x1 - minX],
    [dx, maxX - x1],
    [-dy, y1 - minY],
    [dy, maxY - y1],
  ]
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false
    } else {
      const t = q / p
      if (p < 0) {
        if (t > t1) return false
        if (t > t0) t0 = t
      } else {
        if (t < t0) return false
        if (t < t1) t1 = t
      }
    }
  }
  return t0 <= t1
}

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALL_STATES: readonly AtlasState[] = [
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

const SUB_BY_STATE: Record<AtlasState, string> = {
  live: "Delivered",
  building: "Building",
  judging: "Judging",
  stuck: "Stuck",
  "needs-plan": "Plan ready",
  "needs-live": "Ready",
  "needs-model": "Model choice",
  waiting: "Waiting",
  planned: "New",
  unknown: "With the God",
}

const SAMPLE_WORDS = [
  "Sync", "offline", "reading", "bookmarks", "across", "multiple", "browser", "tabs",
  "printable", "margin", "notes", "keyboard", "shortcut", "overlay", "font", "picker",
  "touch", "targets", "dark", "contrast", "audit", "weekly", "progress", "chart",
  "export", "highlights", "archive", "search", "index", "cache", "migration",
]

const VIEWPORTS = [
  { name: "360x260", width: 360, height: 260 },
  { name: "360x400", width: 360, height: 400 },
  { name: "390x560", width: 390, height: 560 },
  { name: "768x700", width: 768, height: 700 },
  { name: "1172x760", width: 1172, height: 760 },
] as const

let totalLeaderCrossings = 0

function verifyLayout(input: AtlasLayoutInput, res: AtlasLayout, tag: string): string[] {
  const issues: string[] = []
  const { width: W, height: H, citadel, places, labels } = res

  // 1. Exact dimensions respected (never clamped to 320!)
  if (W !== Math.round(input.width) || H !== Math.round(input.height)) {
    issues.push(`${tag}: dimensions mismatch got ${W}x${H}, expected ${input.width}x${input.height}`)
  }

  // 2. Citadel & caption bounds, non-overlap, readable font >= 12
  if (!inside(citadel.box, W, H)) issues.push(`${tag}: citadel.box out of bounds`)
  if (!inside(citadel.caption, W, H)) issues.push(`${tag}: citadel.caption out of bounds`)
  if (rectsOverlap(citadel.box, citadel.caption)) issues.push(`${tag}: citadel.box overlaps citadel.caption`)
  if (citadel.caption.y < citadel.box.y + citadel.box.h) issues.push(`${tag}: citadel.caption must sit below citadel.box`)
  if (citadel.caption.fontSize < 12) issues.push(`${tag}: citadel caption font ${citadel.caption.fontSize} < 12`)

  // 3. Exact partition of all input quests across places and folds
  const seen = new Map<string, number>()
  for (const p of places) {
    if (p.count !== p.ids.length) issues.push(`${tag}: place ${p.id} count ${p.count} !== ids.length ${p.ids.length}`)
    if (p.kind === "quest" && p.ids.length !== 1) issues.push(`${tag}: quest place ${p.id} has ${p.ids.length} ids`)
    for (const id of p.ids) {
      seen.set(id, (seen.get(id) ?? 0) + 1)
    }
  }
  const inputIds = new Set(input.places.map(p => p.id))
  for (const id of inputIds) {
    const c = seen.get(id) ?? 0
    if (c !== 1) issues.push(`${tag}: input quest ${id} appeared ${c} times (must be 1)`)
  }
  for (const [id] of seen) {
    if (!inputIds.has(id)) issues.push(`${tag}: unknown quest id ${id} in output`)
  }

  // 4. Sign & 44x44 tap area checks
  const signBoxes: { id: string; box: Box }[] = []
  const tapBoxes: { id: string; box: Box }[] = []
  for (const p of places) {
    const sign: Box = { x: p.x - p.r, y: p.y - p.r, w: p.r * 2, h: p.r * 2 }
    const tap: Box = { x: p.x - 22, y: p.y - 22, w: 44, h: 44 }
    if (p.tap.w < 44 || p.tap.h < 44) issues.push(`${tag}: place ${p.id} tap area smaller than 44x44`)
    if (!inside(sign, W, H)) issues.push(`${tag}: sign ${p.id} out of bounds`)
    if (!inside(tap, W, H)) issues.push(`${tag}: 44x44 tap ${p.id} out of bounds`)
    if (rectsOverlap(sign, citadel.box) || rectsOverlap(tap, citadel.box)) {
      issues.push(`${tag}: place ${p.id} overlaps citadel.box`)
    }
    if (rectsOverlap(sign, citadel.caption) || rectsOverlap(tap, citadel.caption)) {
      issues.push(`${tag}: place ${p.id} overlaps citadel.caption`)
    }
    signBoxes.push({ id: p.id, box: sign })
    tapBoxes.push({ id: p.id, box: tap })
  }

  for (let i = 0; i < tapBoxes.length; i++) {
    for (let j = i + 1; j < tapBoxes.length; j++) {
      if (rectsOverlap(signBoxes[i]!.box, signBoxes[j]!.box)) {
        issues.push(`${tag}: signs ${signBoxes[i]!.id} & ${signBoxes[j]!.id} overlap`)
      }
      if (rectsOverlap(tapBoxes[i]!.box, tapBoxes[j]!.box)) {
        issues.push(`${tag}: 44x44 tap areas ${tapBoxes[i]!.id} & ${tapBoxes[j]!.id} overlap`)
      }
    }
  }

  // 5. Label checks: bounds, font sizes, overlaps with citadel/caption/signs/taps/other labels, no invented sub
  const inputById = new Map(input.places.map(p => [p.id, p]))
  const placeById = new Map(places.map(p => [p.id, p]))
  const labelByPlace = new Map<string, AtlasLayout["labels"][number]>()

  for (let i = 0; i < labels.length; i++) {
    const l = labels[i]!
    labelByPlace.set(l.placeId, l)
    if (l.fontSize < 13) issues.push(`${tag}: label ${l.placeId} title font ${l.fontSize} < 13`)
    if (l.subFontSize < 12) issues.push(`${tag}: label ${l.placeId} sub font ${l.subFontSize} < 12`)
    if (!inside(l.box, W, H)) issues.push(`${tag}: label ${l.placeId} out of bounds`)
    if (rectsOverlap(l.box, citadel.box)) issues.push(`${tag}: label ${l.placeId} overlaps citadel.box`)
    if (rectsOverlap(l.box, citadel.caption)) issues.push(`${tag}: label ${l.placeId} overlaps citadel.caption`)

    const orig = inputById.get(l.placeId)
    if (orig && l.sub && !orig.sub.trim()) {
      issues.push(`${tag}: label ${l.placeId} invented sub "${l.sub}" when input sub was empty`)
    }
    if (l.sub === "Judge, round 2" && orig?.sub !== "Judge, round 2") {
      issues.push(`${tag}: label ${l.placeId} hard-coded "Judge, round 2"`)
    }

    for (const tb of tapBoxes) {
      if (rectsOverlap(l.box, tb.box)) {
        issues.push(`${tag}: label ${l.placeId} overlaps 44x44 tap area of ${tb.id}`)
      }
    }
    for (let j = i + 1; j < labels.length; j++) {
      if (rectsOverlap(l.box, labels[j]!.box)) {
        issues.push(`${tag}: labels ${l.placeId} & ${labels[j]!.placeId} overlap`)
      }
    }

    // Leader line must not cross any other label box!
    if (l.leader) {
      for (let j = 0; j < labels.length; j++) {
        if (i === j) continue
        if (segmentIntersectsRect(l.leader.x1, l.leader.y1, l.leader.x2, l.leader.y2, labels[j]!.box)) {
          totalLeaderCrossings++
          issues.push(`${tag}: leader of ${l.placeId} crosses label ${labels[j]!.placeId}`)
        }
      }
    }

    const pl = placeById.get(l.placeId)
    if (!pl) issues.push(`${tag}: label references missing place ${l.placeId}`)
  }

  // 6. Every needing own place (kind === "quest" && needs) MUST have a label!
  for (const p of places) {
    if (p.kind === "quest" && p.needs && !labelByPlace.has(p.id)) {
      issues.push(`${tag}: needing own place ${p.id} has no label`)
    }
  }

  // 7. If there are active/labeled own places, labels must not disappear silently!
  const ownLabelEligible = places.filter(
    p => p.kind === "quest" && (p.needs || p.state === "building" || p.state === "judging" || p.state === "stuck" || p.state === "unknown"),
  )
  if (ownLabelEligible.length > 0 && labels.length === 0) {
    issues.push(`${tag}: ${ownLabelEligible.length} label-eligible own places produced 0 labels`)
  }

  return issues
}

// 0. Static purity check: no React imports or browser globals in layout.ts
{
  const src = readFileSync(join(import.meta.dir, "../../src/web/atlas/layout.ts"), "utf8")
  need(!/from\s+["']react["']/.test(src), "layout.ts must not import react")
  for (const banned of ["window", "document", "localStorage", "sessionStorage", "navigator", "HTMLElement", "requestAnimationFrame"]) {
    need(!new RegExp(`\\b${banned}\\b`).test(src), `layout.ts must not reference browser global ${banned}`)
  }
}

// Helper to build a PlaceIn
function mkPlace(id: string, title: string, state: AtlasState, opts: { needs?: boolean; campaign?: string; hero?: string; sub?: string } = {}): PlaceIn {
  const needs = opts.needs ?? (state === "stuck" || state === "needs-plan" || state === "needs-live" || state === "needs-model")
  return {
    id,
    title,
    sub: opts.sub ?? SUB_BY_STATE[state],
    state,
    needs,
    ...(opts.campaign ? { campaign: opts.campaign } : {}),
    ...(opts.hero ? { hero: opts.hero } : {}),
  }
}

type CaseSpec = {
  name: string
  campaigns: CampaignIn[]
  places: PlaceIn[]
  links: LinkIn[]
}

const explicitCases: CaseSpec[] = [
  { name: "0-quests", campaigns: [], places: [], links: [] },
  {
    name: "1-quest",
    campaigns: [{ id: "c1", name: "Start" }],
    places: [mkPlace("q1", "First wish", "building", { campaign: "c1", hero: "sable" })],
    links: [],
  },
  {
    name: "3-quests",
    campaigns: [{ id: "c1", name: "Print" }, { id: "c2", name: "Sync" }],
    places: [
      mkPlace("q1", "Clean typography", "live", { campaign: "c1" }),
      mkPlace("q2", "Offline bookmark sync", "stuck", { campaign: "c2", needs: true }),
      mkPlace("q3", "One-hand font dial", "needs-plan", { needs: true }),
    ],
    links: [],
  },
  {
    name: "14-quests",
    campaigns: [
      { id: "c1", name: "Reading" },
      { id: "c2", name: "Sync" },
      { id: "c3", name: "Touch" },
    ],
    places: [
      mkPlace("q1", "Clean reading typography", "live", { campaign: "c1" }),
      mkPlace("q2", "Saved highlights export", "live", { campaign: "c1" }),
      mkPlace("q3", "Print-ready shared notes", "live", { campaign: "c1" }),
      mkPlace("q4", "Long essay table of contents", "judging", { campaign: "c1", hero: "bramble" }),
      mkPlace("q5", "Keep footnotes in margins", "planned", { campaign: "c1" }),
      mkPlace("q6", "Local cache index", "live", { campaign: "c2" }),
      mkPlace("q7", "Weekly reading progress", "building", { campaign: "c2", hero: "sable" }),
      mkPlace("q8", "Cross-tab bookmark sync", "stuck", { campaign: "c2", needs: true }),
      mkPlace("q9", "Sync pause on low battery", "waiting", { campaign: "c2" }),
      mkPlace("q10", "Offline queue digest", "planned", { campaign: "c2" }),
      mkPlace("q11", "Bottom thumb bar", "live", { campaign: "c3" }),
      mkPlace("q12", "One-hand font size dial", "needs-plan", { campaign: "c3", needs: true }),
      mkPlace("q13", "Dark contrast audit", "live"),
      mkPlace("q14", "Keyboard shortcut hints", "building", { hero: "vesper" }),
    ],
    links: [],
  },
  {
    name: "60-quests-mixed",
    campaigns: [
      { id: "c1", name: "Reading" },
      { id: "c2", name: "Sync" },
      { id: "c3", name: "Touch" },
      { id: "c4", name: "Search" },
      { id: "c5", name: "Export" },
    ],
    places: Array.from({ length: 60 }, (_, i) => {
      const c = i < 50 ? `c${(i % 5) + 1}` : undefined
      const inCamp = Math.floor(i / 5)
      const st: AtlasState =
        inCamp < 5 ? "live"
          : inCamp < 7 ? (i % 2 === 0 ? "building" : "judging")
            : inCamp === 7 ? (i === 36 ? "stuck" : "needs-plan")
              : "planned"
      return mkPlace(`q${i + 1}`, `Quest ${i + 1} ${SAMPLE_WORDS[i % SAMPLE_WORDS.length]} ${SAMPLE_WORDS[(i * 3) % SAMPLE_WORDS.length]}`, st, {
        campaign: c,
        hero: st === "building" || st === "judging" ? "sable" : undefined,
      })
    }),
    links: [],
  },
  {
    name: "60-all-active-no-campaigns",
    campaigns: [],
    places: Array.from({ length: 60 }, (_, i) =>
      mkPlace(`a${i + 1}`, `Active task ${i + 1} ${SAMPLE_WORDS[i % SAMPLE_WORDS.length]}`, i % 4 === 0 ? "judging" : "building", {
        needs: false,
        hero: "sable",
      }),
    ),
    links: [],
  },
  {
    name: "200-all-active",
    campaigns: [],
    places: Array.from({ length: 200 }, (_, i) =>
      mkPlace(`m${i + 1}`, `Quest ${i + 1} ${SAMPLE_WORDS[i % SAMPLE_WORDS.length]}`, i % 5 === 0 ? "judging" : "building", {
        needs: false,
      }),
    ),
    links: [],
  },
  {
    name: "all-needing-60",
    campaigns: [],
    places: Array.from({ length: 60 }, (_, i) => {
      const st: AtlasState = i % 4 === 0 ? "stuck" : i % 4 === 1 ? "needs-model" : i % 4 === 2 ? "needs-plan" : "needs-live"
      return mkPlace(`n${i + 1}`, `Decision ${i + 1} ${SAMPLE_WORDS[i % SAMPLE_WORDS.length]}`, st, { needs: true })
    }),
    links: [],
  },
  {
    name: "one-campaign-of-20",
    campaigns: [{ id: "c1", name: "Long Campaign" }],
    places: Array.from({ length: 20 }, (_, i) => {
      const st: AtlasState = i < 11 ? "live" : i < 14 ? "building" : i === 14 ? "stuck" : "planned"
      return mkPlace(`oc${i + 1}`, `Step ${i + 1} ${SAMPLE_WORDS[i % SAMPLE_WORDS.length]} flow`, st, {
        campaign: "c1",
        hero: st === "building" ? "sable" : undefined,
      })
    }),
    links: [],
  },
  {
    name: "very-long-empty-and-giant-word",
    campaigns: [{ id: "c1", name: "Strings" }],
    places: [
      mkPlace("s1", "Automatically preserve offline highlight annotations across disconnected multi-device editing sessions without dropping anything ever", "building", { campaign: "c1" }),
      mkPlace("s2", "", "stuck", { campaign: "c1", needs: true }),
      mkPlace("s3", "   ", "unknown", { needs: false }),
      mkPlace("s4", "SupercalifragilisticexpialidociousAntidisestablishmentarianismExtraordinarilyLongSingleTokenWithoutAnySpacesAtAll", "needs-plan", { needs: true }),
      mkPlace("s5", "Empty subline test", "judging", { sub: "" }),
    ],
    links: [],
  },
  {
    name: "lone-links",
    campaigns: [],
    places: [
      mkPlace("l1", "Base auth storage", "building", { hero: "sable" }),
      mkPlace("l2", "Session refresh", "waiting"),
      mkPlace("l3", "Sign-out everywhere", "waiting"),
      mkPlace("l4", "Independent search index", "building", { hero: "kestrel" }),
      mkPlace("l5", "Dark theme polish", "live"),
      mkPlace("l6", "New wish from phone", "unknown"),
    ],
    links: [
      { from: "l1", to: "l2" },
      { from: "l2", to: "l3" },
    ],
  },
]

function randomWorkspace(seed: number): CaseSpec {
  const rng = mulberry32(seed)
  const numCamps = Math.floor(rng() * 6) // 0..5
  const campaigns: CampaignIn[] = Array.from({ length: numCamps }, (_, i) => ({
    id: `c${i + 1}`,
    name: `Campaign ${i + 1}`,
  }))
  const totalQ = Math.floor(rng() * 75) // 0..74
  const places: PlaceIn[] = []
  const links: LinkIn[] = []

  for (let i = 0; i < totalQ; i++) {
    const state = ALL_STATES[Math.floor(rng() * ALL_STATES.length)]!
    const camp = numCamps > 0 && state !== "unknown" && rng() < 0.65
      ? campaigns[Math.floor(rng() * numCamps)]!.id
      : undefined
    const needs = state === "stuck" || state === "needs-plan" || state === "needs-live" || state === "needs-model"
      ? rng() < 0.85
      : false
    const wordCount = rng() < 0.05 ? 0 : 1 + Math.floor(rng() * 8)
    const title = wordCount === 0
      ? ""
      : Array.from({ length: wordCount }, () => SAMPLE_WORDS[Math.floor(rng() * SAMPLE_WORDS.length)]!).join(" ")
    places.push({
      id: `r${seed}-${i + 1}`,
      title,
      sub: SUB_BY_STATE[state],
      state,
      needs,
      ...(camp ? { campaign: camp } : {}),
      ...(state === "building" || state === "judging" ? { hero: "sable" } : {}),
    })
  }

  // Add random links among lone places
  const lones = places.filter(p => !p.campaign)
  if (lones.length >= 2) {
    const linkCount = Math.min(4, Math.floor(rng() * 5))
    for (let k = 0; k < linkCount; k++) {
      const a = lones[Math.floor(rng() * lones.length)]!
      const b = lones[Math.floor(rng() * lones.length)]!
      if (a.id !== b.id) links.push({ from: a.id, to: b.id })
    }
  }

  return { name: `rand#${seed}`, campaigns, places, links }
}

let totalRuns = 0
const failures: string[] = []

// 1. Run all explicit edge cases across all 5 viewports + check determinism
for (const tc of explicitCases) {
  for (const vp of VIEWPORTS) {
    totalRuns++
    const input: AtlasLayoutInput = {
      width: vp.width,
      height: vp.height,
      campaigns: tc.campaigns,
      places: tc.places,
      links: tc.links,
    }
    const r1 = layoutAtlas(input)
    const r2 = layoutAtlas(input)
    if (JSON.stringify(r1) !== JSON.stringify(r2)) {
      failures.push(`NON-DETERMINISTIC on ${tc.name}@${vp.name}`)
    }
    const issues = verifyLayout(input, r1, `${tc.name}@${vp.name}`)
    if (issues.length) failures.push(...issues.slice(0, 5))
  }
}

// Verify linked lone places actually get a link vein and sit near each other
{
  const linkCase = explicitCases.find(c => c.name === "lone-links")!
  const res = layoutAtlas({ width: 768, height: 700, campaigns: linkCase.campaigns, places: linkCase.places, links: linkCase.links })
  const linkVeins = res.veins.filter(v => v.flow === "link")
  need(linkVeins.length === 2, `lone-links expected 2 link veins, got ${linkVeins.length}`)
  const p1 = res.places.find(p => p.id === "l1")!
  const p2 = res.places.find(p => p.id === "l2")!
  const p3 = res.places.find(p => p.id === "l3")!
  const d12 = Math.hypot(p1.x - p2.x, p1.y - p2.y)
  const d23 = Math.hypot(p2.x - p3.x, p2.y - p3.y)
  need(d12 < 240 && d23 < 240, `linked lone places should sit near each other (got d12=${d12.toFixed(1)}, d23=${d23.toFixed(1)})`)
}

// Verify 60 all-active quests at 390x560 DOES show labels (fixes silent label disappearance)
{
  const active60 = explicitCases.find(c => c.name === "60-all-active-no-campaigns")!
  const res = layoutAtlas({ width: 390, height: 560, campaigns: [], places: active60.places, links: [] })
  need(res.labels.length >= 4, `60 all-active at 390x560 must show labels (got ${res.labels.length})`)
}

// 2. Run 250 seeded random workspaces with ALL states across all 5 viewports (1,250 random layouts!)
for (let seed = 1; seed <= 250; seed++) {
  const ws = randomWorkspace(seed * 7919)
  for (const vp of VIEWPORTS) {
    totalRuns++
    const input: AtlasLayoutInput = {
      width: vp.width,
      height: vp.height,
      campaigns: ws.campaigns,
      places: ws.places,
      links: ws.links,
    }
    const res = layoutAtlas(input)
    const issues = verifyLayout(input, res, `${ws.name}@${vp.name}`)
    if (issues.length) failures.push(...issues.slice(0, 3))
    if (failures.length > 30) break
  }
  if (failures.length > 30) break
}

// 3. Incremental stability: +1 quest on 14 moves the others little (with campaigns AND without campaigns!)
function measureStability(name: string, campaigns: CampaignIn[], basePlaces: PlaceIn[], extra: PlaceIn, width: number, height: number) {
  const before = layoutAtlas({ width, height, campaigns, places: basePlaces, links: [] })
  const after = layoutAtlas({ width, height, campaigns, places: [...basePlaces, extra], links: [] })
  let sum = 0
  let max = 0
  let matched = 0
  for (const p of before.places) {
    const p2 = after.places.find(x => x.id === p.id)
    if (p2) {
      const d = Math.hypot(p2.x - p.x, p2.y - p.y)
      sum += d
      if (d > max) max = d
      matched++
    }
  }
  const avg = matched ? sum / matched : 0
  console.log(`Stability (${name}): avg shift ${avg.toFixed(1)} px, max shift ${max.toFixed(1)} px across ${matched} places`)
  need(matched >= 6, `Stability (${name}): too few matched places (${matched})`)
  need(avg <= 30, `Stability (${name}): average shift ${avg.toFixed(1)} px exceeded 30 px limit`)
}

{
  const case14 = explicitCases.find(c => c.name === "14-quests")!
  measureStability(
    "14+1 with campaigns @ 1172x760",
    case14.campaigns,
    case14.places,
    mkPlace("q15", "Add RSS feed import", "building", { hero: "sable" }),
    1172,
    760,
  )
  const lone14 = case14.places.map(p => ({ ...p, campaign: undefined }))
  measureStability(
    "14+1 lone quests @ 1172x760",
    [],
    lone14,
    mkPlace("q15", "Add RSS feed import", "building", { hero: "sable" }),
    1172,
    760,
  )
  measureStability(
    "14+1 with campaigns @ 390x560",
    case14.campaigns,
    case14.places,
    mkPlace("q15", "Add RSS feed import", "building", { hero: "sable" }),
    390,
    560,
  )
}

// 4. Performance: time for 60 quests at 390x560 must be <= 60 ms
{
  const active60 = explicitCases.find(c => c.name === "60-all-active-no-campaigns")!
  const mixed60 = explicitCases.find(c => c.name === "60-quests-mixed")!
  const needing60 = explicitCases.find(c => c.name === "all-needing-60")!
  // Warmup
  layoutAtlas({ width: 390, height: 560, campaigns: [], places: active60.places, links: [] })
  layoutAtlas({ width: 390, height: 560, campaigns: mixed60.campaigns, places: mixed60.places, links: [] })
  layoutAtlas({ width: 390, height: 560, campaigns: [], places: needing60.places, links: [] })

  const runs = 20
  const t0 = performance.now()
  for (let i = 0; i < runs; i++) {
    layoutAtlas({ width: 390, height: 560, campaigns: [], places: active60.places, links: [] })
  }
  const activeMs = (performance.now() - t0) / runs

  const t1 = performance.now()
  for (let i = 0; i < runs; i++) {
    layoutAtlas({ width: 390, height: 560, campaigns: mixed60.campaigns, places: mixed60.places, links: [] })
  }
  const mixedMs = (performance.now() - t1) / runs

  const t2 = performance.now()
  for (let i = 0; i < runs; i++) {
    layoutAtlas({ width: 390, height: 560, campaigns: [], places: needing60.places, links: [] })
  }
  const needingMs = (performance.now() - t2) / runs

  console.log(`Timing 60 quests @ 390x560: all-active ${activeMs.toFixed(2)} ms, mixed ${mixedMs.toFixed(2)} ms, all-needing ${needingMs.toFixed(2)} ms (limit 60 ms)`)
  need(activeMs <= 60, `60 all-active quests at 390x560 took ${activeMs.toFixed(2)} ms (> 60 ms)`)
  need(mixedMs <= 60, `60 mixed quests at 390x560 took ${mixedMs.toFixed(2)} ms (> 60 ms)`)
  need(needingMs <= 60, `60 all-needing quests at 390x560 took ${needingMs.toFixed(2)} ms (> 60 ms)`)
}

if (failures.length) {
  console.error(`Atlas layout failures (${failures.length}):\n${failures.slice(0, 20).join("\n")}`)
  process.exit(1)
}

console.log(`All atlas-layout checks passed (${totalRuns} layouts, 0 overlaps, ${totalLeaderCrossings} leader crossings).`)
