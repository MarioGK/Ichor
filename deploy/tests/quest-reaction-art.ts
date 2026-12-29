/** Deterministic checks for quest-reaction classification, eligibility, counters, distinct drawing, and cleanup. */
import assert from "node:assert/strict"

type RectInit = { left: number; top: number; width: number; height: number }
type DrawOp = { x: number; y: number; w: number; h: number; color: string; alpha: number }

class FakeClassList {
  private set = new Set<string>()
  add(...names: string[]) { for (const n of names) this.set.add(n) }
  remove(...names: string[]) { for (const n of names) this.set.delete(n) }
  contains(name: string) { return this.set.has(name) }
}

class FakeStyle {
  translate = ""
  position = ""
  pointerEvents = ""
  zIndex = ""
  background = ""
  left = ""
  top = ""
  width = ""
  height = ""
}

class FakeElement {
  tagName: string
  dataset: Record<string, string | undefined> = {}
  style = new FakeStyle()
  classList = new FakeClassList()
  className = ""
  textContent = ""
  isConnected = true
  parentElement: FakeElement | null = null
  children: FakeElement[] = []
  width = 0
  height = 0
  private attrs = new Map<string, string>()
  private rect: RectInit
  private selectorMatches = new Set<string>()
  private queryMap = new Map<string, FakeElement[]>()
  private closestMap = new Map<string, FakeElement | null>()
  private visible = true
  ops: DrawOp[] = []

  constructor(tag = "div", rect: RectInit = { left: 16, top: 80, width: 320, height: 64 }) {
    this.tagName = tag.toUpperCase()
    this.rect = rect
  }

  setRect(r: RectInit) { this.rect = r }
  setVisible(v: boolean) { this.visible = v }
  addMatch(sel: string) { this.selectorMatches.add(sel) }
  setQuery(sel: string, els: FakeElement[]) { this.queryMap.set(sel, els) }
  setClosest(sel: string, el: FakeElement | null) { this.closestMap.set(sel, el) }

  getAttribute(name: string): string | null {
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      if (key in this.dataset) return this.dataset[key] ?? null
    }
    return this.attrs.get(name) ?? null
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value)
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      this.dataset[key] = value
    }
  }
  removeAttribute(name: string) {
    this.attrs.delete(name)
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      delete this.dataset[key]
    }
  }
  getBoundingClientRect() {
    const { left, top, width, height } = this.rect
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }
  }
  checkVisibility() { return this.visible }
  matches(sel: string) {
    if (this.selectorMatches.has(sel)) return true
    return sel.split(",").some(s => this.selectorMatches.has(s.trim()))
  }
  closest(sel: string): FakeElement | null {
    if (this.closestMap.has(sel)) return this.closestMap.get(sel) ?? null
    if (this.matches(sel)) return this
    return this.parentElement ? this.parentElement.closest(sel) : null
  }
  querySelector(sel: string): FakeElement | null {
    return (this.queryMap.get(sel) ?? [])[0] ?? null
  }
  querySelectorAll(sel: string): FakeElement[] {
    return this.queryMap.get(sel) ?? []
  }
  contains(other: FakeElement): boolean {
    return other === this || this.children.some(c => c.contains(other))
  }
  append(child: FakeElement) {
    child.parentElement = this
    child.isConnected = true
    this.children.push(child)
  }
  remove() {
    this.isConnected = false
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(c => c !== this)
      this.parentElement = null
    }
  }
  getContext(type: string) {
    if (type !== "2d") return null
    const ops = this.ops
    let fillStyle = "#000"
    let globalAlpha = 1
    return {
      get fillStyle() { return fillStyle },
      set fillStyle(v: string) { fillStyle = v },
      get globalAlpha() { return globalAlpha },
      set globalAlpha(v: number) { globalAlpha = v },
      fillRect(x: number, y: number, w: number, h: number) {
        ops.push({ x, y, w, h, color: fillStyle, alpha: globalAlpha })
      },
      clearRect() {},
      setTransform() {},
      save() {},
      restore() {},
      translate() {},
    }
  }
}

function makeRecordingCtx() {
  const ops: DrawOp[] = []
  let fillStyle = "#000"
  let globalAlpha = 1
  const ctx = {
    get fillStyle() { return fillStyle },
    set fillStyle(v: string) { fillStyle = v },
    get globalAlpha() { return globalAlpha },
    set globalAlpha(v: number) { globalAlpha = v },
    fillRect(x: number, y: number, w: number, h: number) {
      ops.push({ x, y, w, h, color: fillStyle, alpha: globalAlpha })
    },
    clearRect() {},
    setTransform() {},
    save() {},
    restore() {},
    translate() {},
  } as unknown as CanvasRenderingContext2D
  return { ctx, ops }
}

