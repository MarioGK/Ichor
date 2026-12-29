/** Loaded with the first moment, see effects.tsx. Stage lifecycle, queue scheduler, card-render retry, masking, reduced motion, and strict cleanup. */
import { authorizedReaction, cancelReactions, keepArrival, keepMilestone, paintReaction, playingReaction, reactionCard, reactOnNotice, supersede } from "./reaction-route.ts"
import { captionMoment, chatSceneAllowed, queueGodCaption } from "./caption-queue.ts"
import { readGlide } from "../game/glide.ts"
import { boardImpact } from "./impact-board.ts"
import { localImpact } from "./impact-local.ts"
import { detailImpact } from "./impact-detail.ts"
import { departureHeight } from "./impact-departure.ts"
import { chatImpact, rememberChatBar, getChatBarSnapshot } from "./impact-chat.ts"
import { startImpact, IMPACT_COLORS, type ImpactScene } from "./impact.ts"
import { contextual, destination, confirmed, type Destination } from "./impact-route.ts"
import { captionParts } from "./captions.ts"
import { projectHeard, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { vibrateMoment } from "./feel.ts"
import { showInboxMoment, clearInboxMoments, illustrateInbox } from "./inbox-moment.ts"
import { inboxAccess, inboxCandidate, inboxCaption } from "./inbox-routing.ts"
import { metMoment, type Missed } from "./met.ts"
import { findPlace, readLandmarks, visibleBox } from "./places.ts"
import { cardMasks, clearPosition, focalSpace } from "./stage-space.ts"
import { POWER, prefs, reducedMotion, subscribePrefs } from "./prefs.ts"
import { announceQuiet, offerSound } from "./say.ts"
import { clamp, drawParticle, dropStamps, SCENES, span, type BurstOpts, type Scene, type StageView } from "./scenes.ts"
import { audioState, playImpactCue, playMomentSound, SOUND_LENGTH, stopAllSounds, suspendAudio, type ActiveSound } from "./sound.ts"
import { MOMENT_INFO, wordsFor, type Landmarks, type MomentDetail, type MomentName, type Particle, type ParticleKind, type Place } from "./types.ts"

const TAU = Math.PI * 2
const R = (a = 1, b?: number) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a))

const scenes = new Set<Stage>()
let stagePrefs = prefs()
subscribePrefs(() => {
  const previous = stagePrefs
  stagePrefs = prefs()
  // Recording the one-time sound offer can happen between mounting a delivery
  // and its first frame. Only playback settings should interrupt that frame.
  if (previous.strength === stagePrefs.strength && previous.anyway === stagePrefs.anyway &&
      previous.sound === stagePrefs.sound && previous.volume === stagePrefs.volume) return
  cancelReactions()
  impact?.end(true)
  if (POWER[prefs().strength] === 0) {
    clearInboxMoments()
    for (const scene of [...scenes]) scene.end(true)
  }
})

// --- Active stage ---

class Stage implements StageView {
  readonly name: MomentName
  readonly scene: Scene
  place: Place
  readonly detail: MomentDetail
  readonly showWords: boolean
  readonly light: boolean

  t = 0
  power: number
  // Base resolution is independent of device pixel density.
  readonly ratio = 0.5
  p: Particle[] = []
  done = new Set<string>()
  frames: number[] = []
  eased = 0
  stands = false
  ended = false

