/** Loaded with the first moment, see effects.tsx. Stage lifecycle, queue scheduler, card-render retry, masking, reduced motion, and strict cleanup. */
import { captionMoment } from "./caption-queue.ts"
import { liveSnapshot } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { vibrateMoment } from "./feel.ts"
import { showInboxMoment, clearInboxMoments, illustrateInbox } from "./inbox-moment.ts"
import { inboxAccess, inboxCandidate, inboxCaption } from "./inbox-routing.ts"
import { mapOpen, mapReplayFallback } from "./map-place.ts"
import { bloom, combineMap, edgeRect, glow, mapDuration, mapTime, mapWords, volume, type MapBox } from "./map-stage.ts"
import { metMoment, type Missed } from "./met.ts"
import { findPlace, middlePlace, questElement, readLandmarks, visibleBox } from "./places.ts"
import { cardMasks, focalSpace } from "./stage-space.ts"
import { POWER, prefs, reducedMotion, subscribePrefs } from "./prefs.ts"
import { announceQuiet, offerSound } from "./say.ts"
import { clamp, drawParticle, dropStamps, SCENES, span, type BurstOpts, type Scene, type StageView } from "./scenes.ts"
import { audioState, playMomentSound, SOUND_LENGTH, stopAllSounds, suspendAudio, type ActiveSound } from "./sound.ts"
import { MOMENT_INFO, shortWords, wordsFor, type Landmarks, type MomentDetail, type MomentName, type Particle, type ParticleKind, type Place } from "./types.ts"

const TAU = Math.PI * 2
const R = (a = 1, b?: number) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a))

const scenes = new Set<Stage>()
subscribePrefs(() => {
  if (POWER[prefs().strength] === 0) {
    clearInboxMoments()
    for (const scene of [...scenes]) scene.end(true)
  }
})

// --- Active stage ---

class Stage implements StageView {
  readonly name: MomentName
  readonly scene: Scene
  readonly place: Place
  readonly detail: MomentDetail
  readonly showWords: boolean
  readonly light: boolean

  t = 0
  power: number
  // Base resolution is independent of device pixel density.
  readonly ratio = 0.5
  readonly onMap: boolean
  p: Particle[] = []
  done = new Set<string>()
  frames: number[] = []
  eased = 0
  stands = false
  ended = false

  private stopWatching?: () => void
  private masks: DOMRect[] = []
  private focal?: DOMRect
  private mapBox?: MapBox
  rect!: DOMRect
  visible!: DOMRect
  clip!: DOMRect
  k = 1
  mid: [number, number] = [0, 0]
  half: [number, number] = [150, 90]
  round = 15
  up = 0
  left = 0
  right = 0
  top = 0
  bottom = 0
  landmarks!: Landmarks
  sigilUrl?: string
  sigil?: HTMLImageElement

  box: HTMLDivElement
  canvas: HTMLCanvasElement
  c: CanvasRenderingContext2D | null
  words?: HTMLParagraphElement
  private caption?: { x: number; y: number } | null
  private wordsMaxW = 0
  private wordsSize: [number, number] = [0, 0]

  next = 0
  ending?: ReturnType<typeof setTimeout>
  sound?: ActiveSound
  leave?: () => void
  private onDone: () => void
  /** Since when its place cannot be seen. */
  private lost?: number

  constructor(detail: MomentDetail, place: Place, reduced: boolean, onDone: () => void) {
    this.name = detail.name
    this.scene = SCENES[detail.name]
    this.place = place
    this.detail = detail
    this.onDone = onDone
    this.light = false
    this.stands = reduced
    this.onMap = !!place.map
    this.power = POWER[prefs().strength] * (place.map && !bloom(detail) ? 0.36 : place.small ? 0.55 : 1)
    this.showWords = reduced || MOMENT_INFO[detail.name].alwaysStatus

    this.box = document.createElement("div")
    this.box.className = "effect-scene"
    if (detail.questId) this.box.dataset.questId = detail.questId
    this.box.dataset.name = detail.name
    if (reduced) this.box.dataset.still = "true"
    this.canvas = this.box.appendChild(document.createElement("canvas"))
    this.canvas.width = this.canvas.height = 0
    this.canvas.setAttribute("aria-hidden", "true")
    this.c = this.canvas.getContext("2d")
    if (this.showWords) {
      this.words = this.box.appendChild(document.createElement("p"))
      this.words.className = "effect-words"
      this.words.setAttribute("role", "status")
      this.words.style.opacity = "0"
      if (place.map) {
        this.words.style.boxShadow = "none"
        if (place.find()?.closest(".atlas-city-scroll")) {
          // The sigil and its padding are the only clear space beside a quest.
          Object.assign(this.words.style, {
            boxSizing: "border-box", padding: "2px 3px", whiteSpace: "normal",
            overflowWrap: "anywhere", fontSize: "12px", lineHeight: "1.2",
          })
        }
      }
      this.words.textContent = place.small || place.map ? shortWords(detail) : wordsFor(detail)
    }
    if (!this.measure()) {
      this.ended = true
      return
    }
    // Only the newest scene owns the caption and the public #effect anchor.
    // Earlier canvases keep their own frames, audio, and lifetimes.
    for (const scene of scenes) scene.box.removeAttribute("id")
    scenes.add(this)
    this.box.id = "effect"
    document.documentElement.append(this.box)
    this.syncBounds()
    this.syncSigil()
  }

