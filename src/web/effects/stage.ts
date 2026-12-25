/** Stage lifecycle, queue scheduler, card-render retry, masking, reduced motion, and strict cleanup. */
import { findPlace, middlePlace, readLandmarks, seen, writingRects } from "./places.ts"
import { isLightTheme, POWER, prefs, reducedMotion, savePrefs, subscribePrefs } from "./prefs.ts"
import { clamp, drawParticle, dropStamps, SCENES, span, type BurstOpts, type Scene, type StageView } from "./scenes.ts"
import { audioState, playMomentSound, SOUND_LENGTH, stopAllSounds, suspendAudio, type ActiveSound } from "./sound.ts"
import { MOMENT_INFO, wordsFor, type Landmarks, type MomentDetail, type MomentName, type Particle, type ParticleKind, type Place } from "./types.ts"

const TAU = Math.PI * 2
const R = (a = 1, b?: number) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a))

// --- Live status & offer state consumed by <Feast /> ---

let offerVisible = false
let quietStatus: { text: string; key: number } | undefined
let quietTimer: ReturnType<typeof setTimeout> | undefined
const uiListeners = new Set<() => void>()
const notifyUi = () => {
  for (const f of uiListeners) f()
}

export const subscribeFeastUi = (f: () => void) => {
  uiListeners.add(f)
  return () => {
    uiListeners.delete(f)
  }
}

let cachedUi = { offer: false, status: undefined as typeof quietStatus }
export function feastUiSnapshot() {
  if (cachedUi.offer !== offerVisible || cachedUi.status !== quietStatus) {
    cachedUi = { offer: offerVisible, status: quietStatus }
  }
  return cachedUi
}

function announceQuiet(text: string) {
  if (quietTimer !== undefined) clearTimeout(quietTimer)
  quietStatus = { text, key: Date.now() }
  notifyUi()
  quietTimer = setTimeout(() => {
    quietTimer = undefined
    quietStatus = undefined
    notifyUi()
  }, 3200)
}

function maybeShowOffer() {
  const p = prefs()
  if (p.offered || p.sound || offerVisible) return
  offerVisible = true
  notifyUi()
}

export function dismissOffer(turnOn: boolean) {
  offerVisible = false
  savePrefs(turnOn ? { sound: true, offered: true } : { offered: true })
  notifyUi()
}

