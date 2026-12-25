/**
 * Pure deterministic auto-layout engine for the Blood Atlas.
 * Zero DOM, React, or browser globals. Same input always yields the exact same layout.
 * Guarantees zero overlaps across signs, 44x44 tap areas, citadel, caption, labels, and viewport edges.
 */

export type AtlasState =
  | "live"
  | "building"
  | "judging"
  | "stuck"
  | "needs-plan"
  | "needs-live"
  | "needs-model"
  | "waiting"
  | "planned"
  | "unknown"

export type CampaignIn = {
  id: string
  name: string
}

export type PlaceIn = {
  id: string
  title: string
  sub: string
  state: AtlasState
  needs: boolean
  campaign?: string
  hero?: string
}

export type LinkIn = {
  from: string
  to: string
}

export type AtlasLayoutInput = {
  width: number
  height: number
  campaigns: CampaignIn[]
  places: PlaceIn[]
  links: LinkIn[]
}

export type Box = {
  x: number
  y: number
  w: number
  h: number
}

export type CitadelLayout = {
  cx: number
  cy: number
  w: number
  h: number
  box: Box
  caption: Box & { fontSize: number }
}

export type PlaceLayout = {
  id: string
  kind: "quest" | "folded"
  state: AtlasState
  needs: boolean
  x: number
  y: number
  r: number
  /** 44x44 touch tap target centered on (x, y). */
  tap: Box
  count: number
  /** Input place ids represented by this node (length 1 for quest, >= 1 for folded). */
  ids: string[]
  title: string
  sub: string
  hero?: string
  campaign?: string
}

export type LeaderLine = {
  x1: number
  y1: number
  x2: number
  y2: number
}

export type LabelLayout = {
  placeId: string
  x: number
  y: number
  w: number
  h: number
  box: Box
  lines: string[]
  sub: string
  fontSize: number
  subFontSize: number
  lineHeight: number
  needs: boolean
  state: AtlasState
  leader: LeaderLine | null
}

export type VeinFlow = "live" | "active" | "stuck" | "planned" | "link"

export type VeinLayout = {
  id: string
  fromId: string
  toId: string
  campaign?: string
  flow: VeinFlow
  d: string
}

export type CrackLayout = {
  placeId: string
  d: string
}

export type AtlasLayout = {
  width: number
  height: number
  citadel: CitadelLayout
  places: PlaceLayout[]
  labels: LabelLayout[]
  /** Leader lines are routed to avoid other label boxes, and should also be drawn beneath labels as a safety layer. */
  leadersUnderLabels: boolean
  veins: VeinLayout[]
  cracks: CrackLayout[]
}

type Bounds = { left: number; top: number; right: number; bottom: number }

type WorkingItem = {
  id: string
  kind: "quest" | "folded"
  state: AtlasState
  needs: boolean
  title: string
  sub: string
  hero?: string
  campaign?: string
  count: number
  ids: string[]
  source: PlaceIn[]
  order: number
}

type PositionedItem = WorkingItem & {
  x: number
  y: number
  r: number
  baseAngle: number
  showLabel: boolean
}

const TAP_SIZE = 44
const HALF_TAP = TAP_SIZE / 2
const GOLDEN_ANGLE = 2.399963229728653

const PRESET_ANGLES_DESK = [-2.42, -0.18, 1.52, 2.52, -0.92, 0.72, -1.78, 2.02]
const PRESET_ANGLES_PHONE = [-2.22, -0.54, 1.58, 2.38, 0.78, -1.48, 2.02, -2.72]

function hashStr(str: string): number {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function rectsOverlap(a: Box, b: Box, pad = 0): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  )
}

function rectInside(r: Box, bounds: Bounds): boolean {
  return (
    r.x >= bounds.left &&
    r.y >= bounds.top &&
    r.x + r.w <= bounds.right &&
    r.y + r.h <= bounds.bottom
  )
}

function rectDistToPoint(r: Box, px: number, py: number): number {
  const cx = clamp(px, r.x, r.x + r.w)
  const cy = clamp(py, r.y, r.y + r.h)
  return Math.hypot(px - cx, py - cy)
}

function segmentIntersectsRect(x1: number, y1: number, x2: number, y2: number, r: Box, pad = 0): boolean {
  const minX = r.x - pad
  const maxX = r.x + r.w + pad
  const minY = r.y - pad
  const maxY = r.y + r.h + pad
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

function shouldShowLabel(p: Pick<PlaceIn, "state" | "needs">): boolean {
  return (
    p.needs ||
    p.state === "stuck" ||
    p.state === "unknown" ||
    p.state === "judging" ||
    p.state === "building" ||
    p.state === "needs-plan" ||
    p.state === "needs-live" ||
    p.state === "needs-model"
  )
}

/** Lower rank = higher urgency: needs you > stuck > unknown > judging > building > waiting > planned > live. */
function urgencyRank(p: Pick<PlaceIn, "state" | "needs">): number {
  if (p.needs) {
    if (p.state === "stuck") return 0
    if (p.state === "needs-model") return 1
    if (p.state === "needs-plan") return 2
    if (p.state === "needs-live") return 3
    return 4
  }
  switch (p.state) {
    case "stuck": return 5
    case "unknown": return 6
    case "judging": return 7
    case "building": return 8
    case "needs-model":
    case "needs-plan":
    case "needs-live": return 9
    case "waiting": return 10
    case "planned": return 11
    case "live": return 12
  }
}

function estimateTextWidth(text: string, fontSize: number): number {
  let w = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "i" || ch === "l" || ch === "I" || ch === "!" || ch === "." || ch === "," || ch === ":" || ch === " ") {
      w += 0.36
    } else if (ch === "m" || ch === "w" || ch === "M" || ch === "W" || ch === "—") {
      w += 0.9
    } else if (ch >= "A" && ch <= "Z") {
      w += 0.72
    } else {
      w += 0.62
    }
  }
  return Math.ceil(w * fontSize)
}

function clipTextToWidth(text: string, maxW: number, fontSize: number): string {
  const clean = text.trim().replace(/\s+/g, " ")
  if (!clean) return ""
  if (estimateTextWidth(clean, fontSize) <= maxW) return clean
  let cut = clean
  while (cut.length > 1 && estimateTextWidth(`${cut}…`, fontSize) > maxW) {
    cut = cut.slice(0, -1).trimEnd()
  }
  return `${cut}…`
}