  private syncSigil() {
    const nextUrl = this.landmarks.sigilUrl
    if (!nextUrl || nextUrl === this.sigilUrl) return
    this.sigilUrl = nextUrl
    const img = new Image()
    img.decoding = "async"
    img.src = nextUrl
    if (this.stands) {
      img.onload = () => {
        if (!this.ended && this.measure()) this.draw()
      }
    }
    this.sigil = img
  }

  /** The card and where it stood when all around it was looked at last, and for how many frames that has held. */
  private seenAt?: { el: Element | null; at: string; held: number }

  measure(): boolean {
    if (this.place.map) {
      const box = this.place.map()
      if (!box) return false
      this.mapBox = box
      this.rect = box.edge ? edgeRect(box) : box.rect
      this.clip = box.clip
      this.visible = box.visible
      const r = this.rect
      const v = box.edge ? r : box.visible
      const extent = Math.min(v.width, v.height)
      const entrance = this.name === "posted" && !box.wordsWidth && !box.edge
      const max = entrance || bloom(this.detail) ? 1.08 : 0.76
      this.k = clamp(extent / (box.wordsWidth ? 86 : 72), 0.32, max)
      this.up = entrance ? -12 : 0
      this.mid = [v.left + v.width / 2, v.top + v.height / 2]
      this.half = [r.width / 2 / this.k, r.height / 2 / this.k]
      this.round = 12 / this.k
      this.landmarks = readLandmarks(null, r, this.k, this.mid, 0)
      if (box.citadel && !this.stands) {
        const [x, y] = box.citadel
        this.landmarks.seal = [(x - this.mid[0]) / this.k, (y - this.mid[1]) / this.k, 28]
      }
      if (this.box.dataset.edge !== box.edge) {
        if (box.edge) this.box.dataset.edge = box.edge
        else delete this.box.dataset.edge
      }
      return true
    }
    const el = this.place.find()
    // Looking for what covers the card makes the browser work out every style anew. Only when it moved, and now and then.
    if (el && !this.stands) {
      const r = el.getBoundingClientRect(), vv = window.visualViewport
      const at = [r.left, r.top, r.width, r.height, vv?.offsetLeft, vv?.offsetTop, vv?.width, vv?.height].join()
      if (this.seenAt?.el === el && this.seenAt.at === at && this.seenAt.held++ < 15) return true
      this.seenAt = { el, at, held: 0 }
    }
    if (this.look(el)) return true
    this.seenAt = undefined
    return false
  }

  private look(el: Element | null): boolean {
    const box = visibleBox(el)
    if (!box) return false
    if (this.place.middle) {
      const v = box.visible
      const w = Math.min(420, v.width), h = Math.min(280, v.height)
      this.rect = this.visible = new DOMRect(v.left + (v.width - w) / 2, v.top + (v.height - h) * 0.4, w, h)
      this.clip = v
    } else {
      this.rect = box.rect
      this.visible = box.visible
      this.clip = box.clip
    }
    const v = this.visible
    this.caption = undefined
    this.masks = cardMasks(this.clip, el)
    this.focal = focalSpace(v, this.masks, this.place.small ? 84 : 156)
    // Keep the combined crest and title only where the whole strip fits.
    if (this.words && this.name === "posted" && this.detail.questTitle) {
      const strip = v.height < 120 && v.height >= 64 && v.width >= 240
        && mapWords(v, v, this.masks, v.width - 12, 56, true)
      if (strip) {
        this.words.dataset.title = this.detail.questTitle
        this.focal = new DOMRect(strip.x + 18, strip.y, 56, 56)
      } else delete this.words.dataset.title
      this.wordsMaxW = 0
    }
    const focus = this.focal ?? v
    const k = this.k = clamp(focus.width / 110, 0.26, this.place.small ? 0.76 : 1.4)
    this.mid = [focus.left + focus.width / 2, focus.top + focus.height / 2]
    this.half = [v.width / 2 / k, v.height / 2 / k]
    this.round = this.place.middle ? 0 : (parseFloat(getComputedStyle(el!).borderTopLeftRadius) || 0) / k
    this.up = 0
    this.landmarks = readLandmarks(this.place.middle ? null : el, v, k, this.mid, this.up, this.detail.taskN)
    this.syncSigil()
    return true
  }

