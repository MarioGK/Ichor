/**
 * Focused tests for board impact scenes (src/web/effects/impact-board.ts)
 * and pane/quest-scoped glide capture (src/web/game/glide.ts):
 * - Scene timing matches the approved Ichor-Impact reference
 * - Scene 0: real completed segment identity, real counts, count-up & cleanup
 * - Scene 1: strict release gating, real release control targeting, non-mutating
 * - Scene 2: confirmed-live vs report gating, pane/quest-scoped capture, bounded expiry,
 *   same-quest destination check, measured sibling gap close & cleanup
 */
import assert from "node:assert/strict"
import { questMoments } from "../../src/web/effects/happened.ts"
import type { Quest } from "../../src/types.ts"
import { quest } from "../fake-live.ts"
import type { MomentDetail } from "../../src/web/effects/types.ts"

// Exercise the existing event API before loading the new painters on an old checkout.
const going = quest(42, "Lantern", "going") as unknown as Quest
const delivered = { ...going, state: "delivered", ended: Date.now() } as Quest
const delivery = questMoments(going, delivered, [], undefined, [], "https://example.invalid/live")
assert.equal(delivery.find(m => m.name === "delivered")?.impact?.confirmedLive, true,
  "A confirmed delivery must carry the Live signal for the board flight")

const { BOARD_IMPACT_TIMING, boardImpact, isBoxVisible, selectBoardScene } = await import("../../src/web/effects/impact-board.ts")
const { captureGlide, clearGlide, consumeGlide, GLIDE_EXPIRY_MS, paneKeyFor, readGlide } = await import("../../src/web/game/glide.ts")

type RectInit = { left: number; top: number; width: number; height: number }

class FakeEl {
  tagName: string
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  textContent = ""
  isConnected = true
  outerHTML = ""
  private attrs = new Map<string, string>()
  private classes = new Set<string>()
  private rect: DOMRect
  children: FakeEl[] = []
  parent: FakeEl | null = null
  clicked = 0

  constructor(
    tagName: string,
    opts: {
      id?: string
      classes?: string[]
      attrs?: Record<string, string>
      dataset?: Record<string, string>
      rect?: RectInit
      text?: string
      outerHTML?: string
    } = {},
  ) {
    this.tagName = tagName.toUpperCase()
    if (opts.id) this.attrs.set("id", opts.id)
    for (const c of opts.classes ?? []) this.classes.add(c)
    for (const [k, v] of Object.entries(opts.attrs ?? {})) this.attrs.set(k, v)
    for (const [k, v] of Object.entries(opts.dataset ?? {})) {
      this.dataset[k] = v
      this.attrs.set(`data-${k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`, v)
    }
    const r = opts.rect ?? { left: 0, top: 0, width: 0, height: 0 }
    this.rect = makeRect(r.left, r.top, r.width, r.height)
    this.textContent = opts.text ?? ""
    this.outerHTML = opts.outerHTML ?? ""
  }

  get id(): string {
    return this.attrs.get("id") ?? ""
  }

  append(...kids: FakeEl[]): this {
    for (const k of kids) {
      k.parent = this
      this.children.push(k)
    }
    return this
  }

  setRect(r: RectInit): void {
    this.rect = makeRect(r.left, r.top, r.width, r.height)
  }

  getBoundingClientRect(): DOMRect {
    return this.rect
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val)
  }

  click(): void {
    this.clicked++
  }

  matchesSingle(part: string): boolean {
    let rest = part.trim()
    if (!rest) return false
    const notMatches: string[] = []
    rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner: string) => {
      notMatches.push(inner)
      return ""
    })
    for (const nm of notMatches) {
      if (this.matchesSingle(nm)) return false
    }
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g
    let m: RegExpExecArray | null
    while ((m = attrRe.exec(rest))) {
      const name = m[1]!
      const expected = m[2]
      const actual = this.attrs.get(name)
      if (actual === undefined) return false
      if (expected !== undefined && actual !== expected) return false
    }
    rest = rest.replace(attrRe, "")
    const classRe = /\.([a-zA-Z0-9_-]+)/g
    while ((m = classRe.exec(rest))) {
      if (!this.classes.has(m[1]!)) return false
    }
    rest = rest.replace(classRe, "")
    if (rest && rest !== "*" && rest.toUpperCase() !== this.tagName) return false
    return true
  }

  private descendants(): FakeEl[] {
    const out: FakeEl[] = []
    const walk = (node: FakeEl) => {
      for (const ch of node.children) {
        out.push(ch)
        walk(ch)
      }
    }
    walk(this)
    return out
  }

  querySelectorAll(selector: string): FakeEl[] {
    const groups = selector.split(",").map(s => s.trim()).filter(Boolean)
    const all = this.descendants()
    const seen = new Set<FakeEl>()
    const result: FakeEl[] = []
    for (const g of groups) {
      const parts = g.split(/\s+/).filter(Boolean)
      for (const el of all) {
        if (seen.has(el)) continue
        if (!el.matchesSingle(parts[parts.length - 1]!)) continue
        let ok = true
        let cursor: FakeEl | null = el.parent
        for (let i = parts.length - 2; i >= 0; i--) {
          let found = false
          while (cursor && cursor !== this.parent) {
            if (cursor.matchesSingle(parts[i]!)) {
              found = true
              cursor = cursor.parent
              break
            }
            cursor = cursor.parent
          }
          if (!found) {
            ok = false
            break
          }
        }
        if (ok) {
          seen.add(el)
          result.push(el)
        }
      }
    }
    return result
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {
      return this
    },
  } as DOMRect
}