function wrapTitle(title: string, maxLineW: number, fontSize: number, maxLines: 1 | 2 = 2): { lines: string[]; textW: number } {
  const clean = String(title ?? "").trim().replace(/\s+/g, " ")
  if (!clean) {
    return { lines: ["—"], textW: estimateTextWidth("—", fontSize) }
  }

  const fullW = estimateTextWidth(clean, fontSize)
  if (fullW <= maxLineW) {
    return { lines: [clean], textW: fullW }
  }

  if (maxLines === 1) {
    const single = clipTextToWidth(clean, maxLineW, fontSize)
    return { lines: [single], textW: estimateTextWidth(single, fontSize) }
  }

  const words = clean.split(" ")
  if (words.length === 1) {
    // Single giant word: split cleanly across 2 lines, keeping both within maxLineW.
    let a = ""
    let idx = 0
    while (idx < clean.length && estimateTextWidth(a + clean[idx]!, fontSize) <= maxLineW) {
      a += clean[idx]!
      idx++
    }
    if (!a) {
      a = clean[0]!
      idx = 1
    }
    const rest = clean.slice(idx)
    if (!rest) return { lines: [a], textW: estimateTextWidth(a, fontSize) }
    const b = clipTextToWidth(rest, maxLineW, fontSize)
    return { lines: [a, b], textW: Math.max(estimateTextWidth(a, fontSize), estimateTextWidth(b, fontSize)) }
  }

  let best: { l1: string; l2: string; w1: number; w2: number; maxW: number; diff: number } | null = null
  for (let split = 1; split < words.length; split++) {
    const l1 = words.slice(0, split).join(" ")
    const l2 = words.slice(split).join(" ")
    const w1 = estimateTextWidth(l1, fontSize)
    const w2 = estimateTextWidth(l2, fontSize)
    const maxW = Math.max(w1, w2)
    const diff = Math.abs(w1 - w2)
    if (
      !best ||
      (maxW <= maxLineW && (best.maxW > maxLineW || diff < best.diff)) ||
      (best.maxW > maxLineW && maxW < best.maxW)
    ) {
      best = { l1, l2, w1, w2, maxW, diff }
    }
  }

  let line1 = best!.l1
  let line2 = best!.l2
  if (best!.w1 > maxLineW) {
    let cut1 = line1
    while (estimateTextWidth(cut1, fontSize) > maxLineW && cut1.length > 1) {
      const sp = cut1.lastIndexOf(" ")
      cut1 = sp > 0 ? cut1.slice(0, sp) : cut1.slice(0, -1)
    }
    const rest = clean.slice(cut1.length).trim()
    line1 = cut1
    line2 = rest
  }
  if (line2 && estimateTextWidth(line2, fontSize) > maxLineW) {
    line2 = clipTextToWidth(line2, maxLineW, fontSize)
  }

  const lines = line2 ? [line1, line2] : [line1]
  const finalW = lines.reduce((m, l) => Math.max(m, estimateTextWidth(l, fontSize)), 0)
  return { lines, textW: finalW }
}

function foldedTitle(count: number, sub: string): string {
  const s = sub.trim()
  return s ? `${count} ${s}` : `${count}`
}

function makeFoldedItem(
  id: string,
  state: AtlasState,
  needs: boolean,
  source: PlaceIn[],
  order: number,
  campaign?: string,
): WorkingItem {
  const sub = source[0]?.sub.trim() ?? ""
  return {
    id,
    kind: "folded",
    state,
    needs,
    title: foldedTitle(source.length, sub),
    sub,
    campaign,
    count: source.length,
    ids: source.map(q => q.id),
    source: [...source],
    order,
  }
}

function makeQuestItem(q: PlaceIn, order: number, campaign?: string): WorkingItem {
  return {
    id: q.id,
    kind: "quest",
    state: q.state,
    needs: q.needs,
    title: q.title,
    sub: q.sub.trim(),
    hero: q.hero,
    campaign,
    count: 1,
    ids: [q.id],
    source: [q],
    order,
  }
}

function foldCampaignQuests(
  camp: CampaignIn,
  campQuests: { place: PlaceIn; order: number }[],
  isCompact: boolean,
  totalQuests: number,
): WorkingItem[] {
  const items: WorkingItem[] = []
  const n = campQuests.length
  if (n === 0) return items

  // Leading consecutive finished runs
  let leadLive = 0
  while (leadLive < n && campQuests[leadLive]!.place.state === "live" && !campQuests[leadLive]!.place.needs) {
    leadLive++
  }

  const foldLiveThreshold = n >= 6 || totalQuests >= 20 || isCompact ? 2 : 3
  let startIdx = 0
  if (leadLive >= foldLiveThreshold) {
    const slice = campQuests.slice(0, leadLive)
    items.push(makeFoldedItem(`fold-live-${camp.id}`, "live", false, slice.map(x => x.place), slice[0]!.order, camp.id))
    startIdx = leadLive
  }

  // Trailing consecutive planned runs
  let trailStart = n
  while (
    trailStart > startIdx &&
    campQuests[trailStart - 1]!.place.state === "planned" &&
    !campQuests[trailStart - 1]!.place.needs
  ) {
    trailStart--
  }
  const trailLen = n - trailStart
  const keepTailPlanned = n >= 8 || totalQuests >= 24 ? 1 : 2
  let middleEnd = n
  let foldedPlanned: { place: PlaceIn; order: number }[] | null = null
  if (trailLen > keepTailPlanned) {
    middleEnd = trailStart + keepTailPlanned
    foldedPlanned = campQuests.slice(middleEnd)
  }

  // Middle items: collapse long interior consecutive live runs
  let i = startIdx
  while (i < middleEnd) {
    const cur = campQuests[i]!
    if (cur.place.state === "live" && !cur.place.needs && (middleEnd - startIdx > 5 || totalQuests >= 24)) {
      let j = i
      while (j < middleEnd && campQuests[j]!.place.state === "live" && !campQuests[j]!.place.needs) j++
      if (j - i >= 2) {
        const slice = campQuests.slice(i, j)
        items.push(makeFoldedItem(`fold-mid-${camp.id}-${i}`, "live", false, slice.map(x => x.place), slice[0]!.order, camp.id))
        i = j
        continue
      }
    }
    items.push(makeQuestItem(cur.place, cur.order, camp.id))
    i++
  }

  if (foldedPlanned && foldedPlanned.length) {
    items.push(
      makeFoldedItem(
        `fold-plan-${camp.id}`,
        "planned",
        false,
        foldedPlanned.map(x => x.place),
        foldedPlanned[0]!.order,
        camp.id,
      ),
    )
  }

  return items
}

