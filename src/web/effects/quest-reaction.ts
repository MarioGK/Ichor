/**
 * Crisp local pixel reactions on real quest components and named offscreen notices.
 *
 * Covers quest arrival plus the ten everyday state reactions:
 *   arrival, planning, assignment, status, progress, review, return,
 *   waiting, blocking, decision, delivery.
 *
 * Every reaction draws strictly on a clipped, transparent, pointer-inert canvas
 * overlay anchored to the caller's chosen element. Protects active editors,
 * text, controls, mobile tab bars, and truthful committed values (never mutates
 * counter text, fabricates progress fill, or draws a Live crest).
 */
import {
  IMPACT_COLORS,
  IMPACT_MAX_DELTA_MS,
  intersectRects,
  phase,
  resolveImpactClip,
  type RectLike,
} from "./impact.ts"
import { writingRects } from "./places.ts"
import { prefs, reducedMotion } from "./prefs.ts"
import type { MomentDetail, Strength } from "./types.ts"

export const QUEST_REACTIONS = [
  "arrival",
  "planning",
  "assignment",
  "status",
  "progress",
  "review",
  "return",
  "waiting",
  "blocking",
  "decision",
  "delivery",
] as const

export type QuestReactionKind = (typeof QUEST_REACTIONS)[number]

export type ReactionShape =
  | "landing"
  | "scan"
  | "chevron"
  | "glint"
  | "streak"
  | "sweep"
  | "slash"
  | "bars"
  | "brackets"
  | "diamond"
  | "rise"

export type ReactionDirection =
  | "down"
  | "across"
  | "diag-in"
  | "right"
  | "left"
  | "up"
  | "inward"

export type ReactionRhythm = "single" | "double" | "stepped"

export type ReactionSpec = {
  readonly kind: QuestReactionKind
  readonly color: string
  readonly accent: string
  readonly shape: ReactionShape
  readonly direction: ReactionDirection
  readonly rhythm: ReactionRhythm
  readonly duration: number
  readonly kickPx: number
  readonly kickAxis: "x" | "y" | "none"
  readonly counterGroups: readonly string[]
}

const AMBER_MUTED = "#c7a66a"

export const REACTION_SPECS: Record<QuestReactionKind, ReactionSpec> = {
  arrival: {
    kind: "arrival",
    color: IMPACT_COLORS.gold,
    accent: IMPACT_COLORS.ivory,
    shape: "landing",
    direction: "down",
    rhythm: "double",
    duration: 1050,
    kickPx: 4,
    kickAxis: "y",
    counterGroups: ["wait", "run", "you", "all"],
  },
  planning: {
    kind: "planning",
    color: IMPACT_COLORS.cyan,
    accent: IMPACT_COLORS.ivory,
    shape: "scan",
    direction: "down",
    rhythm: "stepped",
    duration: 850,
    kickPx: 0,
    kickAxis: "none",
    counterGroups: ["run", "wait"],
  },
  assignment: {
    kind: "assignment",
    color: IMPACT_COLORS.silver,
    accent: IMPACT_COLORS.ivory,
    shape: "chevron",
    direction: "diag-in",
    rhythm: "single",
    duration: 820,
    kickPx: 3,
    kickAxis: "x",
    counterGroups: ["run", "wait"],
  },
  status: {
    kind: "status",
    color: IMPACT_COLORS.silver,
    accent: IMPACT_COLORS.ivory,
    shape: "glint",
    direction: "across",
    rhythm: "single",
    duration: 650,
    kickPx: 0,
    kickAxis: "none",
    counterGroups: [],
  },
  progress: {
    kind: "progress",
    color: IMPACT_COLORS.red,
    accent: IMPACT_COLORS.pale,
    shape: "streak",
    direction: "right",
    rhythm: "single",
    duration: 780,
    kickPx: 2,
    kickAxis: "y",
    counterGroups: ["run"],
  },
  review: {
    kind: "review",
    color: IMPACT_COLORS.silver,
    accent: IMPACT_COLORS.ivory,
    shape: "sweep",
    direction: "down",
    rhythm: "double",
    duration: 900,
    kickPx: 0,
    kickAxis: "none",
    counterGroups: ["run"],
  },
  return: {
    kind: "return",
    color: IMPACT_COLORS.crimson,
    accent: IMPACT_COLORS.pale,
    shape: "slash",
    direction: "left",
    rhythm: "double",
    duration: 960,
    kickPx: 4,
    kickAxis: "x",
    counterGroups: ["run"],
  },
  waiting: {
    kind: "waiting",
    color: AMBER_MUTED,
    accent: IMPACT_COLORS.gold,
    shape: "bars",
    direction: "up",
    rhythm: "stepped",
    duration: 880,
    kickPx: 0,
    kickAxis: "none",
    counterGroups: ["wait"],
  },
  blocking: {
    kind: "blocking",
    color: IMPACT_COLORS.crimson,
    accent: IMPACT_COLORS.ivory,
    shape: "brackets",
    direction: "inward",
    rhythm: "double",
    duration: 920,
    kickPx: 3,
    kickAxis: "x",
    counterGroups: ["you", "wait"],
  },
  decision: {
    kind: "decision",
    color: IMPACT_COLORS.gold,
    accent: IMPACT_COLORS.ivory,
    shape: "diamond",
    direction: "inward",
    rhythm: "double",
    duration: 1000,
    kickPx: 2,
    kickAxis: "y",
    counterGroups: ["you"],
  },
  delivery: {
    kind: "delivery",
    color: IMPACT_COLORS.mint,
    accent: IMPACT_COLORS.ivory,
    shape: "rise",
    direction: "up",
    rhythm: "single",
    duration: 1050,
    kickPx: 3,
    kickAxis: "y",
    counterGroups: ["live", "done"],
  },
}

