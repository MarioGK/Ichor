/**
 * Focused tests for local contextual Impact scenes (src/web/effects/impact-local.ts):
 * - Scene index mapping across supported event/surface pairings and rejected cases
 * - Factual ribbon labels without invented counts, fixes, progress spans or buttons
 * - Absent/disconnected/clipped geometry and dynamic remeasurement
 * - Shared Impact clock integration (duration, monotonic progress, cues)
 * - Cleanup restores every temporary inline translate style and is idempotent
 */
import assert from "node:assert/strict"
import { createImpactClock, IMPACT_CUES } from "../../src/web/effects/impact.ts"
import { localImpact } from "../../src/web/effects/impact-local.ts"
import type { Destination } from "../../src/web/effects/impact-route.ts"
import type { MomentDetail } from "../../src/web/effects/types.ts"

type RectInit = { left: number; top: number; width: number; height: number }

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON() {
      return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top }
    },
  } as DOMRect
}

if (typeof globalThis.DOMRect === "undefined") {
  ;(globalThis as unknown as { DOMRect: unknown }).DOMRect = class PolyfillDOMRect {
    left: number
    top: number
    right: number
    bottom: number
    width: number
    height: number
    x: number
    y: number
    constructor(x = 0, y = 0, w = 0, h = 0) {
      this.x = x
      this.y = y
      this.left = x
      this.top = y
      this.width = w
      this.height = h
      this.right = x + w
      this.bottom = y + h
    }
    toJSON() {
      return { left: this.left, top: this.top, right: this.right, bottom: this.bottom, width: this.width, height: this.height, x: this.x, y: this.y }
    }
  }
}

class FakeEl {
  isConnected = true
  style: { translate: string } = { translate: "" }
  private rect: DOMRect
  constructor(r: RectInit, initialTranslate = "") {
    this.rect = makeRect(r.left, r.top, r.width, r.height)
    this.style.translate = initialTranslate
  }
  setRect(r: RectInit) {
    this.rect = makeRect(r.left, r.top, r.width, r.height)
  }
  getBoundingClientRect(): DOMRect {
    return this.rect
  }
}

function makeTarget(
  surface: Destination["surface"],
  opts: {
    pane?: RectInit
    card?: RectInit
    endpoint?: RectInit
    cardTranslate?: string
    endpointTranslate?: string
  } = {},
): { target: Destination; pane: FakeEl; card: FakeEl; endpoint: FakeEl } {
  const pane = new FakeEl(opts.pane ?? { left: 0, top: 0, width: 390, height: 800 })
  const card = new FakeEl(opts.card ?? { left: 16, top: 180, width: 358, height: 120 }, opts.cardTranslate ?? "")
  const endpoint = new FakeEl(opts.endpoint ?? { left: 28, top: 240, width: 220, height: 28 }, opts.endpointTranslate ?? "")
  const target: Destination = {
    surface,
    root: pane as unknown as HTMLElement,
    pane: pane as unknown as HTMLElement,
    card: card as unknown as HTMLElement,
    endpoint: endpoint as unknown as Element,
  }
  return { target, pane, card, endpoint }
}

function makeCtx() {
  const texts: Array<{ text: string; x: number; y: number }> = []
  let fillRects = 0
  let fills = 0
  const ctx = {
    fillStyle: "" as string | CanvasGradient,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    fillRect() {
      fillRects++
    },
    beginPath() {},
    lineTo() {},
    closePath() {},
    fill() {
      fills++
    },
    save() {},
    restore() {},
    translate() {},
    scale() {},
    fillText(text: string, x: number, y: number) {
      texts.push({ text, x, y })
    },
    createRadialGradient() {
      return { addColorStop() {} }
    },
  }
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    texts,
    get drawCount() {
      return fillRects + fills
    },
    reset() {
      texts.length = 0
      fillRects = 0
      fills = 0
    },
  }
}