function buildInitialItems(
  campaigns: CampaignIn[],
  places: PlaceIn[],
  links: LinkIn[],
  isCompact: boolean,
  isPhone: boolean,
): WorkingItem[] {
  const byCamp = new Map<string, { place: PlaceIn; order: number }[]>()
  for (const c of campaigns) byCamp.set(c.id, [])

  const solos: { place: PlaceIn; order: number }[] = []
  for (let i = 0; i < places.length; i++) {
    const p = places[i]!
    const bucket = p.campaign ? byCamp.get(p.campaign) : undefined
    if (bucket) bucket.push({ place: p, order: i })
    else solos.push({ place: p, order: i })
  }

  const out: WorkingItem[] = []
  for (const c of campaigns) {
    const list = byCamp.get(c.id)!
    if (!list.length) continue
    out.push(...foldCampaignQuests(c, list, isCompact, places.length))
  }

  // Track lone ids that participate in a link between two lone places so we prefer keeping them unfolded initially.
  const soloIdSet = new Set(solos.map(s => s.place.id))
  const linkedSoloIds = new Set<string>()
  for (const l of links) {
    if (l.from !== l.to && soloIdSet.has(l.from) && soloIdSet.has(l.to)) {
      linkedSoloIds.add(l.from)
      linkedSoloIds.add(l.to)
    }
  }

  const liveSolos = solos.filter(s => !shouldShowLabel(s.place) && s.place.state === "live" && !linkedSoloIds.has(s.place.id))
  const planSolos = solos.filter(s => !shouldShowLabel(s.place) && s.place.state === "planned" && !linkedSoloIds.has(s.place.id))
  const waitSolos = solos.filter(s => !shouldShowLabel(s.place) && s.place.state === "waiting" && !linkedSoloIds.has(s.place.id))

  const foldLiveSolos = liveSolos.length > (isPhone ? 2 : 4)
  const foldPlanSolos = planSolos.length > (isPhone ? 2 : 3)
  const foldWaitSolos = waitSolos.length > (isPhone ? 2 : 3)

  const liveBag: { place: PlaceIn; order: number }[] = []
  const planBag: { place: PlaceIn; order: number }[] = []
  const waitBag: { place: PlaceIn; order: number }[] = []

  for (const s of solos) {
    const p = s.place
    if (!shouldShowLabel(p) && !linkedSoloIds.has(p.id)) {
      if (p.state === "live" && foldLiveSolos) { liveBag.push(s); continue }
      if (p.state === "planned" && foldPlanSolos) { planBag.push(s); continue }
      if (p.state === "waiting" && foldWaitSolos) { waitBag.push(s); continue }
    }
    out.push(makeQuestItem(p, s.order))
  }

  if (liveBag.length) out.push(makeFoldedItem("fold-solo-live", "live", false, liveBag.map(x => x.place), liveBag[0]!.order))
  if (waitBag.length) out.push(makeFoldedItem("fold-solo-waiting", "waiting", false, waitBag.map(x => x.place), waitBag[0]!.order))
  if (planBag.length) out.push(makeFoldedItem("fold-solo-planned", "planned", false, planBag.map(x => x.place), planBag[0]!.order))

  return out
}

function itemSlotCost(it: WorkingItem): number {
  return it.kind === "quest" && shouldShowLabel(it) ? 3.2 : 1
}

function totalSlotCost(items: WorkingItem[]): number {
  let sum = 0
  for (const it of items) sum += itemSlotCost(it)
  return sum
}

/** Fold overflow items by kind into counted pieces, removing least-urgent own quests first. */
function foldItemsDown(items: WorkingItem[], targetSlots: number, forceAtLeastOne = false): WorkingItem[] {
  const next = items.map(it => ({ ...it, ids: [...it.ids], source: [...it.source] }))
  let foldedCount = 0

  const mergeIntoKindFold = (victim: WorkingItem) => {
    const foldId = `fold-kind-${victim.state}${victim.needs ? "-needs" : ""}`
    const existing = next.find(x => x.id === foldId)
    if (existing) {
      existing.source.push(...victim.source)
      existing.ids.push(...victim.ids)
      existing.count = existing.ids.length
      existing.title = foldedTitle(existing.count, existing.sub)
      existing.order = Math.min(existing.order, victim.order)
    } else {
      next.push(makeFoldedItem(foldId, victim.state, victim.needs, victim.source, victim.order))
    }
  }

  // 1. Fold least-urgent own quests (kind === "quest") into kind-grouped folded pieces.
  // Skip folding a singleton unlabeled quest that wouldn't merge with another of its kind (saves 0 slots).
  while (totalSlotCost(next) > targetSlots || (forceAtLeastOne && foldedCount === 0)) {
    const kindCounts = new Map<string, number>()
    for (const it of next) {
      const k = `${it.state}:${it.needs ? 1 : 0}`
      kindCounts.set(k, (kindCounts.get(k) ?? 0) + (it.kind === "folded" && !it.campaign ? 2 : 1))
    }

    let victimIdx = -1
    let worstRank = -1
    let worstOrder = -1
    for (let i = 0; i < next.length; i++) {
      const it = next[i]!
      if (it.kind !== "quest") continue
      const k = `${it.state}:${it.needs ? 1 : 0}`
      const canMerge = (kindCounts.get(k) ?? 0) >= 2
      if (!shouldShowLabel(it) && !canMerge) continue
      const r = urgencyRank(it)
      // Prefer folding items that merge cleanly over creating a singleton fold of a labeled state
      const effRank = canMerge ? r : r - 0.5
      if (effRank > worstRank || (effRank === worstRank && it.order > worstOrder)) {
        worstRank = effRank
        worstOrder = it.order
        victimIdx = i
      }
    }
    if (victimIdx < 0) break
    const [victim] = next.splice(victimIdx, 1)
    mergeIntoKindFold(victim!)
    foldedCount++
    if (forceAtLeastOne && totalSlotCost(next) <= targetSlots) break
  }

  // 2. If still over budget (e.g. many campaign-scoped folds), merge campaign-scoped folds into global kind folds.
  if (totalSlotCost(next) > targetSlots || (forceAtLeastOne && foldedCount === 0)) {
    for (let i = next.length - 1; i >= 0; i--) {
      const it = next[i]!
      if (it.kind === "folded" && it.campaign) {
        next.splice(i, 1)
        mergeIntoKindFold(it)
        foldedCount++
        if (totalSlotCost(next) <= targetSlots && !forceAtLeastOne) break
      }
    }
  }

  // 3. Last resort for tiny viewports with 10+ distinct states all folded: merge the two lowest-urgency folds.
  while ((totalSlotCost(next) > targetSlots || (forceAtLeastOne && foldedCount === 0)) && next.length > 1) {
    const foldIndices: number[] = []
    for (let i = 0; i < next.length; i++) {
      if (next[i]!.kind === "folded") foldIndices.push(i)
    }
    if (foldIndices.length < 2) break
    foldIndices.sort((a, b) => {
      const ra = urgencyRank(next[a]!)
      const rb = urgencyRank(next[b]!)
      return rb - ra || next[b]!.order - next[a]!.order
    })
    const idxLow = foldIndices[0]!
    const idxKeep = foldIndices[1]!
    const low = next[idxLow]!
    const keep = next[idxKeep]!
    keep.source.push(...low.source)
    keep.ids.push(...low.ids)
    keep.count = keep.ids.length
    keep.needs = keep.needs || low.needs
    keep.title = foldedTitle(keep.count, keep.sub)
    keep.order = Math.min(keep.order, low.order)
    next.splice(idxLow, 1)
    foldedCount++
    if (forceAtLeastOne && totalSlotCost(next) <= targetSlots) break
  }

  return next
}

