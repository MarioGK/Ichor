/**
 * Local contextual Impact scenes adapting the approved 0–8 pixel vocabulary
 * onto missing event/surface pairings without inventing geometry or facts.
 */
import { IMPACT_COLORS, box, fx, intersectRects, phase, type ImpactFrame, type ImpactScene, type RectLike } from "./impact.ts"
import type { Destination } from "./impact-route.ts"
import { ribbonSpace } from "./impact-space.ts"
import { transitionLabel } from "./transition-label.ts"
import type { MomentDetail } from "./types.ts"

const { max, min, round } = Math

function isDelivery(d: MomentDetail): boolean {
  return d.name === "delivered" || d.name === "live"
}

function isConfirmedDelivery(d: MomentDetail): boolean {
  return isDelivery(d) && !d.report && d.impact?.confirmedLive === true
}

function localSceneIndex(d: MomentDetail, surface: Destination["surface"]): number | null {
  if (!d.questId) return null
  if (isDelivery(d)) {
    if (!isConfirmedDelivery(d)) return null
    return surface === "board" ? 2 : surface === "quest" ? 5 : 8
  }
  switch (d.name) {
    case "task":
    case "vein":
      return surface === "chat" ? 6 : 0
    case "judge":
    case "passed":
      return 3
    case "back":
    case "stuck":
    case "wound":
      return 4
    case "asks":
      return surface === "chat" ? 7 : 1
    case "posted":
    case "taken":
    case "healed":
      return surface === "chat" ? 6 : 0
    default:
      return null
  }
}

function validProgressSpan(d: MomentDetail): { from: number; to: number } | null {
  const from = d.impact?.fromPct
  const to = d.impact?.toPct
  if (
    typeof from !== "number" || !Number.isFinite(from) ||
    typeof to !== "number" || !Number.isFinite(to) ||
    from < 0 || to > 100 || to <= from
  ) {
    return null
  }
  return { from, to }
}

function factualLabel(d: MomentDetail): string {
  if (isConfirmedDelivery(d)) return "LIVE"
  if (d.name === "task" || d.name === "vein") {
    const done = d.impact?.done
    const total = d.impact?.total
    if (
      typeof done === "number" && Number.isFinite(done) && done >= 0 &&
      typeof total === "number" && Number.isFinite(total) && total >= 1 && done <= total
    ) {
      return `${done}/${total}`
    }
    if (typeof d.taskN === "number" && Number.isInteger(d.taskN) && d.taskN >= 1) {
      return `Part ${d.taskN}`
    }
    return transitionLabel(d) ?? "Done"
  }
  if (d.name === "back") {
    const n = d.repairCount
    if (typeof n === "number" && Number.isInteger(n) && n >= 1) {
      return n === 1 ? "1 fix needed" : `${n} fixes needed`
    }
    return d.stateLabel ?? "Sent back"
  }
  if (d.name === "judge") return transitionLabel(d) ?? "Angel review"
  return transitionLabel(d) ?? ""
}

function rectCenter(r: RectLike): [number, number] {
  return [r.left + r.width / 2, r.top + r.height / 2]
}

function toDomRect(r: RectLike): DOMRect {
  return r as DOMRect
}

function drawSlash(ctx: CanvasRenderingContext2D, card: RectLike, p: number, color: string): void {
  if (p <= 0 || p >= 1) return
  const alpha = p < 0.25 ? p / 0.25 : 1 - (p - 0.25) / 0.75
  const startX = card.left + card.width * 0.14
  const startY = card.top + card.height * 0.24
  const endX = card.left + card.width * 0.86
  const endY = card.top + card.height * 0.76
  const head = min(1, p * 2.1)
  const steps = 22
  ctx.save()
  ctx.globalAlpha = max(0, min(1, alpha))
  for (let i = 0; i <= steps; i++) {
    const k = (i / steps) * head
    const x = round(startX + (endX - startX) * k)
    const y = round(startY + (endY - startY) * k)
    ctx.fillStyle = color
    ctx.fillRect(x - 3, y - 3, 6, 6)
    ctx.fillStyle = IMPACT_COLORS.ivory
    ctx.fillRect(x - 1, y - 1, 2, 2)
  }
  ctx.restore()
}