// Install minimal DOM + RAF mocks before importing quest-reaction.ts.
const listeners = new Map<string, Set<EventListener>>()
const docRoot = new FakeElement("html", { left: 0, top: 0, width: 390, height: 844 })
const rafQueue = new Map<number, FrameRequestCallback>()

function stepFrame(now: number) {
  assert.equal(rafQueue.size, 1, "one RAF scheduled")
  const cb = rafQueue.values().next().value
  assert.ok(cb, "expected a scheduled animation frame")
  rafQueue.clear()
  cb(now)
}

let nextRafId = 1
let reducedMock = false

const prevGlobals = {
  Element: (globalThis as Record<string, unknown>).Element,
  document: (globalThis as Record<string, unknown>).document,
  window: (globalThis as Record<string, unknown>).window,
  innerWidth: (globalThis as Record<string, unknown>).innerWidth,
  innerHeight: (globalThis as Record<string, unknown>).innerHeight,
  devicePixelRatio: (globalThis as Record<string, unknown>).devicePixelRatio,
  requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
  cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
  matchMedia: (globalThis as Record<string, unknown>).matchMedia,
}

Object.assign(globalThis, {
  Element: FakeElement,
  innerWidth: 390,
  innerHeight: 844,
  devicePixelRatio: 2,
  matchMedia: () => ({
    matches: reducedMock,
    addEventListener() {},
    removeEventListener() {},
  }),
  requestAnimationFrame: (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  },
  cancelAnimationFrame: (id: number) => {
    rafQueue.delete(id)
  },
  document: {
    hidden: false,
    activeElement: null,
    documentElement: docRoot,
    createElement: (tag: string) => new FakeElement(tag),
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn)
    },
  },
  window: {
    visualViewport: null,
    addEventListener() {},
    removeEventListener() {},
  },
})

const {
  QUEST_REACTIONS,
  REACTION_SPECS,
  classifyQuestReaction,
  drawQuestReactionFrame,
  findMatchingCounters,
  isEligibleReactionTarget,
  reactionMode,
  resolveProgressSpan,
  startQuestReaction,
} = await import("../../src/web/effects/quest-reaction.ts")
const { savePrefs } = await import("../../src/web/effects/prefs.ts")