// 1. Scene index mapping across surfaces.
{
  const cases: Array<[MomentDetail, Destination["surface"], number]> = [
    [{ name: "task", questId: "q1" }, "quest", 0],
    [{ name: "task", questId: "q1" }, "board", 0],
    [{ name: "task", questId: "q1" }, "chat", 6],
    [{ name: "vein", questId: "q1" }, "quest", 0],
    [{ name: "vein", questId: "q1" }, "chat", 6],
    [{ name: "judge", questId: "q1" }, "board", 3],
    [{ name: "judge", questId: "q1" }, "quest", 3],
    [{ name: "judge", questId: "q1" }, "chat", 3],
    [{ name: "back", questId: "q1" }, "chat", 4],
    [{ name: "back", questId: "q1" }, "board", 4],
    [{ name: "back", questId: "q1" }, "quest", 4],
    [{ name: "asks", questId: "q1", decision: "release" }, "board", 1],
    [{ name: "asks", questId: "q1", decision: "release" }, "quest", 1],
    [{ name: "asks", questId: "q1", decision: "release" }, "chat", 7],
    [{ name: "asks", questId: "q1", decision: "plan" }, "board", 1],
    [{ name: "asks", questId: "q1", decision: "plan" }, "chat", 7],
    [{ name: "delivered", questId: "q1", impact: { confirmedLive: true } }, "board", 2],
    [{ name: "delivered", questId: "q1", impact: { confirmedLive: true } }, "quest", 5],
    [{ name: "delivered", questId: "q1", impact: { confirmedLive: true } }, "chat", 8],
    [{ name: "live", questId: "q1", impact: { confirmedLive: true } }, "board", 2],
    [{ name: "live", questId: "q1", impact: { confirmedLive: true } }, "quest", 5],
    [{ name: "live", questId: "q1", impact: { confirmedLive: true } }, "chat", 8],
    [{ name: "passed", questId: "q1" }, "board", 3],
    [{ name: "stuck", questId: "q1" }, "board", 4],
    [{ name: "wound", questId: "q1" }, "chat", 4],
    [{ name: "posted", questId: "q1" }, "board", 0],
    [{ name: "taken", questId: "q1" }, "chat", 6],
    [{ name: "healed", questId: "q1" }, "quest", 0],
  ]

  for (const [detail, surface, expected] of cases) {
    const { target } = makeTarget(surface)
    const scene = localImpact(detail, target)
    assert.ok(scene, `expected scene for ${detail.name} on ${surface}`)
    assert.equal(scene.index, expected, `${detail.name} on ${surface} should map to index ${expected}`)
    scene.cleanup()
  }
}

// 2. Rejected cases return null (missing questId, unconfirmed delivery, report delivery, unsupported moments, missing target).
{
  const { target } = makeTarget("board")
  assert.equal(localImpact({ name: "task" }, target), null, "missing questId")
  assert.equal(localImpact({ name: "delivered", questId: "q1" }, target), null, "unconfirmed delivered")
  assert.equal(localImpact({ name: "delivered", questId: "q1", impact: { confirmedLive: false } }, target), null, "confirmedLive false")
  assert.equal(localImpact({ name: "live", questId: "q1", report: true, impact: { confirmedLive: true } }, target), null, "report delivery excluded")
  assert.equal(localImpact({ name: "level", questId: "q1" }, target), null, "level excluded")
  assert.equal(localImpact({ name: "streak", questId: "q1" }, target), null, "streak excluded")
  assert.equal(localImpact({ name: "task", questId: "q1" }, { ...target, endpoint: null as unknown as Element }), null, "missing endpoint")
  assert.equal(localImpact({ name: "task", questId: "q1" }, { ...target, card: null as unknown as HTMLElement }), null, "missing card")
  assert.equal(localImpact({ name: "task", questId: "q1" }, { ...target, pane: null as unknown as HTMLElement }), null, "missing pane")
}