/** Build connected components of lone items linked via input.links, ordered deterministically by earliest order. */
function loneComponents(loneItems: WorkingItem[], links: LinkIn[]): WorkingItem[][] {
  if (!loneItems.length) return []
  const byInputId = new Map<string, number>()
  for (let i = 0; i < loneItems.length; i++) {
    for (const id of loneItems[i]!.ids) byInputId.set(id, i)
  }
  const adj: number[][] = Array.from({ length: loneItems.length }, () => [])
  for (const l of links) {
    const a = byInputId.get(l.from)
    const b = byInputId.get(l.to)
    if (a === undefined || b === undefined || a === b) continue
    if (!adj[a]!.includes(b)) adj[a]!.push(b)
    if (!adj[b]!.includes(a)) adj[b]!.push(a)
  }

  const visited = new Uint8Array(loneItems.length)
  const comps: WorkingItem[][] = []
  for (let i = 0; i < loneItems.length; i++) {
    if (visited[i]) continue
    const queue = [i]
    visited[i] = 1
    const groupIdx: number[] = []
    while (queue.length) {
      const cur = queue.shift()!
      groupIdx.push(cur)
      for (const nb of adj[cur]!) {
        if (!visited[nb]) {
          visited[nb] = 1
          queue.push(nb)
        }
      }
    }
    groupIdx.sort((a, b) => loneItems[a]!.order - loneItems[b]!.order)
    comps.push(groupIdx.map(idx => loneItems[idx]!))
  }
  comps.sort((a, b) => a[0]!.order - b[0]!.order)
  return comps
}

