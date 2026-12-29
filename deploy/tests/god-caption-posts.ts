/**
 * Real Plan first → Start orders, through a second signed-in connection.
 * Only storage and reviewed inputs are local fixtures. No agent or rental loops.
 * CAPTION_SHOTS or ICHOR_SHOTS keeps the PNGs and the matching frame ledger.
 */
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import type { PlanDraft } from "../../src/plan-draft.ts"
import type { Quest } from "../../src/types.ts"
import { defaults } from "../../src/rent-sizes.ts"
import { fakeTs } from "../fake-ts.ts"
import { byKey, leaders, project } from "../made-up.ts"
import { ChromiumBrowser, WebKitBrowser, findChromium, findWebKit, type PageHandle } from "../phone.ts"
import { freePort } from "../side.ts"
// The before checkout receives only this file. Keep both probes here so it
// measures the same frames as the joined build without copying product code.
type Phase = "arrival" | "overshoot" | "hop" | "rest" | "fold" | "header" | "exit" | "settled"
type Track = {
  name: string
  duration: number
  delay: number
  easing: string
  frames: { computedOffset: number; transform?: string; opacity?: string; easing?: string }[]
}

// Shared with the contract test. Keep this function self-contained for injection.
// Resolve transforms from the rendered element below (percentages depend on its box).
export function motionPlan(kind: string, tracks: Track[]): Record<string, number> {
  if (kind === "none" || kind === "still" || kind === "static") {
    if (tracks.length) throw Error("Unexpected motion in " + kind)
    return {}
  }
  const flag = kind === "flag"
  const exit = kind.endsWith("-out")
  const main = flag ? "flag-in" : kind === "card" || kind === "details" ? "land" : kind
  const duration = exit ? 190 : flag ? 440 : kind === "fold" ? 340 : kind === "details" ? 280 : 420
  const track = tracks.find(t => t.name === "god-cap-" + main)
  if (!track || !Number.isFinite(track.duration) || Math.abs(track.duration - duration) > .1 || track.delay !== 0)
    throw Error("Missing or mistimed " + main)
  const peak = flag ? .65 : .62
  for (const offset of exit || kind === "fold" ? [0, 1] : [0, peak, 1]) {
    if (!track.frames.some(f => Math.abs(f.computedOffset - offset) < .0001 && f.transform))
      throw Error("Missing transform at " + offset + " for " + main)
  }
  if (exit) return { exit: duration / 2, settled: duration }
  if (kind === "fold") return { arrival: 0, fold: duration / 2, header: duration }
  if (kind === "card") {
    const hop = tracks.find(t => t.name === "god-cap-hop")
    const sparks = tracks.filter(t => t.name === "god-cap-spark")
    const text = tracks.find(t => t.name === "god-cap-arrive")
    if (!hop || !(hop.easing.startsWith("steps(") || hop.frames[0]?.easing?.startsWith("steps(")) ||
        !hop.frames.some(f => Math.abs(f.computedOffset - .3) < .0001 && f.transform))
      throw Error("Missing stepped portrait hop")
    if (sparks.length !== 2 || sparks.some(t => !t.frames.some(f => Number(f.opacity) === 1)))
      throw Error("Missing sparks")
    if (!text || text.delay <= 0 || text.delay >= duration || !text.frames.some(f => Number(f.opacity) === 0))
      throw Error("Missing delayed text")
    return { arrival: 0, between: text.delay * .8, hop: hop.delay + hop.duration * .3,
      overshoot: duration * peak, spark: sparks[0]!.delay + sparks[0]!.duration * .2,
      rest: Math.max(...tracks.map(t => t.duration + t.delay)) }
  }
  return { arrival: 0, between: duration / 4, overshoot: duration * peak, rest: duration }
}

export const captionMotionObserver = String.raw`(() => {
  window.stopCaptionMotion?.()
  const plan = (${motionPlan.toString()})
  const evidence = window.captionMotion = []
  const identities = new WeakMap()
  const owners = new WeakMap()
  let serial = 0, active, lastExit, release = () => {}
  const matrix = el => {
    const value = getComputedStyle(el).transform
    return new DOMMatrix(value === 'none' ? undefined : value)
  }
  function record(run, phase, time) {
    const {node, entry, animations} = run
    for (const a of animations) {
      if (a.playState === 'idle') throw Error('Cancelled ' + a.animationName)
      a.currentTime = time
    }
    const frame = window.sample()
    const portrait = node.querySelector('.god-cap-portrait')
    const body = node.querySelector('.god-cap-body')
    const point = {phase, time, at:performance.now(), tx:frame.tx, ty:frame.ty, scale:frame.scale,
      opacity:frame.opacity, text:+getComputedStyle(body).opacity, bodyY:matrix(body).f,
      portraitY:portrait && matrix(portrait).f,
      sparks:portrait && ['::before','::after'].map(p => +getComputedStyle(portrait,p).opacity)}
    entry.samples.push(point)
    window.samples.push({...frame, motionPhase:phase, occurrence:entry.occurrence})
    return point
  }
  function verify(kind, s, width) {
    const near = (a,b,t=.1) => Math.abs(a-b) <= t
    if (kind === 'card' || kind === 'details') {
      if (!near(s.arrival.ty,-24) || !near(s.arrival.scale,.94,.001) ||
          !near(s.overshoot.ty,2) || !near(s.overshoot.scale,1.01,.001))
        throw Error('Incorrect landing transforms '+JSON.stringify({arrival:s.arrival,overshoot:s.overshoot}))
      if (kind === 'card' && !(s.arrival.portraitY-s.hop.portraitY >= 4 &&
          s.between.text < s.between.opacity && s.rest.text === 1 && s.spark.sparks.some(x => x > 0)))
        throw Error('Missing hop, spark or text movement')
    } else if (kind === 'flag' && (!near(s.arrival.tx,width*1.05,1) || !near(s.overshoot.tx,-width*.05,1)))
      throw Error('Incorrect flag slide '+JSON.stringify({width,arrival:s.arrival.tx,overshoot:s.overshoot.tx}))
    else if (kind === 'header-in' && !(s.arrival.bodyY > 5 && near(s.overshoot.bodyY,-2)))
      throw Error('Missing busy header movement')
    else if (kind === 'fold' && !(Math.abs(s.fold.tx)+Math.abs(s.fold.ty) > 1 ||
        Math.abs(s.fold.scale-1) > .02)) throw Error('Missing intermediate fold')
    else if (s.exit && !(s.exit.opacity > 0 && s.exit.opacity < .999)) throw Error('Missing intermediate exit')
    const end = s.rest || s.header
    if (end && (!near(end.tx,0) || !near(end.ty,0) || !near(end.scale,1,.001)))
      throw Error('Notice did not settle')
  }
  function observe() {
    const node = document.querySelector('[data-god-caption]')
    const mode = node?.dataset.godCaption
    const crowded = node?.hasAttribute('data-crowded')
    const exiting = node?.hasAttribute('data-exiting')
    const kind = !node ? 'none' : node.hasAttribute('data-still') ? 'still' :
      exiting ? (mode === 'folded' ? 'fold' : mode === 'flag' ? 'flag' : 'card')+'-out' :
      mode === 'folded' ? (crowded ? 'header-in' : 'fold') :
      crowded && mode === 'details' ? 'static' : mode
    if (active?.node === node && active?.entry.kind === kind) return
    release()
    if (active) active.entry.until = performance.now()
    active = undefined
    if (!node) return
    if (!identities.has(node)) identities.set(node, {occurrence:++serial, firstSeen:performance.now()})
    const {occurrence, firstSeen} = identities.get(node)
    const animations = node.getAnimations({subtree:true}).filter(a => a.animationName?.startsWith('god-cap-'))
    const tracks = animations.map(a => {
      const {duration,delay,easing} = a.effect.getTiming()
      return {name:a.animationName, duration, delay, easing, frames:a.effect.getKeyframes(),
        state:a.playState, initial:a.currentTime}
    })
    const entry = {occurrence, firstSeen, id:node.dataset.quest, moment:node.dataset.moment,
      kind, mode, at:performance.now(), tracks, samples:[], playback:[]}
    evidence.push(entry)
    const run = active = {node, entry, animations}
    if (exiting) lastExit = run
    run.trace = window.samples
    // Leave the detailed entrance untouched until its own CSS clock advances.
    // Seeking a pending WebKit animation can strand it at zero. Short-lived
    // transitions (especially exits) still need their sweep before first paint.
    const sweep = () => {
      const saved = animations.map(a => a.currentTime)
      // WebKit can advance a live entrance between seeking and reading
      // computed styles. Hold the landing and its child tracks together.
      const entrance = kind === 'card' || kind === 'details' || kind === 'flag' ? animations : []
      const finished = entrance.map(a => a.playState === 'finished')
      try {
        entrance.forEach(a => a.pause())
        const points = {}
        for (const [phase,time] of Object.entries(run.times)) points[phase] = record(run,phase,time)
        verify(kind,points,node.offsetWidth)
      } catch (e) {
        entry.error = String(e)
      } finally {
        animations.forEach((a,i) => { if (a.playState !== 'idle') a.currentTime = saved[i] ?? 0 })
        entrance.forEach((a,i) => {
          if (a.playState === 'idle') return
          if (finished[i]) a.finish()
          else a.play()
        })
      }
    }
    try {
      for (const a of animations) {
        if (owners.has(a) && owners.get(a) !== occurrence) throw Error('Reused animation '+a.animationName)
        owners.set(a, occurrence)
        if (a.playState === 'paused' || a.playbackRate === 0) throw Error('Inactive '+a.animationName)
        a.addEventListener('cancel', () => {
          entry.cancelledAt = performance.now()
          if (active === run && node.isConnected && !node.hasAttribute('data-swiping')) {
            entry.error = 'Cancelled '+a.animationName
            release()
          }
        }, {once:true})
      }
      run.times = plan(kind, tracks)
      if (window.liveEntrance === kind) {
        window.liveEntrance = null
        run.pendingSweep = sweep
      } else sweep()
    } catch (e) {
      entry.error = String(e)
    }
    // WebKit can deliver several callbacks at time zero or suspend frame
    // delivery under load. The driver also reads the live animation directly.
    const primary = kind === 'card' ? 'god-cap-land' : kind === 'flag' ? 'god-cap-flag-in' : null
    const a = primary ? animations.find(track => track.animationName === primary) : animations[0]
    run.readPlayback = () => {
      if (!a || run.held) return
      const time = a.currentTime
      if (entry.playback.at(-1)?.time === time) return
      entry.playback.push({at:performance.now(), time, state:a.playState,
        transform:getComputedStyle(a.effect.target || node).transform})
    }
    const playback = () => {
      if (active !== run || entry.playback.length >= 3 || !animations.length) return
      run.readPlayback()
      if (a && a.playState !== 'finished') requestAnimationFrame(playback)
    }
    requestAnimationFrame(playback)
  }
  const observer = new MutationObserver(observe)
  observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,
    attributeFilter:['data-god-caption','data-crowded','data-exiting','data-still']})
  window.stopCaptionMotion = () => { observer.disconnect(); release(); active = undefined }
  window.captionPlaying = (id,kind) => {
    if (!active || active.entry.id !== id || active.entry.kind !== kind) return false
    active.readPlayback()
    if (!active.entry.playback.some(t => t.time > 0 && (t.state === 'running' || t.state === 'finished'))) return false
    active.pendingSweep?.()
    active.pendingSweep = undefined
    return true
  }
  window.sampleCaptionMotion = phase => {
    release()
    observe()
    const failed = evidence.find(e => e.error)
    if (failed) throw Error(failed.kind+' '+failed.error)
    const run = phase === 'exit' ? lastExit : active
    if (!run || (phase === 'exit' && run.trace !== window.samples)) {
      if (phase === 'settled') return true
      throw Error('No notification for '+phase)
    }
    const {entry,animations,times} = run
    if (entry.kind === 'still' || entry.kind === 'static') return true
    if (!run.node.isConnected && run === lastExit) return true
    const key = phase === 'settled' ? ('header' in times ? 'header' : 'rest' in times ? 'rest' : phase) :
      phase === 'header' && entry.kind === 'header-in' ? 'rest' :
      phase === 'rest' && entry.kind === 'fold' ? 'header' : phase
    if (!(key in times)) throw Error('Invalid '+phase+' for '+entry.kind)
    if (animations.some(a => a.playState === 'idle')) throw Error('Cancelled '+entry.kind)
    const running = animations.filter(a => a.playState !== 'paused')
    release = () => {
      run.held = false
      for (const a of running) {
        if (a.playState !== 'paused') continue
        // play() rewinds a finished animation. Keep shorter tracks at their end.
        if (a.currentTime >= a.effect.getComputedTiming().endTime) a.finish()
        else a.play()
      }
      release = () => {}
    }
    try {
      run.held = true
      running.forEach(a => a.pause())
      record(run,phase,times[key])
      if (['rest','header','settled'].includes(phase)) release()
      return true
    } catch (e) { release(); throw e }
  }
  observe()
  return true
})()`