export type ReactionMode = {
  visual: boolean
  still: boolean
  particles: number
  opacity: number
  kickScale: number
  wild: boolean
  durationMs: number
}

const REACTION_SET = new Set<string>(QUEST_REACTIONS)
const STILL_DURATION_MS = 900
const EDITOR_SELECTOR =
  'input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"], [type="submit"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
const HIDDEN_ANCESTOR_SELECTOR = '[hidden], [inert], [aria-hidden="true"], [data-hidden="true"]'
const CAPTION_SELECTOR = "[data-motion-caption], [data-effect-caption]"
const PROGRESS_TRACK_SELECTOR =
  ".gb-row-bar, .gchat-thin-bar, .gk-meter-track, .gq-journey"
const SIGIL_SELECTOR = ".gb-row-art, .jf-qsigil, .face, .gk-sigil"
const COUNTER_GROUPS_ALLOWED = new Set(["all", "you", "run", "wait", "live", "done"])

const { abs, min, max, round, sin, cos, PI } = Math
const sat = (x: number) => min(1, max(0, x))
const mix = (a: number, b: number, f: number) => a + (b - a) * f
const ease = (f: number) => 1 - (1 - f) ** 3
const smooth = (f: number) => f * f * (3 - 2 * f)
const bell = (x: number) => sin(PI * sat(x))
const span = (p: number, a = 0.12, b = 0.78) => min(sat(p / a), sat((1 - p) / (1 - b)))
const noise = (n: number) => {
  const f = sin(182.783 * n + 32) * 8142.933
  return f - Math.floor(f)
}

function escapeAttr(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&")
}

/** Resolve visual/still/intensity parameters for a strength and reduced-motion flag. */
export function reactionMode(strength: Strength, reduced: boolean, baseDuration = 850): ReactionMode {
  if (strength === "none") {
    return { visual: false, still: false, particles: 0, opacity: 0, kickScale: 0, wild: false, durationMs: 0 }
  }
  if (reduced) {
    return {
      visual: true,
      still: true,
      particles: 0,
      opacity: strength === "calm" ? 0.45 : 0.75,
      kickScale: 0,
      wild: false,
      durationMs: STILL_DURATION_MS,
    }
  }
  if (strength === "calm") {
    return { visual: true, still: false, particles: 4, opacity: 0.55, kickScale: 0, wild: false, durationMs: round(baseDuration * 0.85) }
  }
  if (strength === "wild") {
    return { visual: true, still: false, particles: 14, opacity: 1, kickScale: 1.35, wild: true, durationMs: round(baseDuration * 1.1) }
  }
  return { visual: true, still: false, particles: 8, opacity: 0.9, kickScale: 1, wild: false, durationMs: baseDuration }
}

/** Select a distinct reaction kind from an explicit `reaction` hint (task 2) or `MomentDetail`. */
export function classifyQuestReaction(detail: MomentDetail & { reaction?: string }): QuestReactionKind {
  if (typeof detail.reaction === "string" && REACTION_SET.has(detail.reaction)) {
    return detail.reaction as QuestReactionKind
  }
  const label = (detail.stateLabel ?? "").trim()
  if (detail.captionOnly && label) {
    if (/plan/i.test(label)) return "planning"
    if (/wait|queue|hold|pause/i.test(label)) return "waiting"
    if (/block|stuck|fail|stop/i.test(label)) return "blocking"
    if (/assign|take/i.test(label)) return "assignment"
    if (/review|angel|judg/i.test(label)) return "review"
    if (/back|repair|return|fix/i.test(label)) return "return"
    if (/ask|need|approv|decision|go live/i.test(label)) return "decision"
    if (/deliver|live|done|report/i.test(label)) return "delivery"
    if (/work|build|part|progress/i.test(label)) return "progress"
    return "status"
  }
  switch (detail.name) {
    case "posted":
      return "arrival"
    case "taken":
      if (/^plan/i.test(label)) return "planning"
      if (detail.leaderId || detail.leaderName) return "assignment"
      return "planning"
    case "task":
    case "vein":
      return "progress"
    case "judge":
      return "review"
    case "back":
    case "wound":
      return "return"
    case "stuck":
      return "blocking"
    case "asks":
      return "decision"
    case "delivered":
    case "live":
      return "delivery"
    case "passed":
    case "healed":
    case "level":
    case "streak":
      return "status"
  }
}

