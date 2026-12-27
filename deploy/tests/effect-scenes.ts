/**
 * Deterministic check of all 15 MOMENT_FACTS scenes (including posted.ts) without a browser:
 * - Every MOMENT_FACTS name exists in SCENES with valid length, still, tick, and draw interfaces.
 * - Every scene's length covers its SOUND_LENGTH and still sits inside (0, length).
 * - Every scene draws meaningful focal artwork at its still frame and produces a distinct signature.
 * - Milestones (delivered, live) and owner attention (asks) are more prominent than routine progress.
 * - Only asks emits gold particles or renders gold colors; shake stays restrained everywhere.
 */
import { MOMENT_FACTS } from "../../src/web/effects/catalogue.ts"
import { posted } from "../../src/web/effects/posted.ts"
import { drawParticle, dropStamps, SCENES, type BurstOpts, type StageView } from "../../src/web/effects/scenes.ts"
import { SOUND_LENGTH } from "../../src/web/effects/sound.ts"
import type { MomentName, Particle, ParticleKind } from "../../src/web/effects/types.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

type ColorRec = { scene: string; where: string; color: string }

function parseRgb(raw: string): [number, number, number, number] | null {
  const s = raw.trim().toLowerCase()
  if (s.startsWith("#")) {
    const h = s.slice(1)
    if (h.length === 3) {
      return [parseInt(h[0]! + h[0]!, 16), parseInt(h[1]! + h[1]!, 16), parseInt(h[2]! + h[2]!, 16), 1]
    }
    if (h.length === 6) {
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1]
    }
    return null
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
}

function isGoldColor(raw: string): boolean {
  const rgb = parseRgb(raw)
  if (!rgb || rgb[3] <= 0) return false
  const r = rgb[0] / 255
  const g = rgb[1] / 255
  const b = rgb[2] / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (d === 0) return false
  const l = (max + min) / 2
  const s = d / (1 - Math.abs(2 * l - 1))
  let h = 0
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60
  else if (max === g) h = ((b - r) / d + 2) * 60
  else h = ((r - g) / d + 4) * 60
  // Gold/amber band, excluding near-white highlights (e.g. #fffbed) and very dark ink.
  return h >= 26 && h <= 58 && s >= 0.45 && l >= 0.2 && l <= 0.85
}

type FakeCtx = CanvasRenderingContext2D & {
  __ops: string[]
  __colors: string[]
  __reset: () => void
}

function makeFakeCanvas(stampNames: WeakMap<object, string>, stampColors: WeakMap<object, string[]>) {
  const canvas: Record<string, unknown> = { width: 320, height: 320 }
  const ops: string[] = []
  const colors: string[] = []
  let fillVal: unknown = "#000000"
  let strokeVal: unknown = "#000000"
  let gradId = 0

  const recordGrad = (kind: string) => {
    const id = `${kind}${++gradId}`
    return {
      __id: id,
      addColorStop(_at: number, color: string) {
        colors.push(color)
      },
    }
  }

  const ctx: Record<string, unknown> = {
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    get fillStyle() { return fillVal },
    set fillStyle(v: unknown) {
      fillVal = v
      if (typeof v === "string") colors.push(v)
    },
    get strokeStyle() { return strokeVal },
    set strokeStyle(v: unknown) {
      strokeVal = v
      if (typeof v === "string") colors.push(v)
    },
    save() { ops.push("S") },
    restore() { ops.push("R") },
    translate(x: number, y: number) { ops.push(`T:${Math.round(x)},${Math.round(y)}`) },
    scale(x: number, y: number) { ops.push(`Z:${x.toFixed(1)},${y.toFixed(1)}`) },
    rotate(a: number) { ops.push(`O:${a.toFixed(1)}`) },
    getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } },
    resetTransform() {},
    beginPath() {},
    closePath() {},
    clip() { ops.push("C") },
    setLineDash(d: number[]) { ops.push(`D:${d.join(",")}`) },
    moveTo(x: number, y: number) { ops.push(`M:${Math.round(x)},${Math.round(y)}`) },
    lineTo(x: number, y: number) { ops.push(`L:${Math.round(x)},${Math.round(y)}`) },
    arc(x: number, y: number, r: number) { ops.push(`A:${Math.round(x)},${Math.round(y)},${Math.round(r)}`) },
    bezierCurveTo() { ops.push("B") },
    quadraticCurveTo() { ops.push("Q") },
    roundRect(x: number, y: number, w: number, h: number) { ops.push(`RR:${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`) },
    fill() { ops.push("F") },
    stroke() { ops.push("K") },
    fillRect(x: number, y: number, w: number, h: number) { ops.push(`FR:${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`) },
    fillText(text: string) { ops.push(`TXT:${text}`) },
    drawImage(img: object) {
      ops.push(`IMG:${stampNames.get(img) ?? "img"}`)
      const sc = stampColors.get(img)
      if (sc) colors.push(...sc)
    },
    createLinearGradient() { return recordGrad("lg") },
    createRadialGradient() { return recordGrad("rg") },
    __ops: ops,
    __colors: colors,
    __reset() {
      ops.length = 0
      colors.length = 0
      this.globalAlpha = 1
      this.globalCompositeOperation = "source-over"
      fillVal = "#000000"
      strokeVal = "#000000"
    },
  }

  canvas.getContext = () => ctx
  return { canvas, ctx: ctx as unknown as FakeCtx }
}