export async function sampleCaptionMotion(page: PageHandle, phase: Phase): Promise<void> {
  await page.eval<boolean>(`window.sampleCaptionMotion(${JSON.stringify(phase)})`)
}

const phase = sampleCaptionMotion

// A DOM Range spans the font box. Its centre can differ from the em centre
// used by Canvas, especially with a different system font on a worker.
export const captionTextFits = String.raw`((el, clip = {}) => {
  const text = el.innerText.trim()
  if (!text) return false
  const range = document.createRange()
  range.selectNodeContents(el)
  const r = range.getBoundingClientRect()
  const style = getComputedStyle(el)
  const ctx = window.captionMetrics ??= document.createElement('canvas').getContext('2d')
  ctx.font = [style.fontStyle,style.fontWeight,style.fontSize,style.fontFamily].join(' ')
  ctx.textBaseline = 'middle'
  const m = ctx.measureText(text)
  const scale = el.offsetHeight ? el.getBoundingClientRect().height / el.offsetHeight : 1
  const offset = (m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2
  const baseline = (r.top+r.bottom)/2 + (Number.isFinite(offset) ? offset*scale : 0)
  const top = baseline - m.actualBoundingBoxAscent*scale
  const bottom = baseline + m.actualBoundingBoxDescent*scale
  const left = r.left - m.actualBoundingBoxLeft*scale
  const right = r.right + (m.actualBoundingBoxRight-m.width)*scale
  const v = visualViewport
  Object.assign(clip,{left:v.offsetLeft,top:v.offsetTop,right:v.offsetLeft+v.width,bottom:v.offsetTop+v.height})
  if (!(r.width > 0 && bottom > top && left >= v.offsetLeft-1 && right <= v.offsetLeft+v.width+1 &&
      top >= v.offsetTop-1 && bottom <= v.offsetTop+v.height+1)) return false
  for (let p=el; p; p=p.parentElement) {
    const s = getComputedStyle(p)
    if (s.overflowX === 'visible' && s.overflowY === 'visible') continue
    const b = p.getBoundingClientRect()
    const sx = p.offsetWidth ? b.width/p.offsetWidth : 1
    const sy = p.offsetHeight ? b.height/p.offsetHeight : 1
    const x = b.left + p.clientLeft*sx, y = b.top + p.clientTop*sy
    if (s.overflowX !== 'visible') {
      clip.left = Math.max(clip.left,x)
      clip.right = Math.min(clip.right,x+p.clientWidth*sx)
    }
    if (s.overflowY !== 'visible') {
      clip.top = Math.max(clip.top,y)
      clip.bottom = Math.min(clip.bottom,y+p.clientHeight*sy)
    }
  }
  return left >= clip.left-1 && right <= clip.right+1 && top >= clip.top-1 && bottom <= clip.bottom+1
})`

type CropBox = { x: number; y: number; w: number; h: number }
type Clip = { left: number; top: number; right: number; bottom: number }

// Compare settled frames without changing overflow or forcing a repaint.
// Allow interior antialiasing changes but detect strokes lost at the clip.
// Include the two-pixel surround and retain exact comparisons at those edges.
export function lostCaptionInk(original: number[], reference: number[], crop: CropBox, clip: Clip) {
  const stride = crop.w + 4
  assert.equal(original.length, stride * (crop.h + 4) * 4)
  assert.equal(reference.length, original.length)
  let lost = 0
  for (let i = 0; i < original.length; i += 4) {
    const x = crop.x - 2 + (i / 4) % stride
    const y = crop.y - 2 + Math.floor(i / 4 / stride)
    if (x >= clip.left && x+1 <= clip.right && y >= clip.top && y+1 <= clip.bottom) {
      // A bright stroke disappearing into the dark header is still a loss.
      const bright = Math.max(reference[i]!,reference[i+1]!,reference[i+2]!) > 115
      if (bright && Math.max(original[i]!,original[i+1]!,original[i+2]!) <= 35) lost++
    } else if (reference[i]! > original[i]! || reference[i+1]! > original[i+1]! || reference[i+2]! > original[i+2]!) lost++
  }
  return lost
}
type Viewport = CropBox & { innerWidth: number; innerHeight: number; dpr: number; zoom: number; visibleHeight: number }
type Sample = { frame: any; viewport: Viewport; sameNode: boolean; exiting: boolean }

// Shared verbatim with the synthetic raster contract. Never search nearby
// pixels for a better match, particularly for the two CSS pixel countdown.
export function captionCrop(box: CropBox, viewport: CropBox, width: number, height: number) {
  const sx = width / viewport.w, sy = height / viewport.h
  const x = Math.round((box.x - viewport.x) * sx), y = Math.round((box.y - viewport.y) * sy)
  const right = Math.round((box.x + box.w - viewport.x) * sx)
  const bottom = Math.round((box.y + box.h - viewport.y) * sy)
  const clipped = box.x < viewport.x || box.y < viewport.y || box.x + box.w > viewport.x + viewport.w ||
    box.y + box.h > viewport.y + viewport.h || right <= x || bottom <= y
  return { x, y, w: right - x, h: bottom - y, clipped }
}

export function captionInk(data: Uint8ClampedArray) {
  let bright = 0, low = 255, high = 0, chroma = 0
  const colors = new Set<number>()
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!, g = data[i+1]!, b = data[i+2]!, v = Math.max(r,g,b)
    colors.add((r >> 4)*256 + (g >> 4)*16 + (b >> 4))
    if (v > 115) bright++
    if (v - Math.min(r,g,b) > 36) chroma++
    low = Math.min(low,v)
    high = Math.max(high,v)
  }
  return { pixels: data.length / 4, bright, chroma, range: high - low, colors: colors.size }
}

function sample(before: boolean) {
  return `(() => {
    const node = document.querySelector('[data-god-caption]')
    const v = visualViewport
    // setFakeVisualViewport shadows height for keyboard layout only. Both
    // screenshot APIs still capture the native viewport from its own origin.
    const height = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(v),'height')?.get?.call(v) ?? v.height
    if (${before}) window.captionCaptureNode = node
    return {frame:window.sample(),sameNode:window.captionCaptureNode === node,
      exiting:!!node?.hasAttribute('data-exiting'),
      viewport:{x:v.offsetLeft,y:v.offsetTop,w:v.width,h:height,visibleHeight:v.height,innerWidth,innerHeight,
        dpr:devicePixelRatio,zoom:v.scale}}
  })()`
}

export function sameCaption(a: Sample, b: Sample) {
  const f = a.frame, g = b.frame
  if (!b.sameNode || a.exiting !== b.exiting || JSON.stringify(a.viewport) !== JSON.stringify(b.viewport)) return false
  for (const key of ["id","moment","mode","words","count","painted","compact","crowded","phase"]) {
    if (f[key] !== g[key]) return false
  }
  for (const key of ["r","portrait","line","close","toggle","headline","title","number","iconRect"]) {
    const p = f[key]?.rect ?? f[key], q = g[key]?.rect ?? g[key]
    if (!p || !q) {
      if (!!p !== !!q) return false
      continue
    }
    for (const dim of ["x","y","w","h"]) {
      // Its left edge stays fixed. Only the live deadline can shorten it.
      if (key === "line" && dim === "w" && q.w <= p.w && q.w > 0) continue
      if (Math.abs(p[dim] - q[dim]) > .5) return false
    }
  }
  return true
}