  private syncBounds() {
    const r = this.rect
    const cl = this.clip
    const side = 96 * this.k
    // Leave room for the delivery seal to fly home, even as the camera moves.
    const [x, y] = (!this.stands && this.mapBox?.citadel) || this.mid
    const vpLeft = Math.max(cl.left, Math.min(r.left, x) - side)
    const vpRight = Math.min(cl.right, Math.max(r.right, x) + side)
    const vpTop = Math.max(cl.top, Math.min(r.top, y) - 100 * this.k)
    const vpBottom = Math.min(cl.bottom, Math.max(r.bottom, y) + 130 * this.k)
    const nextLeft = vpLeft - r.left
    const nextRight = vpRight - r.left
    const nextTop = vpTop - r.top
    const nextBottom = vpBottom - r.top
    this.left = nextLeft
    this.right = nextRight
    this.top = nextTop
    this.bottom = nextBottom
    const w = vpRight - vpLeft, h = vpBottom - vpTop
    // Keep the backing store through camera changes, but bound the displayed
    // canvas exactly. The transform below accounts for spare backing pixels.
    const pixels = (n: number, current: number) => this.mapBox
      ? Math.max(current, Math.ceil(n * this.ratio / 16) * 16) : Math.ceil(n * this.ratio)
    const width = pixels(w, this.canvas.width), height = pixels(h, this.canvas.height)
    if (width !== this.canvas.width || height !== this.canvas.height) {
      this.canvas.width = width
      this.canvas.height = height
      if (this.c) this.c.imageSmoothingEnabled = false
    }
    this.canvas.style.width = w + "px"
    this.canvas.style.height = h + "px"
  }

  once(key: string, at: number, fn: () => void) {
    if (this.t >= at && !this.done.has(key)) {
      this.done.add(key)
      fn()
    }
  }

  shake(px: number) {
    if (this.stands || !this.place.sample || document.activeElement?.closest("form, .write, [contenteditable]")) return
    const el = this.place.find()
    if (!el || typeof el.animate !== "function") return
    el.animate(
      [0, 1, -0.8, 0.5, -0.3, 0].map((x, i) => ({
        translate: `${x * px * this.k * 0.5}px ${(i % 2 ? -1 : 1) * x * px * this.k * 0.4}px`,
      })),
      { duration: 260 },
    )
  }

  burst(kind: ParticleKind, x: number, y: number, n: number, v0: number, v1: number, o: BurstOpts) {
    if (this.power <= 0) return
    const oy = o.raw ? y : y + this.up
    const count = Math.max(1, Math.round(n * this.power))
    for (let i = 0; i < count; i++) {
      const a = o.a0 === undefined ? R(TAU) : R(o.a0, o.a1!)
      const v = R(v0, v1)
      this.p.push({
        kind,
        g: o.g ?? 0,
        drag: o.drag ?? 0.98,
        sway: o.sway ?? 0,
        white: o.white,
        x,
        y: oy,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v,
        age: 0,
        life: R(o.life * 0.65, o.life * 1.1),
        size: R(o.size * 0.65, o.size * 1.35),
        rot: R(TAU),
        vr: R(-8, 8),
        hue: R(),
      })
    }
  }

  seedParticles(list: Particle[]) {
    this.p = list
  }

  step(dt: number) {
    this.t += dt
    if (!this.mapBox?.edge) this.scene.tick(this)
    const alive: Particle[] = []
    for (const p of this.p) {
      p.age += dt
      if (p.age >= p.life) continue
      const d = p.drag ** (dt * 60)
      p.vx = p.vx * d + Math.sin(p.age * 5 + p.hue * 9) * p.sway * dt
      p.vy = p.vy * d + p.g * dt
      p.x += p.vx * dt
      p.y += p.vy * dt
      p.rot += p.vr * dt
      alive.push(p)
    }
    this.p = alive
  }

  draw() {
    const c = this.c
    if (!c) return
    const sx = this.canvas.width / (this.right - this.left)
    const sy = this.canvas.height / (this.bottom - this.top)
    const r = this.rect
    const x = r.left + this.left
    const y = r.top + this.top
    this.canvas.style.transform = `translate(${x}px, ${y}px)`
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, this.canvas.width, this.canvas.height)
    const masks = this.mapBox?.masks ?? this.masks
    if (!this.mapBox && !this.focal) {
      if (this.words) this.positionWords(masks)
      return
    }
    c.save()
    c.setTransform(this.k * sx, 0, 0, this.k * sy, (this.mid[0] - x) * sx, (this.mid[1] - y) * sy)
    if (this.mapBox?.edge) {
      c.scale(1 / this.k, 1 / this.k)
      glow(c, this.mapBox.edge, this.detail, this.stands ? 1 : Math.min(1, 2 * Math.sin(Math.PI * clamp(this.t / this.scene.length))))
    } else {
      this.scene.draw(this, c)
      for (const p of this.p) drawParticle(c, p, this.light)
    }
    c.restore()

    // Clear after compositing so halos and particles respect the same masks.
    if (masks.length) {
      c.setTransform(sx, 0, 0, sy, 0, 0)
      for (const f of masks) {
        c.clearRect(f.left - x - 4, f.top - y - 4, f.width + 8, f.height + 8)
      }
    }

