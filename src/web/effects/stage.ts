/** Loaded with the first moment, see effects.tsx. Stage lifecycle, queue scheduler, card-render retry, masking, reduced motion, and strict cleanup. */
import { captionMoment } from "./caption-queue.ts"
import { liveSnapshot } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { vibrateMoment } from "./feel.ts"
import { mapOpen, mapReplayFallback } from "./map-place.ts"
import { bloom, combineMap, edgeRect, glow, mapDuration, mapWords, volume, type MapBox } from "./map-stage.ts"
import { metMoment, type Missed } from "./met.ts"
import { findPlace, middlePlace, questElement, readLandmarks, visibleBox, writingRects } from "./places.ts"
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
    for (const scene of [...scenes]) if (!scene.stands || scene.place.map) scene.end(!!scene.place.map)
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
  // One art pixel spans two CSS pixels on every display, including Retina.
  readonly ratio = 0.5
  readonly onMap: boolean
  p: Particle[] = []
  done = new Set<string>()
  frames: number[] = []
  eased = 0
  stands = false
  ended = false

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
    this.canvas.setAttribute("aria-hidden", "true")
    this.c = this.canvas.getContext("2d")
    if (this.showWords) {
      this.words = this.box.appendChild(document.createElement("p"))
      this.words.className = "effect-words"
      this.words.setAttribute("role", "status")
      if (place.map) {
        this.words.style.opacity = "0"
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
      const scale = clamp(Math.min(r.width, r.height) / 130, 0.34, 0.52)
      const entrance = this.name === "posted" && !box.wordsWidth && !box.edge
      this.k = entrance ? 0.86 : bloom(this.detail) ? scale * 1.6 : scale
      this.up = entrance ? -22 : 0
      this.mid = [r.left + r.width / 2, r.top + r.height / 2]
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
      const r = el.getBoundingClientRect(), at = `${r.left},${r.top},${r.width},${r.height},${innerWidth},${innerHeight}`
      if (this.seenAt?.el === el && this.seenAt.at === at && this.seenAt.held++ < 15) return true
      this.seenAt = { el, at, held: 0 }
    }
    if (this.look(el)) return true
    this.seenAt = undefined
    return false
  }

  private look(el: Element | null): boolean {
    if (this.place.middle) {
      const all = el?.getBoundingClientRect() ?? null
      if (!all || all.width <= 0 || all.height <= 0) return false
      const tabbar = document.querySelector(".tabbar")
      const tr = tabbar?.getBoundingClientRect()
      const maxBottom = tr && tr.width > 0 && tr.height > 0 ? tr.top : innerHeight
      const w = Math.min(420, innerWidth - 32)
      const h = Math.min(280, Math.max(120, maxBottom - 32))
      const r = new DOMRect((innerWidth - w) / 2, (maxBottom - h) * 0.4, w, h)
      this.rect = r
      this.visible = r
      this.clip = new DOMRect(0, 0, innerWidth, maxBottom)
    } else {
      const box = visibleBox(el)
      if (!box) return false
      this.rect = box.rect
      this.visible = box.visible
      this.clip = box.clip
    }
    const r = this.rect
    this.k = this.place.small
      ? clamp(r.height / 140, 0.35, 0.6)
      : clamp(Math.min(r.width / 300, r.height / 165), 0.65, 1.35)
    // Short quest cards need the crest and title side by side.
    const row = this.name === "posted" && this.detail.questTitle && r.height < 120
      && this.visible.height >= 56 && this.visible.width >= 240
    if (this.name === "posted" && this.words) {
      if (row) this.words.dataset.title = this.detail.questTitle
      else delete this.words.dataset.title
    }
    if (row) this.k = 0.5
    const k = this.k
    const cx = row ? this.visible.left + 60 : r.left + r.width / 2
    const cy = row ? this.visible.top + this.visible.height / 2 : r.top + r.height / 2
    this.mid = [cx, cy]
    this.half = [r.width / 2 / k, r.height / 2 / k]
    this.round = this.place.middle ? 0 : (parseFloat(getComputedStyle(el!).borderTopLeftRadius) || 0) / k
    this.up = this.showWords && !row ? -16 : 0
    this.landmarks = readLandmarks(this.place.middle ? null : el, r, k, this.mid, this.up, this.detail.taskN)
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
    const nextW = Math.max(1, Math.round(nextRight - nextLeft))
    const nextH = Math.max(1, Math.round(nextBottom - nextTop))
    const curW = Math.round(parseFloat(this.canvas.style.width) || 0)
    const curH = Math.round(parseFloat(this.canvas.style.height) || 0)
    const overflowsClip =
      !this.canvas.width ||
      vpLeft + curW > cl.right + 2 ||
      vpTop + curH > cl.bottom + 2
    this.left = nextLeft
    this.right = nextRight
    this.top = nextTop
    this.bottom = nextBottom
    if (this.mapBox) {
      // Reuse the backing store through a pinch. draw() clips the spare pixels.
      if (nextW > curW || nextH > curH) this.size()
    } else if (overflowsClip || Math.abs(nextW - curW) > 2 || Math.abs(nextH - curH) > 2) {
      this.size()
    }
  }

  size() {
    let w = Math.max(1, this.right - this.left)
    let h = Math.max(1, this.bottom - this.top)
    if (this.mapBox) {
      w = Math.max(parseFloat(this.canvas.style.width) || 0, Math.ceil(w / 32) * 32)
      h = Math.max(parseFloat(this.canvas.style.height) || 0, Math.ceil(h / 32) * 32)
    }
    this.canvas.width = Math.ceil(w * this.ratio)
    this.canvas.height = Math.ceil(h * this.ratio)
    this.canvas.style.width = `${this.canvas.width / this.ratio}px`
    this.canvas.style.height = `${this.canvas.height / this.ratio}px`
    if (this.c) this.c.imageSmoothingEnabled = false
  }

  once(key: string, at: number, fn: () => void) {
    if (this.t >= at && !this.done.has(key)) {
      this.done.add(key)
      fn()
    }
  }

  shake(px: number) {
    if (this.stands || this.place.middle || this.place.map) return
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
    const k = this.k * this.ratio
    const r = this.rect
    const x = r.left + this.left
    const y = r.top + this.top
    this.canvas.style.transform = `translate(${x}px, ${y}px)`
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, this.canvas.width, this.canvas.height)
    c.save()
    c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0)
    c.beginPath()
    if (this.mapBox) c.rect(0, 0, this.right - this.left, this.bottom - this.top)
    else c.rect(this.clip.left - x, this.clip.top - y, this.clip.width, this.clip.height)
    c.clip()
    c.setTransform(k, 0, 0, k, (this.mid[0] - x) * this.ratio, (this.mid[1] - y) * this.ratio)
    if (this.mapBox?.edge) {
      c.scale(1 / this.k, 1 / this.k)
      glow(c, this.mapBox.edge, this.detail, this.stands ? 1 : Math.sin(Math.PI * clamp(this.t / this.scene.length)))
    } else {
      this.scene.draw(this, c)
      for (const p of this.p) drawParticle(c, p, this.light)
    }
    c.restore()

    // Never draw over the field where somebody writes (`.write` or active `<form>`).
    const masks = this.mapBox?.masks ?? writingRects()
    if (masks.length) {
      c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0)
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
    const row = el.hasAttribute("data-title")
    const maxW = this.mapBox?.wordsWidth ?? Math.max(80, Math.floor(Math.min(vis.width, cl.width, innerWidth - 16) - 12))
    if (maxW !== this.wordsMaxW || !this.wordsSize[0] || !this.wordsSize[1]) {
      delete el.dataset.srOnly
      el.style.maxWidth = `${maxW}px`
      this.wordsMaxW = maxW
      this.wordsSize = [el.offsetWidth || 160, el.offsetHeight || 32]
    }
    const [wW, wH] = this.wordsSize
    if (this.mapBox) {
      const pt = this.mapBox.edge && !this.stands ? undefined : mapWords(this.rect, cl, masks, wW, wH)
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
    const PAD = 6
    const padY = Math.min(8, Math.max(2, (vis.height - wH) / 2))
    const minY = vis.top + padY
    const maxY = vis.bottom - wH - padY

    const leftBound = Math.max(4, cl.left + 6, vis.left + 4) + wW / 2
    const rightBound = Math.min(innerWidth - 4, cl.right - 6, vis.right - 4) - wW / 2
    const wx = leftBound <= rightBound
      ? clamp(vis.left + vis.width / 2, leftBound, rightBound)
      : vis.left + vis.width / 2
    const wordLeft = wx - wW / 2
    const wordRight = wx + wW / 2

    const overlaps = (yPos: number, m: DOMRect) =>
      wordLeft < m.right + PAD && wordRight > m.left - PAD && yPos < m.bottom + PAD && yPos + wH > m.top - PAD

    const fits = (yPos: number) =>
      yPos >= vis.top + 2 &&
      yPos + wH <= vis.bottom - 2 &&
      yPos >= cl.top + 2 &&
      yPos + wH <= cl.bottom - 2 &&
      !masks.some(m => overlaps(yPos, m))

    let chosenY: number | undefined
    if (vis.width >= 60 && minY <= maxY) {
      const idealY = row ? this.mid[1] - wH / 2 : this.place.small ? minY : clamp(this.mid[1] + (this.up + Math.min(this.half[1] * 0.72, 74)) * this.k, minY, maxY)
      let aboveY = idealY
      for (let i = 0; i <= masks.length; i++) {
        const hit = masks.find(m => overlaps(aboveY, m))
        if (!hit) break
        aboveY = hit.top - PAD - wH
      }
      if (fits(aboveY)) {
        chosenY = aboveY
      } else {
        let belowY = idealY
        for (let i = 0; i <= masks.length; i++) {
          const hit = masks.find(m => overlaps(belowY, m))
          if (!hit) break
          belowY = hit.bottom + PAD
        }
        if (fits(belowY)) {
          chosenY = belowY
        }
      }
    }

    if (chosenY === undefined) {
      el.dataset.srOnly = "true"
      el.style.transform = "translate(0px, 0px)"
      el.style.opacity = "0"
      return
    }

    delete el.dataset.srOnly
    el.style.transform = `translate(-50%, 0) translate(${wx}px, ${chosenY}px)`
    el.style.opacity = this.stands
      ? "1"
      : String(span(this.t, 0.12, 0.36) * (1 - span(this.t, this.scene.length - 0.35, this.scene.length)))
  }

  start() {
    if (this.ended) return
    if (!this.detail.silent) this.sound = playMomentSound(this.name, volume(this.detail, this.place))
    vibrateMoment(this.name)
    if (this.stands) {
      this.showStill()
    } else {
      this.run()
    }
  }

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

    if (this.place.map) {
      // No animation loop for a still. The camera writes its transform on the world layer.
      const observer = new MutationObserver(scheduleRepaint)
      const map = this.place.find()?.closest(".atlas-map, .atlas-city-view")
      if (map) observer.observe(map, { subtree: true, attributes: true, childList: true, characterData: true })
      window.visualViewport?.addEventListener("resize", scheduleRepaint)
      window.visualViewport?.addEventListener("scroll", scheduleRepaint)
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
    const loop = (at: number) => {
      if (this.ended) return
      try {
        const ms = at - last
        last = at
        if (!this.measure()) {
          if (this.place.map) return this.end(true)
          // The card may be on its way to another place on the board.
          this.lost ??= at
          if (at - this.lost > 400) return this.end()
          this.next = requestAnimationFrame(loop)
          return
        }
        this.lost = undefined
        this.syncBounds()
        if (ms > 0) this.frames.push(ms)
        const rate = this.mapBox ? this.scene.length / mapDuration(this.detail, this.scene.length, this.mapBox.edge) : 1
        for (let left = Math.min(Math.max(0, ms), 200) * rate / 1000; left > 1e-4; left -= 1 / 60) {
          this.step(Math.min(left, 1 / 60))
        }
        this.ease()
        this.draw()
        if (this.t >= this.scene.length) {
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
      existing.report = (existing.report === true && detail.report === true) || undefined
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

/** The caller owns replay order, timing and delivery receipts. Never enter the foreground pump. */
export function playReplay(detail: MomentDetail): boolean {
  if (document.hidden || !document.hasFocus()) return false
  const app = document.querySelector(".app")
  if (!app || app.hasAttribute("data-pending")) return false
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
  const place = findPlace(detail)
  if (place && launch(detail, place, true)) return true
  return launch(detail, middlePlace(), true)
}

/** Triggers a live quest/leader moment through the queue. */
export function triggerMoment(detail: MomentDetail) {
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

export function cancelActive() {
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
  window.addEventListener("pagehide", cancelActive)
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