async function decode(page: PageHandle, png: Buffer, { frame: f, viewport }: Sample) {
  const boxes = { portrait:f.portrait ?? null, line:f.line ?? null, headline:f.headline?.rect ?? null, title:f.title?.rect ?? null,
    number:f.number?.rect ?? null, icon:f.iconRect ?? null, card:f.r, edge:f.r && {...f.r,w:4}, close:f.close }
  // WebKit Runtime.evaluate does not await promises. Decode the captured
  // image at native resolution on a detached canvas and poll for completion.
  await page.eval(`(() => {
    window.pixelReport = null
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      const width = canvas.width = img.naturalWidth, height = canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img,0,0)
      const viewport = ${JSON.stringify(viewport)}
      const report = {width:Math.round(viewport.w),height:Math.round(viewport.h),viewport,
        image:{width,height,scaleX:width/viewport.w,scaleY:height/viewport.h},crops:{}}
      for (const [name,box] of Object.entries(${JSON.stringify(boxes)})) {
        const crop = box && (${captionCrop.toString()})(box,viewport,width,height)
        report.crops[name] = {css:box,image:crop}
        report[name] = !crop || crop.clipped ? null :
          (${captionInk.toString()})(ctx.getImageData(crop.x,crop.y,crop.w,crop.h).data)
      }
      // Keep the pixels just outside the label for the settled comparison.
      if (${f.mode === "folded" && !f.crowded}) {
        report.glyphs = {}
        for (const name of ${JSON.stringify(f.compact ? ["number"] : ["number","headline"])}) {
          const crop = report.crops[name].image
          if (crop && !crop.clipped) report.glyphs[name] =
            Array.from(ctx.getImageData(crop.x-2,crop.y-2,crop.w+4,crop.h+4).data)
        }
      }
      window.pixelReport = report
    }
    img.onerror = () => window.pixelReport = {error:'Invalid caption PNG'}
    img.src = 'data:image/png;base64,${png.toString("base64")}'
  })()`)
  await page.waitFor("window.pixelReport", "decoded caption screenshot", 4000)
  const report = await page.eval("window.pixelReport")
  if (report.error) throw new Error(report.error)
  return report
}

export async function captureCaptionPixels(page: PageHandle, analyze: boolean):
    Promise<{ png: Buffer; frame: any; report: any }> {
  const picture = page.picture ?? page.screenshot
  if (!picture) throw new Error("Missing caption screenshot API")
  let mismatch = ""
  for (let attempt = 1; attempt <= 3; attempt++) {
    // WebKit's picture() below paints the viewport itself. Bracket that
    // single snapshot with layout reads even when WPE suspends frame callbacks.
    if (page.engine !== "webkit") await painted(page)
    const before = await page.eval<Sample>(sample(true))
    const png = await picture()
    const after = await page.eval<Sample>(sample(false))
    if (!sameCaption(before, after)) {
      mismatch = JSON.stringify({before,after})
      // The quest reaction can still translate the notice after its CSS
      // entrance settles. Wait for that movement before retrying the crop.
      if (attempt < 3 && after.sameNode && page.engine === "chromium") {
        await page.waitFor('!window.captionCaptureNode?.hasAttribute("data-reaction")',
          "notice reaction finished", 3000)
      }
      continue
    }
    // Never resample based on ink. Even a completely blank crop is evidence.
    const report = analyze ? await decode(page, png, before) : undefined
    return { png, frame: before.frame, report }
  }
  throw new Error("Caption changed during screenshot: " + mismatch)
}

type Engine = "chromium" | "webkit"
type Width = 360 | 390 | 1440
type Run = { shots: string; label: string; completed: string[]; failures: string[] }
const runs = new WeakMap<PageHandle, Run>()
const widths = [360,390,1440] as const
const engines = ["chromium","webkit"] as const
const draftId = (i: number) => i.toString(16).padStart(24, "0")
const archive = Array.from({length:50}, (_,i) => draftId(100+i))
const title = (i: number) => "Restore login " + i
const editor = ".gchat .write textarea"
const cap = "[data-god-caption]"
const dismiss = "[data-god-caption-dismiss]"
const toggle = "[data-god-caption-toggle]"

// The child has no extra HTTP routes. Only the supplemental cases use its
// private stdin, for changes normally made by workers disabled in ICHOR_EMPTY.
async function service() {
  assert(process.env.ICHOR_EMPTY === "1" && process.env.ICHOR_TEST === "1" &&
    process.env.ICHOR_HOME?.startsWith(join(tmpdir(),"ichor-caption-")) &&
    process.env.TS_URL?.startsWith("http://127.0.0.1:"), "Isolated service required")
  await import("../../src/main.ts")
  const { get, save } = await import("../../src/store.ts")
  const { claim } = await import("../../src/engine/orders.ts")
  for await (const line of createInterface({ input: process.stdin })) {
    const [action, id] = line.split(" ")
    if (action === "claim") claim(get("project", project.id)!, get("quest", id!)!)
    if (action === "level") {
      const leader = get("leader", leaders[1]!.id)!
      save("leader", { ...leader, level: leader.level + 1 })
    }
    if (action === "pending") {
      const q = save("quest", byKey.question_choices!)
      save("message", { id: draftId(900), from: "god", at: Date.now(), project: q.project,
        text: "Choose a reminder", quest: q.id, question: q.questions![0]!.id, asks: true })
    }
  }
}

async function until<T>(read: () => T | undefined, label: string, timeout = 8000) {
  const end = Date.now() + timeout
  do {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(15)
  } while (Date.now() < end)
  throw Error("Timed out waiting for " + label)
}

async function isolated(run: (s: Session) => Promise<void>, history = false, running = 0, ownerFlag = false) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-caption-"))
  const db = fakeTs()
  const port = freePort()
  const url = "http://127.0.0.1:" + port
  const tokens = { owner: randomBytes(32).toString("hex"), reader: randomBytes(32).toString("hex") }
  let child: Bun.Subprocess | undefined
  let socket: WebSocket | undefined
  try {
    mkdirSync(join(dir, "repo"))
    db.seed("settings", { id: "main", rent: { ...defaults, on: false, day_usd: 0, month_usd: 0 } })
    db.seed("project", { ...project, url: join(dir, "repo"), live: undefined, members: ["reader"] })
    for (const [id, token] of Object.entries(tokens)) {
      const email = id + "@example.com"
      db.seed("user", { id, email, name: id, at: Date.now(), role: id === "owner" ? "owner" : "guest",
        ...((id === "reader" || ownerFlag) && { godCaptionStyle: "flag" }) })
      db.seedSession({ token, user: id, email })
    }
    for (const l of leaders) db.seed("leader", { ...l })
    for (let i = 1; i <= 24; i++) {
      const brief = { title: title(i), project: project.id, goal: "Restore access", proof: "Sign in", after: [] }
      const draft: PlanDraft = { id: draftId(i), by: "owner", projects: [project.id], version: 1, updated: Date.now(),
        turns: [{ text: brief.title, reply: { phase: "review", text: brief.goal, proof: brief.proof, briefs: [brief] } }] }
      db.seedPrivate("planning", draft.id, { ...draft, ownerContext: true })
    }
    // Put consecutive running rows halfway through scrollable history. The post
    // arrives through the signed-in socket while the reader stays on those rows.
    const now = Date.now()
    for (let i = 0; i < running; i++) {
      db.seed("quest", { ...byKey.planning!, id: draftId(700+i), n: i+1,
        title: "Restore skill sync", at: now - 75500 + i })
    }
    // Plain, short history for a real non-bottom reading position.
    for (let i = 0; i < (history ? archive.length : 1); i++) db.seed("message", {
      id: archive[i]!, project: project.id, from: "god", text: "Archive entry " + i, at: now - 100000 + i * 1000,
    })
    const app = Bun.spawn([process.execPath, import.meta.path, "--service"], {
      cwd: resolve(import.meta.dir, "../.."), stdin: "pipe", stdout: "ignore", stderr: "inherit",
      env: { TMPDIR: tmpdir(), ICHOR_AGENT_NO_SERVICE: "1", HOME: process.env.HOME!, PATH: process.env.PATH!, ICHOR_HOME: dir, ICHOR_PORT: String(port),
        ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com",
        ICHOR_TEST: "1", ICHOR_EMPTY: "1", ...db.env },
    })
    child = app
    const deadline = Date.now() + 60000
    while (!await fetch(url + "/health").then(r => r.ok, () => false)) {
      assert(app.exitCode === null && Date.now() < deadline, "Isolated Ichor failed to start")
      await Bun.sleep(75)
    }
    const ws = new WebSocket(url.replace("http:", "ws:") + "/live", {
      headers: { cookie: "ichor=" + tokens.owner, origin: url },
    } as never)
    socket = ws
    const responses = new Map<string, string>()
    const accepted = new Map<string, { wrong?: string }>()
    let ready = false, ticket = 0
    ws.onmessage = e => {
      const m = JSON.parse(String(e.data))
      if (m.docs) ready = true
      if (m.brainstorm) responses.set(m.brainstorm.ticket, m.brainstorm.output)
      if (m.ack) accepted.set(m.ack, m)
    }
    await until(() => ready || undefined, "authenticated hello")
    async function order(data: object) {
      const ack = "ticket" + ++ticket
      ws.send(JSON.stringify({ ...data, ack, ticket: ack }))
      const reply = await until(() => accepted.get(ack), ack)
      assert(!reply.wrong, reply.wrong)
      return JSON.parse(responses.get(ack)!) as PlanDraft
    }
    const ids = new Set<string>()
    await run({ url, tokens,
      async post(i) {
        const id = draftId(i)
        const review = await order({ order: "brainstorm", action: "get", id })
        const result = await order({ order: "brainstorm", action: "start", id, version: review.version, scopeKey: review.scopeKey })
        const key = result.quests?.[0]
        assert(key && result.quests?.length === 1 && !ids.has(key), "Expected one new accepted quest")
        const q = db.get<Quest>("quest", key)
        assert(q && q.by === "owner" && q.project === project.id && q.title === title(i) && q.state === "posted")
        ids.add(key)
        return { id: key, n: q.n, title: q.title }
      },
      async fixture(line) {
        app.stdin.write(line + "\n")
        await app.stdin.flush()
      },
      pending: () => db.get<Quest>("quest", byKey.question_choices!.id)?.questions?.[0]?.state,
    })
  } finally {
    socket?.close()
    if (child) {
      child.kill("SIGTERM")
      await Promise.race([child.exited, Bun.sleep(1500)])
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
      await bounded(child.exited, "service shutdown")
    }
    await bounded(db.close(), "storage shutdown")
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}