    if (this.words) {
      this.positionWords(masks)
    }
  }

  private positionWords(masks: DOMRect[]) {
    const el = this.words!
    const cl = this.mapBox?.wordsClip ?? this.clip
    const vis = this.mapBox ? cl : this.visible
    const maxW = this.mapBox?.wordsWidth ?? Math.max(80, Math.floor(Math.min(vis.width, cl.width, innerWidth - 16) - 12))
    if (maxW !== this.wordsMaxW || !this.wordsSize[0] || !this.wordsSize[1]) {
      delete el.dataset.srOnly
      el.style.maxWidth = `${maxW}px`
      this.wordsMaxW = maxW
      this.wordsSize = [el.offsetWidth || 160, el.offsetHeight || 32]
    }
    const [wW, wH] = this.wordsSize
    if (this.mapBox) {
      const keepClear = this.mapBox.wordsWidth || this.mapBox.edge ? masks : [...masks, this.visible]
      const pt = this.mapBox.edge && !this.stands ? undefined : mapWords(this.rect, cl, keepClear, wW, wH)
      if (!pt) {
        el.dataset.srOnly = "true"
        el.style.opacity = "0"
        return
      }
      delete el.dataset.srOnly
      el.style.transform = `translate(${pt.x}px, ${pt.y}px)`
      el.style.opacity = this.stands ? "1" : String(span(this.t, 0, 0.2) * (1 - span(this.t, this.scene.length - 0.25, this.scene.length)))
      return
    }
    if (this.caption === undefined) {
      const combined = el.hasAttribute("data-title")
      const keepClear = this.focal && !combined ? [...masks, this.focal] : masks
      const anchor = this.focal ?? vis
      this.caption = mapWords(anchor, vis, keepClear, wW, wH, combined) ?? mapWords(anchor, cl, keepClear, wW, wH) ?? null
    }
    const pt = this.caption
    if (!pt) {
      el.dataset.srOnly = "true"
      el.style.opacity = "0"
      return
    }
    delete el.dataset.srOnly
    el.style.transform = `translate(${pt.x}px, ${pt.y}px)`
    el.style.opacity = this.stands ? "1"
      : String(span(this.t, 0.12, 0.36) * (1 - span(this.t, this.scene.length - 0.35, this.scene.length)))
  }

  start() {
    if (this.ended) return
    // The target can stay put while a composer grows or a control opens over it.
    const invalidate = () => {
      this.seenAt = undefined
      if (this.stands) this.repaint?.()
    }
    const observer = new MutationObserver(invalidate)
    if (!this.onMap) observer.observe(document.body, {
      childList: true, subtree: true, characterData: true, attributeFilter: ["hidden", "open", "class", "style"],
    })
    addEventListener("focusin", invalidate, true)
    addEventListener("focusout", invalidate, true)
    addEventListener("input", invalidate, true)
    addEventListener("scroll", invalidate, true)
    this.stopWatching = () => {
      observer.disconnect()
      removeEventListener("focusin", invalidate, true)
      removeEventListener("focusout", invalidate, true)
      removeEventListener("input", invalidate, true)
      removeEventListener("scroll", invalidate, true)
    }
    if (!this.detail.silent) this.sound = playMomentSound(this.name, volume(this.detail, this.place))
    vibrateMoment(this.name)
    if (this.stands) {
      this.showStill()
    } else {
      this.run()
    }
  }

  private repaint?: () => void

  private showStill() {
    this.t = this.scene.still
    const paint = () => {
      if (this.ended) return
      if (!this.measure()) return this.end()
      this.syncBounds()
      this.scene.seedStill?.(this)
      this.draw()
    }
    paint()
    if (this.ended) return
    if (this.sigil && !this.sigil.complete) {
      this.sigil.onload = paint
    }
    this.ending = setTimeout(() => this.end(), 3000)

    let rafId = 0
    const scheduleRepaint = () => {
      if (this.ended || rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        paint()
      })
    }

    this.repaint = scheduleRepaint
    window.visualViewport?.addEventListener("resize", scheduleRepaint)
    window.visualViewport?.addEventListener("scroll", scheduleRepaint)
    if (this.place.map) {
      // No animation loop for a still. The camera writes its transform on the world layer.
      const observer = new MutationObserver(scheduleRepaint)
      const map = this.place.find()?.closest(".atlas-map, .atlas-city-view")
      if (map) observer.observe(map, { subtree: true, attributes: true, childList: true, characterData: true })
      addEventListener("scroll", scheduleRepaint, true)
      addEventListener("resize", scheduleRepaint)
      this.leave = () => {
        observer.disconnect()
        cancelAnimationFrame(rafId)
        window.visualViewport?.removeEventListener("resize", scheduleRepaint)
        window.visualViewport?.removeEventListener("scroll", scheduleRepaint)
        removeEventListener("scroll", scheduleRepaint, true)
        removeEventListener("resize", scheduleRepaint)
      }
      return
    }

    let touchStart: [number, number] | null = null
    let scrollbarDrag = false

    const onScroll = () => {
      if (scrollbarDrag) return this.end(true)
      scheduleRepaint()
    }
    const onResize = () => scheduleRepaint()
    const onWheel = () => this.end(true)
    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0]
      touchStart = t ? [t.clientX, t.clientY] : null
    }
    const onTouchMove = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!t) return
      if (!touchStart || Math.hypot(t.clientX - touchStart[0], t.clientY - touchStart[1]) > 6) {
        this.end(true)
      }
    }
    const onTouchEnd = () => { touchStart = null }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target
      if (!(target instanceof Element)) return
      if (target.scrollHeight > target.clientHeight) {
        const r = target.getBoundingClientRect()
        if (e.clientX >= r.left + target.clientWidth) scrollbarDrag = true
      }
    }
    const onPointerUp = () => { scrollbarDrag = false }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as Element | null
      if (target?.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return
      const k = e.key
      if (k === "PageUp" || k === "PageDown" || k === "Home" || k === "End" || k === "ArrowUp" || k === "ArrowDown") {
        this.end(true)
      } else if (k === " " && !target?.closest?.('button, a, summary, [role="button"], [role="tab"]')) {
        this.end(true)
      }
    }

    let ro: ResizeObserver | undefined
    const el = this.place.find()
    if (el && typeof ResizeObserver === "function") {
      ro = new ResizeObserver(scheduleRepaint)
      ro.observe(el)
    }

    addEventListener("scroll", onScroll, { capture: true, passive: true })
    addEventListener("resize", onResize, { passive: true })
    addEventListener("wheel", onWheel, { capture: true, passive: true })
    addEventListener("touchstart", onTouchStart, { capture: true, passive: true })
    addEventListener("touchmove", onTouchMove, { capture: true, passive: true })
    addEventListener("touchend", onTouchEnd, { capture: true, passive: true })
    addEventListener("touchcancel", onTouchEnd, { capture: true, passive: true })
    addEventListener("pointerdown", onPointerDown, { capture: true, passive: true })
    addEventListener("pointerup", onPointerUp, { capture: true, passive: true })
    addEventListener("pointercancel", onPointerUp, { capture: true, passive: true })
    addEventListener("keydown", onKeyDown, { capture: true, passive: true })

    this.leave = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      window.visualViewport?.removeEventListener("resize", scheduleRepaint)
      window.visualViewport?.removeEventListener("scroll", scheduleRepaint)
      ro?.disconnect()
      removeEventListener("scroll", onScroll, true)
      removeEventListener("resize", onResize)
      removeEventListener("wheel", onWheel, true)
      removeEventListener("touchstart", onTouchStart, true)
      removeEventListener("touchmove", onTouchMove, true)
      removeEventListener("touchend", onTouchEnd, true)
      removeEventListener("touchcancel", onTouchEnd, true)
      removeEventListener("pointerdown", onPointerDown, true)
      removeEventListener("pointerup", onPointerUp, true)
      removeEventListener("pointercancel", onPointerUp, true)
      removeEventListener("keydown", onKeyDown, true)
    }
  }

  private run() {
    let last = performance.now()
    let progress = 0
    const loop = (at: number) => {
      if (this.ended) return
      try {
        const ms = at - last
        last = at
        if (!this.measure()) {
          if (this.place.map) return this.end(true)
          this.box.style.opacity = "0"
          // The card may be on its way to another place on the board.
          this.lost ??= at
          if (at - this.lost > 400) return this.end()
          this.next = requestAnimationFrame(loop)
          return
        }
        this.box.style.opacity = "1"
        this.lost = undefined
        this.syncBounds()
        if (ms > 0) this.frames.push(ms)
        const { length, still } = this.scene
        const duration = this.mapBox ? mapDuration(this.detail, length, this.mapBox.edge) : length
        progress = Math.min(1, progress + clamp(ms, 0, 200) / 1000 / duration)
        const target = progress === 1 ? length : this.mapBox && !this.mapBox.edge && duration < length
          ? mapTime(progress, length, still) : progress * length
        for (let left = target - this.t; left > 1e-4; left -= 1 / 60) {
          this.step(Math.min(left, 1 / 60))
        }
        this.ease()
        this.draw()
        if (progress >= 1) {
          this.end()
        } else {
          this.next = requestAnimationFrame(loop)
        }
      } catch (e) {
        console.error("Quest effect failed", e)
        this.end(true)
      }
    }
    this.next = requestAnimationFrame(loop)
  }

  private ease() {
    if (this.frames.length < this.eased + 12) return
    const recent = this.frames.slice(-10)
    const avg = recent.reduce((a, b) => a + b, 0) / recent.length
    if (avg < 22 || this.power <= 0.42) return
    this.eased = this.frames.length
    this.power *= 0.65
    this.p = this.p.filter((_, i) => i % 2 === 0)
  }

  end(cutShort = false) {
    if (this.ended) return
    this.ended = true
    this.stopWatching?.()
    if (this.next) {
      cancelAnimationFrame(this.next)
      this.next = 0
    }
    if (this.ending !== undefined) {
      clearTimeout(this.ending)
      this.ending = undefined
    }
    if (this.leave) {
      const cleanup = this.leave
      this.leave = undefined
      cleanup()
    }
    if (this.sound) {
      this.sound.stop(cutShort || !!this.place.map)
      this.sound = undefined
    }
    if (this.sigil) {
      this.sigil.onload = null
      this.sigil = undefined
    }
    this.canvas.width = 0
    this.canvas.height = 0
    this.box.remove()
    scenes.delete(this)
    if (!scenes.size) dropStamps()
    this.p.length = 0
    this.onDone()
  }
}