function makeMockCtx() {
  const texts: string[] = []
  let fillRects = 0
  let clearRects = 0
  const ctx = {
    fillStyle: "" as string | CanvasGradient,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    rect() {},
    clip() {},
    lineTo() {},
    fill() {},
    translate() {},
    scale() {},
    clearRect() {
      clearRects++
    },
    fillRect() {
      fillRects++
    },
    fillText(text: string) {
      texts.push(text)
    },
    drawImage() {},
    createRadialGradient() {
      return { addColorStop() {} }
    },
  }
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    texts,
    stats: () => ({ fillRects, clearRects }),
  }
}

const asEl = (el: FakeEl) => el as unknown as HTMLElement
const clip = makeRect(0, 0, 390, 760)

// 1. Timing contract matches the approved Ichor-Impact reference.
assert.equal(BOARD_IMPACT_TIMING[0].duration, 1750)
assert.deepEqual(BOARD_IMPACT_TIMING[0].sounds, [0.17, 0.52, 0.7])
assert.equal(BOARD_IMPACT_TIMING[0].contact, 0.54)

assert.equal(BOARD_IMPACT_TIMING[1].duration, 2050)
assert.deepEqual(BOARD_IMPACT_TIMING[1].sounds, [0.21, 0.64])
assert.equal(BOARD_IMPACT_TIMING[1].contact, 0.65)

assert.equal(BOARD_IMPACT_TIMING[2].duration, 2400)
assert.deepEqual(BOARD_IMPACT_TIMING[2].sounds, [0.32, 0.71])
assert.equal(BOARD_IMPACT_TIMING[2].contact, 0.74)

// 2. Visibility helper checks intersection cleanly.
assert.equal(isBoxVisible({ x: 10, y: 10, w: 50, h: 20, r: 60, b: 30, cx: 35, cy: 20 }, { x: 0, y: 0, w: 390, h: 760, r: 390, b: 760, cx: 195, cy: 380 }), true)
assert.equal(isBoxVisible({ x: 500, y: 10, w: 50, h: 20, r: 550, b: 30, cx: 525, cy: 20 }, { x: 0, y: 0, w: 390, h: 760, r: 390, b: 760, cx: 195, cy: 380 }), false)