type Identity = Pick<Quest, "id" | "n" | "title">
type Session = {
  url: string
  tokens: Record<"owner" | "reader", string>
  post(i: number): Promise<Identity>
  fixture(line: string): Promise<void>
  pending(): string | undefined
}
function findWebKitBin() {
  const caches = new Set([
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    process.env.XDG_CACHE_HOME && join(process.env.XDG_CACHE_HOME, "ms-playwright"),
    "/opt/browsers",
    "/ms-playwright",
  ])
  let webkit = findWebKit()
  for (const cache of caches) {
    if (webkit.bin) break
    if (!cache) continue
    let entries: string[]
    try { entries = readdirSync(cache) } catch { continue }
    const wrappers = entries.filter(name => name.startsWith("webkit-"))
      .map(name => join(cache, name, "pw_run.sh")).filter(path => existsSync(path))
    if (wrappers.length) webkit = findWebKit(wrappers)
  }
  return webkit
}

// Read at paint cadence as well as at each PNG. In particular, a duplicate
// can outlive × for just a few frames. Exclude the clipped announcement log.
const observer = String.raw`(() => {
  const one = s => document.querySelector(s)
  const rect = el => {
    if (!el) return null
    const {x,y,width:w,height:h,right,bottom} = el.getBoundingClientRect()
    return {x,y,w,h,right,bottom}
  }
  const visible = el => {
    const r = rect(el)
    if (!r || r.w <= 1 || r.h <= 1 || r.right <= 0 || r.bottom <= 0 || r.x >= innerWidth || r.y >= innerHeight) return false
    for (let p = el; p; p = p.parentElement) {
      const s = getComputedStyle(p)
      if (s.visibility !== 'visible' || +s.opacity < .01 || s.clipPath === 'inset(50%)') return false
    }
    return true
  }
  const box = s => rect(one(s))
  const target = el => {
    const r = rect(el)
    return r && {...r, clear: visible(el) && [.15,.5,.85].every(f =>
      el.contains(document.elementFromPoint(r.x+r.w*f,r.y+r.h/2)))}
  }
  const fits = (${captionTextFits})
  // Main paints arrivals on a separate overlay. It has no quest ID, so require
  // actual ink inside the matching animated row, never just a mounted overlay.
  const paintedRows = new WeakMap()
  const rowArtwork = () => {
    const ids = []
    for (const canvas of document.querySelectorAll('canvas[data-reaction-kind=arrival]:not([data-reaction-notice])')) {
      if (!canvas.style.width || !visible(canvas)) continue
      const box = rect(canvas)
      for (const row of document.querySelectorAll('.gchat :is(.gchat-qrow,.gchat-qcard)[data-reaction=arrival][data-quest]')) {
        if (!visible(row)) continue
        const id = row.dataset.quest
        if (!paintedRows.has(canvas)) {
          const r = rect(row), sx = canvas.width/box.w, sy = canvas.height/box.h
          const pixels = canvas.getContext('2d').getImageData((r.x-box.x)*sx,(r.y-box.y)*sy,r.w*sx,r.h*sy)
          if (pixels.data.some((v,i) => i%4 === 3 && v > 0)) paintedRows.set(canvas,id)
        }
        if (paintedRows.get(canvas) === id) ids.push(id)
      }
    }
    return ids
  }
  const reading = () => {
    if (!window.readingKey) return
    const chat = one('.gchat .chat')
    const row = chat?.querySelector('[data-item="'+CSS.escape(window.readingKey)+'"]')
    if (!row) return
    const r = rect(row), pane = rect(chat)
    if (r.bottom > pane.y && r.y < pane.bottom) return {key:row.dataset.item, offset:r.y-pane.y, range:chat.scrollHeight-chat.clientHeight}
  }
  const sample = () => {
    const a = one('[data-god-caption]'), ta = one('.gchat .write textarea')
    const sliding = a?.matches('[data-god-caption=flag]:not([data-exiting],[data-swiping])')
    const s = a && getComputedStyle(sliding ? a.querySelector('.god-cap-body') : a)
    const m = new DOMMatrix(s && s.transform !== 'none' ? s.transform : undefined)
    const stray = [...document.querySelectorAll('.effect-words,.effect-live-status,[data-effect-caption],.effect-scene strong,[data-effect-text]')]
      .filter(e=>!e.closest('[data-god-caption]') && visible(e) && (e.textContent.trim() || e.dataset.title))
      .map(e=>[e.className,e.textContent,e.dataset.title,rect(e)])
    // Earlier scenes may still be finishing. Stage.draw positions each canvas
    // on its first draw, after mounting and sizing it.
    const artwork = [...document.querySelectorAll('.effect-scene[data-name=posted] canvas')]
      .filter(canvas => visible(canvas) && (canvas.style.transform || canvas.classList.contains('impact-overlay')))
      .map(canvas => canvas.parentElement.dataset.questId).concat(rowArtwork())
    const headline = a?.querySelector('.god-cap-headline, [data-effect-state], strong')
    const title = a?.querySelector('.god-cap-title')
    const text = (el,clip={}) => el && {value:el.innerText, visible:visible(el), size:parseFloat(getComputedStyle(el).fontSize),
      weight:+getComputedStyle(el).fontWeight, fits:fits(el,clip), clip, rect:rect(el)}
    return {ms:Math.round(performance.now()-window.startTime), phase:window.phase, stray,
      art:artwork.at(-1), artwork,
      icon:visible(one('.god-cap-state-icon')), iconRect:box('.god-cap-state-icon svg'), number:text(one('.god-cap-num')),
      sparks:a && getComputedStyle(a.querySelector('.god-cap-portrait') || a,'::before').animationName,
      body:a && getComputedStyle(a.querySelector('.god-cap-body')).opacity,
      bodyTop:a && rect(a.querySelector('.god-cap-body')).y-rect(a).y,
      count:document.querySelectorAll('[data-god-caption]').length, mode:a?.dataset.godCaption, moment:a?.dataset.moment,
      sliding, id:a?.dataset.quest, words:a?.innerText, painted:visible(a), r:rect(a), opacity:s && +s.opacity,
      tx:m.e,ty:m.f,scale:m.a, compact:a?.hasAttribute('data-compact'), crowded:a?.hasAttribute('data-crowded'),
      animation:s?.animationName, duration:s?.animationDuration, headline:text(headline), title:text(title),
      portrait:box('.god-cap-portrait'), line:box('[data-god-caption-countdown]'),
      toggle:target(one('[data-god-caption-toggle]')), close:target(one('[data-god-caption-dismiss]')),
      head:box('.gchat-head'), pane:box('.gchat'), composer:box('.gchat .write'), viewport:visualViewport.height,
      focus:ta===document.activeElement, draft:ta?.value, selection:[ta?.selectionStart,ta?.selectionEnd],
      reading:reading(), scroll:one('.gchat .chat')?.scrollTop, overflow:document.documentElement.scrollWidth-innerWidth}
  }
  window.sample = sample
  // A row can paint after our rAF callback and be removed by its watchdog
  // before the next one. Retain the same pixel-checked frame on a driver poll.
  window.postedArtwork = id => {
    if (window.samples.some(f => f.artwork.includes(id))) return true
    const frame = sample()
    if (!frame.artwork.includes(id)) return false
    window.samples.push(frame)
    return true
  }
  window.resetFrames = () => { window.samples=[]; window.startTime=performance.now(); window.phase='arrival' }
  window.resetFrames()
  function tick() { if(window.samples.length<1600) window.samples.push(sample()); requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
})()`

type Box = { x: number; y: number; w: number; h: number; right: number; bottom: number }
type Label = { value: string; visible: boolean; size: number; weight: number; fits: boolean; clip: Clip; rect: Box }
type Frame = {
  ms: number; art?: string; artwork: string[]; phase: string; stray: unknown[]; count: number; mode?: string; moment?: string; id?: string
  words?: string; painted: boolean; r?: Box; opacity: number; tx: number; ty: number; scale: number
  sliding?: boolean; icon: boolean; iconRect?: Box; number?: Label; sparks?: string; body?: string; bodyTop?: number
  animation?: string; duration?: string; crowded?: boolean; compact?: boolean
  headline?: Label; title?: Label; portrait?: Box; line?: Box
  toggle?: Box & { clear: boolean }; close?: Box & { clear: boolean }
  head: Box; pane: Box; composer: Box; viewport: number; focus: boolean; draft: string; selection: number[]
  reading?: { key: string; offset: number; range: number }
  scroll: number; overflow: number
}

async function bounded<T>(promise: Promise<T>, label: string, ms = 5000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(Error("Timeout: "+label)), ms)
    })])
  } finally { clearTimeout(timer) }
}

async function painted(p: PageHandle) {
  if (p.engine === "webkit") {
    // Page.snapshotRect requests a real paint without waiting for a display tick.
    await p.picture!()
    return
  }
  await p.eval("window.readyPaint=false; requestAnimationFrame(()=>requestAnimationFrame(()=>window.readyPaint=true))")
  await p.waitFor("window.readyPaint","layout painted",3000)
}

async function open(page: PageHandle, s: Session, width: number, flag: boolean, height = width === 1440 ? 940 : 800) {
  await page.setViewport(width, height, "dark", false, width !== 1440)
  await page.clearCookies()
  await page.setCookie("ichor", flag ? s.tokens.reader : s.tokens.owner, s.url)
  await page.navigate(s.url + "/#w/lantern/chat")
  await page.waitFor(`document.querySelector("${editor}")`, "signed-in chat", 30000)
  await page.eval("window.focus()")
  await page.waitFor("document.hasFocus() && !document.hidden", "foreground chat")
  await preferences(page, "strong", true)
  await page.eval(observer)
  await page.eval(captionMotionObserver)
  await painted(page)
}

async function preferences(page: PageHandle, strength: "none" | "strong", anyway: boolean) {
  await page.eval(`(() => {
    const value=JSON.stringify({strength:"${strength}",anyway:${anyway},sound:false,offered:true})
    localStorage.setItem("effects",value)
    dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:value}))
  })()`)
}