// --- Queue, lookup retry (up to 1s), and strict idle cleanup ---

const MAX_QUEUE = 3
let pendingLookup: ReturnType<typeof setTimeout> | undefined
let soundOnlyTimer: ReturnType<typeof setTimeout> | undefined
let soundOnlyHandle: ActiveSound | undefined
let cancelling = false
let batch = 0
let busy = false
/** The moment whose card is being looked for. */
let looking: MomentDetail | undefined
const queue: MomentDetail[] = []
const arrival = new WeakMap<MomentDetail, number>()
let serial = 0
const playedLog: { name: MomentName; questId?: string; still: boolean; sound: boolean }[] = []

function recordStart(detail: MomentDetail, still: boolean, sound: boolean) {
  playedLog.push({ name: detail.name, questId: detail.questId, still, sound: sound && !detail.silent })
  if (playedLog.length > 30) playedLog.shift()
}

function clearPendingLookup() {
  if (pendingLookup !== undefined) {
    clearTimeout(pendingLookup)
    pendingLookup = undefined
    looking = undefined
  }
}

function clearSoundOnly(fade = false) {
  if (soundOnlyTimer !== undefined) {
    clearTimeout(soundOnlyTimer)
    soundOnlyTimer = undefined
  }
  if (soundOnlyHandle) {
    soundOnlyHandle.stop(fade)
    soundOnlyHandle = undefined
  }
}