// 3. Scene 0: real completed segment, real counts, count-up & cleanup.
{
  const badDetail = { name: "vein", questId: "q42" } as MomentDetail
  assert.equal(selectBoardScene(badDetail), null, "missing counts must not trigger Scene 0")

  const goodDetail = {
    name: "vein",
    questId: "q42",
    taskN: 3,
    impact: { done: 3, total: 5, fromPct: 40, toPct: 60 },
  } as MomentDetail
  assert.equal(selectBoardScene(goodDetail), 0)

  const root = new FakeEl("div", { attrs: { "data-pane": "board-s0" }, rect: { left: 0, top: 0, width: 390, height: 760 } })
  const row = new FakeEl("article", { classes: ["gb-row"], dataset: { quest: "q42" }, rect: { left: 12, top: 200, width: 366, height: 72 } })
  const badge = new FakeEl("span", { classes: ["gb-being-badge"], rect: { left: 20, top: 210, width: 22, height: 22 } })
  const pct = new FakeEl("span", { classes: ["gb-row-percent"], text: "60%", rect: { left: 320, top: 214, width: 42, height: 18 } })
  const bar = new FakeEl("div", { classes: ["gb-row-bar"], rect: { left: 20, top: 256, width: 340, height: 6 } })
  const seg1 = new FakeEl("span", { classes: ["gk-meter-seg"], attrs: { "data-s": "done" }, rect: { left: 20, top: 256, width: 64, height: 6 } })
  const seg2 = new FakeEl("span", { classes: ["gk-meter-seg"], attrs: { "data-s": "done" }, rect: { left: 88, top: 256, width: 64, height: 6 } })
  const seg3 = new FakeEl("span", { classes: ["gk-meter-seg"], attrs: { "data-s": "done" }, rect: { left: 156, top: 256, width: 64, height: 6 } })
  const seg4 = new FakeEl("span", { classes: ["gk-meter-seg"], attrs: { "data-s": "next" }, rect: { left: 224, top: 256, width: 64, height: 6 } })
  bar.append(seg1, seg2, seg3, seg4)
  row.append(badge, pct, bar)
  root.append(row)

  // Reject mismatched segment state (done=4 points at data-s="next")
  const mismatch = {
    name: "vein",
    questId: "q42",
    impact: { done: 4, total: 5, fromPct: 60, toPct: 80 },
  } as MomentDetail
  assert.equal(boardImpact(mismatch, asEl(root)), null, "mismatched segment state must return null")

  const scene = boardImpact(goodDetail, asEl(root))
  assert.ok(scene, "valid Scene 0 should be built")
  assert.equal(scene.index, 0)

  const { ctx, texts } = makeMockCtx()
  scene.draw({ ctx, t: 0.435, big: true, wild: true, clip })
  assert.equal(pct.textContent, "50%", "percentage counts up from real old to new value")
  scene.draw({ ctx, t: 0.56, big: true, wild: true, clip })
  assert.ok(texts.includes("3/5 tasks done"), "ribbon shows real done/total tally")
  scene.cleanup()
  assert.equal(pct.textContent, "60%", "cleanup restores original percentage text")
  assert.equal(row.style.translate ?? "", "", "cleanup restores inline translate")
}

// 4. Scene 1: strict release gating and non-mutating control targeting.
{
  const planAsk: MomentDetail = { name: "asks", questId: "q42", decision: "plan" }
  const plainAsk: MomentDetail = { name: "asks", questId: "q42" }
  const releaseAsk: MomentDetail = { name: "asks", questId: "q42", decision: "release" }
  assert.equal(selectBoardScene(planAsk), null, "plan decision must not trigger Scene 1")
  assert.equal(selectBoardScene(plainAsk), null, "missing decision must not trigger Scene 1")
  assert.equal(selectBoardScene(releaseAsk), 1)

  const root = new FakeEl("div", { attrs: { "data-pane": "board-s1" }, rect: { left: 0, top: 0, width: 390, height: 760 } })
  const ftab = new FakeEl("button", { classes: ["gb-ftab"], attrs: { "data-group": "you" }, rect: { left: 60, top: 80, width: 90, height: 34 } })
  const ftabN = new FakeEl("span", { classes: ["gb-ftab-n"], text: "1", rect: { left: 122, top: 86, width: 18, height: 20 } })
  ftab.append(ftabN)
  const row = new FakeEl("article", { classes: ["gb-row"], dataset: { quest: "q42" }, rect: { left: 12, top: 200, width: 366, height: 72 } })
  const btn = new FakeEl("button", { attrs: { "data-main-button": "" }, text: "Go live", rect: { left: 280, top: 214, width: 88, height: 40 } })
  row.append(btn)
  root.append(ftab, row)

  const scene = boardImpact(releaseAsk, asEl(root))
  assert.ok(scene)
  assert.equal(scene.index, 1)

  const { ctx, texts } = makeMockCtx()
  scene.draw({ ctx, t: 0.66, big: true, wild: true, clip })
  assert.ok(texts.includes("Release decision"), "big Scene 1 renders Release decision ribbon")
  assert.equal(btn.clicked, 0, "Scene 1 must never click the release button")
  scene.cleanup()
  assert.equal(row.style.translate ?? "", "")

  // Offscreen release button rejects Scene 1
  btn.setRect({ left: 280, top: 920, width: 88, height: 40 })
  assert.equal(boardImpact(releaseAsk, asEl(root)), null, "offscreen release control must fall back to null")
}