function tryPlaceAndLabel(
  items: WorkingItem[],
  campaigns: CampaignIn[],
  links: LinkIn[],
  W: number,
  H: number,
  bounds: Bounds,
  citadel: CitadelLayout,
  isPhone: boolean,
  isCompact: boolean,
): { ok: true; places: PlaceLayout[]; labels: LabelLayout[]; veins: VeinLayout[]; cracks: CrackLayout[] } | { ok: false; reason: "sign" | "needs-label" | "no-labels" } {
  const cx = citadel.cx
  const cy = citadel.cy

  // Partition items into campaign streams (preserving campaign order) and lone items.
  const campItemsMap = new Map<string, WorkingItem[]>()
  for (const c of campaigns) campItemsMap.set(c.id, [])
  const loneItems: WorkingItem[] = []
  for (const it of items) {
    const bucket = it.campaign ? campItemsMap.get(it.campaign) : undefined
    if (bucket) bucket.push(it)
    else loneItems.push(it)
  }
  for (const list of campItemsMap.values()) list.sort((a, b) => a.order - b.order)
  loneItems.sort((a, b) => a.order - b.order)

  const activeCampaigns = campaigns.filter(c => (campItemsMap.get(c.id)?.length ?? 0) > 0)
  const presets = isPhone ? PRESET_ANGLES_PHONE : PRESET_ANGLES_DESK
  const campAngles = activeCampaigns.map((_, idx) =>
    activeCampaigns.length <= presets.length
      ? presets[idx]!
      : -Math.PI + (idx * Math.PI * 2) / activeCampaigns.length + 0.28,
  )

  const minX = bounds.left + HALF_TAP
  const maxX = bounds.right - HALF_TAP
  const minY = bounds.top + HALF_TAP
  const maxY = bounds.bottom - HALF_TAP

  const availRX = Math.max(10, Math.min(cx - minX, maxX - cx))
  const availRY = Math.max(10, Math.min(cy - minY, maxY - cy))
  const citHalfW = Math.max(citadel.box.w, citadel.caption.w) / 2
  const citBottomExtent = citadel.caption.y + citadel.caption.h - cy
  const citTopExtent = cy - citadel.box.y
  const minRX = Math.min(availRX, citHalfW + HALF_TAP + 8)
  const minRY = Math.min(availRY, Math.max(citTopExtent, citBottomExtent) + HALF_TAP + 8)

  function pointOnRay(theta: number, t: number): { x: number; y: number } {
    const rx = minRX + (availRX - minRX) * t
    const ry = minRY + (availRY - minRY) * t
    return {
      x: clamp(cx + Math.cos(theta) * rx, minX, maxX),
      y: clamp(cy + Math.sin(theta) * ry, minY, maxY),
    }
  }

  const signR = isCompact ? 13 : isPhone ? 14 : 15
  const positioned: PositionedItem[] = []
  const campVeins: { id: string; campaign: string; fromId: string; toId: string; flow: VeinFlow }[] = []

  // 1. Place campaign items along radiating veins
  activeCampaigns.forEach((c, cIdx) => {
    const baseAngle = campAngles[cIdx]!
    const list = campItemsMap.get(c.id)!
    const m = list.length
    let prevId: string | null = null

    list.forEach((it, idx) => {
      const denom = Math.max(m, 3)
      let frac = clamp((idx + 0.55) / (denom + 0.15), 0.1, 0.96)
      let angleDrift = 0
      if (m > 5) {
        const tMid = idx / Math.max(1, m - 1)
        angleDrift = (tMid - 0.5) * Math.min(1.15, (m - 4) * 0.13)
        if (idx % 2 === 1) frac = clamp(frac - 0.03, 0.12, 0.95)
      } else if (m >= 3) {
        angleDrift = Math.sin((idx + 0.5) * 1.15) * 0.14
      }
      const pt = pointOnRay(baseAngle + angleDrift, frac)
      const labeled = it.kind === "quest" && shouldShowLabel(it)
      const r = it.kind === "quest" ? (labeled ? signR + 1 : signR - 1) : Math.max(11, signR - 2)
      positioned.push({
        ...it,
        x: pt.x,
        y: pt.y,
        r,
        baseAngle: baseAngle + angleDrift,
        showLabel: labeled,
      })

      const flow: VeinFlow =
        it.state === "live"
          ? "live"
          : it.state === "building" || it.state === "judging"
            ? "active"
            : it.state === "stuck"
              ? "stuck"
              : "planned"
      campVeins.push({
        id: `v-${prevId ?? "cit"}-${it.id}`,
        campaign: c.id,
        fromId: prevId ?? "citadel",
        toId: it.id,
        flow,
      })
      prevId = it.id
    })
  })

  // 2. Place lone items (grouping linked lone items close together, stable golden-angle slots when no campaigns!)
  const comps = loneComponents(loneItems, links)
  const compBaseAngles: number[] = []
  if (comps.length > 0) {
    if (campAngles.length === 0) {
      // Stable golden-angle sequence so adding one more lone quest never rotates existing ones!
      for (let k = 0; k < comps.length; k++) {
        compBaseAngles.push(-2.35 + k * GOLDEN_ANGLE)
      }
    } else {
      const sortedA = [...campAngles].sort((a, b) => a - b)
      const gaps: { mid: number; span: number }[] = []
      for (let g = 0; g < sortedA.length; g++) {
        const a1 = sortedA[g]!
        const a2 = g + 1 < sortedA.length ? sortedA[g + 1]! : sortedA[0]! + Math.PI * 2
        gaps.push({ mid: (a1 + a2) / 2, span: a2 - a1 })
      }
      gaps.sort((a, b) => b.span - a.span)
      for (let ci = 0; ci < comps.length; ci++) {
        const gap = gaps[ci % gaps.length]!
        const ringIdx = Math.floor(ci / gaps.length)
        const jitter = ringIdx === 0 ? 0 : (ringIdx % 2 === 0 ? 1 : -1) * Math.min(0.28, gap.span * 0.22)
        compBaseAngles.push(gap.mid + jitter)
      }
    }

    comps.forEach((comp, ci) => {
      const baseAng = compBaseAngles[ci]!
      const kLen = comp.length
      comp.forEach((it, mi) => {
        // Put linked partners close along the same ray / tight fan!
        let ang = baseAng
        let frac: number
        if (kLen === 1) {
          frac = ci % 2 === 0 ? 0.66 : 0.38
        } else {
          const t = mi / Math.max(1, kLen - 1)
          frac = clamp(0.22 + t * 0.68, 0.16, 0.94)
          ang = baseAng + (t - 0.5) * Math.min(0.32, (kLen - 1) * 0.12)
        }
        const pt = pointOnRay(ang, frac)
        const labeled = it.kind === "quest" && shouldShowLabel(it)
        const r = it.kind === "quest" ? (labeled ? signR + 1 : signR - 1) : Math.max(11, signR - 2)
        positioned.push({
          ...it,
          x: pt.x,
          y: pt.y,
          r,
          baseAngle: ang,
          showLabel: labeled,
        })
      })
    })
  }

  // Build resolved link index pairs among positioned lone items (for gentle attraction & link veins).
  const posIdxByInputId = new Map<string, number>()
  for (let i = 0; i < positioned.length; i++) {
    for (const id of positioned[i]!.ids) posIdxByInputId.set(id, i)
  }
  const loneLinkPairs: [number, number][] = []
  const seenLinkKey = new Set<string>()
  for (const l of links) {
    const a = posIdxByInputId.get(l.from)
    const b = posIdxByInputId.get(l.to)
    if (a === undefined || b === undefined || a === b) continue
    if (positioned[a]!.campaign || positioned[b]!.campaign) continue
    const key = a < b ? `${a}:${b}` : `${b}:${a}`
    if (seenLinkKey.has(key)) continue
    seenLinkKey.add(key)
    loneLinkPairs.push([a, b])
  }

  // 3. Deterministic repulsion for 44x44 tap boxes against citadel, caption, and each other
  const citPad = 4
  const tapGap = isCompact ? 3 : 5
  const minCenterDist = TAP_SIZE + tapGap
  for (let iter = 0; iter < 70; iter++) {
    let moved = false

    // Push out of citadel.box and citadel.caption
    for (let i = 0; i < positioned.length; i++) {
      const p = positioned[i]!
      const tapBox: Box = { x: p.x - HALF_TAP, y: p.y - HALF_TAP, w: TAP_SIZE, h: TAP_SIZE }
      if (rectsOverlap(tapBox, citadel.box, citPad) || rectsOverlap(tapBox, citadel.caption, citPad)) {
        const unionCy = (citadel.box.y + citadel.caption.y + citadel.caption.h) / 2
        let dxC = p.x - cx
        let dyC = p.y - unionCy
        if (Math.abs(dxC) < 0.5 && Math.abs(dyC) < 0.5) {
          dxC = Math.cos(p.baseAngle)
          dyC = Math.sin(p.baseAngle)
        }
        const lenC = Math.hypot(dxC, dyC) || 1
        p.x += (dxC / lenC) * 8
        p.y += (dyC / lenC) * 8
        moved = true
      }
    }

    // Gentle pull between linked lone items so they stay neighbors
    for (const [ai, bi] of loneLinkPairs) {
      const pa = positioned[ai]!
      const pb = positioned[bi]!
      const dx = pb.x - pa.x
      const dy = pb.y - pa.y
      const dist = Math.hypot(dx, dy)
      const ideal = minCenterDist + 24
      if (dist > ideal) {
        const pull = Math.min(4, (dist - ideal) * 0.08)
        const ux = dx / dist
        const uy = dy / dist
        pa.x += ux * pull
        pa.y += uy * pull
        pb.x -= ux * pull
        pb.y -= uy * pull
      }
    }

    // Repel overlapping tap boxes (and give extra space between labeled nodes when room exists)
    for (let a = 0; a < positioned.length; a++) {
      for (let b = a + 1; b < positioned.length; b++) {
        const pa = positioned[a]!
        const pb = positioned[b]!
        let dx = pb.x - pa.x
        let dy = pb.y - pa.y
        const dist = Math.hypot(dx, dy)
        const extra = pa.showLabel && pb.showLabel && positioned.length <= 16 ? (isCompact ? 6 : 14) : 0
        const minD = minCenterDist + extra
        const overlapBox = Math.abs(dx) < TAP_SIZE + 2 && Math.abs(dy) < TAP_SIZE + 2
        if (dist < minD || overlapBox) {
          if (dist < 0.01) {
            const angH = ((hashStr(pa.id + pb.id) % 360) * Math.PI) / 180
            dx = Math.cos(angH)
            dy = Math.sin(angH)
          }
          const d = Math.hypot(dx, dy) || 1
          const targetD = Math.max(minD, TAP_SIZE + 4)
          const push = (targetD - d) * 0.52
          if (push > 0) {
            const ux = dx / d
            const uy = dy / d
            pa.x -= ux * push
            pa.y -= uy * push
            pb.x += ux * push
            pb.y += uy * push
            moved = true
          }
        }
      }
    }

    for (const p of positioned) {
      p.x = clamp(p.x, minX, maxX)
      p.y = clamp(p.y, minY, maxY)
    }

    if (!moved) break
  }

  // 4. Exact integer snapping + strict zero-overlap verification/repair for 44x44 tap boxes & hero badges
  // Process in order (stable!) so earlier quests stay put while newly added / lower-order ones yield.
  const acceptedObstacles: Box[] = []
  const orderIdx = positioned.map((_, i) => i).sort((a, b) => {
    const pa = positioned[a]!
    const pb = positioned[b]!
    return pa.order - pb.order || pa.id.localeCompare(pb.id)
  })

  function heroBoxAt(tx: number, ty: number, r: number): Box {
    // Matches PlaceSign's .atlas-hero-badge at translate(r - 1, -r + 2) with r=8 circle + 1.5px stroke.
    const hcx = tx + r - 1
    const hcy = ty - r + 2
    const hr = 10
    return { x: hcx - hr, y: hcy - hr, w: hr * 2, h: hr * 2 }
  }

  function tapValid(tx: number, ty: number, p: PositionedItem): boolean {
    if (tx < minX || tx > maxX || ty < minY || ty > maxY) return false
    const box: Box = { x: tx - HALF_TAP, y: ty - HALF_TAP, w: TAP_SIZE, h: TAP_SIZE }
    if (rectsOverlap(box, citadel.box, 2)) return false
    if (rectsOverlap(box, citadel.caption, 2)) return false
    const hb = p.hero ? heroBoxAt(tx, ty, p.r) : null
    if (hb) {
      if (!rectInside(hb, bounds)) return false
      if (rectsOverlap(hb, citadel.box, 2)) return false
      if (rectsOverlap(hb, citadel.caption, 2)) return false
    }
    for (let j = 0; j < acceptedObstacles.length; j++) {
      const ob = acceptedObstacles[j]!
      if (rectsOverlap(box, ob, 1)) return false
      if (hb && rectsOverlap(hb, ob, 1)) return false
    }
    return true
  }

  for (const idx of orderIdx) {
    const p = positioned[idx]!
    let rx = Math.round(clamp(p.x, minX, maxX))
    let ry = Math.round(clamp(p.y, minY, maxY))

    if (!tapValid(rx, ry, p)) {
      let found: { x: number; y: number } | null = null
      const maxRad = Math.ceil(Math.hypot(W, H))
      for (let rad = 6; rad <= maxRad && !found; rad += 8) {
        const steps = rad < 40 ? 24 : 36
        for (let s = 0; s < steps; s++) {
          const ang = (s * Math.PI * 2) / steps
          const nx = Math.round(clamp(rx + Math.cos(ang) * rad, minX, maxX))
          const ny = Math.round(clamp(ry + Math.sin(ang) * rad, minY, maxY))
          if (tapValid(nx, ny, p)) {
            found = { x: nx, y: ny }
            break
          }
        }
      }
      // Exhaustive fine scan if spiral missed a tight pocket
      if (!found) {
        let bestD = Infinity
        for (let gy = minY; gy <= maxY; gy += 6) {
          for (let gx = minX; gx <= maxX; gx += 6) {
            if (tapValid(gx, gy, p)) {
              const d = Math.hypot(gx - rx, gy - ry)
              if (d < bestD) {
                bestD = d
                found = { x: gx, y: gy }
              }
            }
          }
        }
      }
      if (!found) {
        return { ok: false, reason: "sign" }
      }
      rx = found.x
      ry = found.y
    }

    p.x = rx
    p.y = ry
    acceptedObstacles.push({ x: rx - HALF_TAP, y: ry - HALF_TAP, w: TAP_SIZE, h: TAP_SIZE })
    if (p.hero) acceptedObstacles.push(heroBoxAt(rx, ry, p.r))
  }

  // Final tap boxes in positioned[] order, plus hero badge obstacles for collision-free labels
  const tapBoxes: Box[] = positioned.map(p => ({ x: p.x - HALF_TAP, y: p.y - HALF_TAP, w: TAP_SIZE, h: TAP_SIZE }))
  const heroBoxes: Box[] = positioned.filter(p => !!p.hero).map(p => heroBoxAt(p.x, p.y, p.r))

  // 5. Collision-free Label Placement (titles >= 13px, sub >= 12px, needs-you first!)
  const labelFont = isCompact ? 13 : isPhone ? 13 : 13.5
  const subFont = 12
  const lineH = Math.ceil(labelFont * 1.25)
  const maxLabelW = bounds.right - bounds.left
  const baseMaxLineW = Math.min(
    maxLabelW - 16,
    isCompact ? Math.min(148, Math.round(W * 0.42)) : isPhone ? Math.min(162, Math.round(W * 0.44)) : Math.min(208, Math.round(W * 0.24)),
  )
  const compactMaxLineW = Math.min(maxLabelW - 16, Math.max(88, Math.round(baseMaxLineW * 0.78)))

  const labelCandidates = positioned
    .filter(p => p.showLabel)
    .sort((a, b) => {
      const ra = urgencyRank(a)
      const rb = urgencyRank(b)
      if (ra !== rb) return ra - rb
      return a.order - b.order || a.id.localeCompare(b.id)
    })

  const labels: LabelLayout[] = []
  const placedLabelBoxes: Box[] = []

  function labelBoxCollides(rect: Box): boolean {
    if (!rectInside(rect, bounds)) return true
    if (rectsOverlap(rect, citadel.box, 2)) return true
    if (rectsOverlap(rect, citadel.caption, 2)) return true
    for (let i = 0; i < tapBoxes.length; i++) {
      if (rectsOverlap(rect, tapBoxes[i]!, 2)) return true
    }
    for (let i = 0; i < heroBoxes.length; i++) {
      if (rectsOverlap(rect, heroBoxes[i]!, 2)) return true
    }
    for (let j = 0; j < placedLabelBoxes.length; j++) {
      if (rectsOverlap(rect, placedLabelBoxes[j]!, 2)) return true
    }
    return false
  }

  function makeLeader(p: PositionedItem, box: Box): LeaderLine | null {
    const dist = rectDistToPoint(box, p.x, p.y)
    if (dist <= HALF_TAP + 8) return null
    return {
      x1: p.x,
      y1: p.y,
      x2: Math.round(clamp(p.x, box.x, box.x + box.w)),
      y2: Math.round(clamp(p.y, box.y, box.y + box.h)),
    }
  }

  function leaderCrossesAny(p: PositionedItem, cand: Box): boolean {
    const ldr = makeLeader(p, cand)
    if (ldr) {
      for (let j = 0; j < placedLabelBoxes.length; j++) {
        if (segmentIntersectsRect(ldr.x1, ldr.y1, ldr.x2, ldr.y2, placedLabelBoxes[j]!, 1)) return true
      }
    }
    // Also check if placing cand blocks an already-placed label's leader line!
    for (let j = 0; j < labels.length; j++) {
      const prev = labels[j]!.leader
      if (prev && segmentIntersectsRect(prev.x1, prev.y1, prev.x2, prev.y2, cand, 1)) return true
    }
    return false
  }

  function searchForBox(
    p: PositionedItem,
    boxW: number,
    boxH: number,
    requireCleanLeader: boolean,
    allowFullGrid: boolean,
  ): Box | null {
    if (boxW > bounds.right - bounds.left || boxH > bounds.bottom - bounds.top) return null
    const gap = HALF_TAP + 3
    const valid = (cand: Box) => !labelBoxCollides(cand) && (!requireCleanLeader || !leaderCrossesAny(p, cand))

    const offsets = [
      { x: p.x - boxW / 2, y: p.y + gap },
      { x: p.x - boxW / 2, y: p.y - gap - boxH },
      { x: p.x - boxW + HALF_TAP, y: p.y + gap },
      { x: p.x - HALF_TAP, y: p.y + gap },
      { x: p.x - boxW + HALF_TAP, y: p.y - gap - boxH },
      { x: p.x - HALF_TAP, y: p.y - gap - boxH },
      { x: p.x + gap, y: p.y - boxH / 2 },
      { x: p.x - gap - boxW, y: p.y - boxH / 2 },
      { x: p.x - gap - boxW, y: p.y - boxH + HALF_TAP },
      { x: p.x - gap - boxW, y: p.y - HALF_TAP },
      { x: p.x + gap, y: p.y - boxH + HALF_TAP },
      { x: p.x + gap, y: p.y - HALF_TAP },
      { x: p.x + gap, y: p.y + gap },
      { x: p.x - gap - boxW, y: p.y + gap },
      { x: p.x + gap, y: p.y - gap - boxH },
      { x: p.x - gap - boxW, y: p.y - gap - boxH },
    ]

    const vx = p.x - cx
    const vy = p.y - cy
    const vLen = Math.hypot(vx, vy) || 1
    let best: Box | null = null
    let bestScore = Infinity

    for (const off of offsets) {
      const cand: Box = {
        x: Math.round(clamp(off.x, bounds.left, bounds.right - boxW)),
        y: Math.round(clamp(off.y, bounds.top, bounds.bottom - boxH)),
        w: boxW,
        h: boxH,
      }
      if (valid(cand)) {
        const d = rectDistToPoint(cand, p.x, p.y)
        const cCenterX = cand.x + boxW / 2 - p.x
        const cCenterY = cand.y + boxH / 2 - p.y
        const outward = (cCenterX * vx + cCenterY * vy) / vLen
        const sc = d * 2 - outward * 0.12
        if (sc < bestScore) {
          bestScore = sc
          best = cand
        }
      }
    }
    if (best) return best

    // Local spiral search
    const maxSearchR = isPhone ? Math.min(150, Math.round(W * 0.44)) : Math.round(Math.max(W, H) * 0.36)
    for (let rad = gap + 8; rad <= maxSearchR; rad += 10) {
      for (let step = 0; step < 28; step++) {
        const a = (step * Math.PI * 2) / 28
        const cand: Box = {
          x: Math.round(clamp(p.x + Math.cos(a) * rad - boxW / 2, bounds.left, bounds.right - boxW)),
          y: Math.round(clamp(p.y + Math.sin(a) * rad - boxH / 2, bounds.top, bounds.bottom - boxH)),
          w: boxW,
          h: boxH,
        }
        if (valid(cand)) return cand
      }
    }

    if (allowFullGrid) {
      let bestGrid: Box | null = null
      let bestDist = Infinity
      const stepX = Math.max(14, Math.round((bounds.right - bounds.left) / 24))
      const stepY = Math.max(12, Math.round((bounds.bottom - bounds.top) / 20))
      for (let gy = bounds.top; gy <= bounds.bottom - boxH; gy += stepY) {
        for (let gx = bounds.left; gx <= bounds.right - boxW; gx += stepX) {
          const cand: Box = { x: gx, y: gy, w: boxW, h: boxH }
          if (valid(cand)) {
            const d = rectDistToPoint(cand, p.x, p.y)
            if (d < bestDist) {
              bestDist = d
              bestGrid = cand
            }
          }
        }
      }
      if (bestGrid) return bestGrid
    }

    return null
  }

  for (const p of labelCandidates) {
    const cleanSub = p.sub ? clipTextToWidth(p.sub, baseMaxLineW, subFont) : ""
    const subW = cleanSub ? estimateTextWidth(cleanSub, subFont) : 0
    const subBlockH = cleanSub ? subFont + 5 : 0

    // Variant 1: Full up-to-2-line title at readable >=13px font
    const wrapFull = wrapTitle(p.title, baseMaxLineW, labelFont, 2)
    const fullW = Math.min(maxLabelW, Math.max(wrapFull.textW, subW) + 14)
    const fullH = wrapFull.lines.length * lineH + subBlockH + 10

    let chosen = searchForBox(p, fullW, fullH, true, false)
    let chosenLines = wrapFull.lines
    let chosenSub = cleanSub

    // Variant 2: Single-line compact label (STILL >=13px title and 12px sub!)
    if (!chosen) {
      const compactSub = p.sub ? clipTextToWidth(p.sub, compactMaxLineW, subFont) : ""
      const cSubW = compactSub ? estimateTextWidth(compactSub, subFont) : 0
      const wrapOne = wrapTitle(p.title, compactMaxLineW, labelFont, 1)
      const oneW = Math.min(maxLabelW, Math.max(wrapOne.textW, cSubW) + 14)
      const oneH = lineH + (compactSub ? subFont + 5 : 0) + 10

      chosen = searchForBox(p, oneW, oneH, true, p.needs)
      if (chosen) {
        chosenLines = wrapOne.lines
        chosenSub = compactSub
      } else if (p.needs) {
        chosen = searchForBox(p, fullW, fullH, true, true)
        if (chosen) {
          chosenLines = wrapFull.lines
          chosenSub = cleanSub
        }
      }
    }

    if (!chosen) {
      if (p.needs) return { ok: false, reason: "needs-label" }
      continue
    }

    const leader = makeLeader(p, chosen)
    placedLabelBoxes.push(chosen)
    labels.push({
      placeId: p.id,
      x: chosen.x,
      y: chosen.y,
      w: chosen.w,
      h: chosen.h,
      box: { ...chosen },
      lines: chosenLines,
      sub: chosenSub,
      fontSize: labelFont,
      subFontSize: subFont,
      lineHeight: lineH,
      needs: p.needs,
      state: p.state,
      leader,
    })
  }

  // Never let labels silently disappear when there are labeled candidates!
  if (labelCandidates.length > 0 && labels.length === 0) {
    return { ok: false, reason: "no-labels" }
  }

  // 6. Build final PlaceLayout[], VeinLayout[], and CrackLayout[]
  const places: PlaceLayout[] = positioned.map((p, idx) => ({
    id: p.id,
    kind: p.kind,
    state: p.state,
    needs: p.needs,
    x: p.x,
    y: p.y,
    r: p.r,
    tap: tapBoxes[idx]!,
    count: p.count,
    ids: p.ids,
    title: p.title,
    sub: p.sub,
    ...(p.hero ? { hero: p.hero } : {}),
    ...(p.campaign ? { campaign: p.campaign } : {}),
  }))

  const placeById = new Map(places.map(p => [p.id, p]))
  const veins: VeinLayout[] = []

  const pushCurveVein = (id: string, fromId: string, toId: string, flow: VeinFlow, ax: number, ay: number, bx: number, by: number, curve: number, campaign?: string) => {
    const mx = (ax + bx) / 2
    const my = (ay + by) / 2
    const dx = bx - ax
    const dy = by - ay
    const qx = Math.round((mx - dy * curve) * 10) / 10
    const qy = Math.round((my + dx * curve) * 10) / 10
    veins.push({
      id,
      fromId,
      toId,
      ...(campaign ? { campaign } : {}),
      flow,
      d: `M${ax} ${ay} Q${qx} ${qy} ${bx} ${by}`,
    })
  }

  for (const v of campVeins) {
    const a = v.fromId === "citadel" ? { x: citadel.cx, y: Math.round(citadel.cy + citadel.h * 0.12) } : placeById.get(v.fromId)
    const b = placeById.get(v.toId)
    if (!a || !b) continue
    pushCurveVein(v.id, v.fromId, v.toId, v.flow, a.x, a.y, b.x, b.y, v.fromId === "citadel" ? 0.08 : 0.11, v.campaign)
  }

  // Link veins between lone places that wait for each other
  for (const [ai, bi] of loneLinkPairs) {
    const a = places[ai]!
    const b = places[bi]!
    pushCurveVein(`link-${a.id}-${b.id}`, a.id, b.id, "link", a.x, a.y, b.x, b.y, 0.12)
  }

  const cracks: CrackLayout[] = places
    .filter(p => p.state === "stuck")
    .map(p => {
      const sx = Math.round(citadel.cx + citadel.w * 0.3)
      const sy = Math.round(citadel.cy + citadel.h * 0.1)
      const mx = Math.round((sx + p.x) / 2)
      const my = Math.round((sy + p.y) / 2)
      return {
        placeId: p.id,
        d: `M${sx} ${sy} L${mx - 6} ${my - 7} L${mx + 8} ${my + 6} L${p.x} ${p.y}`,
      }
    })

  return { ok: true, places, labels, veins, cracks }
}