// 3. Factual ribbon labels without invented values.
{
  const checkLabel = (detail: MomentDetail, surface: Destination["surface"], expected: string) => {
    const { target } = makeTarget(surface)
    const scene = localImpact(detail, target)
    assert.ok(scene, `expected scene for label check ${expected}`)
    const rec = makeCtx()
    scene.draw({ ctx: rec.ctx, t: 0.55, big: true, wild: false, clip: makeRect(0, 0, 390, 800) })
    assert.ok(
      rec.texts.some(entry => entry.text === expected),
      `expected ribbon "${expected}", got ${JSON.stringify(rec.texts.map(x => x.text))}`,
    )
    scene.cleanup()
  }

  checkLabel({ name: "task", questId: "q1", impact: { done: 2, total: 5 } }, "quest", "2/5")
  checkLabel({ name: "vein", questId: "q1", taskN: 3 }, "quest", "Part 3")
  checkLabel({ name: "task", questId: "q1" }, "quest", "Done")
  checkLabel({ name: "back", questId: "q1", repairCount: 1 }, "chat", "1 fix needed")
  checkLabel({ name: "back", questId: "q1", repairCount: 3 }, "chat", "3 fixes needed")
  checkLabel({ name: "back", questId: "q1" }, "chat", "Sent back")
  checkLabel({ name: "back", questId: "q1", repairCount: 0 }, "chat", "Sent back")
  checkLabel({ name: "back", questId: "q1", repairCount: 1.5 }, "chat", "Sent back")
  checkLabel({ name: "judge", questId: "q1" }, "board", "Angel review")
  checkLabel({ name: "asks", questId: "q1", decision: "release" }, "board", "Release approval requested")
  checkLabel({ name: "asks", questId: "q1", decision: "plan" }, "board", "Plan approval requested")
  checkLabel({ name: "delivered", questId: "q1", impact: { confirmedLive: true } }, "board", "LIVE")
  checkLabel({ name: "live", questId: "q1", impact: { confirmedLive: true } }, "chat", "LIVE")
}

// 4. Absent, disconnected, zero-size or out-of-pane geometry draws nothing; dynamic remeasurement works.
{
  const { target, pane, card, endpoint } = makeTarget("board")
  const scene = localImpact({ name: "judge", questId: "q1" }, target)!
  const rec = makeCtx()
  const clip = makeRect(0, 0, 390, 800)

  endpoint.isConnected = false
  scene.draw({ ctx: rec.ctx, t: 0.5, big: true, wild: false, clip })
  assert.equal(rec.drawCount, 0, "disconnected endpoint draws nothing")
  endpoint.isConnected = true

  card.setRect({ left: 16, top: 180, width: 0, height: 120 })
  scene.draw({ ctx: rec.ctx, t: 0.5, big: true, wild: false, clip })
  assert.equal(rec.drawCount, 0, "zero-width card draws nothing")

  card.setRect({ left: 16, top: 900, width: 358, height: 120 })
  endpoint.setRect({ left: 28, top: 940, width: 220, height: 28 })
  scene.draw({ ctx: rec.ctx, t: 0.5, big: true, wild: false, clip })
  assert.equal(rec.drawCount, 0, "off-pane card draws nothing")

  // Move back into view: remeasurement must pick up the new rect.
  pane.setRect({ left: 0, top: 0, width: 390, height: 800 })
  card.setRect({ left: 16, top: 200, width: 358, height: 120 })
  endpoint.setRect({ left: 28, top: 240, width: 220, height: 28 })
  scene.draw({ ctx: rec.ctx, t: 0.5, big: true, wild: false, clip })
  assert.ok(rec.drawCount > 0, "visible remeasured card draws")
  scene.cleanup()
}

// 5. Protected masks block ribbon overlap.
{
  const { target } = makeTarget("quest", {
    pane: { left: 0, top: 0, width: 360, height: 140 },
    card: { left: 0, top: 0, width: 360, height: 140 },
    endpoint: { left: 40, top: 60, width: 200, height: 24 },
  })
  const scene = localImpact({ name: "task", questId: "q1", impact: { done: 1, total: 3 } }, target)!
  const rec = makeCtx()
  scene.draw({
    ctx: rec.ctx,
    t: 0.55,
    big: false,
    wild: false,
    clip: makeRect(0, 0, 360, 140),
    masks: () => [makeRect(0, 0, 360, 140)],
  })
  assert.equal(rec.texts.length, 0, "fully masked pane skips ribbon instead of covering protected text")
  scene.cleanup()
}

