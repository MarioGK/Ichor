import type { PageHandle } from "../phone.ts"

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
        throw Error('Incorrect landing transforms')
      if (kind === 'card' && !(s.arrival.portraitY-s.hop.portraitY >= 4 &&
          s.between.text < s.between.opacity && s.rest.text === 1 && s.spark.sparks.some(x => x > 0)))
        throw Error('Missing hop, spark or text movement')
    } else if (kind === 'flag' && (!near(s.arrival.tx,width*1.05,1) || !near(s.overshoot.tx,-width*.05,1)))
      throw Error('Incorrect flag slide')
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
    // Sweep synchronously before the first paint, including exits that the app
    // removes on a timer. Return every animation to its original playback time.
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
      const points = {}
      for (const [phase,time] of Object.entries(run.times)) points[phase] = record(run,phase,time)
      verify(kind,points,node.offsetWidth)
    } catch (e) {
      entry.error = String(e)
    } finally {
      animations.forEach((a,i) => { if (a.playState !== 'idle') a.currentTime = tracks[i].initial ?? 0 })
    }
    // WebKit can deliver several callbacks at time zero or suspend frame
    // delivery under load. The driver also reads the live animation directly.
    run.readPlayback = () => {
      const a = animations[0]
      if (!a || run.held) return
      const time = a.currentTime
      if (entry.playback.at(-1)?.time === time) return
      entry.playback.push({at:performance.now(), time, state:a.playState,
        transform:getComputedStyle(a.effect.target || node).transform})
    }
    const playback = () => {
      if (active !== run || entry.playback.length >= 3 || !animations.length) return
      run.readPlayback()
      if (animations[0].playState !== 'finished') requestAnimationFrame(playback)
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
    return active.entry.playback.some(t => t.time > 0 && (t.state === 'running' || t.state === 'finished'))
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