/** Pure deterministic Blood Atlas map auto-layout. */
export function layoutAtlas(input: AtlasLayoutInput): AtlasLayout {
  const campaigns = Array.isArray(input.campaigns) ? input.campaigns : []
  const inputPlaces = Array.isArray(input.places) ? input.places : []
  const links = Array.isArray(input.links) ? input.links : []

  const W = Math.max(1, Math.round(input.width))
  const H = Math.max(1, Math.round(input.height))
  const isPhone = W <= 520
  const isCompact = W <= 420 || H <= 320

  const padX = isCompact ? 4 : isPhone ? 8 : 14
  const padY = isCompact ? 4 : isPhone ? 8 : 14
  const bounds: Bounds = { left: padX, top: padY, right: W - padX, bottom: H - padY }

  const cx = Math.round(W / 2)
  const rawCitW = isPhone ? Math.min(W * 0.31, H * 0.34) : Math.min(W * 0.2, H * 0.25)
  const citW = Math.round(clamp(rawCitW, 74, 188))
  const citH = Math.round(citW * 0.43)
  const capFont = isCompact ? 12 : 12.5
  const capGap = isCompact ? 4 : 6
  const capH = Math.ceil(capFont * 1.4) + 4
  const capW = Math.min(Math.max(40, W - padX * 2 - 4), Math.max(citW + 20, Math.round(capFont * 12)))
  const unitH = citH + capGap + capH
  const citTop = Math.round((H - unitH) / 2)
  const citCy = Math.round(citTop + citH / 2)

  const citadel: CitadelLayout = {
    cx,
    cy: citCy,
    w: citW,
    h: citH,
    box: { x: Math.round(cx - citW / 2), y: citTop, w: citW, h: citH },
    caption: {
      x: Math.round(cx - capW / 2),
      y: citTop + citH + capGap,
      w: capW,
      h: capH,
      fontSize: capFont,
    },
  }

  if (inputPlaces.length === 0) {
    return {
      width: W,
      height: H,
      citadel,
      places: [],
      labels: [],
      leadersUnderLabels: true,
      veins: [],
      cracks: [],
    }
  }

  // Space-based initial slot budget so crowded maps fold gracefully before placement even starts
  const usableW = Math.max(44, bounds.right - bounds.left)
  const usableH = Math.max(44, bounds.bottom - bounds.top)
  const citUnitArea = (Math.max(citW, capW) + 12) * (unitH + 12)
  const freeArea = Math.max(0, usableW * usableH - citUnitArea)
  const slotArea = isCompact ? 5400 : isPhone ? 6000 : 9600
  let slotBudget = Math.max(4, Math.min(72, Math.floor(freeArea / slotArea)))

  let working = buildInitialItems(campaigns, inputPlaces, links, isCompact, isPhone)
  if (totalSlotCost(working) > slotBudget) {
    working = foldItemsDown(working, slotBudget, false)
  }

  // Adaptive shrink-on-pressure loop: guarantees zero overlaps, zero leader crossings, and every kept `needs` own place has a label.
  for (let attempt = 0; attempt < 48; attempt++) {
    const res = tryPlaceAndLabel(working, campaigns, links, W, H, bounds, citadel, isPhone, isCompact)
    if (res.ok) {
      return {
        width: W,
        height: H,
        citadel,
        places: res.places,
        labels: res.labels,
        leadersUnderLabels: true,
        veins: res.veins,
        cracks: res.cracks,
      }
    }
    const prevLen = working.length
    const prevQuests = working.filter(x => x.kind === "quest").length
    const step = Math.max(3, Math.ceil(slotBudget * 0.14))
    slotBudget = Math.max(1, Math.min(slotBudget - step, Math.floor(totalSlotCost(working) - step)))
    working = foldItemsDown(working, slotBudget, true)
    const nextQuests = working.filter(x => x.kind === "quest").length
    if (working.length === prevLen && nextQuests === prevQuests) break
  }

  // Fallback (only reachable for impossibly tiny viewports < 90px): single folded piece
  const firstSub = inputPlaces[0]!.sub.trim()
  const single = makeFoldedItem("fold-all", inputPlaces[0]!.state, inputPlaces.some(p => p.needs), inputPlaces, 0)
  const lastTry = tryPlaceAndLabel([single], [], [], W, H, bounds, citadel, isPhone, isCompact)
  if (lastTry.ok) {
    return {
      width: W,
      height: H,
      citadel,
      places: lastTry.places,
      labels: lastTry.labels,
      leadersUnderLabels: true,
      veins: lastTry.veins,
      cracks: lastTry.cracks,
    }
  }

  const fx = clamp(bounds.left + HALF_TAP, HALF_TAP, Math.max(HALF_TAP, W - HALF_TAP))
  const fy = clamp(bounds.top + HALF_TAP, HALF_TAP, Math.max(HALF_TAP, H - HALF_TAP))
  return {
    width: W,
    height: H,
    citadel,
    places: [{
      id: "fold-all",
      kind: "folded",
      state: single.state,
      needs: single.needs,
      x: fx,
      y: fy,
      r: 12,
      tap: { x: fx - HALF_TAP, y: fy - HALF_TAP, w: TAP_SIZE, h: TAP_SIZE },
      count: inputPlaces.length,
      ids: inputPlaces.map(p => p.id),
      title: foldedTitle(inputPlaces.length, firstSub),
      sub: firstSub,
    }],
    labels: [],
    leadersUnderLabels: true,
    veins: [],
    cracks: [],
  }
}