function drawScan(ctx: CanvasRenderingContext2D, card: RectLike, p: number, color: string): void {
  if (p <= 0 || p >= 1) return
  const alpha = p < 0.18 ? p / 0.18 : p > 0.8 ? (1 - p) / 0.2 : 1
  const y = round(card.top + (card.height - 4) * p)
  ctx.save()
  ctx.globalAlpha = max(0, min(1, alpha * 0.85))
  ctx.fillStyle = color
  ctx.fillRect(round(card.left), y, round(card.width), 3)
  ctx.globalAlpha = max(0, min(1, alpha))
  ctx.fillStyle = IMPACT_COLORS.ivory
  ctx.fillRect(round(card.left), y + 1, round(card.width), 1)
  ctx.restore()
}

function drawRibbon(
  draw: ReturnType<typeof fx>,
  frame: ImpactFrame,
  paneClip: RectLike,
  cardClip: RectLike,
  anchorX: number,
  anchorY: number,
  label: string,
  color: string,
  p: number,
): void {
  if (!label || p <= 0 || p >= 1) return
  const maxWidth = max(72, paneClip.width - 36)
  const width = min(max(88, label.length * 10 + 36), maxWidth)
  const height = 28
  const reach = max(36, min(96, cardClip.height))
  const desiredY = max(paneClip.top + height / 2 + 4, cardClip.top - 14)
  const slot = ribbonSpace(paneClip, frame.masks?.(), anchorX, desiredY, width, height, reach)
  if (!slot) return
  draw.ribbon(slot.x, slot.y, label, color, p, width * slot.scale)
}

/**
 * Adapt approved Impact scene indices (0–8) onto any supported destination.
 * Never fabricates departure paths, counts, progress spans, fixes or release buttons.
 */
