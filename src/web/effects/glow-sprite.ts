const MAX_GLOW_SPRITES = 24
const sprites = new Map<string, HTMLCanvasElement>()

function spriteFor(color: string): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null
  const hit = sprites.get(color)
  if (hit) return hit
  const c = document.createElement("canvas")
  c.width = c.height = 64
  const gctx = c.getContext("2d")
  if (!gctx || typeof gctx.createRadialGradient !== "function") return null
  const g = gctx.createRadialGradient(32, 32, 0, 32, 32, 32)
  g.addColorStop(0, color)
  g.addColorStop(0.35, color.length === 7 ? `${color}85` : color)
  g.addColorStop(1, color.length === 7 ? `${color}00` : "rgba(0,0,0,0)")
  gctx.fillStyle = g
  gctx.fillRect(0, 0, 64, 64)
  if (sprites.size >= MAX_GLOW_SPRITES) {
    const oldest = sprites.keys().next().value
    if (oldest !== undefined) sprites.delete(oldest)
  }
  sprites.set(color, c)
  return c
}

export function drawGlowSprite(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  alpha: number,
  additive = true,
): void {
  if (alpha <= 0 || r <= 0) return
  const clamped = alpha > 1 ? 1 : alpha
  const prevComp = ctx.globalCompositeOperation
  const prevAlpha = ctx.globalAlpha
  if (additive) ctx.globalCompositeOperation = "lighter"
  ctx.globalAlpha = clamped
  const sprite = spriteFor(color)
  if (sprite && typeof ctx.drawImage === "function") {
    ctx.drawImage(sprite, Math.round(x - r), Math.round(y - r), Math.round(r * 2), Math.round(r * 2))
  } else if (typeof ctx.createRadialGradient === "function") {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, color)
    g.addColorStop(0.35, color.length === 7 ? `${color}85` : color)
    g.addColorStop(1, color.length === 7 ? `${color}00` : "transparent")
    ctx.fillStyle = g
    ctx.fillRect(Math.round(x - r), Math.round(y - r), Math.round(r * 2), Math.round(r * 2))
  }
  ctx.globalAlpha = prevAlpha
  if (additive) ctx.globalCompositeOperation = prevComp
}
