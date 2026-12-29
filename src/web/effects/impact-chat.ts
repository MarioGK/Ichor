/**
 * God chat contextual 2D impact scenes (indexes 6–8) for Quest 144.
 *
 * Ports the approved Ichor-Impact choreography onto real God chat DOM rows:
 *   - Scene 6 (1580 ms, sounds .18/.61, contact .65): Task update on `.gchat-qrow`
 *     thin bar, red charge on the quest face, old-to-new streak, pixel burst,
 *     subtle face kick, and actual `done/total` ribbon above the row.
 *   - Scene 7 (2410 ms, sounds .44/.66/.88, contact .63): Release-only gold
 *     decision entrance from that quest, perimeter light, trace to `.gl-moves`,
 *     decision bracket ping, clear-edge route to visible Inbox badge, and pulse.
 *   - Scene 8 (1900 ms, sounds .34/.61, contact .60): `confirmedLive` only.
 *     Fills the retained real remaining thin bar through .34, draws a mint edge
 *     to the sigil, turbine + pixel burst there, restrained local kick, and a
 *     winged `LIVE` crest above `.gchat-qrow-end`.
 *
 * Viewport CSS pixels throughout. Re-measures live clipped anchors on every
 * frame, excludes composers/drafts/tabbars, handles duplicate quest rows by
 * preferring the largest visible instance, and emits a named status notice
 * when a target is offscreen or missing instead of playing a center blast.
 */
import { fx as impactFx } from "./impact.ts"
import { IMPACT_COLORS } from "./palette.ts"
import { ribbonSpace } from "./impact-space.ts"
import type { MomentDetail } from "./types.ts"

export type ChatImpactIndex = 6 | 7 | 8

export type ChatImpactClip = {
  left: number
  top: number
  right: number
  bottom: number
  width?: number
  height?: number
}

export type ChatImpactDrawArg = {
  ctx: CanvasRenderingContext2D
  /** Normalized scene progress in [0, 1]. */
  t: number
  /** Arcade / milestone emphasis (Strong on milestones). */
  big?: boolean
  /** Full Wild treatment. */
  wild?: boolean
  /** Optional viewport/pane clip rect in CSS pixels. */
  clip?: DOMRect | ChatImpactClip | null
  masks?: () => DOMRect[]
}

/** Contract matching `./impact.ts` scenes (indexes 6–8). */
export type ImpactScene = {
  index: ChatImpactIndex
  /** Total duration in milliseconds. */
  duration: number
  /** Normalized sound trigger points in [0, 1]. */
  sounds: readonly number[]
  /** Normalized impact/contact point in [0, 1]. */
  contact: number
  draw: (arg: ChatImpactDrawArg) => void
  cleanup: () => void
}

/** Optional extended event fields supplied by q144 state detection / harness. */
export type ChatMomentDetail = MomentDetail & {
  confirmedLive?: boolean
  prevProgress?: number
  nextProgress?: number
  done?: number
  total?: number
}

/** Concrete God chat selectors shared with the integrated verification harness. */
export const CHAT_IMPACT_SELECTORS = {
  row: ".gchat-qrow[data-quest]",
  goldCard: '.gchat-qcard[data-quest], [data-golive-card="true"][data-quest]',
  anyQuest: ':is(.gchat-qrow, .gchat-qcard, [data-golive-card="true"])[data-quest]',
  sigil:
    ".gchat-qrow-hit :is(.gk-sigil, .face, svg, img), .gchat-qcard-hit :is(.gk-sigil, .face, svg, img), .gchat-qrow-hit > :first-child, .gchat-qcard-hit > :first-child",
  thinBar: ".gchat-thin-bar",
  thinFill: ".gchat-thin-fill",
  rowEnd: ".gchat-qrow-end",
  liveMark: ".gchat-live-mark",
  moves: ".gl-moves",
  mainMove: '.gl-moves [data-main-button], .gl-moves [data-move="push"]',
  headerDecisions: ".gchat-decisions",
  headerDecisionsBadge: ".gchat-decisions .count",
  railInbox: '.mn-foot-btn.mn-inbox[data-nav="inbox"], .mn-inbox[data-nav="inbox"]',
  railInboxBadge: '.mn-inbox[data-nav="inbox"] .mn-badge',
  phoneInbox: '.mn-ptab[data-nav="inbox"]',
  phoneInboxBadge: '.mn-ptab[data-nav="inbox"] .mn-ptab-badge',
  composer: '.write, .gchat-qcard-form, textarea, input:not([type="hidden"]), [contenteditable="true"]',
  scroll: ".gchat-scroll, .chat-scroll",
  tabbar: ".mn-phonebar, .tabbar",
  notice: "[data-chat-impact-notice]",
} as const

/** Deterministic state fixtures for the integrated harness covering scenes 6–8. */
export const CHAT_IMPACT_FIXTURES = {
  task: {
    index: 6 as const,
    detail: {
      name: "vein" as const,
      questId: "q-chat-task",
      project: "p-demo",
      questN: 42,
      questTitle: "Streamline checkout",
      taskN: 3,
      taskTitle: "Verify totals",
      stateLabel: "Done",
      prevProgress: 0.4,
      nextProgress: 0.6,
      done: 3,
      total: 5,
    } satisfies ChatMomentDetail,
  },
  release: {
    index: 7 as const,
    detail: {
      name: "asks" as const,
      decision: "release" as const,
      questId: "q-chat-release",
      project: "p-demo",
      questN: 43,
      questTitle: "Publish invoice export",
      stateLabel: "Needs you",
    } satisfies ChatMomentDetail,
  },
  live: {
    index: 8 as const,
    detail: {
      name: "live" as const,
      questId: "q-chat-live",
      project: "p-demo",
      questN: 44,
      questTitle: "Faster mobile navigation",
      delivery: true,
      confirmedLive: true,
      stateLabel: "Live",
      prevProgress: 0.82,
      nextProgress: 1,
    } satisfies ChatMomentDetail,
  },
} as const

// --- Geometry & math helpers ---

type Rect = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

const TAU = Math.PI * 2
const clamp = (v: number, min = 0, max = 1) => Math.min(max, Math.max(min, v))
const lerp = (a: number, b: number, k: number) => a + (b - a) * k
const out3 = (k: number) => 1 - (1 - k) ** 3
const outBack = (k: number) => {
  const c = 1.70158
  const p = k - 1
  return clamp(1 + (c + 1) * p ** 3 + c * p ** 2, 0, 1.18)
}