async function prepareDraft(page: PageHandle) {
  await page.eval(`(() => {
    const ta=document.querySelector("${editor}")
    ta.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(ta,"Keep this draft")
    ta.dispatchEvent(new Event("input",{bubbles:true}))
    ta.setSelectionRange(5,9)
  })()`)
  await page.waitFor('document.querySelector(".app[data-chat-focus] .gchat .write textarea:focus")', "focused draft")
  await painted(page)
}

// WebKit snapshots don't drain the ResizeObserver -> animation frame work
// queued by composer focus and again by the “To the end” strip. As in
// chat-follow, let layout finish before scrolling and before recording.
async function settleHistory(page: PageHandle) {
  await page.eval(`(() => {
    window.historyReady=false
    const chat=document.querySelector(".gchat .chat")
    const archive=${JSON.stringify(archive)}
    let previous, stable=0
    function tick() {
      const layout=[chat.scrollTop,chat.scrollHeight,chat.clientHeight].join()
      const mounted=new Set([...chat.querySelectorAll("[data-msg]")].map(row=>row.dataset.msg))
      const ready=archive.every(id=>mounted.has(id)) && chat.scrollHeight>chat.clientHeight &&
        document.fonts.status!=="loading"
      stable=!ready ? 0 : layout===previous ? stable+1 : 1
      previous=layout
      if (stable>=4) window.historyReady=true
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })()`)
  await page.waitFor("window.historyReady","all archive rows 100–149 mounted with stable scroll range",5000)
}

async function browseHistory(page: PageHandle, first?: string) {
  // A phone initially mounts only the last 24 entries, including message 149.
  await settleHistory(page)
  const target = await page.eval<{top:number; range:number}>(`(() => {
    const chat=document.querySelector(".gchat .chat")
    const row=${first ? `document.querySelector(${JSON.stringify(first)})` : "null"}
    const top=row ? chat.scrollTop+row.getBoundingClientRect().top-chat.getBoundingClientRect().top-40
      : Math.round((chat.scrollHeight-chat.clientHeight)/3)
    chat.dispatchEvent(Object.assign(new Event("touchmove",{bubbles:true}),{touches:[{clientX:100,clientY:240}]}))
    window.readingScroll=chat.scrollTop===top
    chat.scrollTop=top
    if (!window.readingScroll) {
      // Let Scroll remember the row in this task, before a pending viewport
      // layout can follow the end again. Still wait for WebKit's native event.
      chat.dispatchEvent(new Event("scroll"))
      chat.addEventListener("scroll",()=>{ window.readingScroll=true },{once:true})
    }
    const pane=chat.getBoundingClientRect()
    const anchor=row?.closest("[data-item]") ?? [...chat.querySelectorAll(".gchat-item[data-msg]")]
      .find(el=>el.getBoundingClientRect().top>=pane.top)
    window.readingKey=anchor?.dataset.item
    return {top,range:chat.scrollHeight-chat.clientHeight}
  })()`)
  await page.waitFor(`window.readingScroll && !!document.querySelector(".gchat .fresh")`, "chat reading anchor")
  await settleHistory(page)
  const position = await current(page)
  assert(target.top > 0 && near(position.scroll,target.top,1) && position.reading && position.focus &&
    position.draft === "Keep this draft" && position.selection.join() === "5,9",
    "chat reading anchor "+JSON.stringify({target,position}))
}

function sameReading(before: Frame, frame: Frame) {
  return before.reading && frame.reading && frame.reading.key === before.reading.key &&
    near(frame.reading.offset,before.reading.offset,1) && near(frame.scroll,before.scroll)
}

async function tap(page: PageHandle, selector: string, width: number) {
  const [x,y] = await page.eval<[number,number]>(`(() => {
    const r=document.querySelector("${selector}").getBoundingClientRect()
    return [r.x+r.width/2,r.y+r.height/2]
  })()`)
  if (width !== 1440) await page.touchTap!(x,y)
  else await page.eval(`document.elementFromPoint(${x},${y}).closest("button").click()`)
}

async function swipe(page: PageHandle) {
  await page.eval(`(() => {
    const a=document.querySelector("[data-god-caption=flag]"), r=a.getBoundingClientRect()
    for(const [type,dx] of [["pointerdown",0],["pointermove",18],["pointermove",71],["pointerup",71]])
      a.dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,pointerId:7,pointerType:"touch",
        isPrimary:true,clientX:r.left+8+dx,clientY:r.top+20}))
  })()`)
}

const current = (p: PageHandle) => p.eval<Frame>("window.sample()")
// Transfer the ledger as one string instead of walking every nested rectangle
// through the inspector's return-by-value object serializer.
const frames = async (p: PageHandle): Promise<Frame[]> => JSON.parse(await p.eval<string>("JSON.stringify(window.samples)"))
const near = (a: number, b: number, tolerance = 2) => Math.abs(a-b) <= tolerance
const absent = `!document.querySelector("${cap}")`

function evidence(page: PageHandle, width: number, name: string) {
  const { label, shots, failures, completed } = runs.get(page)!
  const tag = [label, page.engine, width, name].join("-")
  const pictures: Record<string, unknown>[] = []
  const faults = new Set<string>()
  const check = (ok: unknown, message: string) => { if (!ok) faults.add(message) }
  async function shot(label: string, analyze = false) {
    const { png, frame, report } = await captureCaptionPixels(page,analyze)
    const f: Frame = frame
    const file = tag + "-" + label + ".png"
    writeFileSync(join(shots, file), png)
    pictures.push({ file, frame: f, pixels: report })
    if (analyze) {
      check(report.width === width, "wrong viewport width")
      check(report.close?.range > 35 && report.close?.bright >= 10, "missing × pixels")
      if (f.mode === "folded") {
        check(report.number?.range > 35, "missing folded number pixels")
        check((f.compact ? report.icon : report.headline)?.range > 35, "missing folded status pixels")
      }
      if (label === "header") {
        // Check ink in the same unmodified frame as the glyph and clip bounds.
        check(report.number?.bright >= 10, "blank folded number")
        if (!f.compact) check(report.headline?.bright >= 10, "blank folded headline")
        // Independently check that the same strokes survive the next paint.
        // Never change the page's overflow to generate a reference image.
        const settled = await captureCaptionPixels(page,true)
        const next: Frame = settled.frame
        const file = tag+"-header-settled.png"
        writeFileSync(join(shots,file),settled.png)
        pictures.push({file,frame:next,pixels:settled.report})
        check(next.id === f.id && next.mode === "folded" && next.compact === f.compact,
          "header changed during ink comparison")
        for (const key of ["number","headline"] as const) {
          if (key === "headline" && f.compact) continue
          const crop = settled.report.crops[key]
          const pixels = settled.report.glyphs?.[key]
          const reference = report.glyphs?.[key]
          const clip = next[key]?.clip
          const {scaleX,scaleY} = settled.report.image
          const {x,y} = settled.report.viewport
          if (clip && pixels && reference && JSON.stringify(crop.image) === JSON.stringify(report.crops[key].image)) {
            crop.lost = lostCaptionInk(pixels,reference,crop.image,{
              left:(clip.left-x)*scaleX, right:(clip.right-x)*scaleX,
              top:(clip.top-y)*scaleY, bottom:(clip.bottom-y)*scaleY,
            })
          }
          check(next[key]?.visible && next[key]?.fits && next[key]?.value === f[key]?.value &&
            settled.report[key]?.range > 35 && settled.report[key].bright >= 10 && crop.lost === 0,
            "unstable folded "+key+" "+JSON.stringify({crop,clip}))
        }
        delete report.glyphs
        delete settled.report.glyphs
      }
      if (f.mode === "card") {
      check(report.portrait?.colors >= 4 && report.portrait?.range > 55 && report.portrait?.bright >= 15, "blank portrait")
      if (f.moment === "posted") check(report.portrait?.chroma > 100, "missing colored workspace character")
      check(report.line?.bright > report.line?.pixels * .35, "countdown ink missing")
      check(report.headline?.range > 65 && report.title?.range > 35, "unreadable headline/title")
      check(report.edge?.bright > 30 && report.card?.bright < report.card?.pixels * .5, "missing tint or dark surface")
    }
    }
    return f
  }
  async function finish(q?: Identity) {
    const trace = await frames(page)
    const motion = await page.eval<{ error?: string }[]>("window.captionMotion")
    check(trace.length && pictures.length && motion.length,"missing frame or motion evidence")
    check(trace.every(frame => frame.mode !== "card" ||
      [frame.close,frame.toggle].every(t => t && t.w >= 44 && t.h >= 44)),"card controls below 44px during entry")
    check(trace.every(frame => !frame.sliding || (frame.close?.clear && frame.close.w >= 44 &&
      frame.close.h >= 44 && frame.close.right <= width && near(frame.close.right,frame.pane.right,1))),
      "flag dismiss target clipped or blocked during entry")
    for (const entry of motion) if (entry.error) check(false,entry.error)
    const stray = trace.filter(f => f.stray.length)
    check(!stray.length, "visible text outside presenter")
    check(trace.every(f => !f.painted || !f.r || f.r.bottom <= f.viewport+1), "outside visible height")
    check(trace.every(f => !f.painted || !f.r || f.r.bottom <= f.composer.y+1), "composer covered")
    check(trace.every(f => f.count <= 1), "stacked notices")
    const result = { tag, accepted: q, during: stray.filter(f => f.phase !== "exit").length,
      afterDismiss: stray.filter(f => f.phase === "exit").length, firstStray: stray[0]?.stray,
      rendered: [...new Set(trace.filter(f => f.painted).map(f => [f.id,f.moment,f.mode].join("/")))],
      frames: trace.length, faults: [...faults] }
    console.log(JSON.stringify(result))
    writeFileSync(join(shots,tag+".json"),JSON.stringify({ ...result, pictures, trace, motion }))
    if (faults.size) failures.push(tag + " " + [...faults].join(", "))
    else completed.push(name)
  }
  return { check, shot, finish }
}

function targets(f: Frame, check: ReturnType<typeof evidence>["check"]) {
  for (const t of [f.toggle, f.close]) check(t?.clear && t.w >= 43.5 && t.h >= 43.5, "occluded or small control")
  check(f.r && f.r.x >= -1 && f.r.right <= f.pane.right+1 && f.r.y >= 0 &&
    f.r.bottom <= Math.min(f.composer.y,f.viewport)+1 && f.overflow <= 1, "clipping or composer overlap")
}