// The stage may change counts and IDs in place. Preserve the individual
// events until the combined scene starts or loses its place.
const explained = new WeakSet<MomentDetail>()
// A cancelled Atlas delivery is still pending in effects.tsx. Elsewhere
// deliveries were already accepted, so cancellation needs a fallback.
const deferred = new WeakSet<MomentDetail>()
const originals = new WeakMap<MomentDetail, MomentDetail[]>()
function combineCaptions(target: MomentDetail, a: MomentDetail, b: MomentDetail) {
  if (deferred.has(a)) {
    deferred.add(target)
    return // acceptDelivery supplies the final batch at launch
  }
  const events = (d: MomentDetail) => {
    const prior = originals.get(d)
    if (prior) return prior
    const copy = { ...d }
    arrival.set(copy, arrival.get(d) ?? serial)
    return [copy]
  }
  originals.set(target, [...events(a), ...events(b)])
}
function explain(detail: MomentDetail) {
  if (explained.has(detail)) return true
  let covered = false
  for (const event of originals.get(detail) ?? [detail]) if (captionMoment(event)) covered = true
  if (covered) explained.add(detail)
  originals.delete(detail)
  return covered
}

/** Counts moments that are taken out of the queue without having been seen. */
function dropped(list: MomentDetail[], why: Missed) {
  for (const d of list) {
    if (!d.sample) metMoment(d.name, why)
    if (!deferred.has(d) || why === "away") explain(d)
  }
}

function enqueue(detail: MomentDetail) {
  arrival.set(detail, ++serial)
  // Coalesce multiple queued moments of the same kind into one with a count so ten at once feel like one.
  if (
    detail.name === "delivered" ||
    detail.name === "live" ||
    detail.name === "wound" ||
    detail.name === "healed" ||
    detail.name === "vein" ||
    detail.name === "streak"
  ) {
    const existing = queue.find(q => q.name === detail.name)
    if (existing) {
      combineCaptions(existing, existing, detail)
      const ids = new Set([...(existing.questIds ?? (existing.questId ? [existing.questId] : []))])
      for (const id of detail.questIds ?? (detail.questId ? [detail.questId] : [])) ids.add(id)
      existing.questIds = [...ids]
      const report = (existing.report === true && detail.report === true) || undefined
      if (existing.report && !report) delete existing.stateLabel
      existing.report = report
      existing.silent ||= detail.silent
      existing.count = Math.max((existing.count ?? 1) + (detail.count ?? 1), ids.size)
      existing.ended = Math.max(existing.ended ?? 0, detail.ended ?? 0)
      return
    }
  }

  // A newer moment of the same quest replaces an older small one (never drops a pending delivery or level).
  if (detail.questId) {
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i]!
      if (q.questId === detail.questId && MOMENT_INFO[q.name].small) {
        dropped(queue.splice(i, 1), "newer")
      }
    }
  }

  // Delivery always precedes a queued level-up so level plays after the bloom.
  if (detail.name === "delivered") {
    const lvlIdx = queue.findIndex(q => q.name === "level")
    if (lvlIdx >= 0) queue.splice(lvlIdx, 0, detail)
    else queue.push(detail)
  } else {
    queue.push(detail)
  }

  // Keep at most 3 waiting: drop oldest small first, else oldest non-delivered.
  while (queue.length > MAX_QUEUE) {
    const smallIdx = queue.findIndex(q => MOMENT_INFO[q.name].small)
    if (smallIdx >= 0) dropped(queue.splice(smallIdx, 1), "newer")
    else {
      const nonDelIdx = queue.findIndex(q => q.name !== "delivered")
      dropped(queue.splice(nonDelIdx >= 0 ? nonDelIdx : 0, 1), "newer")
    }
  }
}