function phase(t: number, a: number, b: number): number {
  if (b <= a) return t >= b ? 1 : 0
  return clamp((t - a) / (b - a))
}

function hitPulse(t: number, contact: number, width = 0.09): number {
  const d = (t - contact) / width
  return Math.exp(-(d * d))
}

function makeRect(left: number, top: number, right: number, bottom: number): Rect {
  const r = Math.max(left, right)
  const b = Math.max(top, bottom)
  return { left, top, right: r, bottom: b, width: r - left, height: b - top }
}

function rectFromDom(r: DOMRect | ChatImpactClip): Rect {
  const width = r.width ?? r.right - r.left
  const height = r.height ?? r.bottom - r.top
  return makeRect(r.left, r.top, r.left + width, r.top + height)
}

function intersect(a: Rect, b: Rect): Rect | null {
  const left = Math.max(a.left, b.left)
  const top = Math.max(a.top, b.top)
  const right = Math.min(a.right, b.right)
  const bottom = Math.min(a.bottom, b.bottom)
  if (right <= left || bottom <= top) return null
  return makeRect(left, top, right, bottom)
}

function escapeAttr(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&")
}

function viewportBounds(): Rect {
  const vv = typeof window !== "undefined" ? window.visualViewport : null
  const left = vv?.offsetLeft ?? 0
  const top = vv?.offsetTop ?? 0
  const width = vv?.width ?? (typeof innerWidth === "number" ? innerWidth : 1024)
  const height = vv?.height ?? (typeof innerHeight === "number" ? innerHeight : 768)
  return makeRect(left, top, left + width, top + height)
}

function elementClip(el: Element, extraClip?: DOMRect | ChatImpactClip | null): Rect {
  let clip = viewportBounds()
  if (extraClip) {
    const next = intersect(clip, rectFromDom(extraClip))
    clip = next ?? makeRect(0, 0, 0, 0)
  }
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p)
    if (cs.overflowX === "visible" && cs.overflowY === "visible") continue
    const pr = rectFromDom(p.getBoundingClientRect())
    const next = makeRect(
      cs.overflowX !== "visible" ? Math.max(clip.left, pr.left) : clip.left,
      cs.overflowY !== "visible" ? Math.max(clip.top, pr.top) : clip.top,
      cs.overflowX !== "visible" ? Math.min(clip.right, pr.right) : clip.right,
      cs.overflowY !== "visible" ? Math.min(clip.bottom, pr.bottom) : clip.bottom,
    )
    clip = next.width > 0 && next.height > 0 ? next : makeRect(0, 0, 0, 0)
  }
  // Never paint over the mobile bottom tab bar.
  for (const bar of document.querySelectorAll(CHAT_IMPACT_SELECTORS.tabbar)) {
    const br = bar.getBoundingClientRect()
    if (br.width > 0 && br.height > 0 && br.top > clip.top) {
      clip = makeRect(clip.left, clip.top, clip.right, Math.min(clip.bottom, br.top))
    }
  }
  return clip
}

/** Measures an element's visible clipped box in viewport CSS pixels. */
function box(el: Element | null | undefined, extraClip?: DOMRect | ChatImpactClip | null): { raw: Rect; visible: Rect; clip: Rect } | null {
  if (!el || !el.isConnected) return null
  if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true })) return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  const raw = rectFromDom(r)
  const clip = elementClip(el, extraClip)
  const visible = intersect(raw, clip)
  if (!visible || visible.width < 2 || visible.height < 2) return null
  return { raw, visible, clip }
}

/** Raw visible composer rects to keep clear when drawing floating ribbons or routes. */
function composerRects(root: HTMLElement): Rect[] {
  const out: Rect[] = []
  const seen = new Set<Element>()
  for (const el of root.querySelectorAll(CHAT_IMPACT_SELECTORS.composer)) {
    const container = el.closest("form, .write, .gchat-qcard-form") ?? el
    if (seen.has(container)) continue
    seen.add(container)
    if (typeof container.checkVisibility === "function" && !container.checkVisibility({ visibilityProperty: true })) continue
    const r = container.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) out.push(rectFromDom(r))
  }
  return out
}

function isEditingComposer(): boolean {
  const active = document.activeElement
  return active instanceof Element && !!active.closest("form, .write, .gchat-qcard-form, [contenteditable='true'], input, textarea")
}