/**
 * Return the committed progress percentage interval (0..100) only when present and valid.
 * Preserves 0 values and returns null when missing or invalid so callers never fabricate fill.
 */
export function resolveProgressSpan(detail: MomentDetail): { from: number; to: number } | null {
  const to = detail.impact?.toPct
  if (typeof to !== "number" || !Number.isFinite(to)) return null
  const clampedTo = min(100, max(0, to))
  const rawFrom = detail.impact?.fromPct
  const clampedFrom =
    typeof rawFrom === "number" && Number.isFinite(rawFrom) ? min(100, max(0, rawFrom)) : clampedTo
  return { from: clampedFrom, to: clampedTo }
}

function anchorQuestIdOf(el: Element): string | null {
  const ds = (el as { dataset?: DOMStringMap }).dataset
  if (ds?.quest) return ds.quest
  if (ds?.newsQuest) return ds.newsQuest
  const q = el.getAttribute?.("data-quest")
  if (q) return q
  return el.getAttribute?.("data-news-quest") || null
}

function isHiddenOrInert(el: Element): boolean {
  if (typeof el.closest === "function" && el.closest(HIDDEN_ANCESTOR_SELECTOR)) return true
  if (typeof el.checkVisibility === "function") {
    try {
      if (!el.checkVisibility({ visibilityProperty: true })) return true
    } catch {
      // Ignore environments with partial checkVisibility support.
    }
  }
  return false
}

function isInsideClosedDetails(el: Element): boolean {
  if (typeof el.closest !== "function") return false
  const details = el.closest("details:not([open])")
  if (!details) return false
  const summary = details.querySelector(":scope > summary")
  return !(summary && (summary === el || summary.contains(el)))
}

function isActiveEditor(el: Element): boolean {
  if (typeof el.matches === "function" && el.matches(EDITOR_SELECTOR)) return true
  if (typeof el.closest === "function" && el.closest(EDITOR_SELECTOR)) return true
  return false
}

/** Verify whether `target` is eligible to host a reaction for `detail`. */
export function isEligibleReactionTarget(
  target: HTMLElement | null | undefined,
  detail: MomentDetail,
  notice: boolean,
): boolean {
  if (!target || !target.isConnected) return false
  if (isHiddenOrInert(target) || isInsideClosedDetails(target)) return false
  if (isActiveEditor(target)) return false

  if (notice) {
    // When notice=true, target must be a visible notice/caption element.
    const r = target.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }

  // Non-notice reactions must not target caption containers.
  if (typeof target.closest === "function" && target.closest(CAPTION_SELECTOR)) return false

  // Prevent recycled/mismatched quest anchors.
  const targetQuestId = anchorQuestIdOf(target)
  if (detail.questId && targetQuestId && targetQuestId !== detail.questId) return false

  const r = target.getBoundingClientRect()
  return r.width > 0 && r.height > 0
}

function parseCommittedCount(el: Element): number | null {
  const attr = el.getAttribute?.("data-count")
  if (attr !== null && attr !== undefined && attr.trim() !== "") {
    const n = Number(attr)
    if (Number.isFinite(n) && n >= 0) return n
  }
  const text = (el.textContent ?? "").trim()
  if (!text) return null
  if (!/^\d+$/.test(text)) return null
  const n = Number(text)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function isCounterVisible(el: HTMLElement): boolean {
  if (!el.isConnected || isHiddenOrInert(el)) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0
}

/**
 * Find visible counters matching the reaction and the target's actual group membership.
 * Returns `[]` for `notice=true` or when no valid numeric counter matches.
 * Never mutates counter text and preserves zero values while skipping missing/non-numeric ones.
 */
export function findMatchingCounters(
  target: HTMLElement,
  detail: MomentDetail,
  reaction: QuestReactionKind,
  notice: boolean,
): HTMLElement[] {
  if (notice) return []
  const spec = REACTION_SPECS[reaction]
  const rowGroup = target.dataset?.group ?? ""
  const candidateGroups = new Set<string>()

  if (reaction === "arrival") {
    if (rowGroup && COUNTER_GROUPS_ALLOWED.has(rowGroup)) candidateGroups.add(rowGroup)
    else for (const g of spec.counterGroups) candidateGroups.add(g)
    candidateGroups.add("all")
  } else if (reaction === "delivery") {
    // Only match live/done counters that match the row's actual group membership.
    if (rowGroup === "live" || rowGroup === "done") candidateGroups.add(rowGroup)
    else if (detail.impact?.confirmedLive) candidateGroups.add("live")
    else candidateGroups.add("done")
  } else if (rowGroup && COUNTER_GROUPS_ALLOWED.has(rowGroup) && spec.counterGroups.includes(rowGroup)) {
    candidateGroups.add(rowGroup)
  } else {
    for (const g of spec.counterGroups) candidateGroups.add(g)
  }

  if (candidateGroups.size === 0) return []

  const root =
    (typeof target.closest === "function" &&
      (target.closest<HTMLElement>(".gb-root") ?? target.closest<HTMLElement>(".gb-deck, .gchat, .gq-page"))) ||
    null
  if (!root) return []

  const matched: HTMLElement[] = []
  const seen = new Set<HTMLElement>()

  for (const group of candidateGroups) {
    const safe = escapeAttr(group)
    const nodes = root.querySelectorAll<HTMLElement>(
      `.gb-ftab[data-group="${safe}"] .gb-ftab-n, .gb-section-title[data-group="${safe}"] .gb-ftab-n, [data-reaction-counter="${safe}"]`,
    )
    for (const el of nodes) {
      if (seen.has(el)) continue
      if (!isCounterVisible(el)) continue
      if (parseCommittedCount(el) === null) continue
      seen.add(el)
      matched.push(el)
    }
  }
  return matched
}

/** Clip rectangle intersected with visual viewport, overflow ancestors, and mobile tab bars. */
export function resolveReactionClip(target: HTMLElement): RectLike | null {
  let clip = resolveImpactClip(target)
  if (!clip) return null
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    const bars = document.querySelectorAll(".mn-phonebar, .tabbar")
    for (const bar of bars) {
      const br = bar.getBoundingClientRect()
      if (br.width > 0 && br.height > 0 && br.top < clip.bottom) {
        clip = intersectRects(clip, {
          left: clip.left,
          right: clip.right,
          top: clip.top,
          bottom: br.top,
          width: clip.width,
          height: max(0, br.top - clip.top),
        })
        if (!clip) return null
      }
    }
  }
  return clip
}