export function localImpact(detail: MomentDetail, target: Destination): ImpactScene | null {
  if (!target?.pane || !target.card || !target.endpoint) return null
  const index = localSceneIndex(detail, target.surface)
  if (index === null) return null

  const label = factualLabel(detail)
  const span = index === 0 || index === 6 ? validProgressSpan(detail) : null
  const savedTranslates = new Map<HTMLElement, string>()
  let cleaned = false

  const rememberTranslate = (el: HTMLElement) => {
    if (!savedTranslates.has(el)) savedTranslates.set(el, el.style.translate)
  }

  const kickSafe = (draw: ReturnType<typeof fx>, el: HTMLElement, p: number, px: number, axis: "x" | "y" = "y") => {
    if (!el.isConnected || (target.surface === "board" && el === target.card)) return
    rememberTranslate(el)
    draw.kick(el, p, px, axis)
  }

  const restoreTranslates = () => {
    for (const [el, prev] of savedTranslates) {
      el.style.translate = prev
    }
    savedTranslates.clear()
  }

  return {
    index,
    draw(frame: ImpactFrame) {
      if (cleaned) return
      const paneBox = box(target.pane)
      const cardBox = box(target.card)
      const endpointBox = box(target.endpoint)
      if (!paneBox || !cardBox || !endpointBox) return

      const paneClip = intersectRects(paneBox, frame.clip)
      if (!paneClip) return
      const cardClip = intersectRects(cardBox, paneClip)
      const endClip = intersectRects(endpointBox, paneClip)
      if (!cardClip || !endClip) return

      const t = frame.t
      const draw = fx(frame)
      // On a dense board the only free area may be the quest title. Keep the
      // ribbon outside the card, using the separate caption when it cannot fit.
      const ribbonFrame = target.surface === "board" && frame.masks
        ? { ...frame, masks: () => [...frame.masks!(), toDomRect(cardClip)] }
        : frame
      const [ex, ey] = rectCenter(endClip)
      const [cx, cy] = rectCenter(cardClip)
      const wingsWidth = min(max(36, cardClip.width * 0.24), frame.big ? 86 : 64)

      if (index === 0 || index === 6) {
        const color = IMPACT_COLORS.rose
        draw.edge(toDomRect(cardClip), phase(t, 0, 0.85), color)
        draw.charge(ex, ey, phase(t, 0, 0.42), color, min(32, max(16, endClip.height)))
        if (span) {
          const sx = endClip.left + (endClip.width * span.from) / 100
          const sw = max(6, (endClip.width * (span.to - span.from)) / 100)
          draw.streak(sx, ey, phase(t, 0.16, 0.56), color, sw)
          const hx = min(endClip.right, sx + sw)
          draw.hit(hx, ey, phase(t, 0.48, 0.92), color, frame.big ? 42 : 30)
        } else {
          draw.hit(ex, ey, phase(t, 0.34, 0.86), color, frame.big ? 38 : 28)
        }
        kickSafe(draw, target.card, phase(t, 0.42, 0.72), 2, "y")
        drawRibbon(draw, ribbonFrame, paneClip, cardClip, cx, cy, label, color, phase(t, 0.2, 0.95))
        return
      }

      if (index === 3) {
        const color = IMPACT_COLORS.silver
        draw.edge(toDomRect(cardClip), phase(t, 0, 0.88), color)
        draw.charge(ex, ey, phase(t, 0, 0.36), color, min(34, max(18, cardClip.height * 0.35)))
        drawScan(frame.ctx, cardClip, phase(t, 0.14, 0.68), color)
        draw.hit(ex, ey, phase(t, 0.32, 0.78), color, frame.big ? 44 : 32)
        draw.feathers(ex, ey, phase(t, 0.46, 0.96), color, wingsWidth)
        kickSafe(draw, target.card, phase(t, 0.32, 0.64), 2, "y")
        drawRibbon(draw, ribbonFrame, paneClip, cardClip, ex, ey, label, color, phase(t, 0.22, 0.96))
        return
      }

      if (index === 4) {
        const color = IMPACT_COLORS.crimson
        draw.edge(toDomRect(cardClip), phase(t, 0, 0.86), color)
        drawSlash(frame.ctx, cardClip, phase(t, 0.08, 0.56), color)
        draw.charge(ex, ey, phase(t, 0.06, 0.36), color, 24)
        draw.hit(ex, ey, phase(t, 0.14, 0.72), color, frame.big ? 46 : 34)
        kickSafe(draw, target.card, phase(t, 0.12, 0.48), 3, "x")
        drawRibbon(draw, ribbonFrame, paneClip, cardClip, cx, cy, label, color, phase(t, 0.2, 0.96))
        return
      }

      if (index === 1 || index === 7) {
        const color = IMPACT_COLORS.gold
        draw.edge(toDomRect(cardClip), phase(t, 0, 0.9), color)
        draw.charge(ex, ey, phase(t, 0.04, 0.42), color, min(30, max(16, endClip.height)))
        draw.ping(ex, ey, phase(t, 0.2, 0.86), color)
        draw.hit(ex, ey, phase(t, 0.42, 0.9), color, frame.big ? 42 : 30)
        const endpointEl = target.endpoint as Partial<HTMLElement>
        if (endpointEl.style && endpointEl.isConnected) {
          kickSafe(draw, target.endpoint as HTMLElement, phase(t, 0.38, 0.7), 2, "y")
        }
        drawRibbon(draw, ribbonFrame, paneClip, cardClip, ex, ey, label, color, phase(t, 0.22, 0.95))
        return
      }

      // Confirmed landing without departure (2 board, 5 quest, 8 chat).
      const color = IMPACT_COLORS.mint
      draw.edge(toDomRect(cardClip), phase(t, 0, 0.92), color)
      draw.charge(ex, ey, phase(t, 0.06, 0.4), color, min(36, max(18, cardClip.height * 0.35)))
      draw.hit(ex, ey, phase(t, 0.3, 0.82), color, frame.big ? 48 : 34)
      draw.feathers(ex, ey, phase(t, 0.34, 0.96), color, wingsWidth)
      kickSafe(draw, target.card, phase(t, 0.34, 0.68), 2, "y")
      drawRibbon(draw, ribbonFrame, paneClip, cardClip, ex, ey, label, color, phase(t, 0.26, 0.96))
    },
    cleanup() {
      cleaned = true
      restoreTranslates()
    },
  }
}