try {
  // 1. All 11 reaction kinds exist with unique (shape, direction, color) signatures.
  assert.equal(QUEST_REACTIONS.length, 11)
  const signatures = new Set<string>()
  for (const kind of QUEST_REACTIONS) {
    const spec = REACTION_SPECS[kind]
    assert.equal(spec.kind, kind)
    assert.ok(spec.duration >= 600 && spec.duration <= 1100, `${kind} duration bounded`)
    const sig = `${spec.shape}:${spec.direction}:${spec.color}`
    assert.ok(!signatures.has(sig), `duplicate visual signature for ${kind}: ${sig}`)
    signatures.add(sig)
  }

  // 2. Reaction classification distinguishes arrival, planning, assignment, status, progress, review, return, waiting, blocking, decision, delivery.
  assert.equal(classifyQuestReaction({ name: "posted", questId: "q1" }), "arrival")
  assert.equal(classifyQuestReaction({ name: "taken", questId: "q1" }), "planning")
  assert.equal(classifyQuestReaction({ name: "taken", questId: "q1", leaderName: "Ada" }), "assignment")
  assert.equal(classifyQuestReaction({ name: "taken", questId: "q1", stateLabel: "Planning" }), "planning")
  assert.equal(classifyQuestReaction({ name: "task", questId: "q1" }), "progress")
  assert.equal(classifyQuestReaction({ name: "vein", questId: "q1" }), "progress")
  assert.equal(classifyQuestReaction({ name: "judge", questId: "q1" }), "review")
  assert.equal(classifyQuestReaction({ name: "back", questId: "q1" }), "return")
  assert.equal(classifyQuestReaction({ name: "wound", questId: "q1" }), "return")
  assert.equal(classifyQuestReaction({ name: "stuck", questId: "q1" }), "blocking")
  assert.equal(classifyQuestReaction({ name: "asks", questId: "q1", decision: "plan" }), "decision")
  assert.equal(classifyQuestReaction({ name: "delivered", questId: "q1" }), "delivery")
  assert.equal(classifyQuestReaction({ name: "live", questId: "q1" }), "delivery")
  assert.equal(classifyQuestReaction({ name: "passed", questId: "q1" }), "status")
  assert.equal(classifyQuestReaction({ name: "healed", questId: "q1" }), "status")
  assert.equal(classifyQuestReaction({ name: "posted", questId: "q1", captionOnly: true, stateLabel: "Waiting in queue" }), "waiting")
  assert.equal(classifyQuestReaction({ name: "posted", questId: "q1", captionOnly: true, stateLabel: "Blocked by repo" }), "blocking")
  // Explicit task-2 reaction hint overrides default inference.
  assert.equal(
    classifyQuestReaction({ name: "taken", questId: "q1", reaction: "arrival" } as Parameters<typeof classifyQuestReaction>[0]),
    "arrival",
  )

  // 3. Strength & reduced motion modes.
  assert.equal(reactionMode("none", false).visual, false)
  assert.equal(reactionMode("calm", false).kickScale, 0)
  assert.ok(reactionMode("strong", false).particles > reactionMode("calm", false).particles)
  assert.ok(reactionMode("wild", false).kickScale > reactionMode("strong", false).kickScale)
  const still = reactionMode("strong", true)
  assert.equal(still.visual, true)
  assert.equal(still.still, true)
  assert.equal(still.particles, 0)
  assert.equal(still.kickScale, 0)

  // 4. Progress span preserves 0 and missing values (never fabricates filled progress).
  assert.equal(resolveProgressSpan({ name: "vein", questId: "q1" }), null)
  assert.equal(resolveProgressSpan({ name: "vein", questId: "q1", impact: {} }), null)
  assert.deepEqual(resolveProgressSpan({ name: "vein", questId: "q1", impact: { toPct: 0 } }), { from: 0, to: 0 })
  assert.deepEqual(resolveProgressSpan({ name: "vein", questId: "q1", impact: { fromPct: 0, toPct: 40 } }), { from: 0, to: 40 })
  assert.deepEqual(resolveProgressSpan({ name: "vein", questId: "q1", impact: { fromPct: -10, toPct: 140 } }), { from: 0, to: 100 })

  // 5. Renderer output differs across all 11 reactions at mid-frame and respects notice bounds.
  const rect = { left: 16, top: 80, right: 336, bottom: 144, width: 320, height: 64 }
  const sigil = { left: 24, top: 96, right: 56, bottom: 128, width: 32, height: 32 }
  const track = { left: 68, top: 124, right: 316, bottom: 130, width: 248, height: 6 }
  const frameFingerprints = new Set<string>()
  for (const kind of QUEST_REACTIONS) {
    const { ctx, ops } = makeRecordingCtx()
    drawQuestReactionFrame({
      ctx,
      reaction: kind,
      t: 0.45,
      mode: reactionMode("strong", false, REACTION_SPECS[kind].duration),
      rect,
      sigil,
      progressTrack: track,
      progressSpan: { from: 20, to: 60 },
      notice: false,
    })
    assert.ok(ops.length > 0, `${kind} must draw visible pixels`)
    const colors = [...new Set(ops.map(o => o.color))].sort().join(",")
    const fp = `${colors}|${ops.length}|${ops[0]!.x},${ops[0]!.y},${ops[0]!.w},${ops[0]!.h}`
    assert.ok(!frameFingerprints.has(fp), `${kind} frame fingerprint must be distinct: ${fp}`)
    frameFingerprints.add(fp)
  }

  // Zero progress streak must NOT draw a filled span across the progressTrack.
  {
    const { ctx, ops } = makeRecordingCtx()
    drawQuestReactionFrame({
      ctx,
      reaction: "progress",
      t: 0.5,
      mode: reactionMode("strong", false),
      rect,
      sigil,
      progressTrack: track,
      progressSpan: { from: 0, to: 0 },
      notice: false,
    })
    const onTrack = ops.filter(o => o.y === track.top && o.h === track.height && o.x >= track.left)
    assert.equal(onTrack.length, 0, "zero progress span must not fabricate filled bar pixels")
  }

  // A decision diamond crossed "approve" on 360 px. Keep every notice
  // reaction in its border, even with wrapped text and stronger effects.
  {
    const notices = new Set<string>()
    let frames = 0
    for (const [width, height] of [[240, 48], [360, 77], [390, 56]] as const) {
      const rect = { left: 20, top: 20, right: 20 + width, bottom: 20 + height, width, height }
      for (const kind of QUEST_REACTIONS) {
        for (const [strength, reduced] of [["calm", false], ["strong", false], ["wild", false], ["strong", true]] as const) {
          const mode = reactionMode(strength, reduced)
          for (const t of [0.05, 0.25, 0.5, 0.75, 0.95]) {
            const { ctx, ops } = makeRecordingCtx()
            drawQuestReactionFrame({ ctx, reaction: kind, t, mode, rect, sigil: null,
              progressTrack: null, progressSpan: null, notice: true })
            assert.ok(ops.length > 0, `notice ${kind} draws emphasis`)
            for (const op of ops) {
              assert.ok(op.x >= rect.left && op.x + op.w <= rect.right && op.y >= rect.top && op.y + op.h <= rect.bottom,
                `notice ${kind} escaped bounds: ${JSON.stringify(op)}`)
              assert.ok(op.x + op.w <= rect.left + 4 || op.x >= rect.right - 4 ||
                op.y + op.h <= rect.top + 4 || op.y >= rect.bottom - 4,
                `notice ${kind} crossed the reading area at ${width}px: ${JSON.stringify(op)}`)
            }
            if (width === 360 && t === 0.25 && !reduced && strength === "strong") {
              notices.add(JSON.stringify(ops))
            }
            frames++
          }
        }
      }
    }
    assert.equal(notices.size, QUEST_REACTIONS.length, "each named notice keeps its own emphasis")
    console.log(frames, "notice frames across", notices.size, "reactions kept text clear")
  }

  // 6. Target eligibility checks.
  const validRow = new FakeElement("article", rect)
  validRow.setAttribute("data-quest", "q42")
  assert.equal(isEligibleReactionTarget(validRow as unknown as HTMLElement, { name: "posted", questId: "q42" }, false), true)
  // Mismatched / recycled anchor rejected.
  assert.equal(isEligibleReactionTarget(validRow as unknown as HTMLElement, { name: "posted", questId: "q99" }, false), false)
  // Disconnected rejected.
  const detached = new FakeElement("article", rect)
  detached.isConnected = false
  assert.equal(isEligibleReactionTarget(detached as unknown as HTMLElement, { name: "posted", questId: "q42" }, false), false)
  // Active editor rejected.
  const input = new FakeElement("input", rect)
  input.addMatch('input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"], [type="submit"]), textarea, select, [contenteditable]:not([contenteditable="false"])')
  assert.equal(isEligibleReactionTarget(input as unknown as HTMLElement, { name: "posted", questId: "q42" }, true), false)
  // Caption container rejected when notice=false, allowed when notice=true.
  const caption = new FakeElement("div", rect)
  caption.addMatch("[data-motion-caption], [data-effect-caption]")
  assert.equal(isEligibleReactionTarget(caption as unknown as HTMLElement, { name: "posted", questId: "q42" }, false), false)
  assert.equal(isEligibleReactionTarget(caption as unknown as HTMLElement, { name: "posted", questId: "q42" }, true), true)
  // Zero-area rect rejected.
  const zeroBox = new FakeElement("article", { left: 0, top: 0, width: 0, height: 0 })
  assert.equal(isEligibleReactionTarget(zeroBox as unknown as HTMLElement, { name: "posted", questId: "q42" }, false), false)

  // 7. Matching counters preserve 0, skip missing/non-numeric/hidden, and ignore notice=true.
  const board = new FakeElement("div", { left: 0, top: 0, width: 390, height: 844 })
  const waitCounterZero = new FakeElement("span", { left: 10, top: 10, width: 20, height: 20 })
  waitCounterZero.textContent = "0"
  const runCounter = new FakeElement("span", { left: 40, top: 10, width: 20, height: 20 })
  runCounter.textContent = "3"
  const blankCounter = new FakeElement("span", { left: 70, top: 10, width: 20, height: 20 })
  blankCounter.textContent = "—"
  const hiddenCounter = new FakeElement("span", { left: 90, top: 10, width: 20, height: 20 })
  hiddenCounter.textContent = "5"
  hiddenCounter.setVisible(false)
  board.setQuery('.gb-ftab[data-group="wait"] .gb-ftab-n, .gb-section-title[data-group="wait"] .gb-ftab-n, [data-reaction-counter="wait"]', [waitCounterZero, blankCounter, hiddenCounter])
  board.setQuery('.gb-ftab[data-group="run"] .gb-ftab-n, .gb-section-title[data-group="run"] .gb-ftab-n, [data-reaction-counter="run"]', [runCounter])

  const rowInWait = new FakeElement("article", rect)
  rowInWait.setAttribute("data-quest", "q42")
  rowInWait.setAttribute("data-group", "wait")
  // The filters are siblings of the deck, above the row's section.
  rowInWait.setClosest(".gb-root", board)
  const allCounter = new FakeElement("span", { left: 0, top: 10, width: 20, height: 20 })
  allCounter.textContent = "41"
  board.setQuery('.gb-ftab[data-group="all"] .gb-ftab-n, .gb-section-title[data-group="all"] .gb-ftab-n, [data-reaction-counter="all"]', [allCounter])

  assert.deepEqual(findMatchingCounters(rowInWait as unknown as HTMLElement, { name: "posted", questId: "q42" }, "arrival", true), [])
  const matched = findMatchingCounters(rowInWait as unknown as HTMLElement, { name: "posted", questId: "q42" }, "arrival", false)
  assert.deepEqual(matched, [waitCounterZero, allCounter], "include All and the matching group, skipping blank and hidden counts")
  assert.equal(waitCounterZero.textContent, "0", "counter text must remain untouched")

  // 8. Full lifecycle & idempotent cleanup under strong and reducedMotion.
  savePrefs({ strength: "strong", anyway: false })
  reducedMock = false
  rowInWait.style.translate = "1px 0"
  const cancel = startQuestReaction({ name: "posted", questId: "q42" }, rowInWait as unknown as HTMLElement, false)
  assert.equal(docRoot.children.length, 1, "overlay canvas mounted")
  assert.equal(rowInWait.getAttribute("data-reaction"), "arrival")
  assert.equal(waitCounterZero.getAttribute("data-reaction-counter-lit"), "arrival")
  stepFrame(16)
  assert.equal(rowInWait.style.translate !== undefined, true)
  cancel()
  // Second call is idempotent.
  cancel()
  assert.equal(docRoot.children.length, 0, "overlay removed on cancel")
  assert.equal(rowInWait.getAttribute("data-reaction"), null, "data-reaction restored")
  assert.equal(rowInWait.style.translate, "1px 0", "prior inline translate restored")
  assert.equal(waitCounterZero.getAttribute("data-reaction-counter-lit"), null, "counter highlight removed")
  assert.equal(rafQueue.size, 0, "no lingering RAF")

  // A throttled animation clock must not leave the first replay frame blank.
  const stopReturn = startQuestReaction({ name: "back", questId: "q42" }, rowInWait as unknown as HTMLElement, false)
  assert.ok(docRoot.children[0]?.ops.some(op => op.alpha > 0 && op.w > 0 && op.h > 0),
    "the Angel return has no pixels before the first animation callback")
  stopReturn()
  assert.equal(rafQueue.size, 0)

  // Recycled anchor cancels automatically on next frame.
  const cancelRecycled = startQuestReaction({ name: "task", questId: "q42" }, rowInWait as unknown as HTMLElement, false)
  assert.equal(docRoot.children.length, 1)
  rowInWait.setAttribute("data-quest", "q999")
  stepFrame(32)
  assert.equal(docRoot.children.length, 0, "recycled anchor must auto-cancel and remove overlay")
  cancelRecycled()
  rowInWait.setAttribute("data-quest", "q42")

  // Reduced motion renders still frame with no RAF loop and cleans up cleanly.
  reducedMock = true
  const cancelStill = startQuestReaction({ name: "asks", questId: "q42" }, rowInWait as unknown as HTMLElement, false)
  assert.equal(docRoot.children.length, 1, "still overlay mounted")
  assert.equal(rafQueue.size, 0, "reduced motion must not schedule RAF loop")
  assert.equal(rowInWait.getAttribute("data-reaction-still"), "true")
  cancelStill()
  assert.equal(docRoot.children.length, 0, "still overlay removed")
  assert.equal(rowInWait.getAttribute("data-reaction-still"), null)

  // Strength=none starts nothing.
  reducedMock = false
  savePrefs({ strength: "none" })
  const cancelNone = startQuestReaction({ name: "posted", questId: "q42" }, rowInWait as unknown as HTMLElement, false)
  assert.equal(docRoot.children.length, 0, "none strength must not mount overlay")
  cancelNone()

  console.log("ok quest-reaction-art: 11 distinct reactions, eligibility, counters, zero/missing preserved, cleanup verified")
} finally {
  Object.assign(globalThis, prevGlobals)
}