// Use the queue's existing dialog pause while seeking and capturing frames.
// The CSS timeline still runs. Start measuring reading time only on resume.
async function pauseReading(page: PageHandle) {
  await page.eval(`(() => {
    const pause = document.createElement("dialog")
    pause.id = "caption-capture-pause"
    pause.style.display = "none"
    pause.open = true
    document.body.append(pause)
  })()`)
}

function resumeReading(page: PageHandle) {
  return page.eval<number>(`(() => {
    document.getElementById("caption-capture-pause")?.remove()
    return performance.now()-window.startTime
  })()`)
}

async function reproduce(p: PageHandle, s: Session, width: number, flag: boolean, i: number, detailed: boolean) {
  const { check, shot, finish } = evidence(p,width,(flag ? "E" : "A") + i)
  const entranceKind = flag ? "flag" : "card"
  await p.eval(`window.resetFrames(); window.liveEntrance=${JSON.stringify(detailed ? entranceKind : null)}`)
  let q: Identity | undefined
  try {
    // snapshotRect can complete before WPE delivers its first display tick.
    // Warm the actual frame clock before starting the short-lived row effect.
    if (p.engine === "webkit") {
      await p.waitFor('window.samples.length >= 2 && document.fonts.status === "loaded"',
        "foreground frames before post", 8000)
      await p.eval("window.resetFrames()")
    }
    const before = await current(p)
    if (detailed && !flag) await pauseReading(p)
    q = await s.post(i)
    await p.waitFor(`document.querySelector("${cap}")?.dataset.quest === ${JSON.stringify(q.id)}`, "post " + i, 4500)
    // Let the row paint before screenshot seeks or PNG encoding can monopolize
    // WebKit's rendering thread. The live entrance is recorded in parallel.
    await p.waitFor(`window.postedArtwork(${JSON.stringify(q.id)})`,
      "drawn posted artwork "+q.id,3500).catch(error => check(false,String(error)))
    if (detailed) {
      // Require actual playback as well as the helper's keyframe sweep.
      await p.waitFor(`window.captionPlaying(${JSON.stringify(q.id)}, "${entranceKind}")`,
        "running entrance",5000)
      await phase(p,"arrival")
      await shot("entrance",flag)
      // The quarter-slide is an additional in-page motionPlan point.
      if (flag) await p.eval('window.sampleCaptionMotion("between")')
      else await phase(p,"hop")
      await shot("between",flag)
      await phase(p,"overshoot")
      await shot("overshoot",flag)
    }
    try {
      await phase(p,"rest")
    } catch (error) {
      // The original chip has different keyframes. Keep that failure, but
      // let it settle naturally so we still capture the label before and after ×.
      check(false,String(error))
      await Bun.sleep(540)
    }
    const f = await shot("rest", detailed)
    check(f.id === q.id && f.moment === "posted" && f.painted && f.words?.includes("#"+q.n), "wrong rendered post")
    check(f.mode === (flag ? "flag" : "card"), "wrong saved style")
    targets(f,check)
    if (f.r) {
      check(f.r.y >= f.head.bottom-1 && f.r.y <= f.head.bottom+20, "gap below header")
      if (flag) check(f.icon && f.number?.visible && f.number.fits && near(f.r.right,f.pane.right) && f.r.w < 190, "flag must be compact and flush right")
      else {
        check(near(f.r.h,72,6) && near(f.r.right,f.pane.right-9,3) &&
          (width > 500 || near(f.r.x,f.pane.x+9,3)), "card size or gutters")
        check(f.headline?.value === "Quest #"+q.n+" posted" && f.headline.visible && f.headline.fits &&
          f.headline.weight >= 600 && near(f.headline.size,16,1), "numbered headline")
        check(f.title?.visible && f.title.fits && f.title.value === q.title && near(f.title.size,13,1), "subtitle")
        check(f.portrait && near(f.portrait.w,46) && near(f.portrait.h,46), "portrait geometry")
        check(f.line && near(f.line.h,2,.5), "countdown geometry")
      }
    }
    if (detailed) {
      const entrance = (await frames(p)).filter(x => x.id === q!.id && x.mode === f.mode)
      check(near(parseFloat(f.duration || "")*1000,flag ? 440 : 420,15), "entrance duration")
      check(flag ? entrance.some(x => x.tx > 5) && entrance.some(x => x.tx < -1)
        : entrance.some(x => x.ty < -1 && x.scale < 1) && entrance.some(x => x.ty > .5 && x.scale > 1), "missing entrance motion")
      if (!flag) {
        const hop = entrance.filter(x => x.portrait && x.r).map(x => (x.portrait!.y-x.r!.y)/x.scale)
        check(Math.max(...hop)-Math.min(...hop) >= 4, "portrait did not hop")
        check(entrance.some(x => x.sparks && x.sparks !== "none") &&
          entrance.some(x => Number(x.body) < x.opacity) && Number(f.body) === 1, "missing sparks or delayed text")
        check(await p.eval('!!document.querySelector("[data-god-caption=card][data-paused]")'),"capture clock not paused")
        const resumed = await resumeReading(p)
        await p.waitFor(`window.sample().line?.w < ${(f.line?.w ?? 0)-20}`,"visible countdown drain",2000)
        const mid = await shot("drain",true)
        check(mid.line && f.line && mid.line.w < f.line.w-20, "line did not drain")
        await p.waitFor('document.querySelector("[data-god-caption=folded]")', "four-second fold", 5200)
        await phase(p,"arrival")
        await shot("fold-start")
        await phase(p,"fold")
        await shot("fold-between")
        await phase(p,"header")
        const folded = await shot("header",true)
        const fold = (await frames(p)).filter(x => x.mode === "folded")
        check(near((fold[0]?.ms ?? 0)-resumed,4000,260), "fold time")
        check(near(parseFloat(folded.duration || "")*1000,340,20) &&
          fold.some(x => Math.abs(x.ty)>1 || Math.abs(x.tx)>1 || Math.abs(x.scale-1)>.02), "missing fold motion")
        check(folded.mode === "folded" && folded.r && folded.r.bottom <= folded.head.bottom+2 && folded.words?.includes("#"+q.n), "missing numbered header")
        check(folded.number?.visible && folded.number.fits && folded.number.value === "#"+q.n, "unreadable folded number")
        check(folded.compact ? folded.icon : folded.headline?.visible && folded.headline.fits &&
          folded.headline.value === "Posted", "unreadable header status")
        targets(folded,check)
      }
      await tap(p,toggle,width)
      await p.waitFor('document.querySelector("[data-god-caption=details]")', "expanded details", 2000)
      await phase(p,"settled")
      const details = await shot("details")
      check(details.words?.includes(q.title) && details.words.includes("#"+q.n), "incomplete details")
      targets(details,check)
      await tap(p,toggle,width)
      await p.waitFor('document.querySelector("[data-god-caption]:not([data-god-caption=details])")',"collapsed details",2000)
      await phase(p,"settled")
    }
    await p.eval('window.phase="closing"')
    if (flag && detailed) await swipe(p)
    else await tap(p,dismiss,width)
    if (detailed) {
      await phase(p,"exit")
      await shot("exit")
    }
    await p.waitFor(absent, "dismissal", 1800)
    await p.eval('window.phase="exit"')
    await shot("dismissed")
    // A posted scene runs for 1.8 s. Keep observing after the presenter leaves.
    const observation = detailed ? 750 : 1550
    await Bun.sleep(Math.max(observation,1850-(await current(p)).ms))
    const trace = await frames(p)
    check(trace.some(x => x.artwork.includes(q!.id)), "posted artwork never appeared")
    if (detailed) check(trace.some(x => x.phase === "closing" && x.r && x.opacity > 0 && x.opacity < .999), "no intermediate exit")
    check(!(await current(p)).count, "notice returned")
    check(trace.length > 0 && trace.every(x => x.focus && x.draft === "Keep this draft" &&
      x.selection.join() === "5,9" && near(x.scroll,before.scroll) && near(x.composer.y,before.composer.y)), "editing or scroll changed")
  } catch (e) {
    check(false, String(e))
    await shot("failure").catch(() => {})
    await p.eval('document.querySelector("[data-god-caption-dismiss]")?.click()').catch(() => {})
    await p.waitFor(absent,"failed post cleanup",1500)
  } finally {
    if (detailed && !flag) await resumeReading(p)
    await finish(q)
  }
}