function localKick(el: Element | null | undefined, dx: number, dy: number, durationMs = 210): Animation | null {
  if (!el || !el.isConnected || isEditingComposer() || typeof el.animate !== "function") return null
  try {
    return el.animate(
      [
        { transform: "translate3d(0, 0, 0) scale(1)" },
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(1.06)`, offset: 0.25 },
        { transform: `translate3d(${-dx * 0.45}px, ${-dy * 0.45}px, 0) scale(0.985)`, offset: 0.62 },
        { transform: "translate3d(0, 0, 0) scale(1)" },
      ],
      { duration: durationMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    )
  } catch {
    return null
  }
}

function cancelAnims(anims: Animation[]): void {
  for (const anim of anims) {
    try {
      anim.cancel()
    } catch {
      // Ignore already finished animations.
    }
  }
  anims.length = 0
}

function hashSeed(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function randAt(seed: number, i: number): number {
  let x = (seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0
  x ^= x >>> 16
  x = Math.imul(x, 0x85ebca6b) >>> 0
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35) >>> 0
  x ^= x >>> 16
  return (x >>> 0) / 4294967296
}

// --- Shared drawing fx helpers (pixel-crisp 2D arcade style) ---

const fx = {
  halo(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, alpha: number) {
    if (r <= 1 || alpha <= 0.01) return
    ctx.save()
    ctx.globalAlpha = clamp(alpha)
    const g = ctx.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, color)
    g.addColorStop(1, "rgba(0,0,0,0)")
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(x, y, r, 0, TAU)
    ctx.fill()
    ctx.restore()
  },

  pixelBurst(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    k: number,
    opts: {
      seed: number
      count: number
      spread: number
      size: number
      colors: readonly string[]
      gravity?: number
      upward?: number
    },
  ) {
    if (k <= 0 || k >= 1) return
    const ease = out3(k)
    const fade = clamp(1 - k * k)
    const g = opts.gravity ?? 26
    const upward = opts.upward ?? 0
    ctx.save()
    for (let i = 0; i < opts.count; i++) {
      const ang = randAt(opts.seed, i * 3) * TAU
      const dist = opts.spread * (0.35 + 0.65 * randAt(opts.seed, i * 3 + 1)) * ease
      const px = x + Math.cos(ang) * dist
      const py = y + Math.sin(ang) * dist + g * k * k - upward * ease
      const sz = Math.max(2, Math.round(opts.size * (0.65 + 0.55 * randAt(opts.seed, i * 3 + 2)) * (1 - k * 0.45)))
      ctx.globalAlpha = fade * (0.75 + 0.25 * (1 - k))
      ctx.fillStyle = opts.colors[i % opts.colors.length]!
      ctx.fillRect(Math.round(px - sz / 2), Math.round(py - sz / 2), sz, sz)
    }
    ctx.restore()
  },

  ring(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, lw: number, alpha: number) {
    if (r <= 1 || alpha <= 0.01) return
    ctx.save()
    ctx.globalAlpha = clamp(alpha)
    ctx.strokeStyle = color
    ctx.lineWidth = lw
    ctx.beginPath()
    ctx.arc(x, y, r, 0, TAU)
    ctx.stroke()
    ctx.restore()
  },

  ribbon(
    ctx: CanvasRenderingContext2D,
    cx: number,
    y: number,
    label: string,
    colors: { bg: string; border: string; text: string },
    alpha: number,
    scale = 1,
    clip?: Rect,
  ) {
    if (!label || alpha <= 0.01) return
    ctx.save()
    ctx.globalAlpha = clamp(alpha)
    ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace'
    const padX = 7
    const h = 18
    const w = Math.max(36, Math.ceil(ctx.measureText(label).width) + padX * 2)
    let x = cx - w / 2
    let top = y - h / 2
    if (clip) {
      x = clamp(x, clip.left + 4, Math.max(clip.left + 4, clip.right - w - 4))
      top = clamp(top, clip.top + 4, Math.max(clip.top + 4, clip.bottom - h - 4))
    }
    const midX = x + w / 2
    const midY = top + h / 2
    ctx.translate(midX, midY)
    ctx.scale(scale, scale)
    ctx.fillStyle = colors.bg
    ctx.fillRect(-w / 2, -h / 2, w, h)
    ctx.strokeStyle = colors.border
    ctx.lineWidth = 1.5
    ctx.strokeRect(-w / 2 + 0.75, -h / 2 + 0.75, w - 1.5, h - 1.5)
    ctx.fillStyle = colors.text
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(label, 0, 0.5)
    ctx.restore()
  },

  wings(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    halfGap: number,
    span: number,
    height: number,
    color: string,
    coreColor: string,
    alpha: number,
  ) {
    if (alpha <= 0.01 || span <= 2) return
    ctx.save()
    ctx.globalAlpha = clamp(alpha)
    for (const dir of [-1, 1] as const) {
      ctx.beginPath()
      ctx.moveTo(cx + dir * halfGap, cy - height * 0.25)
      ctx.lineTo(cx + dir * (halfGap + span), cy - height * 0.9)
      ctx.lineTo(cx + dir * (halfGap + span * 0.76), cy - height * 0.08)
      ctx.lineTo(cx + dir * (halfGap + span * 0.58), cy + height * 0.45)
      ctx.lineTo(cx + dir * halfGap, cy + height * 0.25)
      ctx.closePath()
      ctx.fillStyle = color
      ctx.fill()
      ctx.lineWidth = 1.2
      ctx.strokeStyle = coreColor
      ctx.stroke()
    }
    ctx.restore()
  },

  brackets(ctx: CanvasRenderingContext2D, r: Rect, pad: number, len: number, color: string, lw: number, alpha: number) {
    if (alpha <= 0.01) return
    const l = r.left - pad
    const t = r.top - pad
    const ri = r.right + pad
    const b = r.bottom + pad
    const arm = Math.min(len, (ri - l) * 0.35, (b - t) * 0.45)
    ctx.save()
    ctx.globalAlpha = clamp(alpha)
    ctx.strokeStyle = color
    ctx.lineWidth = lw
    ctx.lineCap = "square"
    ctx.beginPath()
    // top-left
    ctx.moveTo(l, t + arm)
    ctx.lineTo(l, t)
    ctx.lineTo(l + arm, t)
    // top-right
    ctx.moveTo(ri - arm, t)
    ctx.lineTo(ri, t)
    ctx.lineTo(ri, t + arm)
    // bottom-right
    ctx.moveTo(ri, b - arm)
    ctx.lineTo(ri, b)
    ctx.lineTo(ri - arm, b)
    // bottom-left
    ctx.moveTo(l + arm, b)
    ctx.lineTo(l, b)
    ctx.lineTo(l, b - arm)
    ctx.stroke()
    ctx.restore()
  },

  strokePolyline(
    ctx: CanvasRenderingContext2D,
    pts: readonly [number, number][],
    progress: number,
    color: string,
    lw: number,
    alpha: number,
  ) {
    if (pts.length < 2 || progress <= 0 || alpha <= 0.01) return
    let total = 0
    const segs: number[] = []
    for (let i = 0; i < pts.length - 1; i++) {
      const len = Math.hypot(pts[i + 1]![0] - pts[i]![0], pts[i + 1]![1] - pts[i]![1])
      segs.push(len)
      total += len
    }
    if (total <= 0) return
    let left = total * clamp(progress)
    ctx.save()
    ctx.globalAlpha = clamp(alpha)
    ctx.strokeStyle = color
    ctx.lineWidth = lw
    ctx.lineCap = "square"
    ctx.lineJoin = "miter"
    ctx.beginPath()
    ctx.moveTo(pts[0]![0], pts[0]![1])
    for (let i = 0; i < segs.length && left > 0; i++) {
      const s = segs[i]!
      if (s <= 0) continue
      const f = Math.min(1, left / s)
      ctx.lineTo(lerp(pts[i]![0], pts[i + 1]![0], f), lerp(pts[i]![1], pts[i + 1]![1], f))
      left -= s
    }
    ctx.stroke()
    ctx.restore()
  },

  turbine(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, angle: number, color: string, core: string, alpha: number) {
    if (alpha <= 0.01 || r <= 2) return
    ctx.save()
    ctx.globalAlpha = clamp(alpha)
    ctx.translate(cx, cy)
    ctx.rotate(angle)
    for (let i = 0; i < 4; i++) {
      ctx.rotate(Math.PI / 2)
      ctx.beginPath()
      ctx.moveTo(2, -1.5)
      ctx.lineTo(r, -r * 0.24)
      ctx.lineTo(r * 0.72, r * 0.28)
      ctx.lineTo(2, 1.5)
      ctx.closePath()
      ctx.fillStyle = color
      ctx.fill()
    }
    ctx.fillStyle = core
    ctx.fillRect(-2.5, -2.5, 5, 5)
    ctx.restore()
  },
}

// --- Bounded pre-change bar geometry snapshot store (tier switches) ---

export type ChatBarSnapshot = {
  questId: string
  rect: Rect
  fill: number
  done?: number
  total?: number
  at: number
}

const MAX_SNAPSHOTS = 64
const SNAPSHOT_TTL_MS = 8000
const barSnapshots = new Map<string, ChatBarSnapshot>()

function parseFillFraction(barEl: Element): number | null {
  const fillEl = barEl.querySelector(CHAT_IMPACT_SELECTORS.thinFill) as HTMLElement | null
  if (fillEl) {
    const tr = fillEl.style.transform || ""
    const m = /scaleX\(\s*([0-9]*\.?[0-9]+)\s*\)/.exec(tr)
    if (m) {
      const v = Number(m[1])
      if (Number.isFinite(v)) return clamp(v)
    }
  }
  const now = barEl.getAttribute("aria-valuenow")
  if (now !== null && now !== "") {
    const v = Number(now)
    if (Number.isFinite(v)) return clamp(v / 100)
  }
  return null
}

function storeSnapshot(snap: ChatBarSnapshot) {
  barSnapshots.delete(snap.questId)
  barSnapshots.set(snap.questId, snap)
  while (barSnapshots.size > MAX_SNAPSHOTS) {
    const oldest = barSnapshots.keys().next().value
    if (oldest === undefined) break
    barSnapshots.delete(oldest)
  }
}

/** Records the current visible thin-bar geometry for a quest before React switches tiers. */
export function rememberChatBar(questId: string, root: HTMLElement | Document = document): ChatBarSnapshot | null {
  if (!questId) return null
  const el = findBestQuestElement(root, questId, CHAT_IMPACT_SELECTORS.row)
  if (!el) return null
  const bar = el.querySelector(CHAT_IMPACT_SELECTORS.thinBar)
  const measured = box(bar)
  if (!bar || !measured) return null
  const fill = parseFillFraction(bar)
  if (fill === null) return null
  const snap: ChatBarSnapshot = { questId, rect: measured.raw, fill, at: Date.now() }
  storeSnapshot(snap)
  return snap
}

export function getChatBarSnapshot(questId: string, maxAgeMs = SNAPSHOT_TTL_MS): ChatBarSnapshot | null {
  const snap = barSnapshots.get(questId)
  if (!snap) return null
  if (Date.now() - snap.at > maxAgeMs) {
    barSnapshots.delete(questId)
    return null
  }
  return snap
}

export function clearChatBarSnapshots(): void {
  barSnapshots.clear()
}

// --- Named non-blocking notice for missing / offscreen targets ---

const activeNotices = new Set<HTMLElement>()

function showNamedNotice(detail: ChatMomentDetail, index: ChatImpactIndex, root: HTMLElement): () => void {
  const label = index === 6 ? "Task done" : index === 7 ? "Release ready" : "Live"
  const num = detail.questN !== undefined ? `#${detail.questN}` : ""
  const title = (detail.questTitle ?? "").trim()
  const text = [label, num, title].filter(Boolean).join(" · ")
  const el = document.createElement("div")
  el.setAttribute("data-chat-impact-notice", String(index))
  el.setAttribute("role", "status")
  el.setAttribute("aria-live", "polite")
  el.textContent = text
  const accent = index === 6 ? IMPACT_COLORS.red : index === 7 ? "#f4c453" : "#34f5a3"
  Object.assign(el.style, {
    position: "fixed",
    top: "calc(env(safe-area-inset-top, 0px) + 60px)",
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: "60",
    pointerEvents: "none",
    maxWidth: "min(92vw, 360px)",
    padding: "6px 12px",
    borderRadius: "6px",
    background: "rgba(18, 18, 22, 0.94)",
    border: `1.5px solid ${accent}`,
    color: "#f7f7f9",
    font: "600 12px/1.25 var(--font-body, system-ui, sans-serif)",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  })
  const host = root.ownerDocument?.body ?? document.body
  host.appendChild(el)
  activeNotices.add(el)
  const timer = setTimeout(() => {
    el.remove()
    activeNotices.delete(el)
  }, index === 7 ? 2410 : index === 8 ? 1900 : 1580)
  return () => {
    clearTimeout(timer)
    el.remove()
    activeNotices.delete(el)
  }
}

export function clearChatImpactNotices(): void {
  for (const el of [...activeNotices]) {
    el.remove()
    activeNotices.delete(el)
  }
}

// --- Target resolution ---

function findBestQuestElement(
  root: HTMLElement | Document,
  questId: string | undefined,
  selector: string,
  extraClip?: DOMRect | ChatImpactClip | null,
): Element | null {
  if (!questId) return null
  const escaped = escapeAttr(questId)
  const candidates = root.querySelectorAll(`${selector.replace(/\[data-quest\]/g, `[data-quest="${escaped}"]`)}`)
  let best: Element | null = null
  let bestArea = 0
  for (const el of candidates) {
    if (el.hasAttribute("data-effect-caption")) continue
    const b = box(el, extraClip)
    if (!b) continue
    const area = b.visible.width * b.visible.height
    if (area > bestArea) {
      best = el
      bestArea = area
    }
  }
  return best
}

function findVisibleInboxBadge(scope: HTMLElement | Document, extraClip?: DOMRect | ChatImpactClip | null): { target: Rect; pulse: Rect } | null {
  const candidates: [string, string][] = [
    [CHAT_IMPACT_SELECTORS.phoneInbox, CHAT_IMPACT_SELECTORS.phoneInboxBadge],
    [CHAT_IMPACT_SELECTORS.railInbox, CHAT_IMPACT_SELECTORS.railInboxBadge],
    [CHAT_IMPACT_SELECTORS.headerDecisions, CHAT_IMPACT_SELECTORS.headerDecisionsBadge],
  ]
  for (const [btnSel, badgeSel] of candidates) {
    for (const btn of scope.querySelectorAll(btnSel)) {
      const b = box(btn, extraClip)
      if (!b) continue
      const badgeEl = scope.querySelector(badgeSel)
      const badgeBox = badgeEl && btn.contains(badgeEl) ? box(badgeEl, extraClip) : null
      return { target: b.visible, pulse: badgeBox?.visible ?? b.visible }
    }
  }
  return null
}

function clearEdgeRoute(from: Rect, to: Rect, clip: Rect, blocked: readonly Rect[]): [number, number][] {
  const sx = clamp(from.right, clip.left + 8, clip.right - 8)
  const sy = clamp((from.top + from.bottom) / 2, clip.top + 8, clip.bottom - 8)
  const tx = clamp((to.left + to.right) / 2, clip.left + 8, clip.right - 8)
  const ty = clamp((to.top + to.bottom) / 2, clip.top + 8, clip.bottom - 8)
  const rightMargin = clip.right - 10
  const leftMargin = clip.left + 10
  const chooseRight = Math.abs(rightMargin - tx) <= Math.abs(tx - leftMargin)
  let railX = chooseRight ? rightMargin : leftMargin
  // Ensure the vertical rail avoids active composer areas when possible.
  const hitsComposer = (x: number) =>
    blocked.some(r => x >= r.left - 4 && x <= r.right + 4 && Math.min(sy, ty) < r.bottom && Math.max(sy, ty) > r.top)
  if (hitsComposer(railX)) {
    const alt = chooseRight ? leftMargin : rightMargin
    if (!hitsComposer(alt)) railX = alt
  }
  return [
    [sx, sy],
    [railX, sy],
    [railX, ty],
    [tx, ty],
  ]
}

function safeRibbonY(row: Rect, clip: Rect, blocked: readonly Rect[]): number {
  const above = row.top - 14
  const below = row.bottom + 14
  const overlapsBlocked = (y: number) =>
    blocked.some(r => y + 9 > r.top && y - 9 < r.bottom && row.right > r.left && row.left < r.right)
  if (above >= clip.top + 10 && !overlapsBlocked(above)) return above
  if (below <= clip.bottom - 10 && !overlapsBlocked(below)) return below
  return clamp(row.top + 12, clip.top + 12, Math.max(clip.top + 12, clip.bottom - 12))
}

function resolveTaskCounts(detail: ChatMomentDetail, snap: ChatBarSnapshot | null): { done: number; total: number } | null {
  const done = typeof detail.done === "number" ? detail.done : snap?.done
  const total = typeof detail.total === "number" ? detail.total : snap?.total
  if (typeof done === "number" && typeof total === "number" && Number.isFinite(done) && Number.isFinite(total) && total > 0) {
    return { done: Math.max(0, Math.round(done)), total: Math.max(1, Math.round(total)) }
  }
  return null
}

/** Deterministic scene index selection for God chat moments. */
export function selectChatSceneIndex(detail: ChatMomentDetail): ChatImpactIndex | null {
  if (detail.captionOnly) return null
  if (detail.name === "vein" || detail.name === "task") {
    return detail.questId || detail.sample ? 6 : null
  }
  if (detail.name === "asks") {
    // Release asks only.
    return detail.decision === "release" && (detail.questId || detail.sample) ? 7 : null
  }
  if (detail.name === "live" || detail.name === "delivered") {
    // Confirmed Live deliveries only (never reports or unconfirmed state changes).
    if (detail.report || detail.confirmedLive !== true) return null
    return detail.questId || detail.sample ? 8 : null
  }
  return null
}

// --- Scene builders ---

function buildScene6(detail: ChatMomentDetail, root: HTMLElement, initialEl: Element): ImpactScene {
  const seed = hashSeed(`chat6:${detail.questId ?? "sample"}:${detail.taskN ?? 0}`)
  const prevSnap = !detail.sample && detail.questId ? getChatBarSnapshot(detail.questId) : null
  const initialBar = initialEl.querySelector(CHAT_IMPACT_SELECTORS.thinBar)
  const initialFill = initialBar ? parseFillFraction(initialBar) : null
  const nextFill =
    typeof detail.nextProgress === "number"
      ? clamp(detail.nextProgress)
      : initialFill
  const prevFill =
    typeof detail.prevProgress === "number"
      ? clamp(detail.prevProgress)
      : prevSnap?.fill ?? null
  const counts = resolveTaskCounts(detail, prevSnap)

  if (!detail.sample && detail.questId && initialBar && nextFill !== null) {
    const b = box(initialBar)
    if (b) {
      storeSnapshot({
        questId: detail.questId,
        rect: b.raw,
        fill: nextFill,
        done: counts?.done,
        total: counts?.total,
        at: Date.now(),
      })
    }
  }

  let kicked = false
  const anims: Animation[] = []

  return {
    index: 6,
    duration: 1580,
    sounds: [0.18, 0.61],
    contact: 0.65,
    draw({ ctx, t, big, wild, clip, masks }) {
      const el =
        findBestQuestElement(root, detail.questId, CHAT_IMPACT_SELECTORS.row, clip)
        ?? (!detail.sample && initialEl.isConnected ? initialEl : null)
      const rowBox = box(el, clip)
      if (!el || !rowBox) return

      const c = rowBox.clip
      const sigilBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.sigil), clip)
      const barBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.thinBar), clip)
      const faceX = sigilBox ? (sigilBox.raw.left + sigilBox.raw.right) / 2 : rowBox.raw.left + 24
      const faceY = sigilBox ? (sigilBox.raw.top + sigilBox.raw.bottom) / 2 : rowBox.raw.top + 24

      ctx.save()
      ctx.beginPath()
      ctx.rect(c.left, c.top, c.width, c.height)
      ctx.clip()

      // .01–.24 Red charge on the quest face
      const charge = phase(t, 0.01, 0.24)
      if (charge > 0 && charge < 1) {
        const r = lerp(24, 14, out3(charge)) + (wild ? 4 : 0)
        fx.halo(ctx, faceX, faceY, 26 + (big ? 4 : 0), IMPACT_COLORS.red, 0.38 * Math.sin(charge * Math.PI))
        fx.ring(ctx, faceX, faceY, r, IMPACT_COLORS.pale, big ? 2.5 : 2, 0.9 * Math.sin(charge * Math.PI))
      }

      // .18–.67 Thin-bar streak over the real old-to-new interval
      if (barBox && nextFill !== null) {
        const bar = barBox.raw
        const startF = prevFill !== null && prevFill < nextFill ? prevFill : Math.max(0, nextFill - 0.08)
        const endF = nextFill
        const streakK = phase(t, 0.18, 0.67)
        const sx = bar.left + bar.width * startF
        const ex = bar.left + bar.width * endF
        const curX = lerp(sx, ex, out3(streakK))
        const by = (bar.top + bar.bottom) / 2
        if (streakK > 0 && streakK < 1) {
          ctx.save()
          ctx.fillStyle = IMPACT_COLORS.red
          ctx.globalAlpha = 0.85
          ctx.fillRect(sx, bar.top - 1, Math.max(3, curX - sx), bar.height + 2)
          ctx.fillStyle = IMPACT_COLORS.ivory
          ctx.fillRect(curX - 6, bar.top - 2, 8, bar.height + 4)
          ctx.restore()
          fx.halo(ctx, curX, by, 14 + (wild ? 4 : 0), IMPACT_COLORS.red, 0.5)
        }

        // .60–.99 Punchy pixel burst at the new tip + contact hit pulse
        const burstK = phase(t, 0.6, 0.99)
        if (burstK > 0) {
          const pulse = hitPulse(t, 0.65, 0.07)
          fx.halo(ctx, ex, by, 22 + pulse * 10, IMPACT_COLORS.red, 0.45 * (1 - burstK) + 0.25 * pulse)
          fx.pixelBurst(ctx, ex, by, burstK, {
            seed,
            count: wild ? 22 : big ? 16 : 12,
            spread: wild ? 48 : big ? 38 : 30,
            size: wild ? 5 : 4,
            colors: [IMPACT_COLORS.ivory, IMPACT_COLORS.pale, IMPACT_COLORS.red, "#d41328"],
            gravity: 34,
            upward: 14,
          })
        }
      }

      // Slight face kick once at contact .65
      if (!kicked && t >= 0.65) {
        kicked = true
        const anim = localKick(el.querySelector(CHAT_IMPACT_SELECTORS.sigil) ?? el, 0, -2.5, 200)
        if (anim) anims.push(anim)
      }

      // Actual done/total ribbon above the row
      if (counts) {
        const ribIn = phase(t, 0.22, 0.38)
        const ribOut = 1 - phase(t, 0.84, 1)
        const alpha = Math.min(out3(ribIn), ribOut)
        const label = `${counts.done}/${counts.total} DONE`
        ctx.save()
        ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace'
        const width = Math.ceil(ctx.measureText(label).width) + 14
        ctx.restore()
        // The gap above a bottom-anchored row can be only eight pixels.
        // Straddle its top seam over the status, away from the expand button.
        const anchor = box(el.querySelector(CHAT_IMPACT_SELECTORS.rowEnd), clip)?.visible
        const x = anchor ? (anchor.left + anchor.right) / 2 : rowBox.visible.right - 90
        const avoid = masks?.() ?? composerRects(root).map(r => new DOMRect(r.left, r.top, r.width, r.height))
        if (sigilBox) avoid.push(new DOMRect(sigilBox.raw.left, sigilBox.raw.top, sigilBox.raw.width, sigilBox.raw.height))
        const spot = ribbonSpace(c, avoid, x, rowBox.raw.top - 14, width, 18, 36, [1, .9, .8, .75])
        if (spot) fx.ribbon(
          ctx, spot.x, spot.y, label,
          { bg: "rgba(12, 12, 14, 0.94)", border: IMPACT_COLORS.red, text: IMPACT_COLORS.ivory },
          alpha, Math.min(1, outBack(ribIn)) * spot.scale,
        )
      }

      ctx.restore()
    },
    cleanup() {
      cancelAnims(anims)
    },
  }
}