const origDocument = globalThis.document
const origPath2D = globalThis.Path2D
const stampNames = new WeakMap<object, string>()
const stampColors = new WeakMap<object, string[]>()
let stampSeq = 0

try {
  // Minimal deterministic DOM/Canvas shims for Node/Bun without a browser.
  ;(globalThis as Record<string, unknown>).Path2D = class FakePath2D {
    d: string
    constructor(d = "") { this.d = d }
  }
  ;(globalThis as Record<string, unknown>).document = {
    createElement(tag: string) {
      if (tag !== "canvas") return {}
      const { canvas, ctx } = makeFakeCanvas(stampNames, stampColors)
      stampNames.set(canvas, `stamp${++stampSeq}`)
      stampColors.set(canvas, ctx.__colors)
      return canvas
    },
  }

  const factNames = Object.keys(MOMENT_FACTS).sort()
  const sceneNames = Object.keys(SCENES).sort()
  need(factNames.length === 15, `Expected 15 MOMENT_FACTS entries, got ${factNames.length}`)
  need(
    JSON.stringify(factNames) === JSON.stringify(sceneNames),
    `SCENES keys mismatch MOMENT_FACTS: ${sceneNames.join(",")} vs ${factNames.join(",")}`,
  )
  need(SCENES.posted === posted, "SCENES.posted must stay wired to the separate posted artwork.")

  const signatures = new Map<string, string>()
  const goldLeaks: ColorRec[] = []
  let asksSawGold = false

  for (const name of factNames as MomentName[]) {
    const scene = SCENES[name]
    need(typeof scene.length === "number" && Number.isFinite(scene.length) && scene.length > 0, `${name}: invalid length`)
    need(typeof scene.still === "number" && Number.isFinite(scene.still), `${name}: invalid still`)
    need(scene.still > 0 && scene.still < scene.length, `${name}: still (${scene.still}) outside (0, ${scene.length})`)
    need(scene.length >= SOUND_LENGTH[name], `${name}: length ${scene.length} < SOUND_LENGTH ${SOUND_LENGTH[name]}`)
    need(typeof scene.tick === "function" && typeof scene.draw === "function", `${name}: missing tick/draw`)

    const done = new Set<string>()
    const bursts: { kind: ParticleKind; n: number; at: number }[] = []
    const shakes: number[] = []
    let seeded: Particle[] = []

    const view: StageView = {
      t: 0,
      light: false,
      power: 1,
      half: [160, 96],
      round: 14,
      up: -12,
      landmarks: {
        wayStart: [-110, 48],
        wayEnd: [108, 48],
        task: [24, 48],
        goal: [108, 48],
        seal: [120, -44, 24],
      },
      detail: { name, questN: 7, taskN: 2, level: 4, count: 3 },
      once(key, at, fn) {
        if (this.t >= at && !done.has(key)) {
          done.add(key)
          fn()
        }
      },
      shake(px) {
        shakes.push(px)
      },
      burst(kind, _x, _y, n, _v0, _v1, _o: BurstOpts) {
        bursts.push({ kind, n, at: this.t })
      },
      seedParticles(list) {
        seeded = list
      },
    }

    // Step tick across the full timeline and confirm s.once prevents duplicate triggers.
    for (let t = 0; t <= scene.length + 1e-6; t += 1 / 60) {
      view.t = t
      scene.tick(view)
    }
    const burstCountAfterFirstPass = bursts.length
    const shakeCountAfterFirstPass = shakes.length
    view.t = scene.length
    scene.tick(view)
    need(bursts.length === burstCountAfterFirstPass, `${name}: tick fired duplicate bursts on replay at end`)
    need(shakes.length === shakeCountAfterFirstPass, `${name}: tick fired duplicate shakes on replay at end`)

    for (const px of shakes) {
      need(px <= 2.6, `${name}: excessive shake ${px}px (max 2.6px)`)
    }

    // Seed still particles.
    seeded = []
    view.t = scene.still
    scene.seedStill?.(view)

    // Render still frame, early entrance, and late exit.
    const { ctx } = makeFakeCanvas(stampNames, stampColors)
    const sampleTimes = [0.02, scene.still, Math.max(0.02, scene.length - 0.02)]
    for (const at of sampleTimes) {
      ctx.__reset()
      view.t = at
      scene.draw(view, ctx)
      if (at === scene.still) {
        const ops = ctx.__ops.filter(op => op !== "S" && op !== "R")
        need(ops.length >= 2, `${name}: still frame at ${at}s drew too little (${ops.length} ops)`)
        const sig = ops.join("|")
        need(!signatures.has(sig), `${name}: still frame signature duplicates ${signatures.get(sig)}`)
        signatures.set(sig, name)
      }
      for (const color of ctx.__colors) {
        if (isGoldColor(color)) {
          if (name === "asks") asksSawGold = true
          else goldLeaks.push({ scene: name, where: `draw@${at.toFixed(2)}`, color })
        }
      }
    }

    // Check particle kinds and rendered particle colors.
    const allKinds = new Set<ParticleKind>([
      ...bursts.map(b => b.kind),
      ...seeded.map(p => p.kind),
    ])
    if (name === "asks") {
      need(allKinds.has("gold"), "asks must use gold particles for owner attention.")
    } else {
      need(!allKinds.has("gold"), `${name}: non-attention scene emitted gold particles`)
    }
    for (const kind of allKinds) {
      ctx.__reset()
      drawParticle(
        ctx,
        { kind, x: 0, y: 0, vx: 10, vy: -5, g: 0, drag: 1, sway: 0, age: 0.3, life: 1, size: 2.2, rot: 0, vr: 0, hue: 0.5 },
        false,
      )
      for (const color of ctx.__colors) {
        if (isGoldColor(color)) {
          if (name === "asks") asksSawGold = true
          else goldLeaks.push({ scene: name, where: `particle:${kind}`, color })
        }
      }
    }
  }

  need(asksSawGold, "asks must render visible gold color for owner attention.")
  need(
    goldLeaks.length === 0,
    `Non-attention scenes leaked gold: ${goldLeaks.map(g => `${g.scene}(${g.where}:${g.color})`).join(", ")}`,
  )

  // Prominence hierarchy: delivery, live, and owner attention outlast routine progress scenes.
  const routine: MomentName[] = ["posted", "taken", "task", "judge", "back", "passed", "wound", "healed", "vein"]
  for (const r of routine) {
    need(SCENES.delivered.length > SCENES[r].length, `delivered must outlast routine scene ${r}`)
    need(SCENES.live.length > SCENES[r].length, `live must outlast routine scene ${r}`)
    need(SCENES.asks.length > SCENES[r].length, `asks must outlast routine scene ${r}`)
  }
  need(SCENES.delivered.length > SCENES.live.length, "delivered must be the longest milestone scene")
  need(signatures.size === 15, `Expected 15 distinct scene signatures, got ${signatures.size}`)

  console.log(`Effect scenes: ${passed} checks passed (15 distinct scenes, attention-only gold).`)
} finally {
  dropStamps()
  ;(globalThis as Record<string, unknown>).document = origDocument
  ;(globalThis as Record<string, unknown>).Path2D = origPath2D
}