function finishCurrent(detail: MomentDetail) {
  const wasDelivery = (detail.name === "delivered" || detail.name === "live") && detail.delivery && !detail.sample
  busy = false
  if (wasDelivery && !document.hidden && !cancelling) offerSound()
  if (queue.length > 0 && !document.hidden) {
    pump()
  } else {
    suspendAudio()
  }
}

/** A delivery can wait behind another scene and be cancelled before it starts. */
let acceptDelivery: ((detail: MomentDetail) => boolean) | undefined
let unmatchedDelivery: ((detail: MomentDetail) => void) | undefined
export function onDeliveryStart(accept: (detail: MomentDetail) => boolean, unmatched: (detail: MomentDetail) => void) {
  acceptDelivery = accept
  unmatchedDelivery = unmatched
}

function launch(detail: MomentDetail, place: Place, replay = false): boolean {
  if (!replay && detail.delivery && acceptDelivery && !acceptDelivery(detail)) {
    busy = false
    pump()
    return true
  }
  const p = prefs()
  const visual = POWER[p.strength] > 0
  const reduced = reducedMotion()

  if (!visual) {
    // Strength "none": no picture, no canvas, sound still plays if on, and status words still announce if required.
    if (reduced || MOMENT_INFO[detail.name].alwaysStatus) {
      announceQuiet(wordsFor(detail))
    }
    recordStart(detail, reduced, p.sound)
    if (!detail.sample) metMoment(detail.name, "off")
    if (!detail.silent && p.sound && !document.hidden) {
      // The sound engine releases standalone sounds on their own deadlines.
      const handle = playMomentSound(detail.name, volume(detail, place))
      if (replay) return true
      soundOnlyHandle = handle
      if (!handle) {
        finishCurrent(detail)
        return true
      }
      soundOnlyTimer = setTimeout(() => {
        clearSoundOnly(false)
        finishCurrent(detail)
      }, Math.ceil((SOUND_LENGTH[detail.name] + 0.08) * 1000))
    } else if (!replay) {
      finishCurrent(detail)
    }
    return true
  }

  const stage = new Stage(detail, place, reduced, () => {
    if (!replay) return finishCurrent(detail)
    if (detail.delivery && !document.hidden && !cancelling) offerSound()
    suspendAudio()
  })
  if (stage.ended) {
    if (replay) return false
    if (stage.showWords && !detail.sample) announceQuiet(wordsFor(detail))
    dropped([detail], "away")
    finishCurrent(detail)
    return true
  }
  if (!detail.sample) metMoment(detail.name, "seen")
  if (explain(detail)) stage.words?.setAttribute("aria-hidden", "true")
  recordStart(detail, reduced, p.sound)
  stage.start()
  return true
}

function pump() {
  if (busy || document.hidden) return
  const next = queue.shift()
  if (!next) {
    suspendAudio()
    return
  }
  busy = true

  const direct = findPlace(next)
  if (direct) {
    launch(next, direct)
    return
  }

  // Samples must have a visible plate right away.
  if (next.sample) {
    busy = false
    pump()
    return
  }

  // Wait up to 1 second for React to render the card after the live change arrived.
  const deadline = performance.now() + 1000
  looking = next
  const poll = () => {
    pendingLookup = undefined
    looking = undefined
    if (document.hidden) {
      dropped([next], "hidden")
      busy = false
      return
    }
    const found = findPlace(next)
    if (found) {
      launch(next, found)
      return
    }
    if (performance.now() < deadline) {
      looking = next
      pendingLookup = setTimeout(poll, 45)
      return
    }
    // After 1 s: a delivery, live, or streak without a visible card blooms in the middle; every other moment is dropped (sound too).
    if (!mapOpen() && (bloom(next) || next.name === "streak")) {
      launch(next, middlePlace())
    } else {
      dropped([next], "away")
      if (next.delivery) unmatchedDelivery?.(next)
      busy = false
      pump()
    }
  }
  pendingLookup = setTimeout(poll, 35)
}

/** Transfer only unstarted work. Foreground priority may have moved a delivery ahead of a level. */
export function takeWaiting(): MomentDetail[] {
  cancelAnimationFrame(batch)
  batch = 0
  const waiting = queue.splice(0)
  if (looking) {
    waiting.unshift(looking)
    clearPendingLookup()
    busy = false
  }
  // Replay copies its inputs, so hand it the individual events before losing their identities.
  return waiting.flatMap(d => originals.get(d) ?? [d]).sort((a, b) => (arrival.get(a) ?? 0) - (arrival.get(b) ?? 0))
}

// Keep the picture and words together, even when the card is in view.
// Neither the card nor the editor should receive a separate scene or mask.
function presentInbox(detail: MomentDetail) {
  if (!inboxAccess(detail)) {
    metMoment(detail.name, "away")
    return true
  }
  if (detail.name === "wound" && detail.repairCount) return true
  const p = prefs()
  if (!POWER[p.strength]) return launch(detail, middlePlace(), true)
  // Keep a burst on its first presenter so visible and offscreen updates
  // share one reading clock, even when the next card is in a different place.
  if (document.querySelector(".inbox-moment") || (!document.querySelector("[data-inbox-moment]") && findPlace(detail))) {
    captionMoment(detail, illustrateInbox)
  } else {
    const { state, caption, durationMs } = inboxCaption(detail)
    showInboxMoment({ ...detail }, state, caption, durationMs)
  }
  explained.add(detail)
  recordStart(detail, reducedMotion(), p.sound)
  metMoment(detail.name, "seen")
  if (!detail.silent) playMomentSound(detail.name)
  vibrateMoment(detail.name)
  return true
}