function buildScene7(detail: ChatMomentDetail, root: HTMLElement, initialEl: Element): ImpactScene {
  const seed = hashSeed(`chat7:${detail.questId ?? "sample"}`)
  let entrancePlayed = false
  const anims: Animation[] = []

  return {
    index: 7,
    duration: 2410,
    sounds: [0.44, 0.66, 0.88],
    contact: 0.63,
    draw({ ctx, t, big, wild, clip, masks }) {
      const el =
        findBestQuestElement(root, detail.questId, CHAT_IMPACT_SELECTORS.goldCard, clip)
        ?? findBestQuestElement(root, detail.questId, CHAT_IMPACT_SELECTORS.anyQuest, clip)
        ?? (!detail.sample && initialEl.isConnected ? initialEl : null)
      const cardBox = box(el, clip)
      if (!el || !cardBox) return

      const c = cardBox.clip
      const outerClip = clip ? intersect(viewportBounds(), rectFromDom(clip)) ?? viewportBounds() : viewportBounds()
      const blocked = composerRects(root)
      const card = cardBox.raw
      const movesBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.moves), clip)
      const mainMoveBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.mainMove), clip)
      const sigilBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.sigil), clip)

      // .20–.49 Subtle entrance lift on the actual gold card (skipped when typing in composer)
      if (!entrancePlayed && t >= 0.2) {
        entrancePlayed = true
        const anim = localKick(el, 0, -4, 290)
        if (anim) anims.push(anim)
      }

      // Clipped to the scrolling pane: perimeter, trace to .gl-moves, and decision brackets.
      ctx.save()
      ctx.beginPath()
      ctx.rect(c.left, c.top, c.width, c.height)
      ctx.clip()

      // .20–.49 Light the gold card perimeter
      const perimIn = phase(t, 0.2, 0.49)
      const perimFade = 1 - phase(t, 0.78, 1)
      if (perimIn > 0 && perimFade > 0) {
        const perimeter: [number, number][] = [
          [card.left, card.top],
          [card.right, card.top],
          [card.right, card.bottom],
          [card.left, card.bottom],
          [card.left, card.top],
        ]
        fx.strokePolyline(ctx, perimeter, out3(perimIn), "#f4c453", big || wild ? 2.5 : 2, 0.9 * perimFade)
        fx.strokePolyline(ctx, perimeter, out3(perimIn), "#fff8dc", 1, 0.65 * perimFade)
      }

      // .42–.67 Trace from quest sigil / card top to .gl-moves
      if (movesBox) {
        const copy = el.querySelector(".gl-rows")?.getBoundingClientRect()
        const rail = card.left + Math.max(1, ((copy?.left ?? movesBox.raw.left) - card.left) / 2)
        const startX = sigilBox?.raw.left ?? rail
        const startY = sigilBox ? (sigilBox.raw.top + sigilBox.raw.bottom) / 2 : card.top + 26
        const targetX = mainMoveBox
          ? (mainMoveBox.raw.left + mainMoveBox.raw.right) / 2
          : movesBox.raw.left + Math.min(48, movesBox.raw.width * 0.25)
        const targetY = movesBox.raw.top - 2
        const traceK = phase(t, 0.42, 0.67)
        const fade = 1 - phase(t, 0.85, 1)
        const path: [number, number][] = [
          [startX, startY],
          [rail, startY],
          [rail, targetY],
          [targetX, targetY],
        ]
        fx.strokePolyline(ctx, path, out3(traceK), "#f4c453", 2.5, 0.9 * fade)
        fx.strokePolyline(ctx, path, out3(traceK), "#fff8dc", 1, 0.75 * fade)
      }

      // Fit the full winged decision label in the header or beside the
      // short answers when the preceding message occupies the upper margin.
      const ribbon = phase(t, .41, .89)
      if (big && ribbon > 0 && ribbon < 1) {
        const avoid = [...(masks?.() ?? []), ...blocked.map(r => new DOMRect(r.left, r.top, r.width, r.height))]
        if (sigilBox) avoid.push(new DOMRect(sigilBox.raw.left, sigilBox.raw.top, sigilBox.raw.width, sigilBox.raw.height))
        const compact = card.width < 420
        const width = compact ? 130 : 152
        const spot = ribbonSpace(c, avoid, cardBox.visible.right - 113, cardBox.visible.top - 20,
          Math.ceil((width + 46) * 1.15), 34, 135, [1, .86, .76, .68, .6])
        if (spot) {
          ctx.save()
          ctx.translate(spot.x, spot.y)
          ctx.scale(spot.scale, spot.scale)
          // Clamp the bounce within the footprint already checked against text.
          impactFx({ ctx, t, big, wild: !!wild, clip: new DOMRect(-112, -18, 224, 36) })
            .ribbon(0, 0, "Release decision", IMPACT_COLORS.gold, ribbon, width)
          ctx.restore()
        }
      }

      // .51–.92 Ping and bracket decision controls
      const bracketK = phase(t, 0.51, 0.92)
      if (movesBox && bracketK > 0) {
        const bAlpha = Math.sin(clamp(bracketK) * Math.PI) * 0.95
        const target = mainMoveBox?.visible ?? movesBox.visible
        const pulse = hitPulse(t, 0.63, 0.08)
        fx.brackets(ctx, target, 3 + pulse * 2, 11, "#f4c453", big || wild ? 2.5 : 2, bAlpha)
        if (pulse > 0.04) {
          fx.ring(
            ctx,
            (target.left + target.right) / 2,
            (target.top + target.bottom) / 2,
            16 + (1 - pulse) * (wild ? 30 : 22),
            "#ffe08a",
            2,
            pulse * 0.85,
          )
        }
      }

      ctx.restore()

      // Outer viewport clip so the clear-edge route reaches rail / header / phonebar Inbox badges.
      const badge = findVisibleInboxBadge(detail.sample ? root : document, clip)
      const leadK = phase(t, 0.62, 0.93)
      const pulseK = phase(t, 0.78, 1)
      if (badge && (leadK > 0 || pulseK > 0)) {
        ctx.save()
        ctx.beginPath()
        ctx.rect(outerClip.left, outerClip.top, outerClip.width, outerClip.height)
        ctx.clip()

        // .62–.93 Lead along clear edges to visible Inbox badge
        if (leadK > 0) {
          const routeFrom = movesBox?.visible ?? cardBox.visible
          const route = clearEdgeRoute(routeFrom, badge.pulse, outerClip, blocked)
          const routeFade = 1 - phase(t, 0.92, 1)
          fx.strokePolyline(ctx, route, out3(leadK), "#f4c453", 2, 0.88 * routeFade)
          fx.strokePolyline(ctx, route, out3(leadK), "#fff8dc", 0.9, 0.7 * routeFade)
        }

        // .78–1.00 Pulse at visible Inbox badge
        if (pulseK > 0) {
          const bx = (badge.pulse.left + badge.pulse.right) / 2
          const by = (badge.pulse.top + badge.pulse.bottom) / 2
          fx.halo(ctx, bx, by, 22 + pulseK * 14, "#f4c453", 0.55 * (1 - pulseK))
          fx.ring(ctx, bx, by, 8 + out3(pulseK) * (wild ? 24 : 18), "#ffe08a", 2.2, 0.95 * (1 - pulseK))
          if (wild || big) {
            fx.pixelBurst(ctx, bx, by, pulseK, {
              seed,
              count: wild ? 14 : 9,
              spread: wild ? 30 : 22,
              size: 3,
              colors: ["#fff8dc", "#ffe08a", "#f4c453"],
              gravity: 10,
            })
          }
        }

        ctx.restore()
      }
    },
    cleanup() {
      cancelAnims(anims)
    },
  }
}