function boxWithin(target: HTMLElement, selector: string, clip: RectLike): RectLike | null {
  if (typeof target.querySelector !== "function") return null
  const el = target.querySelector(selector)
  if (!el || !el.isConnected) return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return intersectRects(r, clip)
}

function drawPx(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string,
  alpha: number,
) {
  if (alpha <= 0 || w <= 0 || h <= 0) return
  ctx.fillStyle = color
  ctx.globalAlpha = sat(alpha)
  ctx.fillRect(round(x), round(y), round(w), round(h))
  ctx.globalAlpha = 1
}

function drawDiamond(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  color: string,
  alpha: number,
) {
  const rad = max(1, round(r))
  for (let i = -rad; i <= rad; i += 2) {
    const w = max(1, (rad - abs(i)) * 2)
    drawPx(ctx, cx - w / 2, cy + i, w, 2, color, alpha)
  }
}

function drawCorners(
  ctx: CanvasRenderingContext2D,
  rect: RectLike,
  color: string,
  alpha: number,
  len: number,
  offset: number,
  thickness = 2,
) {
  const h = max(3, min(len, rect.height / 2, rect.width / 2))
  const l = rect.left - offset
  const r = rect.right + offset
  const t = rect.top - offset
  const b = rect.bottom + offset
  drawPx(ctx, l, t, h, thickness, color, alpha)
  drawPx(ctx, l, t, thickness, h, color, alpha)
  drawPx(ctx, r - h, t, h, thickness, color, alpha)
  drawPx(ctx, r - thickness, t, thickness, h, color, alpha)
  drawPx(ctx, l, b - thickness, h, thickness, color, alpha)
  drawPx(ctx, l, b - h, thickness, h, color, alpha)
  drawPx(ctx, r - h, b - thickness, h, thickness, color, alpha)
  drawPx(ctx, r - thickness, b - h, thickness, h, color, alpha)
}

function drawEdgeFrame(
  ctx: CanvasRenderingContext2D,
  rect: RectLike,
  color: string,
  alpha: number,
  thickness = 2,
) {
  drawPx(ctx, rect.left, rect.top, rect.width, thickness, color, alpha)
  drawPx(ctx, rect.left, rect.bottom - thickness, rect.width, thickness, color, alpha)
  drawPx(ctx, rect.left, rect.top, thickness, rect.height, color, alpha)
  drawPx(ctx, rect.right - thickness, rect.top, thickness, rect.height, color, alpha)
}

export type ReactionDrawInput = {
  ctx: CanvasRenderingContext2D
  reaction: QuestReactionKind
  t: number
  mode: ReactionMode
  rect: RectLike
  sigil: RectLike | null
  progressTrack: RectLike | null
  progressSpan: { from: number; to: number } | null
  notice: boolean
}

/**
 * Pure frame renderer for one quest reaction.
 * Safe to invoke directly in deterministic unit tests with a recording canvas context.
 */