// Hide offer automatically if sound is enabled or dismissed from Settings / another tab.
subscribePrefs(() => {
  const p = prefs()
  if (offerVisible && (p.offered || p.sound)) {
    offerVisible = false
    notifyUi()
  }
  if (active && POWER[p.strength] === 0 && !active.stands) {
    active.end()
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
  ratio: number
  p: Particle[] = []
  done = new Set<string>()
  frames: number[] = []
  eased = 0
  stands = false
  ended = false

  rect!: DOMRect
  k = 1
  mid: [number, number] = [0, 0]
  half: [number, number] = [150, 90]
  round = 15
  up = 0
  left = 0
  right = 0
  top = 0
  landmarks!: Landmarks
  sigilUrl?: string
  sigil?: HTMLImageElement

  box: HTMLDivElement
  canvas: HTMLCanvasElement
  c: CanvasRenderingContext2D | null
  words?: HTMLParagraphElement

  next = 0
  ending?: ReturnType<typeof setTimeout>
  sound?: ActiveSound
  leave?: () => void
  private onDone: () => void

  constructor(detail: MomentDetail, place: Place, reduced: boolean, onDone: () => void) {
    this.name = detail.name
    this.scene = SCENES[detail.name]
    this.place = place
    this.detail = detail
    this.onDone = onDone
    this.light = isLightTheme()
    this.stands = reduced
    this.ratio = Math.min(2, devicePixelRatio || 1)
    this.power = POWER[prefs().strength] * (place.small ? 0.55 : 1)
    this.showWords = reduced || MOMENT_INFO[detail.name].alwaysStatus

    this.box = document.createElement("div")
    this.box.id = "effect"
    this.box.dataset.name = detail.name
    if (this.light) this.box.dataset.theme = "light"
    if (reduced) this.box.dataset.still = "true"
    this.canvas = this.box.appendChild(document.createElement("canvas"))
    this.canvas.setAttribute("aria-hidden", "true")
    this.c = this.canvas.getContext("2d")
    if (this.showWords) {
      this.words = this.box.appendChild(document.createElement("p"))
      this.words.className = "effect-words"
      this.words.setAttribute("role", "status")
      this.words.textContent = wordsFor(detail)
    }
    document.documentElement.append(this.box)
    if (!this.measure()) {
      this.box.remove()
      this.ended = true
      return
    }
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

  measure(): boolean {
    const el = this.place.find()
    const all = this.place.middle ? el?.getBoundingClientRect() ?? null : seen(el)
    if (!all || all.width <= 0 || all.height <= 0) return false
    let r = all
    if (this.place.middle) {
      const w = Math.min(420, innerWidth - 32)
      const h = Math.min(280, innerHeight - 32)
      r = new DOMRect((innerWidth - w) / 2, (innerHeight - h) * 0.4, w, h)
    }
    this.rect = r
    this.k = this.place.small
      ? clamp(r.height / 140, 0.35, 0.6)
      : clamp(Math.min(r.width / 300, r.height / 165), 0.65, 1.35)
    const k = this.k
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    this.mid = [cx, cy]
    this.half = [r.width / 2 / k, r.height / 2 / k]
    this.round = this.place.middle ? 22 / k : (parseFloat(getComputedStyle(el!).borderTopLeftRadius) || 14) / k
    this.up = this.showWords ? -16 : 0
    this.landmarks = readLandmarks(this.place.middle ? null : el, r, k, this.mid, this.up, this.detail.taskN)
    this.syncSigil()
    return true
  }

  private syncBounds() {
    const r = this.rect
    const side = 96 * this.k
    const nextLeft = Math.max(0, r.left - side) - r.left
    const nextRight = Math.min(innerWidth, r.right + side) - r.left
    const nextTop = -Math.min(100 * this.k, r.top)
    const nextW = Math.max(1, Math.round(nextRight - nextLeft))
    const nextH = Math.max(1, Math.round(r.height - nextTop + 130 * this.k))
    const curW = Math.round(this.right - this.left)
    const curH = Math.round(parseFloat(this.canvas.style.height) || 0)
    this.left = nextLeft
    this.right = nextRight
    this.top = nextTop
    if (Math.abs(nextW - curW) > 2 || Math.abs(nextH - curH) > 2 || !this.canvas.width) {
      this.size()
    }
  }

  size() {
    const w = Math.max(1, this.right - this.left)
    const h = Math.max(1, this.rect.height - this.top + 130 * this.k)
    this.canvas.style.width = `${w}px`
    this.canvas.style.height = `${h}px`
    this.canvas.width = Math.round(w * this.ratio)
    this.canvas.height = Math.round(h * this.ratio)
  }

  once(key: string, at: number, fn: () => void) {
    if (this.t >= at && !this.done.has(key)) {
      this.done.add(key)
      fn()
    }
  }

  shake(px: number) {
    if (this.stands || this.place.middle) return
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
    const k = this.k * this.ratio
    const r = this.rect
    const x = r.left + this.left
    const y = r.top + this.top
    this.canvas.style.transform = `translate(${x}px, ${y}px)`
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, this.canvas.width, this.canvas.height)
    c.setTransform(k, 0, 0, k, (this.mid[0] - x) * this.ratio, (this.mid[1] - y) * this.ratio)
    this.scene.draw(this, c)
    for (const p of this.p) drawParticle(c, p, this.light)

    // Never draw over the field where somebody writes (`.write` or active `<form>`).
    const masks = writingRects()
    if (masks.length) {
      c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0)
      for (const f of masks) {
        c.clearRect(f.left - x - 4, f.top - y - 4, f.width + 8, f.height + 8)
      }
    }

    if (this.words) {
      const wy = Math.min(innerHeight - 44, this.mid[1] + (this.up + Math.min(this.half[1] * 0.72, 74)) * this.k)
      this.words.style.transform = `translate(-50%, 0) translate(${this.mid[0]}px, ${wy}px)`
      this.words.style.opacity = this.stands
        ? "1"
        : String(span(this.t, 0.12, 0.36) * (1 - span(this.t, this.scene.length - 0.35, this.scene.length)))
    }
  }

  start() {
    if (this.ended) return
    this.sound = playMomentSound(this.name, this.place.small ? 0.65 : 1)
    if (this.stands) {
      this.showStill()
    } else {
      this.run()
    }
  }

  private showStill() {
    this.t = this.scene.still
    this.scene.seedStill?.(this)
    const paint = () => {
      if (this.ended) return
      if (!this.measure()) return this.end()
      this.draw()
    }
    paint()
    if (this.sigil && !this.sigil.complete) {
      this.sigil.onload = paint
    }
    this.ending = setTimeout(() => this.end(), 3000)
    this.leave = () => this.end(true)
    addEventListener("scroll", this.leave, { capture: true, once: true, passive: true })
  }

  private run() {
    let last = performance.now()
    const loop = (at: number) => {
      if (this.ended) return
      try {
        const ms = at - last
        last = at
        if (!this.measure()) return this.end()
        this.syncBounds()
        if (ms > 0) this.frames.push(ms)
        for (let left = Math.min(Math.max(0, ms), 200) / 1000; left > 1e-4; left -= 1 / 60) {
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
    if (avg < 22 || (this.ratio <= 1 && this.power <= 0.42)) return
    this.eased = this.frames.length
    if (this.ratio > 1) {
      this.ratio = Math.max(1, this.ratio * 0.7)
      this.size()
    } else {
      this.power *= 0.65
      this.p = this.p.filter((_, i) => i % 2 === 0)
    }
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
      removeEventListener("scroll", this.leave, true)
      this.leave = undefined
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
    dropStamps()
    this.p.length = 0
    this.onDone()
  }
}

// --- Queue, lookup retry (up to 1s), and strict idle cleanup ---

const MAX_QUEUE = 3
let active: Stage | undefined
let pendingLookup: ReturnType<typeof setTimeout> | undefined
let soundOnlyTimer: ReturnType<typeof setTimeout> | undefined
let soundOnlyHandle: ActiveSound | undefined
let busy = false
const queue: MomentDetail[] = []
const playedLog: { name: MomentName; questId?: string; still: boolean; sound: boolean }[] = []

function clearPendingLookup() {
  if (pendingLookup !== undefined) {
    clearTimeout(pendingLookup)
    pendingLookup = undefined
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

function enqueue(detail: MomentDetail) {
  // Coalesce multiple queued deliveries into one with a count.
  if (detail.name === "delivered") {
    const existing = queue.find(q => q.name === "delivered")
    if (existing) {
      const ids = new Set([...(existing.questIds ?? (existing.questId ? [existing.questId] : []))])
      for (const id of detail.questIds ?? (detail.questId ? [detail.questId] : [])) ids.add(id)
      existing.questIds = [...ids]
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
        queue.splice(i, 1)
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
    if (smallIdx >= 0) queue.splice(smallIdx, 1)
    else {
      const nonDelIdx = queue.findIndex(q => q.name !== "delivered")
      queue.splice(nonDelIdx >= 0 ? nonDelIdx : 0, 1)
    }
  }
}

function finishCurrent(detail: MomentDetail) {
  const wasDelivery = detail.name === "delivered" && detail.delivery && !detail.sample
  active = undefined
  busy = false
  if (wasDelivery) maybeShowOffer()
  if (queue.length > 0 && !document.hidden) {
    pump()
  } else {
    suspendAudio()
  }
}

function launch(detail: MomentDetail, place: Place) {
  const p = prefs()
  const visual = POWER[p.strength] > 0
  const reduced = reducedMotion()

  if (!visual) {
    // Strength "none": no picture, no canvas, sound still plays if on, and status words still announce if required.
    if (reduced || MOMENT_INFO[detail.name].alwaysStatus) {
      announceQuiet(wordsFor(detail))
    }
    playedLog.push({ name: detail.name, questId: detail.questId, still: reduced, sound: p.sound })
    if (p.sound && !document.hidden) {
      soundOnlyHandle = playMomentSound(detail.name, place.small ? 0.65 : 1)
      soundOnlyTimer = setTimeout(() => {
        clearSoundOnly(false)
        finishCurrent(detail)
      }, Math.ceil((SOUND_LENGTH[detail.name] + 0.08) * 1000))
    } else {
      finishCurrent(detail)
    }
    return
  }

  const stage = new Stage(detail, place, reduced, () => finishCurrent(detail))
  if (stage.ended) {
    finishCurrent(detail)
    return
  }
  active = stage
  playedLog.push({ name: detail.name, questId: detail.questId, still: reduced, sound: p.sound })
  stage.start()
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
  const poll = () => {
    pendingLookup = undefined
    if (document.hidden) {
      busy = false
      return
    }
    const found = findPlace(next)
    if (found) {
      launch(next, found)
      return
    }
    if (performance.now() < deadline) {
      pendingLookup = setTimeout(poll, 45)
      return
    }
    // After 1 s: a delivery without a visible card blooms in the middle; every other moment is dropped (sound too).
    if (next.name === "delivered") {
      launch(next, middlePlace())
    } else {
      busy = false
      pump()
    }
  }
  pendingLookup = setTimeout(poll, 35)
}

/** Triggers a live quest/leader moment through the queue. */
export function triggerMoment(detail: MomentDetail) {
  if (document.hidden) return
  enqueue(detail)
  pump()
}

/** Immediately plays a moment on the Settings sample plate, cancelling any previous effect. */
export function sampleMoment(name: MomentName, el: HTMLElement | null) {
  if (!el || document.hidden) return
  cancelActive()
  queue.length = 0
  const sampleDetail: MomentDetail = {
    name,
    questN: 7,
    taskN: 2,
    leaderName: "Sable",
    level: 4,
    sample: el,
  }
  const place = findPlace(sampleDetail)
  if (!place) return
  busy = true
  launch(sampleDetail, place)
}

export function cancelActive() {
  clearPendingLookup()
  clearSoundOnly(true)
  if (active) {
    active.end(true)
  } else {
    busy = false
    dropStamps()
    stopAllSounds(true)
    suspendAudio()
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      queue.length = 0
      cancelActive()
    }
  })
}

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    queue.length = 0
    cancelActive()
  })
}

/** Read-only status snapshot useful for verification without retaining extra resources. */
export function engineStatus() {
  return {
    playing: active?.name ?? "",
    queued: queue.length,
    audio: audioState(),
    played: playedLog.slice(-30),
  }
}