// 6. Shared Impact clock integration + narrow (360) and wide (1440) draws.
{
  const samples: Array<[MomentDetail, Destination["surface"], number]> = [
    [{ name: "task", questId: "q1", impact: { fromPct: 20, toPct: 60, done: 2, total: 3 } }, "quest", 0],
    [{ name: "judge", questId: "q1" }, "board", 3],
    [{ name: "back", questId: "q1", repairCount: 2 }, "chat", 4],
    [{ name: "delivered", questId: "q1", impact: { confirmedLive: true } }, "board", 2],
    [{ name: "live", questId: "q1", impact: { confirmedLive: true } }, "quest", 5],
    [{ name: "live", questId: "q1", impact: { confirmedLive: true } }, "chat", 8],
  ]

  for (const width of [360, 1440]) {
    for (const [detail, surface, expected] of samples) {
      const { target } = makeTarget(surface, {
        pane: { left: 0, top: 0, width, height: 800 },
        card: { left: 16, top: 180, width: width - 32, height: 120 },
        endpoint: { left: 28, top: 240, width: Math.min(260, width - 80), height: 28 },
      })
      const scene = localImpact(detail, target)!
      assert.equal(scene.index, expected)
      const clock = createImpactClock(scene.index, { wild: false })
      const cues: number[] = []
      const rec = makeCtx()
      while (!clock.done) {
        const step = clock.step(50)
        cues.push(...step.cues)
        scene.draw({ ctx: rec.ctx, t: step.t, big: true, wild: false, clip: makeRect(0, 0, width, 800) })
      }
      assert.deepEqual(cues, IMPACT_CUES[scene.index]!.map((_, i) => i))
      assert.ok(rec.drawCount > 0, `expected pixels drawn at ${width}px for ${detail.name}/${surface}`)
      scene.cleanup()
    }
  }
}

// A review, return or progress effect cannot nudge another quest across a tap.
for (const name of ["judge", "back", "taken"] as const) {
  const { target, card } = makeTarget("board", { cardTranslate: "4px 0" })
  const scene = localImpact({ name, questId: "q1" }, target)!
  const rec = makeCtx()
  for (const t of [.2, .35, .47, .56, .67]) {
    scene.draw({ ctx: rec.ctx, t, big: true, wild: false, clip: makeRect(0, 0, 390, 800) })
    assert.equal(card.style.translate, "4px 0", `${name} must leave the board card in place`)
  }
  scene.cleanup()
}

// 7. Cleanup restores original inline translate styles and is idempotent.
{
  const { target, card } = makeTarget("chat", { cardTranslate: "4px 0" })
  const scene = localImpact({ name: "back", questId: "q1" }, target)!
  const rec = makeCtx()
  scene.draw({ ctx: rec.ctx, t: 0.25, big: true, wild: false, clip: makeRect(0, 0, 390, 800) })
  assert.notEqual(card.style.translate, "4px 0", "kick temporarily moves card")
  scene.cleanup()
  assert.equal(card.style.translate, "4px 0", "cleanup restores original translate")
  scene.draw({ ctx: rec.ctx, t: 0.25, big: true, wild: false, clip: makeRect(0, 0, 390, 800) })
  assert.equal(card.style.translate, "4px 0", "draw after cleanup is a no-op")
  scene.cleanup()
  assert.equal(card.style.translate, "4px 0", "repeated cleanup stays clean")
}

{
  const { target, endpoint } = makeTarget("board", { endpointTranslate: "0 2px" })
  const scene = localImpact({ name: "asks", questId: "q1", decision: "release" }, target)!
  const rec = makeCtx()
  scene.draw({ ctx: rec.ctx, t: 0.5, big: true, wild: false, clip: makeRect(0, 0, 390, 800) })
  assert.notEqual(endpoint.style.translate, "0 2px", "asks kick temporarily moves endpoint")
  scene.cleanup()
  assert.equal(endpoint.style.translate, "0 2px", "cleanup restores endpoint translate")
}

console.log("impact-local tests passed")