  private stopWatching?: () => void
  private plateShake?: Animation
  private masks: DOMRect[] = []
  private focal?: DOMRect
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
    this.power = POWER[prefs().strength]
    this.showWords = !detail.captionQueued && (reduced || MOMENT_INFO[detail.name].alwaysStatus)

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
      this.words.textContent = wordsFor(detail)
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
    this.rect = box.rect
    this.visible = box.visible
    this.clip = box.clip
    const v = this.visible
    this.caption = undefined
    this.masks = cardMasks(this.clip)
    this.focal = focalSpace(v, this.masks, 156)
    // Keep the combined crest and title only where the whole strip fits.
    if (this.words && this.name === "posted" && this.detail.questTitle) {
      const strip = v.height < 120 && v.height >= 64 && v.width >= 240
        && clearPosition(v, v, this.masks, v.width - 12, 56, true)
      if (strip) {
        this.words.dataset.title = this.detail.questTitle
        this.focal = new DOMRect(strip.x + 18, strip.y, 56, 56)
      } else delete this.words.dataset.title
      this.wordsMaxW = 0
    }
    const focus = this.focal ?? v
    const k = this.k = clamp(focus.width / 110, 0.26, 1.4)
    this.mid = [focus.left + focus.width / 2, focus.top + focus.height / 2]
    this.half = [v.width / 2 / k, v.height / 2 / k]
    this.round = (parseFloat(getComputedStyle(el!).borderTopLeftRadius) || 0) / k
    this.up = 0
    this.landmarks = readLandmarks(el, v, k, this.mid, this.up, this.detail.taskN)
    this.syncSigil()
    return true
  }

  private syncBounds() {
    const r = this.rect
    const cl = this.clip
    const side = 96 * this.k
    const [x, y] = this.mid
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
    const width = Math.ceil(w * this.ratio), height = Math.ceil(h * this.ratio)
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
    this.plateShake?.cancel()
    this.plateShake = el.animate(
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
    this.scene.tick(this)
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
    const masks = this.masks
    if (!this.focal) {
      if (this.words) this.positionWords(masks)
      return
    }
    c.save()
    c.setTransform(this.k * sx, 0, 0, this.k * sy, (this.mid[0] - x) * sx, (this.mid[1] - y) * sy)
    this.scene.draw(this, c)
    for (const p of this.p) drawParticle(c, p, this.light)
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
    const cl = this.clip
    const vis = this.visible
    const maxW = Math.max(80, Math.floor(Math.min(vis.width, cl.width, innerWidth - 16) - 12))
    if (maxW !== this.wordsMaxW || !this.wordsSize[0] || !this.wordsSize[1]) {
      delete el.dataset.srOnly
      el.style.maxWidth = `${maxW}px`
      this.wordsMaxW = maxW
      this.wordsSize = [el.offsetWidth || 160, el.offsetHeight || 32]
    }
    const [wW, wH] = this.wordsSize
    if (this.caption === undefined) {
      const combined = el.hasAttribute("data-title")
      const keepClear = this.focal && !combined ? [...masks, this.focal] : masks
      const anchor = this.focal ?? vis
      this.caption = clearPosition(anchor, vis, keepClear, wW, wH, combined) ?? clearPosition(anchor, cl, keepClear, wW, wH) ?? null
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

  start(replay: boolean) {
    if (this.ended) return
    // The target can stay put while a composer grows or a control opens over it.
    const invalidate = () => {
      this.seenAt = undefined
      if (this.stands) this.repaint?.()
    }
    const observer = new MutationObserver(records => {
      // The countdown scales inside a fixed track. Its ticks cannot move a
      // control, and rebuilding every text mask on every tick stalls replay.
      if (records.some(r => r.attributeName !== "style" || !(r.target instanceof Element) ||
          !r.target.hasAttribute("data-god-caption-countdown"))) invalidate()
    })
    observer.observe(document.body, {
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
    if (!this.detail.silent) this.sound = playMomentSound(this.name)
    if (!this.detail.sample) vibrateMoment(this.name)
    if (this.stands) {
      this.showStill()
    } else {
      this.run(replay)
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

  private run(replay: boolean) {
    let last = performance.now()
    let progress = 0
    const loop = (at: number) => {
      if (this.ended) return
      try {
        const ms = at - last
        last = at
        if (!this.measure()) {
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
        const { length } = this.scene
        progress = Math.min(1, progress + clamp(ms, 0, 200) / 1000 / length)
        const target = progress * length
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
    // The foreground gate has already opened. Draw the first replay frame
    // after mount, before waiting for a background tab's frame clock to resume.
    if (replay) queueMicrotask(() => loop(performance.now()))
    else this.next = requestAnimationFrame(loop)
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
    this.plateShake?.cancel()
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
      this.sound.stop(cutShort)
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
let busy = false
/** The moment whose card is being looked for. */
let looking: MomentDetail | undefined
const queue: MomentDetail[] = []
const arrival = new WeakMap<MomentDetail, number>()
let serial = 0
const playedLog: { at: number; name: MomentName; questId?: string; still: boolean; sound: boolean }[] = []

function recordStart(detail: MomentDetail, still: boolean, sound: boolean) {
  if (detail.delivery && detail.questIds) detail.onPresented?.(detail.questIds)
  playedLog.push({ at: performance.now(), name: detail.name, questId: detail.questId, still, sound: sound && !detail.silent })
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
const originals = new WeakMap<MomentDetail, MomentDetail[]>()
function combineCaptions(target: MomentDetail, a: MomentDetail, b: MomentDetail) {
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
    const covered = explain(d)
    if (covered && why === "away" && d.delivery && d.questIds) d.onPresented?.(d.questIds)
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
    const existing = !detail.reaction && !detail.impact && queue.find(q => q.name === detail.name && !q.impact && !q.reaction)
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

function launch(detail: MomentDetail, place: Place | null, replay = false): boolean {
  const p = prefs()
  const visual = POWER[p.strength] > 0
  const reduced = reducedMotion()

  if (!visual) {
    // Strength "none": no picture, no canvas, sound still plays if on, and status words still announce if required.
    if (!detail.captionQueued && (reduced || MOMENT_INFO[detail.name].alwaysStatus)) {
      announceQuiet(wordsFor(detail))
    }
    recordStart(detail, reduced, p.sound)
    if (!detail.sample) metMoment(detail.name, "off")
    if (!detail.silent && p.sound && !document.hidden) {
      // The sound engine releases standalone sounds on their own deadlines.
      const handle = playMomentSound(detail.name)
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

  if (!place) return false
  impact?.box.removeAttribute("id")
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
  stage.start(replay)
  return true
}

/** Keep both detector facts, but only one picture for each paired transition. */
function noticeOnly(d: MomentDetail) {
  return (d.name === "passed" && !d.stateLabel && !d.sample) ||
    (d.name === "wound" && d.repairCount)
}

let impact: { detail: MomentDetail; name: MomentName; box: HTMLElement; end: (cut: boolean) => void } | undefined

function sceneAt(d: MomentDetail, target: Destination): ImpactScene | null {
  if (!d.questId) return null
  if (target.surface === "quest") return detailImpact(d, target.root) ?? localImpact(d, target)
  // Native board and chat scenes look the card up again inside their root.
  // Pin ambiguous copies to the selected endpoint instead.
  const copies = target.root.querySelectorAll(
    `[data-quest="${CSS.escape(d.questId)}"]:is(.gb-row,.gb-win-item,.gchat-qrow,.gchat-qcard)`)
  if (copies.length !== 1 || copies[0] !== target.card) return localImpact(d, target)
  if (target.surface === "board") {
    if (d.name === "delivered" || d.name === "live") {
      const source = readGlide(target.root, d.questId)?.sigil
      const pane = visibleBox(target.pane)?.visible
      if (!source || !pane || !(source.cx >= pane.left && source.cx <= pane.right &&
        source.cy >= pane.top && source.cy <= pane.bottom)) return localImpact(d, target)
    }
    return boardImpact(d, target.root) ?? localImpact(d, target)
  }
  const facts = d.impact
  const chat = chatImpact({
    ...d, ...facts,
    prevProgress: facts?.fromPct === undefined ? undefined : facts.fromPct / 100,
    nextProgress: facts?.toPct === undefined ? undefined : facts.toPct / 100,
  }, target.root)
  const height = departureHeight(d)
  const from = facts?.fromPct
  if (!chat) return localImpact(d, target)
  if (chat.index !== 8 || !height || from === undefined || !d.questId || getChatBarSnapshot(d.questId)) return chat
  return {
    ...chat,
    draw(frame) {
      if (frame.t < .34) {
        const r = target.card.getBoundingClientRect()
        const width = r.width * (1 - from / 100)
        frame.ctx.fillStyle = IMPACT_COLORS.mint
        frame.ctx.fillRect(r.right - width, r.bottom - height, width * frame.t / .34, height)
      }
      chat.draw(frame)
    },
  }
}

function compact(d: MomentDetail, replay: boolean, target?: HTMLElement) {
  const covered = explain(d)
  if (target) paintReaction(d, target)
  else if (covered) reactOnNotice(d)
  recordStart(d, reducedMotion(), !!target && !d.captionOnly && prefs().sound)
  metMoment(d.name, target ? "seen" : "away")
  if (target && !d.captionOnly) {
    if (!d.silent) playMomentSound(d.name)
    vibrateMoment(d.name)
  }
  if (!replay) finishCurrent(d)
  else if (d.delivery) offerSound()
  return true
}

function present(d: MomentDetail, replay: boolean, last = replay): boolean {
  const local = d.reaction && !d.sample
  if (!chatSceneAllowed(d) || (local && !authorizedReaction(d))) {
    if (!replay) finishCurrent(d)
    return true
  }
  // Replay and scenes queued before chat mounted can miss the early handoff.
  // Mark the individual occurrences too, so a lookup retry cannot enqueue them again.
  const events = originals.get(d) ?? [d]
  for (const event of events) {
    if (!event.captionQueued && queueGodCaption(event).captionQueued) event.captionQueued = true
  }
  if (events.some(event => event.captionQueued)) d.captionQueued = true
  if (!POWER[prefs().strength]) {
    if (!d.captionOnly) return launch(d, null, replay)
    if (!replay) finishCurrent(d)
    return presentCaptionOnly(d)
  }
  const target = d.captionOnly ? undefined : destination(d)
  if (target && !reducedMotion() && (!local || target.card.dataset.state === questHeard(d.questId!)?.state)) {
    const detail: MomentDetail = target.surface === "quest" && d.name === "delivered" && confirmed(d)
      ? { ...d, name: "live" } : d
    const scene = sceneAt(detail, target)
    if (scene) {
      runImpact(detail, target, scene, replay)
      return true
    }
    if (!local) return false
  }
  if (local) {
    const card = reactionCard(d)
    // A matching card can still show the previous task snapshot.
    if (!last && (!card || target === null)) return false
    return compact(d, replay, card)
  }
  if (target === null) return false
  const place = target ? { find: () => destination(d)?.card ?? null } : findPlace(d)
  return !!place && launch(d, place, replay)
}

function runImpact(detail: MomentDetail, target: Destination & { clip?: DOMRect }, scene: ImpactScene, replay: boolean) {
  impact?.end(true)
  const sounds: ActiveSound[] = []
  const host = document.createElement("div")
  host.className = "effect-scene"
  host.dataset.name = detail.name
  host.dataset.questId = detail.questId
  host.dataset.impact = String(scene.index)
  host.setAttribute("aria-hidden", "true")
  for (const generic of scenes) generic.box.removeAttribute("id")
  host.id = "effect"
  document.documentElement.append(host)
  let stop: (() => void) | undefined
  let ended = false
  const end = (cut: boolean) => {
    if (ended) return
    ended = true
    impact = undefined
    stop?.()
    host.remove()
    if (cut) for (const sound of sounds) sound.stop(true)
    if (!replay) finishCurrent(detail)
    else {
      if (detail.delivery && !document.hidden && !cancelling) offerSound()
      suspendAudio()
    }
  }
  impact = { detail, name: detail.name, box: host, end }
  recordStart(detail, false, prefs().sound)
  metMoment(detail.name, "seen")
  if (!explain(detail)) announceQuiet(wordsFor(detail))
  vibrateMoment(detail.name)
  let cachedPaneClip: DOMRect | null = target.clip ?? null
  let lastProgress = ""
  const current = (force: boolean) => {
    if (document.hidden || reducedMotion() || !document.hasFocus()) return
    if (detail.reaction && !authorizedReaction(detail)) return
    if (!force && target.card.isConnected && target.pane.isConnected && target.endpoint.isConnected) {
      const q = detail.questId ? questHeard(detail.questId) : undefined
      if (q && !q.report && target.card.dataset.state === q.state) return target
    }
    const next = destination(detail)
    if (!next || next.pane !== target.pane || next.surface !== target.surface) return
    return next
  }
  stop = startImpact({
    index: scene.index,
    replay,
    get boardCard() { return target.surface === "board" ? target.card : undefined },
    bounds: clip => scene.bounds?.(clip) ?? null,
    cleanup: () => scene.cleanup(),
    draw(frame) {
      try {
        const dirty = !frame.cache || frame.cache.isDirty()
        const next = current(dirty)
        if (!next) {
          end(true)
          if (detail.reaction && !document.hidden && document.hasFocus()) reactOnNotice(detail)
          return
        }
        if (next.root !== target.root || next.card !== target.card || next.endpoint !== target.endpoint) {
          const replacement = sceneAt(detail, next)
          if (!replacement || replacement.index !== scene.index) {
            replacement?.cleanup()
            return end(true)
          }
          scene.cleanup()
          scene = replacement
          target = next
          cachedPaneClip = next.clip ?? null
          frame.cache?.invalidate()
        }
        const canvas = frame.ctx.canvas
        if (canvas.parentNode !== host) host.append(canvas)
        if (dirty || !cachedPaneClip) {
          cachedPaneClip = next.clip ?? visibleBox(target.pane)?.visible ?? null
        }
        const clip = cachedPaneClip
        if (!clip) return end(true)
        frame.ctx.beginPath()
        frame.ctx.rect(clip.x, clip.y, clip.width, clip.height)
        frame.ctx.clip()
        // Measure after sibling movement, cached across frames until scroll/resize/DOM change.
        let fallbackNeighbours: DOMRect[] | undefined
        const adjacent = () => {
          if (target.surface === "board") return [] // already included by cardMasks
          if (frame.cache) return frame.cache.adjacent(target.pane, target.card, clip)
          if (fallbackNeighbours) return fallbackNeighbours
          fallbackNeighbours = []
          for (const other of target.pane.querySelectorAll(".gb-row,.gb-win-item,.gchat-qrow,.gchat-qcard,.gchat-msg")) {
            if (other === target.card || other.contains(target.card)) continue
            const r = other.getBoundingClientRect()
            if (r.bottom > clip.top && r.top < clip.bottom) fallbackNeighbours.push(r)
          }
          return fallbackNeighbours
        }
        const masks = () => [
          ...(frame.masks?.() ?? []),
          ...adjacent(),
          ...(frame.cache
            ? frame.cache.captions()
            : Array.from(document.querySelectorAll("[data-effect-caption]"), el => el.getBoundingClientRect())),
        ]
        // Read adjacent rects before scene.draw writes any inline transform/text styles.
        const adjRects = adjacent()
        // Update progress after layout reads and before scene.draw so canvas text probes see current frame.t.
        const nextProgress = frame.t.toFixed(4)
        if (nextProgress !== lastProgress) {
          lastProgress = nextProgress
          host.dataset.progress = nextProgress
        }
        scene.draw({ ...frame, clip, masks })
        const clearRects = frame.cache?.isDirty() ? adjacent() : adjRects
        for (const r of clearRects) frame.ctx.clearRect(r.left, r.top, r.width, r.height)
      } catch (error) {
        console.error("Quest impact failed", error)
        end(true)
      }
    },
  }, target.pane, (index, hit) => {
    if (detail.silent || !current(true)) return
    const handle = playImpactCue(index, hit)
    if (handle) sounds.push(handle)
  }, () => end(!current(true)))
}

function pump() {
  if (busy || document.hidden) return
  const next = queue.shift()
  if (!next) {
    suspendAudio()
    return
  }
  busy = true

  // Live emits before React flushes the changed rows. Do not start on
  // yesterday's meter or on a card about to move into another group.
  if (((!next.reaction && !contextual(next)) || !POWER[prefs().strength]) && present(next, false)) return

  // Samples must have a visible plate right away.
  if (next.sample) {
    busy = false
    pump()
    return
  }

  // Wait up to 1 second for React to render the card after the live change arrived.
  const deadline = performance.now() + (next.reaction && !next.delivery ? 220 : 1000)
  looking = next
  const poll = () => {
    pendingLookup = undefined
    looking = undefined
    if (document.hidden) {
      dropped([next], "hidden")
      busy = false
      return
    }
    const last = performance.now() >= deadline
    if (present(next, false, last)) return
    if (!last) {
      looking = next
      pendingLookup = setTimeout(poll, 45)
      return
    }
    dropped([next], "away")
    finishCurrent(next)
  }
  pendingLookup = setTimeout(poll, 35)
}

/** Transfer only unstarted work. Foreground priority may have moved a delivery ahead of a level. */
export function takeWaiting(): MomentDetail[] {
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
  if (!POWER[p.strength]) return launch(detail, null, true)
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

function presentCaptionOnly(detail: MomentDetail) {
  if (detail.captionQueued || !chatSceneAllowed(detail)) return true
  if (detail.project) {
    const route = parseRoute(where())
    if (route.at === "w" && route.id !== detail.project) return true
    if (!projectHeard(detail.project)) return true
  }
  if (prefs().strength === "none") {
    if (detail.questId && !questHeard(detail.questId)) return true
    announceQuiet(detail.stateLabel ? captionParts(detail).text : wordsFor(detail))
  } else {
    captionMoment(detail)
  }
  return true
}

const replacingPage = new WeakMap<HTMLElement, number>()

/** The caller owns replay order, timing and delivery receipts. Never enter the foreground pump. */
export function playReplay(detail: MomentDetail, lookupUntil = 0): boolean {
  interruptSamples()
  if (document.hidden || !document.hasFocus()) return false
  const app = document.querySelector(".app")
  if (!app || app.hasAttribute("data-pending")) return false
  // A reconnect can reach a warm stage before React replaces the active quest.
  // Give that commit the same bounded second as a foreground delivery.
  if (detail.delivery && detail.impact?.confirmedLive && detail.questId) {
    const page = document.querySelector<HTMLElement>(".gq-page")
    if (page?.dataset.quest === detail.questId && page.dataset.state !== "delivered" &&
        questHeard(detail.questId)?.state === "delivered") {
      const deadline = replacingPage.get(page) ?? performance.now() + 1000
      replacingPage.set(page, deadline)
      if (performance.now() < deadline) return false
    }
  }
  if (detail.captionOnly && !detail.reaction) return presentCaptionOnly(detail)
  if (noticeOnly(detail)) {
    captionMoment(detail)
    return true
  }
  const route = parseRoute(where())
  if (detail.project) {
    if (route.at === "w" && route.id !== detail.project) return true
    if (!projectHeard(detail.project)) return true
  }
  if (inboxCandidate(detail)) return detail.captionOnly ? presentCaptionOnly(detail) : presentInbox(detail)
  if (detail.reaction) {
    if (keepMilestone(impact?.detail, detail) || supersede(detail)) { explain(detail); return true }
    if (impact && impact.detail.questId === detail.questId) impact.end(true)
  }
  const waiting = detail.impact?.confirmedLive && performance.now() < lookupUntil
  if (!present(detail, true, !waiting)) {
    if (waiting) return false
    dropped([detail], "away")
    recordStart(detail, reducedMotion(), false)
  }
  return true
}

/** Triggers a live quest/leader moment through the queue. */
export function triggerMoment(detail: MomentDetail) {
  interruptSamples()
  if (detail.captionOnly && !detail.reaction) {
    presentCaptionOnly(detail)
    return
  }
  if (noticeOnly(detail)) {
    captionMoment(detail)
    return
  }
  if (document.hidden) return dropped([detail], "hidden")
  if (inboxCandidate(detail)) {
    if (detail.captionOnly) presentCaptionOnly(detail)
    else presentInbox(detail)
    return
  }
  if (detail.name === "delivered" && detail.impact?.confirmedLive && detail.questId) {
    rememberChatBar(detail.questId)
  }
  if (detail.reaction) {
    if (!authorizedReaction(detail)) return
    if (keepMilestone(looking, detail) || keepMilestone(impact?.detail, detail) ||
        queue.some(prior => keepMilestone(prior, detail))) {
      explain(detail)
      return
    }
    const arrival = looking && keepArrival(looking, detail) ? looking : queue.find(d => keepArrival(d, detail))
    if (supersede(detail) || arrival) {
      if (arrival && !arrival.captionQueued) {
        // A posted row may already be planning by its very first commit.
        arrival.stateLabel = detail.stateLabel
        arrival.stateExplanation = detail.stateExplanation
        arrival.impact = detail.impact
        return
      }
      explain(detail)
      return
    }
    if (looking?.reaction && looking.questId === detail.questId && !looking.delivery) {
      clearPendingLookup()
      busy = false
    }
    for (let i = queue.length - 1; i >= 0; i--) {
      const prior = queue[i]!
      if (prior.reaction && prior.questId === detail.questId && !prior.delivery) queue.splice(i, 1)
    }
    if (impact && impact.detail.questId === detail.questId) impact.end(true)
  }
  enqueue(detail)
  pump()
}

const interrupts = new Set<() => void>()
let sample: { root: HTMLElement; stop: () => void } | undefined

export function subscribeSampleInterrupt(fn: () => void): () => void {
  interrupts.add(fn)
  return () => { interrupts.delete(fn) }
}

function interruptSamples() {
  sample?.stop()
  // Play all can also be between two previews.
  for (const fn of interrupts) fn()
}

/** The release function belongs to this run only, even when the plate is reused. */
export function claimSample(root: HTMLElement, stop: () => void) {
  if (document.hidden || busy || playingReaction() || impact || looking || queue.length || [...scenes].some(s => !s.detail.sample)) return null
  sample?.stop()
  const owner = { root, stop }
  sample = owner
  return () => { if (sample === owner) sample = undefined }
}

export function stopSample(plate: HTMLElement | null) {
  if (plate && sample?.root === plate) sample.stop()
}

/** A catalogue sample never enters the live queue or owns its sound-only timer. */
export function sampleMoment(name: MomentName, el: HTMLElement | null): number {
  if (!el) return 0
  let stage: Stage | undefined
  let sound: ActiveSound | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const release = claimSample(el, () => {
    clearTimeout(timer)
    sound?.stop(true)
    stage?.end(true)
    release?.()
  })
  if (!release) return 0
  const sampleDetail: MomentDetail = {
    name,
    questN: 7,
    taskN: 2,
    leaderName: "Sable",
    level: 4,
    sample: el,
  }
  const place = findPlace(sampleDetail)
  if (!place) { release(); return 0 }
  if (!POWER[prefs().strength]) {
    const duration = SOUND_LENGTH[name] * 1000 + 200
    sound = playMomentSound(name)
    timer = setTimeout(release, duration)
    return duration
  }
  const still = reducedMotion()
  stage = new Stage(sampleDetail, place, still, release)
  if (stage.ended) { release(); return 0 }
  stage.start(false)
  return still ? 3100 : SCENES[name].length * 1000 + 200
}

export function cancelActive(reason?: "foreground-pause") {
  cancelReactions()
  sample?.stop()
  // Inbox owns its reading clock and FIFO after dispatch. Replaying those
  // entries on focus would announce the current caption twice.
  if (reason !== "foreground-pause") clearInboxMoments()
  for (const d of [...(looking ? [looking] : []), ...queue]) explain(d)
  queue.length = 0
  clearPendingLookup()
  clearSoundOnly(true)
  cancelling = true
  impact?.end(true)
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
    playing: impact?.name ?? playingReaction() ?? [...scenes].at(-1)?.name ?? "",
    queued: queue.length + Number(!!looking),
    audio: audioState(),
    played: playedLog.slice(),
  }
}