/** The caller owns replay order, timing and delivery receipts. Never enter the foreground pump. */
export function playReplay(detail: MomentDetail): boolean {
  if (document.hidden || !document.hasFocus()) return false
  const app = document.querySelector(".app")
  if (!app || app.hasAttribute("data-pending")) return false
  if (detail.captionOnly) {
    captionMoment(detail)
    return true
  }
  const route = parseRoute(where())
  if (detail.project) {
    if (route.at === "w" && route.id !== detail.project) return true
    if (!liveSnapshot().project.some(p => p.id === detail.project)) return true
  }
  const atlas = mapOpen()
  if (app.matches('[data-view="atlas"]') && !atlas) return false
  if (atlas) {
    if (!mapOpen(detail.project)) return true
    const place = findPlace(detail)
    if (place?.map && launch(detail, place, true)) return true
    return launch(detail, mapReplayFallback(detail.project), true)
  }
  if (detail.name === "delivered" && questElement(detail.questId)?.matches(".gq-page")) {
    detail = { ...detail, name: "live" }
  }
  if (inboxCandidate(detail)) return presentInbox(detail)
  const place = findPlace(detail)
  if (place && launch(detail, place, true)) return true
  return launch(detail, middlePlace(), true)
}

/** Triggers a live quest/leader moment through the queue. */
export function triggerMoment(detail: MomentDetail) {
  if (detail.captionOnly) {
    captionMoment(detail)
    return
  }
  if (document.hidden) return dropped([detail], "hidden")
  if (mapOpen(detail.project)) {
    if (detail.delivery) deferred.add(detail)
    // A lookup is still waiting for React. It can be replaced just like the queue head.
    if (looking && mapOpen(looking.project)) {
      queue.unshift(looking)
      clearPendingLookup()
      busy = false
    }
    for (const prior of queue.splice(0)) {
      const chosen = combineMap(prior, detail)
      if (chosen === prior || chosen === detail) dropped([chosen === prior ? detail : prior], "newer")
      else combineCaptions(chosen, prior, detail)
      detail = chosen
    }
    arrival.set(detail, ++serial)
    queue.push(detail)
    if (!busy && !batch) batch = requestAnimationFrame(() => {
      batch = 0
      pump()
    })
    return
  }
  // A different God has no destination on this Atlas and must not delay its queue.
  if (mapOpen()) return dropped([detail], "away")
  if (inboxCandidate(detail)) {
    presentInbox(detail)
    return
  }
  // On its own page a quest goes live in a way of its own.
  if (detail.name === "delivered" && detail.questId && (detail.count ?? 1) === 1 && questElement(detail.questId)?.matches(".gq-page")) detail = { ...detail, name: "live" }
  enqueue(detail)
  pump()
}

/** Immediately plays a moment on the plate of the Effects page, cancelling any previous effect. Says how long it takes in milliseconds. */
export function sampleMoment(name: MomentName, el: HTMLElement | null): number {
  if (!el || document.hidden) return 0
  cancelActive()
  const sampleDetail: MomentDetail = {
    name,
    questN: 7,
    taskN: 2,
    leaderName: "Sable",
    level: 4,
    sample: el,
  }
  const place = findPlace(sampleDetail)
  if (!place) { captionMoment(sampleDetail); return 0 }
  busy = true
  launch(sampleDetail, place)
  return POWER[prefs().strength] === 0 ? SOUND_LENGTH[name] * 1000 + 200 : reducedMotion() ? 3100 : SCENES[name].length * 1000 + 200
}

export function cancelActive(reason?: "foreground-pause") {
  // Inbox owns its reading clock and FIFO after dispatch. Replaying those
  // entries on focus would announce the current caption twice.
  if (reason !== "foreground-pause") clearInboxMoments()
  cancelAnimationFrame(batch)
  batch = 0
  for (const d of [...(looking ? [looking] : []), ...queue]) if (!deferred.has(d)) explain(d)
  queue.length = 0
  clearPendingLookup()
  clearSoundOnly(true)
  cancelling = true
  for (const scene of scenes) scene.end(true)
  cancelling = false
  busy = false
  stopAllSounds(true)
  suspendAudio()
}

// effects.tsx takes waiting work before cancelling on visibility or focus loss.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => cancelActive())
  window.addEventListener("hashchange", () => {
    dropped([...(looking ? [looking] : []), ...queue.splice(0)], "left")
    clearPendingLookup()
    cancelActive()
  })
}

/** Read-only status snapshot useful for verification without retaining extra resources. */
export function engineStatus() {
  return {
    playing: [...scenes].at(-1)?.name ?? "",
    queued: queue.length + Number(!!looking),
    audio: audioState(),
    played: playedLog.slice(),
  }
}