function buildScene8(detail: ChatMomentDetail, root: HTMLElement, initialEl: Element): ImpactScene {
  const seed = hashSeed(`chat8:${detail.questId ?? "sample"}`)
  const prevSnap = !detail.sample && detail.questId ? getChatBarSnapshot(detail.questId) : null
  let kicked = false
  const anims: Animation[] = []

  return {
    index: 8,
    duration: 1900,
    sounds: [0.34, 0.61],
    contact: 0.6,
    draw({ ctx, t, big, wild, clip }) {
      const el =
        findBestQuestElement(root, detail.questId, CHAT_IMPACT_SELECTORS.row, clip)
        ?? (!detail.sample && initialEl.isConnected ? initialEl : null)
      const rowBox = box(el, clip)
      if (!el || !rowBox) return

      const c = rowBox.clip
      const blocked = composerRects(root)
      const sigilBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.sigil), clip)
      const endBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.rowEnd), clip)
      const liveBarBox = box(el.querySelector(CHAT_IMPACT_SELECTORS.thinBar), clip)
      const sx = sigilBox ? (sigilBox.raw.left + sigilBox.raw.right) / 2 : rowBox.raw.left + 24
      const sy = sigilBox ? (sigilBox.raw.top + sigilBox.raw.bottom) / 2 : rowBox.raw.top + 24

      ctx.save()
      ctx.beginPath()
      ctx.rect(c.left, c.top, c.width, c.height)
      ctx.clip()

      // .00–.34 Fill the real remaining thin bar (uses retained pre-change geometry across tier switches)
      const fillK = phase(t, 0, 0.34)
      const source = detail.sample && (root.querySelector(".gchat-thin-bar[data-preview-source]")
        ?? root.querySelector("[data-preview-source] .gchat-thin-bar") ?? root.querySelector("[data-preview-source]"))
      const barRect = box(source, clip)?.raw
        ?? liveBarBox?.raw
        ?? (prevSnap
          ? makeRect(rowBox.raw.left, rowBox.raw.bottom - Math.max(3, prevSnap.rect.height), rowBox.raw.right, rowBox.raw.bottom)
          : null)
      const fromFill =
        typeof detail.prevProgress === "number"
          ? clamp(detail.prevProgress)
          : prevSnap?.fill ?? null
      if (barRect && fromFill !== null && fromFill < 1 && fillK > 0) {
        const startX = barRect.left + barRect.width * fromFill
        const curX = lerp(startX, barRect.right, out3(fillK))
        ctx.save()
        ctx.fillStyle = "#34f5a3"
        ctx.globalAlpha = 1 - phase(t, 0.72, 1)
        ctx.fillRect(startX, barRect.top - 1, Math.max(3, curX - startX), barRect.height + 2)
        ctx.fillStyle = "#ecfff6"
        ctx.fillRect(curX - 6, barRect.top - 2, 8, barRect.height + 4)
        ctx.restore()
      }

      // .34–.68 Draw mint edge toward the sigil
      const edgeK = phase(t, 0.34, 0.68)
      if (edgeK > 0) {
        const edgeFade = 1 - phase(t, 0.85, 1)
        const edgePts: [number, number][] = [
          [rowBox.raw.right, rowBox.raw.bottom],
          [rowBox.raw.left, rowBox.raw.bottom],
          [rowBox.raw.left, sy],
          [sx, sy],
        ]
        fx.strokePolyline(ctx, edgePts, out3(edgeK), "#34f5a3", big || wild ? 2.5 : 2, 0.92 * edgeFade)
        fx.strokePolyline(ctx, edgePts, out3(edgeK), "#ecfff6", 1, 0.7 * edgeFade)
      }

      // .34–.99 Turbine and punchy mint burst at the sigil
      const spinK = phase(t, 0.34, 0.99)
      if (spinK > 0) {
        const pulse = hitPulse(t, 0.6, 0.08)
        fx.halo(ctx, sx, sy, 26 + pulse * 12, "#34f5a3", 0.45 * (1 - spinK * 0.85) + 0.2 * pulse)
        fx.turbine(
          ctx,
          sx,
          sy,
          (wild ? 20 : big ? 17 : 15) * (0.7 + 0.35 * pulse),
          spinK * Math.PI * 3.5,
          "#34f5a3",
          "#ecfff6",
          Math.sin(clamp(spinK) * Math.PI) * 0.95,
        )
        const burstK = phase(t, 0.56, 0.99)
        if (burstK > 0) {
          fx.pixelBurst(ctx, sx, sy, burstK, {
            seed,
            count: wild ? 24 : big ? 18 : 14,
            spread: wild ? 52 : big ? 42 : 34,
            size: wild ? 5 : 4,
            colors: ["#ecfff6", "#8fffcf", "#34f5a3", "#0f9d63"],
            gravity: 22,
            upward: 16,
          })
        }
      }

      // Restrained local kick at contact .60
      if (!kicked && t >= 0.6) {
        kicked = true
        const anim = localKick(el.querySelector(CHAT_IMPACT_SELECTORS.sigil) ?? el, 0, -3, 210)
        if (anim) anims.push(anim)
      }

      // Winged LIVE above .gchat-qrow-end
      const wingIn = phase(t, 0.46, 0.64)
      const wingOut = 1 - phase(t, 0.88, 1)
      const wingAlpha = Math.min(out3(wingIn), wingOut)
      if (wingAlpha > 0.01) {
        const ex = endBox ? (endBox.visible.left + endBox.visible.right) / 2 : rowBox.visible.right - 36
        const ey = safeRibbonY(endBox?.raw ?? rowBox.raw, c, blocked)
        const wingScale = outBack(wingIn)
        fx.wings(
          ctx,
          clamp(ex, c.left + 44, Math.max(c.left + 44, c.right - 44)),
          ey,
          20,
          (wild ? 20 : 15) * wingScale,
          10 * wingScale,
          "#34f5a3",
          "#ecfff6",
          wingAlpha * 0.92,
        )
        fx.ribbon(
          ctx,
          ex,
          ey,
          "LIVE",
          { bg: "rgba(10, 24, 18, 0.95)", border: "#34f5a3", text: "#ecfff6" },
          wingAlpha,
          wingScale,
          c,
        )
      }

      ctx.restore()
    },
    cleanup() {
      cancelAnims(anims)
    },
  }
}

/**
 * Builds the contextual God chat impact scene (6, 7, or 8) anchored to real DOM rows.
 * Returns `null` when the event is ineligible (e.g. non-release asks or unconfirmed live)
 * or when no matching anchor is visible (emitting a named status notice instead).
 */
export function chatImpact(detail: ChatMomentDetail, root: HTMLElement): ImpactScene | null {
  const index = selectChatSceneIndex(detail)
  if (index === null) return null

  const selector =
    index === 7
      ? CHAT_IMPACT_SELECTORS.goldCard
      : CHAT_IMPACT_SELECTORS.row

  const el =
    findBestQuestElement(root, detail.questId, selector)
    ?? (index === 7 ? findBestQuestElement(root, detail.questId, CHAT_IMPACT_SELECTORS.anyQuest) : null)

  if (!el || !box(el)) {
    if (!detail.sample) showNamedNotice(detail, index, root)
    return null
  }

  if (index === 6) return buildScene6(detail, root, el)
  if (index === 7) return buildScene7(detail, root, el)
  return buildScene8(detail, root, el)
}