export function drawQuestReactionFrame(input: ReactionDrawInput): void {
  const { ctx, reaction, t, mode, rect, sigil, progressTrack, progressSpan, notice } = input
  if (!mode.visual) return
  const spec = REACTION_SPECS[reaction]
  const color = spec.color
  const accent = spec.accent
  const alphaBase = mode.opacity
  const pad = notice ? 1 : 2
  const inset: RectLike = {
    left: rect.left + pad,
    top: rect.top + pad,
    right: rect.right - pad,
    bottom: rect.bottom - pad,
    width: max(2, rect.width - pad * 2),
    height: max(2, rect.height - pad * 2),
  }

  // Still emphasis for reducedMotion(): crisp static accent edge + leading bar, no motion.
  if (mode.still) {
    drawEdgeFrame(ctx, inset, color, alphaBase * 0.65, 2)
    drawPx(ctx, inset.left, inset.top, 3, inset.height, accent, alphaBase * 0.85)
    return
  }

  const env = span(t, 0.14, 0.72) * alphaBase
  // A notice can have text right up to either edge, including the last
  // line of a wrapped title. Keep the cue in the four-pixel border.
  if (notice) {
    const along = spec.direction
    const vertical = along === "down" || along === "up"
    const inward = along === "inward" || along === "diag-in"
    const length = min(vertical ? inset.height : inset.width, mode.wild ? 16 : 12)
    const step = spec.rhythm === "stepped" ? round(t * 4) / 4 : smooth(t)
    const position = along === "left" || along === "up" ? 1 - step : step
    drawEdgeFrame(ctx, inset, color, env * 0.65, 1)
    if (vertical) {
      const y = inset.top + (inset.height - length) * position
      drawPx(ctx, inset.left, y, 2, length, accent, env)
      if (spec.rhythm === "double") drawPx(ctx, inset.right - 2, y, 2, length, accent, env)
    } else {
      const offset = (inset.width - length) * position * (inward ? 0.5 : 1)
      const y = along === "right" ? inset.bottom - 2 : inset.top
      drawPx(ctx, inset.left + offset, y, length, 2, accent, env)
      if (inward) drawPx(ctx, inset.right - offset - length, y, length, 2, accent, env)
    }
    return
  }

  const anchor = sigil ?? {
    left: inset.left + 4,
    top: inset.top + max(0, inset.height / 2 - 12),
    right: inset.left + min(28, inset.width),
    bottom: inset.top + min(inset.height, inset.height / 2 + 12),
    width: min(24, inset.width),
    height: min(24, inset.height),
  }
  const acx = anchor.left + anchor.width / 2
  const acy = anchor.top + anchor.height / 2

  switch (spec.shape) {
    case "landing": {
      // Top-down pixel landing + sigil ring + corner lock-on + real track glint (no fabricated fill).
      const drop = ease(phase(t, 0, 0.34))
      const lock = phase(t, 0.24, 0.78)
      const spread = round((1 - ease(sat(lock * 2.2))) * 8)
      drawCorners(ctx, inset, color, env * 0.95, 10, -spread, mode.wild ? 3 : 2)
      const bandY = mix(inset.top, inset.bottom - 2, drop)
      drawPx(ctx, inset.left, bandY, inset.width, 2, accent, bell(phase(t, 0, 0.45)) * alphaBase * 0.85)
      if (progressTrack) {
        const sx = progressTrack.left + progressTrack.width * smooth(phase(t, 0.22, 0.8))
        drawPx(ctx, sx - 10, progressTrack.top, 20, max(2, progressTrack.height), color, env * 0.65)
      }
      const pCount = mode.particles
      const ring = phase(t, 0.25, 0.85)
      for (let i = 0; i < pCount; i++) {
        const ang = (i / max(1, pCount)) * PI * 2
        const dist = ease(ring) * 18
        drawPx(ctx, acx + cos(ang) * dist, acy + sin(ang) * dist * 0.7, 2, 2, i % 3 === 0 ? accent : color, (1 - ring) * alphaBase)
      }
      break
    }

    case "scan": {
      // Blueprint horizontal scanlines moving top-to-bottom.
      const scanP = smooth(phase(t, 0, 0.85))
      const y = mix(inset.top, inset.bottom - 2, scanP)
      drawPx(ctx, inset.left, y, inset.width, 2, color, env * 0.9)
      drawPx(ctx, inset.left, max(inset.top, y - 4), inset.width, 1, accent, env * 0.45)
      drawCorners(ctx, inset, color, env * 0.6, 7, 0, 1)
      break
    }

    case "chevron": {
      // Diagonal pixel chevrons snapping inward onto the leader/sigil area.
      const p = ease(phase(t, 0, 0.68))
      const alpha = bell(p) * alphaBase
      for (let i = 0; i < 3; i++) {
        const off = round((1 - p) * (10 + i * 7))
        const x = min(inset.right - 3, acx + off)
        drawPx(ctx, x, acy - 6, 2, 4, i === 0 ? accent : color, alpha)
        drawPx(ctx, x - 2, acy - 2, 2, 4, i === 0 ? accent : color, alpha)
        drawPx(ctx, x, acy + 2, 2, 4, i === 0 ? accent : color, alpha)
      }
      drawPx(ctx, inset.left, inset.top, 2, inset.height, color, env * 0.7)
      break
    }

    case "glint": {
      // Minimal horizontal shimmer tick across the top edge.
      const gx = mix(inset.left, inset.right - 14, smooth(t))
      drawPx(ctx, gx, inset.top, 14, 2, accent, env * 0.85)
      drawPx(ctx, inset.left, inset.top, inset.width, 1, color, env * 0.35)
      break
    }

    case "streak": {
      // Red streak strictly bounded to the committed progress span when known.
      if (progressTrack && progressSpan && progressSpan.to > progressSpan.from) {
        const x0 = progressTrack.left + (progressTrack.width * progressSpan.from) / 100
        const x1 = progressTrack.left + (progressTrack.width * progressSpan.to) / 100
        const head = mix(x0, x1, smooth(phase(t, 0, 0.75)))
        const tail = max(x0, head - 18)
        drawPx(ctx, tail, progressTrack.top, max(2, head - tail), max(2, progressTrack.height), color, env)
        drawPx(ctx, head - 2, progressTrack.top - 1, 4, max(4, progressTrack.height + 2), accent, env)
      } else {
        // No fabricated filled bar: show a small red tick on the leading edge instead.
        const sx = mix(inset.left, inset.right - 12, smooth(phase(t, 0, 0.8)))
        drawPx(ctx, sx, inset.bottom - 2, 12, 2, color, env * 0.8)
      }
      const burst = phase(t, 0.52, 1)
      if (burst > 0) {
        const count = min(6, mode.particles)
        for (let i = 0; i < count; i++) {
          const ang = -PI * 0.15 - noise(i) * PI * 0.7
          const dist = ease(burst) * 14
          drawPx(ctx, acx + cos(ang) * dist, acy + sin(ang) * dist, 2, 2, i % 2 === 0 ? accent : color, (1 - burst) * alphaBase)
        }
      }
      break
    }

    case "sweep": {
      // Descending silver Angel sweep + twin flanking diamond ticks.
      const sy = mix(inset.top, inset.bottom - 3, smooth(phase(t, 0.05, 0.72)))
      drawPx(ctx, inset.left, sy, inset.width, 2, color, env * 0.9)
      const tickA = bell(phase(t, 0.18, 0.82)) * alphaBase
      drawDiamond(ctx, max(inset.left + 6, acx - 10), acy, 3, accent, tickA)
      drawDiamond(ctx, min(inset.right - 6, acx + 10), acy, 3, accent, tickA)
      break
    }

    case "slash": {
      // Right-to-left crimson recoil slash across the sigil/leading edge.
      const p = phase(t, 0, 0.58)
      const steps = 10
      const limit = round(steps * ease(p))
      for (let i = 0; i < limit; i++) {
        const f = i / steps
        const sx = mix(min(inset.right - 4, acx + 16), max(inset.left + 2, acx - 12), f)
        const sy = mix(inset.top + 4, inset.bottom - 6, f)
        drawPx(ctx, sx, sy, 3, 3, i % 3 === 0 ? accent : color, span(p, 0.1, 0.75) * alphaBase)
      }
      const pulse = bell(phase(t, 0.45, 0.95)) * alphaBase
      drawPx(ctx, inset.left, inset.top, 2, inset.height, color, pulse)
      break
    }

    case "bars": {
      // Calm bottom-up stepped hourglass bars along the left seam.
      const steps = 4
      const active = Math.floor(t * steps * 1.5) % steps
      for (let i = 0; i < steps; i++) {
        const y = inset.bottom - 4 - i * max(4, round(inset.height / (steps + 1)))
        const lit = i === active ? 1 : 0.35
        drawPx(ctx, inset.left + 1, y, i === active ? 6 : 4, 2, i === active ? accent : color, env * lit)
      }
      break
    }

    case "brackets": {
      // Tight inward crimson lock brackets.
      const snap = ease(phase(t, 0, 0.4))
      const gap = round((1 - snap) * 8)
      drawCorners(ctx, inset, color, env, 9, -gap, 2)
      const flash = bell(phase(t, 0.35, 0.85)) * alphaBase
      drawPx(ctx, inset.left, inset.top, 3, inset.height, color, flash * 0.85)
      drawPx(ctx, inset.right - 3, inset.top, 3, inset.height, color, flash * 0.85)
      break
    }

    case "diamond": {
      // Gold perimeter edge + bouncing decision diamond ping.
      drawEdgeFrame(ctx, inset, color, env * 0.75, 2)
      const bounce = abs(sin(t * PI * 2)) * 3
      const dx = min(inset.right - 10, max(inset.left + 10, inset.right - 14))
      const dy = max(inset.top + 8, inset.top + inset.height / 2 - bounce)
      drawDiamond(ctx, dx, dy, mode.wild ? 6 : 5, color, env)
      drawDiamond(ctx, dx, dy, 2, accent, env)
      break
    }

    case "rise": {
      // Rising mint seal and ascending sparks — deliberately NO winged LIVE crest.
      const rise = ease(phase(t, 0, 0.75))
      const sealY = mix(inset.bottom - 4, inset.top + 6, rise)
      drawDiamond(ctx, acx, sealY, 4, color, bell(phase(t, 0.05, 0.88)) * alphaBase)
      const pCount = mode.particles
      for (let i = 0; i < pCount; i++) {
        const x = mix(inset.left + 6, inset.right - 6, noise(i + 7))
        const y = mix(inset.bottom - 2, inset.top + 2, sat(rise * (0.65 + 0.5 * noise(i + 21))))
        drawPx(ctx, x, y, 2, 2, i % 3 === 0 ? accent : color, (1 - phase(t, 0.55, 1)) * alphaBase * 0.9)
      }
      drawPx(ctx, inset.left, inset.bottom - 2, inset.width * rise, 2, color, env * 0.7)
      break
    }
  }
}