async function supplemental(p: PageHandle, s: Session, width: number, flag: boolean) {
  const tag = flag ? "E" : "A"
  const base = flag ? 15 : 5
  const mode = flag ? "flag" : "card"
  const shown = (q: Identity, moment = "posted") => p.waitFor(
    `document.querySelector('[data-god-caption][data-quest="${q.id}"][data-moment="${moment}"]:not([data-exiting])')`,
    q.title + " " + moment, 4200)
  async function clear() {
    await tap(p,dismiss,width)
    await p.waitFor(absent,"clear notice",2000)
  }
  async function scenario(name: string, run: (e: ReturnType<typeof evidence>) => Promise<void>) {
    const e = evidence(p,width,tag+"-"+name)
    await p.eval("window.resetFrames()")
    try { await run(e) }
    catch (error) {
      e.check(false,String(error))
      await e.shot("failure").catch(() => {})
      await p.eval('document.querySelector("[data-god-caption-dismiss]")?.click()').catch(() => {})
      await p.waitFor(absent,"failed scenario cleanup",1500)
    } finally { await e.finish() }
  }
  await scenario("reading",async ({check,shot}) => {
    const before = await current(p)
    const q = await s.post(base+9)
    await shown(q)
    await phase(p,"settled")
    await shot("anchored")
    await clear()
    const changed = [...await frames(p),await current(p)].find(f => !sameReading(before,f) ||
      f.draft !== before.draft || !f.focus || f.selection.join() !== "5,9")
    check(before.scroll > 0 && !changed,"reading position or selection changed "+JSON.stringify({
      anchor:before.reading, observed:changed?.reading, before:before.scroll, ms:changed?.ms, scroll:changed?.scroll, focus:changed?.focus,
      selection:changed?.selection, draftChanged:changed && changed.draft !== before.draft,
    }))
  })
  await scenario("space",async ({check,shot}) => {
    try {
      await p.setFakeVisualViewport!(Math.ceil((await current(p)).head.bottom)+40)
      const q = await s.post(base)
      await shown(q)
      await p.waitFor('document.querySelector("[data-crowded][data-god-caption=folded]")',"crowded header",1500)
      await phase(p,"settled")
      const crowded = await shot("crowded")
      check(crowded.r && crowded.r.bottom <= crowded.head.bottom+2,"crowded control outside header")
      if (flag && width === 1440) await Bun.sleep(4200)
      await p.setFakeVisualViewport!(420)
      await p.waitFor(`document.querySelector("[data-god-caption=${mode}]")`,"restored space",1700)
      await phase(p,"settled")
      const restored = await shot("restored")
      check(restored.id === q.id && restored.viewport === 420,"wrong restored notice")
      targets(restored,check)
      await clear()
    } finally { await p.setFakeVisualViewport!(null) }
  })
  await scenario("level",async ({check,shot}) => {
    await s.fixture("level")
    await p.waitFor('document.querySelector("[data-god-caption][data-moment=level]")',"Leader without quest",3500)
    await phase(p,"settled")
    const f = await shot("standalone")
    check(!f.id && f.mode === mode && !f.words?.includes("#"),"Leader notice invented quest")
    await tap(p,toggle,width)
    await p.waitFor('document.querySelector("[data-god-caption=details]")',"level details",2000)
    await phase(p,"settled")
    const details = await shot("details")
    check(details.mode === "details" && /Kestrel.*level/i.test(details.words || ""),"missing Leader name or level")
    await clear()
  })
  await scenario("replacement",async ({check,shot}) => {
    const before = await current(p)
    await pauseReading(p)
    try {
      const q = await s.post(base+1)
      await s.fixture("claim "+q.id)
      const next = await s.post(base+2)
      await shown(q)
      await p.waitFor('document.querySelector("[data-god-caption][data-paused]")',"queue paused for capture")
      await phase(p,"settled")
      const posted = await shot("posted")
      check(posted.id === q.id && posted.moment === "posted","missing initial post")
      await tap(p,dismiss,width)
      await shown(q,"taken")
      await phase(p,"arrival")
      await shot("planning-start")
      await phase(p,"overshoot")
      await shot("planning-between")
      await phase(p,"settled")
      const planning = await shot("planning")
      check(planning.id === q.id && planning.moment === "taken" && planning.mode === mode && planning.words?.includes("#"+q.n),"missing planning notice")
      if (!flag) check(/plan/i.test(planning.words || ""),"stale posted headline")
      await tap(p,dismiss,width)
      await shown(next)
      await phase(p,"arrival")
      await shot("next-start")
      await phase(p,"overshoot")
      await shot("next-between")
      await phase(p,"settled")
      const rest = await shot("next")
      check(rest.id === next.id && rest.moment === "posted" && rest.mode === mode && rest.words?.includes("#"+next.n),"replacement identity")
      const trace = await frames(p)
      for (const [id,moment] of [[q.id,"taken"],[next.id,"posted"]]) {
        check(trace.some(f => f.id === id && f.moment === moment && (flag ? f.tx > 1 : f.ty < -1)), "missing fresh animation "+moment)
      }
      await clear()
    } finally {
      await resumeReading(p)
    }
    await Bun.sleep(800)
    check(await p.eval(absent),"repeated arrival after dismissal")
    check((await frames(p)).every(x => sameReading(before,x) && x.focus && x.draft === before.draft &&
      x.selection.join() === "5,9"),"replacement changed reading position or selection")
  })
  await scenario("replay",async ({check,shot}) => {
    await p.eval(`Object.defineProperty(document,"hidden",{configurable:true,value:true});document.dispatchEvent(new Event("visibilitychange"))`)
    let q: Identity
    try {
      q = await s.post(base+3)
      await s.fixture("claim "+q.id)
      await p.waitFor(`document.querySelector('.gchat [data-quest="${q.id}"][data-state="planning"]') && !document.querySelector("${cap}")`,"hidden row",3500)
      await painted(p)
    } finally {
      await p.eval('delete document.hidden;document.dispatchEvent(new Event("visibilitychange"))')
    }
    await shown(q,"taken")
    await phase(p,"settled")
    await shot("returned")
    await clear()
    await Bun.sleep(1000)
    check((await frames(p)).every(f => !f.id || (f.id === q.id && f.moment === "taken")) && await p.eval(absent),
      "missed states replayed twice")
  })
  await scenario("backfill",async ({check,shot}) => {
    await p.eval('document.querySelector(".gchat .chat").scrollTop=1000000')
    await painted(p)
    await p.eval('dispatchEvent(new Event("offline"))')
    let missed: Identity
    try { missed = await s.post(base+4) }
    finally { await p.eval('dispatchEvent(new Event("online"))') }
    await p.waitFor(`document.querySelector('.gchat [data-quest="${missed.id}"]:not([data-effect-caption])')`,"backfilled row",4000)
    await Bun.sleep(900)
    await shot("connected")
    const live = await s.post(base+5)
    await shown(live)
    await phase(p,"settled")
    await shot("live")
    await clear()
    await Bun.sleep(900)
    check((await frames(p)).every(f => !f.id || f.id === live.id) && await p.eval(absent),"backfill leaked or repeated")
  })
  await prepareDraft(p)
  await browseHistory(p)
  await scenario("motion",async ({check,shot}) => {
    try {
      await preferences(p,"none",true)
      await s.post(base+6)
      await Bun.sleep(1000)
      await shot("none")
      check((await frames(p)).every(f => !f.count),"None rendered a notice")
      await preferences(p,"strong",false)
      const q = await s.post(base+7)
      await shown(q)
      await phase(p,"settled")
      const still = await shot("reduced")
      check(still.mode === mode && still.painted && (await frames(p)).filter(f=>f.id === q.id)
        .every(f => f.animation === "none" && !f.tx && !f.ty && f.scale === 1),"reduced motion moved or changed style")
      await clear()
    } finally { await preferences(p,"strong",true) }
  })
  // Only an owner can see the open prompt. This fixture's owner also
  // saved Side flag. Keep the member for every preceding E scenario.
  if (flag) {
    await p.navigate(s.url + "/health")
    await p.waitFor('location.pathname === "/health" && !window.sample', "member unloaded")
    await open(p,s,width,false)
  }
  await scenario("answer",async ({check,shot}) => {
    await p.eval('document.querySelector(".gchat .chat").scrollTop=1000000')
    await s.fixture("pending")
    await p.waitFor('document.querySelector(".gchat textarea.gask-input")',"pending decision",4000)
    await p.eval(`(() => {
      const answer=document.querySelector(".gchat textarea.gask-input")
      if(answer.closest("details")) answer.closest("details").open=true
      answer.scrollIntoView({block:"center"})
      answer.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(answer,"Keep this answer")
      answer.dispatchEvent(new Event("input",{bubbles:true}))
      answer.setSelectionRange(2,7)
    })()`)
    await painted(p)
    const q = await s.post(base+8)
    await shown(q)
    await phase(p,"settled")
    const question = await shot("question")
    check(question.id === q.id && (question.mode === mode || question.crowded),"wrong answer notice")
    check(await p.eval(`(() => {
      const b=document.activeElement.getBoundingClientRect(), r=document.querySelector("[data-god-caption]").getBoundingClientRect()
      return b.bottom<=r.top || b.top>=r.bottom || b.right<=r.left || b.left>=r.right
    })()`),"covered answer")
    await clear()
    await painted(p)
    await shot("dismissed")
    check(s.pending() === "open" && await p.eval(`document.activeElement.matches("textarea.gask-input") &&
      document.activeElement.value==="Keep this answer" && document.activeElement.selectionStart===2 &&
      document.activeElement.selectionEnd===7`),"dismissal altered pending answer")
  })
}