// 5. Scene 2: confirmed live gating, pane/quest scoping, expiry, and measured sibling gap close.
{
  const reportDetail = { name: "delivered", questId: "q42", report: true, impact: { confirmedLive: true } } as MomentDetail
  const unconfirmed = { name: "live", questId: "q42", impact: { confirmedLive: false } } as MomentDetail
  const confirmed = { name: "live", questId: "q42", impact: { confirmedLive: true } } as MomentDetail
  assert.equal(selectBoardScene(reportDetail), null, "reports must never trigger Scene 2")
  assert.equal(selectBoardScene(unconfirmed), null, "unconfirmed live must never trigger Scene 2")
  assert.equal(selectBoardScene(confirmed), 2)

  const paneA = new FakeEl("div", { attrs: { "data-pane": "pane-a" }, rect: { left: 0, top: 0, width: 390, height: 760 } })
  const paneB = new FakeEl("div", { attrs: { "data-pane": "pane-b" }, rect: { left: 400, top: 0, width: 390, height: 760 } })
  assert.notEqual(paneKeyFor(asEl(paneA)), paneKeyFor(asEl(paneB)))

  const oldRow = new FakeEl("article", { classes: ["gb-row"], dataset: { quest: "q42", row: "run" }, rect: { left: 12, top: 200, width: 366, height: 72 } })
  const oldSigil = new FakeEl("div", {
    classes: ["gb-art-svg"],
    rect: { left: 20, top: 210, width: 36, height: 36 },
  })
  const svg = new FakeEl("svg", { outerHTML: '<svg viewBox="0 0 24 24"><rect width="24" height="24"/></svg>', rect: { left: 20, top: 210, width: 36, height: 36 } })
  oldSigil.append(svg)
  oldRow.append(oldSigil)
  const sibBefore = new FakeEl("article", { classes: ["gb-row"], dataset: { quest: "q41" }, rect: { left: 12, top: 280, width: 366, height: 72 } })
  paneA.append(oldRow, sibBefore)

  const t0 = Date.now()
  const snap = captureGlide(asEl(paneA), "q42", "run", "done", t0)
  assert.ok(snap)
  assert.equal(snap.questId, "q42")
  assert.equal(snap.paneKey, "pane-a")
  assert.ok(snap.sigilSrc?.startsWith("data:image/svg+xml"), "captures real SVG sigil markup")
  assert.equal(snap.siblings.length, 1)
  assert.equal(snap.siblings[0]!.questId, "q41")

  // Cross-pane and cross-quest reads return null
  assert.equal(readGlide(asEl(paneB), "q42", t0 + 100), null, "pane B must not see pane A capture")
  assert.equal(readGlide(asEl(paneA), "q99", t0 + 100), null, "wrong quest must not see q42 capture")
  assert.equal(readGlide(asEl(paneA), "q42", t0 + GLIDE_EXPIRY_MS + 1), null, "expired capture must be rejected")

  // Re-capture fresh for Scene 2 destination test
  clearGlide(asEl(paneA))
  captureGlide(asEl(paneA), "q42", "run", "done", Date.now())

  const afterPane = new FakeEl("div", { attrs: { "data-pane": "pane-a" }, rect: { left: 0, top: 0, width: 390, height: 760 } })
  const sibAfter = new FakeEl("article", { classes: ["gb-row"], dataset: { quest: "q41" }, rect: { left: 12, top: 200, width: 366, height: 72 } })
  const wrongTile = new FakeEl("a", { classes: ["gb-win-item"], dataset: { quest: "q38" }, rect: { left: 196, top: 620, width: 180, height: 58 } })
  afterPane.append(sibAfter, wrongTile)

  // Missing same-quest destination rejects Scene 2 without disrupting sibling
  assert.equal(boardImpact(confirmed, asEl(afterPane)), null, "unrelated Live today tile must be rejected")

  // Add the real same-quest destination tile
  const realTile = new FakeEl("a", { classes: ["gb-win-item"], dataset: { quest: "q42" }, rect: { left: 12, top: 620, width: 180, height: 58 } })
  const face = new FakeEl("span", { classes: ["face"], rect: { left: 20, top: 632, width: 26, height: 26 } })
  realTile.append(face)
  afterPane.append(realTile)

  const scene2 = boardImpact(confirmed, asEl(afterPane))
  assert.ok(scene2, "valid Scene 2 with same-quest tile and capture should be built")
  assert.equal(scene2.index, 2)

  const { ctx, texts } = makeMockCtx()
  scene2.draw({ ctx, t: 0.45, big: true, wild: true, clip })
  assert.ok(sibAfter.style.translate?.includes("px"), "sibling translates to close measured 80px gap")
  scene2.draw({ ctx, t: 0.78, big: true, wild: true, clip })
  assert.ok(texts.includes("LIVE"), "big Scene 2 draws winged LIVE ribbon")
  scene2.cleanup()
  assert.equal(sibAfter.style.translate ?? "", "", "cleanup restores sibling translate")

  // Consume removes entry cleanly
  assert.ok(consumeGlide(asEl(afterPane), "q42"))
  assert.equal(readGlide(asEl(afterPane), "q42"), null)
}

console.log("impact-board tests passed")