function applyKick(el: HTMLElement, spec: ReactionSpec, t: number, mode: ReactionMode): string {
  if (mode.still || mode.kickScale <= 0 || spec.kickAxis === "none" || spec.kickPx <= 0) return ""
  const amp = spec.kickPx * mode.kickScale
  const d = round(amp * Math.exp(-4.2 * t) * sin(t * PI * (spec.rhythm === "double" ? 4 : 2)) * 10) / 10
  if (d === 0) return ""
  return spec.kickAxis === "x" ? `${d}px 0` : `0 ${d}px`
}

/**
 * Start a crisp local pixel reaction on `target` (a visible quest root or named notice).
 * Returns an idempotent cancellation function and self-cleans on finish, hidden tab,
 * resize/scroll loss, or recycled quest anchor.
 */
export function startQuestReaction(
  detail: MomentDetail,
  target: HTMLElement,
  notice: boolean,
): () => void {
  let disposed = false
  let raf = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let overlay: HTMLCanvasElement | null = null
  const savedTranslates = new Map<HTMLElement, string>()
  const savedReactionAttr = target.getAttribute?.("data-reaction") ?? null
  const savedStillAttr = target.getAttribute?.("data-reaction-still") ?? null
  const savedCounters: Array<{ el: HTMLElement; prev: string | null }> = []
  const listeners: Array<() => void> = []

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    for (const off of listeners) off()
    listeners.length = 0
    for (const [el, prev] of savedTranslates) {
      el.style.translate = prev
    }
    savedTranslates.clear()
    for (const c of savedCounters) {
      if (c.prev === null) c.el.removeAttribute("data-reaction-counter-lit")
      else c.el.setAttribute("data-reaction-counter-lit", c.prev)
    }
    savedCounters.length = 0
    if (savedReactionAttr === null) target.removeAttribute?.("data-reaction")
    else target.setAttribute?.("data-reaction", savedReactionAttr)
    if (savedStillAttr === null) target.removeAttribute?.("data-reaction-still")
    else target.setAttribute?.("data-reaction-still", savedStillAttr)
    if (overlay) {
      overlay.width = 0
      overlay.height = 0
      overlay.remove()
      overlay = null
    }
  }

  if (typeof document === "undefined" || document.hidden) return dispose
  if (!isEligibleReactionTarget(target, detail, notice)) return dispose

  const reaction = classifyQuestReaction(detail)
  const spec = REACTION_SPECS[reaction]
  const mode = reactionMode(prefs().strength, reducedMotion(), spec.duration)
  if (!mode.visual) return dispose

  const anchorQuestId = anchorQuestIdOf(target)
  const counters = findMatchingCounters(target, detail, reaction, notice)
  const progressSpan = resolveProgressSpan(detail)
  const initialClip = resolveReactionClip(target)
  if (!initialClip) return dispose

  target.setAttribute("data-reaction", reaction)
  if (mode.still) target.setAttribute("data-reaction-still", "true")

  for (const el of counters) {
    savedCounters.push({ el, prev: el.getAttribute("data-reaction-counter-lit") })
    el.setAttribute("data-reaction-counter-lit", reaction)
  }

  const canvas = document.createElement("canvas")
  canvas.className = "quest-reaction-overlay"
  canvas.setAttribute("aria-hidden", "true")
  // Match stage scene identity even when several reactions overlap.
  canvas.setAttribute("data-name", detail.name)
  if (anchorQuestId) canvas.setAttribute("data-quest-id", anchorQuestId)
  if (mode.still) canvas.setAttribute("data-still", "true")
  canvas.setAttribute("data-reaction-kind", reaction)
  if (notice) canvas.setAttribute("data-reaction-notice", "true")
  canvas.style.position = "fixed"
  canvas.style.pointerEvents = "none"
  canvas.style.zIndex = "44"
  canvas.style.background = "transparent"

  const ctx = canvas.getContext("2d")
  if (!ctx) {
    dispose()
    return dispose
  }
  overlay = canvas
  document.documentElement.append(canvas)

  let lastLeft = ""
  let lastTop = ""
  let lastWidth = ""
  let lastHeight = ""
  const syncCanvas = (clip: RectLike) => {
    const dpr = 1
    const w = max(1, Math.ceil(clip.width))
    const h = max(1, Math.ceil(clip.height))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    const nl = `${clip.left}px`, nt = `${clip.top}px`, nw = `${clip.width}px`, nh = `${clip.height}px`
    if (nl !== lastLeft) { canvas.style.left = nl; lastLeft = nl }
    if (nt !== lastTop) { canvas.style.top = nt; lastTop = nt }
    if (nw !== lastWidth) { canvas.style.width = nw; lastWidth = nw }
    if (nh !== lastHeight) { canvas.style.height = nh; lastHeight = nh }
    return dpr
  }

  let geomDirty = true
  let cachedGeom: {
    clip: RectLike
    rect: RectLike
    sigil: RectLike | null
    track: RectLike | null
    masks: DOMRect[]
  } | null = null
  let lastKick = ""

  const renderAt = (t: number): boolean => {
    if (disposed || document.hidden || !target.isConnected) return false
    if (anchorQuestId !== null && anchorQuestIdOf(target) !== anchorQuestId) return false
    if (isHiddenOrInert(target) || isActiveEditor(target)) return false
    if (geomDirty || !cachedGeom) {
      const clip = resolveReactionClip(target)
      if (!clip) return false
      const rect = intersectRects(target.getBoundingClientRect(), clip)
      if (!rect) return false
      cachedGeom = {
        clip,
        rect,
        sigil: notice ? null : boxWithin(target, SIGIL_SELECTOR, clip),
        track: notice ? null : boxWithin(target, PROGRESS_TRACK_SELECTOR, clip),
        masks: typeof document.querySelectorAll === "function" ? writingRects() : [],
      }
      geomDirty = false
    }
    const { clip, rect, sigil, track, masks } = cachedGeom

    const dpr = syncCanvas(clip)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, clip.width, clip.height)
    ctx.save()
    ctx.translate(-clip.left, -clip.top)

    drawQuestReactionFrame({ ctx, reaction, t, mode, rect, sigil, progressTrack: track, progressSpan, notice })
    ctx.restore()

    // Mask active editors / writing areas so typing is never covered.
    if (masks.length) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      for (const m of masks) {
        ctx.clearRect(m.left - clip.left - 2, m.top - clip.top - 2, m.width + 4, m.height + 4)
      }
    }

    const kickVal = notice ? "" : applyKick(target, spec, t, mode)
    if (kickVal) {
      if (!savedTranslates.has(target)) savedTranslates.set(target, target.style.translate)
      if (kickVal !== lastKick) {
        target.style.translate = kickVal
        lastKick = kickVal
      }
    } else if (savedTranslates.has(target) && lastKick !== "") {
      target.style.translate = savedTranslates.get(target) ?? ""
      lastKick = ""
    }
    return true
  }

  const onVisibility = () => {
    if (document.hidden) dispose()
  }
  document.addEventListener("visibilitychange", onVisibility)
  listeners.push(() => document.removeEventListener("visibilitychange", onVisibility))

  const onReflow = () => {
    if (disposed) return
    geomDirty = true
    if (mode.still) {
      if (!renderAt(1)) dispose()
    } else if (!resolveReactionClip(target) || (anchorQuestId !== null && anchorQuestIdOf(target) !== anchorQuestId)) {
      dispose()
    }
  }
  if (typeof window !== "undefined") {
    window.addEventListener("resize", onReflow, { passive: true })
    window.addEventListener("scroll", onReflow, { passive: true, capture: true })
    listeners.push(() => window.removeEventListener("resize", onReflow))
    listeners.push(() => window.removeEventListener("scroll", onReflow, { capture: true }))
    const vv = window.visualViewport
    if (vv) {
      vv.addEventListener("resize", onReflow, { passive: true })
      vv.addEventListener("scroll", onReflow, { passive: true })
      listeners.push(() => vv.removeEventListener("resize", onReflow))
      listeners.push(() => vv.removeEventListener("scroll", onReflow))
    }
  }

  // Reduced motion: single crisp still emphasis frame with bounded self-cleanup.
  if (mode.still) {
    if (!renderAt(1)) {
      dispose()
      return dispose
    }
    timer = setTimeout(dispose, mode.durationMs)
    return dispose
  }

  // Paint the first 60 Hz sample on mount. At t=0 the return slash is
  // transparent, and a tab coming to the foreground may defer its first RAF.
  let progress = (1000 / 60) / mode.durationMs
  let last = 0
  const loop = (now: number) => {
    if (disposed) return
    const delta = last ? max(0, min(IMPACT_MAX_DELTA_MS, now - last)) : 0
    last = now
    progress = min(1, progress + delta / mode.durationMs)
    if (!renderAt(progress)) {
      dispose()
      return
    }
    if (progress >= 1) {
      dispose()
      return
    }
    raf = requestAnimationFrame(loop)
  }

  loop(performance.now())
  return dispose
}