async function busyChat(p: PageHandle, s: Session, width: number, flag: boolean, rows: number, wideRows = false) {
  const { check, shot, finish } = evidence(p,width,wideRows ? "busy-full" : flag ? "busy-flag" : "busy-fold")
  const desktop = width === 1440
  const first = `.gchat-qrow[data-quest="${draftId(700)}"]`
  try {
    await open(p,s,width,flag,844)
    if (desktop) {
      // The production reply toolbar reserves its gutter only for a fine
      // pointer. Headless engines differ in their native hover capability.
      // Exercise both existing media branches without setting row dimensions.
      const pointer = await p.eval(`(() => {
        const sheet=document.querySelector('style[data-ichor-css="reply"]').sheet
        const rule=[...sheet.cssRules].find(r=>r.media && r.media.mediaText.includes("hover") &&
          r.media.mediaText.includes("fine") && r.cssText.includes(".gchat-item"))
        const native=matchMedia(rule.media.mediaText).matches
        if(native===${wideRows}) rule.media.mediaText=native ? "not all" : "all"
        return {nativeFine:native, fine:${!wideRows}}
      })()`)
      console.log("desktop reply toolbar",pointer)
    }
    await prepareDraft(p)
    // With the keyboard up, ten phone rows leave no clear vertical gap.
    if (!desktop) {
      await p.setFakeVisualViewport!(560)
      await p.waitFor('Math.abs(document.querySelector(".gchat").getBoundingClientRect().bottom - 560) <= 1', "keyboard layout")
    }
    await p.waitFor(`document.querySelector('${first}')`, "running history")
    await browseHistory(p,first)
    await p.eval("window.resetFrames()")
    const before = await current(p)
    const q = await s.post(1)
    await p.waitFor(`document.querySelector('[data-god-caption][data-quest="${q.id}"]')`, "busy post")
    await phase(p,"arrival")
    await shot("arrival")
    await phase(p,"settled")
    const f = await shot("settled",true)
    // The stored reader is a guest, but active membership promotes the
    // authenticated /live role to member. Both roles here can open quests.
    const account = flag ? "reader" : "owner"
    await p.eval(`(() => {
      window.captionViewer = null
      const ws = new WebSocket("ws://" + location.host + "/live")
      ws.onmessage = event => {
        const message = JSON.parse(event.data)
        if (message.hello === undefined) return
        window.captionViewer = {id:message.me.id, role:message.me.role}
        ws.close()
      }
    })()`)
    await p.waitFor("!!window.captionViewer","busy account hello")
    const viewer = await p.eval<{id:string; role:string}>("window.captionViewer")
    check(viewer.id === account && viewer.role === (flag ? "member" : "owner"),"wrong busy account or role")
    const rowRight = await p.eval<number>(`document.querySelector('${first}').getBoundingClientRect().right`)
    const history = await p.eval<{id:string; guest:boolean; linked:boolean; number:string; right:number}[]>(`[...document.querySelectorAll('.gchat-qrow[data-tier=run]')].map(el=>({
      id:el.dataset.quest,guest:el.hasAttribute("data-guest"),right:el.getBoundingClientRect().right,
      linked:!!el.querySelector("a.gchat-qrow-hit[href]"),number:el.querySelector(".gchat-qrow-num")?.innerText
    }))`)
    for (let i=0; i<rows; i++) {
      const row = history.find(item => item.id === draftId(700+i))
      check(row && near(row.right,rowRight),"missing or misaligned running row "+i)
      check(row && row.guest === (viewer.role === "guest") && row.linked && row.number === "#"+(i+1),
        "wrong running row capabilities "+i)
    }
    console.log("busy layout",JSON.stringify({width,rows,flag,wideRows,viewer,history,gap:f.pane.right-rowRight,notice:f.r}))
    check(f.painted && f.number?.visible && f.number.value === "#"+q.n && f.number.fits,"busy update unreadable")
    targets(f,check)
    const trace = (await frames(p)).filter(x => x.id === q.id)
    if (wideRows) check(near(f.pane.right-rowRight,16,8),"expected full-width running rows")
    if (desktop && flag && !wideRows) {
      const gap = f.pane.right-rowRight
      check(near(gap,157,8) && f.r && f.r.w <= gap && f.r.x >= rowRight &&
        near(f.r.right,f.pane.right) && near(f.r.y,f.head.bottom+12,3) &&
        f.mode === "flag" && !f.crowded, "flag missed free strip of "+gap+"px")
      check(trace.some(x => x.tx > 5),"missing busy flag slide")
    } else {
      check(f.mode === "folded" && f.crowded && f.r && f.r.bottom <= f.head.bottom+1,"missing busy header")
      const offsets = trace.filter(x => x.crowded).map(x => x.bodyTop!)
      check(Math.max(...offsets)-Math.min(...offsets) > 5,"no visible header entrance")
    }
    await tap(p,toggle,width)
    await p.waitFor('document.querySelector("[data-god-caption=details]")',"busy details")
    await phase(p,"settled")
    const details = await shot("details")
    check(details.words?.includes(q.title),"missing busy details")
    targets(details,check)
    await tap(p,toggle,width)
    await p.waitFor('document.querySelector("[data-god-caption]:not([data-god-caption=details])")',"busy collapse",2000)
    await phase(p,"settled")
    if (flag) {
      await Bun.sleep(4200)
      const late = await shot("late")
      check(late.id === q.id && (desktop && !wideRows ? late.mode === "flag" : late.crowded),"lost flag after four seconds")
    }
    check((await frames(p)).every(x => x.focus && x.selection.join() === "5,9" &&
      x.draft === before.draft && sameReading(before,x)), "busy notice disrupted editing or reading")
    await p.setFakeVisualViewport!(null)
    await p.eval('document.querySelector(".gchat .chat").scrollTop=0')
    await p.waitFor(`document.querySelector("[data-god-caption=${flag ? "flag" : "card"}]")`,"busy space restored",1700)
    await phase(p,"settled")
    const restored = await shot("restored")
    check(restored.id === q.id && restored.painted && !restored.crowded,"wrong restored update")
    targets(restored,check)
    await tap(p,dismiss,width)
    await p.waitFor(absent,"busy dismissal")
    await shot("dismissed")
  } catch (error) {
    check(false,String(error))
    await shot("failure").catch(() => {})
  } finally { await finish() }
}

const posts = ["A1","A2","E3","E4"]
const scenarios = ["reading","space","level","replacement","replay","backfill","motion","answer"]

function expected(width: Width, full: boolean) {
  if (!full) return posts
  return [...posts,"busy-flag","busy-fold",...(width === 1440 ? ["busy-full"] : []),
    ...["A","E"].flatMap(style => scenarios.map(name => style+"-"+name))]
}

type Browser = ChromiumBrowser | WebKitBrowser

async function matrix(browser: Browser, width: Width, full: boolean, run: Run) {
  async function fixture(test: (p: PageHandle, s: Session) => Promise<void>, history = false, rows = 0, ownerFlag = false) {
    await isolated(async s => {
      const p = browser instanceof WebKitBrowser ? await browser.newPage({active:true}) : await browser.newPage()
      runs.set(p,run)
      try { await test(p,s) } finally { await bounded(p.close(),"page shutdown") }
    },history,rows,ownerFlag)
  }
  await fixture(async (p,s) => {
    for (const flag of [false,true]) {
      // Reuse the origin and profile, unloading the first subscription before
      // changing accounts. The member's saved choice must replace the default.
      if (flag) {
        await p.navigate(s.url + "/health")
        await p.waitFor('location.pathname === "/health" && !window.sample',"previous account unloaded")
      }
      await open(p,s,width,flag)
      await prepareDraft(p)
      for (let j=1; j<=2; j++) await reproduce(p,s,width,flag,j+(flag ? 2 : 0),full && j === 1)
    }
  })
  if (!full) return
  const rows = width === 1440 ? 11 : 10
  for (const flag of [true,false]) {
    await fixture((p,s) => busyChat(p,s,width,flag,rows),true,rows)
    await fixture(async (p,s) => {
      await open(p,s,width,flag)
      await prepareDraft(p)
      await browseHistory(p)
      await supplemental(p,s,width,flag)
    },true,0,flag)
  }
  if (width === 1440) await fixture((p,s) => busyChat(p,s,width,true,rows,true),true,rows)
}

async function launch(engine: Engine): Promise<Browser> {
  if (engine === "chromium") {
    const chrome = findChromium()
    assert(chrome,"Chromium required but unavailable")
    return ChromiumBrowser.launch(chrome,tmpdir())
  }
  const webkit = findWebKitBin()
  assert(webkit.bin,"WebKit required but unavailable: "+webkit.why)
  // Concurrent software-rendered shards otherwise each ask Mesa for a pool
  // sized to the whole host, starving the WebKit display clock.
  process.env.LP_NUM_THREADS ??= "2"
  process.env.WEBKIT_FORCE_VBLANK_TIMER = "1"
  return WebKitBrowser.launch(webkit.bin)
}

async function shard(engine: Engine, width: Width, full: boolean, shared?: Browser) {
  const start = performance.now()
  const capture = process.argv.find(x => x.startsWith("--capture="))?.slice(10)
  const label = capture ?? "run"
  assert(capture === undefined || capture === "before" || capture === "after","Expected --capture=before or --capture=after")
  const root = process.env.CAPTION_SHOTS || process.env.ICHOR_SHOTS || join(homedir(),"ichor","shots","god-caption-posts")
  mkdirSync(root,{recursive:true})
  const shots = mkdtempSync(join(root,`${engine}-${width}-${label}-`))
  const run: Run = { shots, label, completed: [], failures: [] }
  console.log("Emulated viewport only. Physical iPhone, keyboard and Safari unverified. Frames",shots)
  const wanted = expected(width,full)
  let passed = false
  const watchdog = setTimeout(() => {
    console.error("Caption shard timed out",engine,width,run.completed,shots)
    process.exit(1)
  },175_000)
  try {
    const browser = shared ?? await launch(engine)
    try { await matrix(browser,width,full,run) }
    finally { if (!shared) await bounded(browser.close(),"browser shutdown") }
    assert.equal(run.failures.length,0,run.failures.join("\n"))
    assert.deepEqual([...run.completed].sort(),[...wanted].sort(),"incomplete or duplicate caption scenarios")
    assert(performance.now()-start < 175_000,"Caption shard exceeded deadline")
    passed = true
  } finally {
    clearTimeout(watchdog)
    const counts = {
      posts: run.completed.filter(name => posts.includes(name)).length,
      busy: run.completed.filter(name => name.startsWith("busy-")).length,
      supplemental: run.completed.filter(name => /^[AE]-/.test(name)).length,
    }
    const summary = { engine,width,passed,elapsedMs:Math.round(performance.now()-start),...counts,
      total:run.completed.length,expected:wanted.length,...run }
    writeFileSync(join(shots,"manifest.json"),JSON.stringify(summary,null,2))
    console.log(JSON.stringify(summary))
  }
}

export async function runCaptionShard(engine: Engine, width: Width): Promise<void> {
  await shard(engine,width,true)
}

function manifest() {
  const files: string[] = []
  for (const engine of engines) for (const width of widths) {
    const name = `god-caption-posts-${engine}-${width}.ts`
    files.push(name)
    assert.equal(readFileSync(join(import.meta.dir,name),"utf8").trim(),
      `import { runCaptionShard } from "./god-caption-posts.ts"\n\nawait runCaptionShard("${engine}", ${width})`,name)
    const cases = expected(width,true)
    assert.equal(new Set(cases).size,width === 1440 ? 23 : 22)
  }
  assert.equal(files.length,6)
  assert.deepEqual(readdirSync(import.meta.dir).filter(f => /^god-caption-posts-.*\.ts$/.test(f)).sort(),files.sort())
  console.log("Six caption checks, twelve authenticated posts per engine",files)
}

async function main() {
  if (process.argv.includes("--service")) return service()
  if (!process.argv.slice(2).length) return manifest()
  const full = process.argv.includes("--full")
  const requireWebKit = process.argv.includes("--require-webkit")
  for (const engine of engines) {
    if (engine === "webkit" && !full && !requireWebKit) continue
    const available = engine === "chromium" ? findChromium() : findWebKitBin().bin
    const required = engine === "chromium" ? process.argv.includes("--require-browser") : requireWebKit
    if (!available && !required) {
      console.log("SKIP unavailable optional engine",engine)
      continue
    }
    const browser = await launch(engine)
    try {
      // Each width records four posts. Report failures after all twelve,
      // including when the first width reproduces the original defect.
      const errors: unknown[] = []
      for (const width of widths) {
        try { await shard(engine,width,full,browser) }
        catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, errors.map(String).join("\n"))
    } finally { await bounded(browser.close(),"browser shutdown") }
  }
}

if (import.meta.main) await main()
