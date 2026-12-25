/** Web Audio sound engine for all ten quest moments: sub, tone, noise and dark room through a soft limiter. */
import { prefs, subscribePrefs } from "./prefs.ts"
import type { MomentName } from "./types.ts"

const curves = new Map<number, Float32Array<ArrayBuffer>>()
function curve(k: number): Float32Array<ArrayBuffer> {
  let c = curves.get(k)
  if (!c) {
    c = new Float32Array(new ArrayBuffer(2049 * 4))
    for (let i = 0; i < 2049; i++) c[i] = Math.tanh((i / 1024 - 1) * k)
    curves.set(k, c)
  }
  return c
}

const loudness = (vol: number) => (Math.min(100, Math.max(0, vol)) / 100) ** 1.6

/** Deterministic PRNG so offline analysis and room IR are repeatable and never harsh. */
function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type AudioChain = {
  ctx: BaseAudioContext
  bus: GainNode
  room: ConvolverNode
  loud: GainNode
  hiss: AudioBuffer
}

/** Builds the shared warm chain (limiter, soft saturation, warm lowpass, dark room) on any BaseAudioContext. */
export function createChain(ctx: BaseAudioContext, volume: number): AudioChain {
  const limit = ctx.createDynamicsCompressor()
  limit.threshold.value = -9
  limit.ratio.value = 12
  limit.attack.value = 0.002
  limit.release.value = 0.16

  const out = ctx.createGain()
  out.gain.value = 0.55

  const soft = ctx.createWaveShaper()
  soft.curve = curve(2.0)
  soft.oversample = "4x"

  // Gentle warm shelf/lowpass keeps distortion harmonics silky and prevents anything shrill above ~2.5 kHz.
  const warm = ctx.createBiquadFilter()
  warm.type = "lowpass"
  warm.frequency.value = 2200
  warm.Q.value = 0.65

  const loud = ctx.createGain()
  loud.gain.value = loudness(volume)

  const bus = ctx.createGain()
  bus.connect(limit)
  limit.connect(out).connect(soft).connect(warm).connect(loud).connect(ctx.destination)

  const rand = mulberry32(0x1c404)
  const irLen = Math.floor(ctx.sampleRate * 1.45)
  const ir = ctx.createBuffer(2, irLen, ctx.sampleRate)
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch)
    let low = 0
    for (let i = 0; i < irLen; i++) {
      low += (rand() * 2 - 1 - low) * 0.14
      d[i] = low * (1 - i / irLen) ** 2.8 * 2.6
    }
  }
  const wet = ctx.createGain()
  wet.gain.value = 0.42
  const room = ctx.createConvolver()
  room.buffer = ir
  room.connect(wet).connect(bus)

  const hiss = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 2), ctx.sampleRate)
  const hd = hiss.getChannelData(0)
  for (let i = 0; i < hd.length; i++) hd[i] = rand() * 2 - 1

  return { ctx, bus, room, loud, hiss }
}

export const SOUND_LENGTH: Record<MomentName, number> = {
  posted: 0.52,
  taken: 0.98,
  task: 0.54,
  judge: 1.28,
  back: 1.18,
  asks: 1.72,
  passed: 1.26,
  delivered: 2.85,
  level: 1.85,
  stuck: 1.32,
}

export type ActiveSound = {
  /** AudioContext timestamp when the sound finishes naturally. */
  endAt: number
  /** Disconnects all nodes created for this sound. If `fade` is true, ramps to 0 quickly first. */
  stop: (fade?: boolean) => void
}

/** Schedules one of the ten moment sounds on a chain and returns a handle that cleans up every node it created. */
export function scheduleMomentSound(
  chain: AudioChain,
  name: MomentName,
  at: number,
  scale = 1,
): ActiveSound {
  const { ctx, bus, room, hiss } = chain
  const nodes: AudioNode[] = []
  const sources: AudioScheduledSourceNode[] = []

  const to = ctx.createGain()
  to.gain.value = scale
  to.connect(bus)
  const roomSend = ctx.createGain()
  roomSend.gain.value = name === "posted" || name === "task" ? 0.14 : 0.85
  to.connect(roomSend)
  roomSend.connect(room)
  nodes.push(to, roomSend)

  let maxEnd = at + SOUND_LENGTH[name]

  const trackEnd = (t: number) => {
    if (t > maxEnd) maxEnd = t
  }

  // Deep sub drop with warm waveshaped harmonics so phone speakers feel it too.
  function sub(t: number, from: number, end: number, len: number, v = 0.85, dirt = 2.8) {
    const o = ctx.createOscillator()
    const g = ctx.createGain()
    const w = ctx.createWaveShaper()
    const f = ctx.createBiquadFilter()
    o.type = "sine"
    o.frequency.setValueAtTime(from, t)
    o.frequency.exponentialRampToValueAtTime(Math.max(18, end), t + len * 0.45)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(v, t + 0.008)
    g.gain.setValueAtTime(v, t + len * 0.14)
    g.gain.exponentialRampToValueAtTime(0.0001, t + len)
    w.curve = curve(dirt)
    f.type = "lowpass"
    f.frequency.value = 380
    o.connect(g).connect(w).connect(f).connect(to)
    o.start(t)
    o.stop(t + len + 0.03)
    nodes.push(o, g, w, f)
    sources.push(o)
    trackEnd(t + len + 0.04)
  }

  // Warm filtered sawtooth / triangle voice.
  function tone(
    t: number,
    f: number,
    len: number,
    v: number,
    end = f,
    cut = 760,
    attack = 0.012,
    type: OscillatorType = "sawtooth",
  ) {
    const o = ctx.createOscillator()
    const g = ctx.createGain()
    const low = ctx.createBiquadFilter()
    o.type = type
    o.frequency.setValueAtTime(f, t)
    if (end !== f) o.frequency.exponentialRampToValueAtTime(Math.max(20, end), t + len)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(v, t + Math.min(attack, len * 0.5))
    g.gain.exponentialRampToValueAtTime(0.0001, t + len)
    low.type = "lowpass"
    low.frequency.setValueAtTime(Math.min(1800, cut), t)
    low.frequency.exponentialRampToValueAtTime(Math.max(90, Math.min(1800, cut) * 0.35), t + len)
    o.connect(g).connect(low).connect(to)
    o.start(t)
    o.stop(t + len + 0.03)
    nodes.push(o, g, low)
    sources.push(o)
    trackEnd(t + len + 0.04)
  }

  // Shaped bandpassed or lowpassed noise burst from the shared noise buffer.
  function noise(
    t: number,
    len: number,
    freq: number,
    v: number,
    end = freq,
    kind: BiquadFilterType = "bandpass",
    up = false,
    offset = 0.15,
  ) {
    const s = ctx.createBufferSource()
    const f = ctx.createBiquadFilter()
    const g = ctx.createGain()
    f.type = kind
    f.frequency.setValueAtTime(Math.min(1700, freq), t)
    f.frequency.exponentialRampToValueAtTime(Math.max(40, Math.min(1700, end)), t + len)
    f.Q.value = kind === "bandpass" ? 0.9 : 0.7
    const env = new Float32Array(65)
    for (let i = 0; i < 65; i++) env[i] = v * (up ? i / 64 : 1 - i / 64) ** 2
    g.gain.setValueCurveAtTime(env, t, len)
    s.buffer = hiss
    s.connect(f).connect(g).connect(to)
    s.start(t, offset % 0.8, len)
    nodes.push(s, f, g)
    sources.push(s)
    trackEnd(t + len + 0.04)
  }

  switch (name) {
    case "posted": {
      // Soft, short parchment-and-ink drop.
      sub(at, 96, 56, 0.24, 0.24, 1.3)
      tone(at + 0.01, 220, 0.28, 0.065, 196, 680, 0.016, "triangle")
      noise(at, 0.16, 420, 0.14, 180, "lowpass", false, 0.1)
      break
    }
    case "taken": {
      // Silver blades sliding shut into a firm forged seal.
      noise(at, 0.2, 420, 0.34, 1180, "bandpass", true, 0.2)
      sub(at + 0.17, 128, 42, 0.65, 0.78, 2.8)
      tone(at + 0.17, 146.8, 0.68, 0.11, 146.8, 1080, 0.012)
      tone(at + 0.18, 220, 0.62, 0.085, 220, 1180, 0.016)
      noise(at + 0.17, 0.11, 560, 0.38, 160, "lowpass", false, 0.45)
      break
    }
    case "task": {
      // Short, quiet crimson stream into a small liquid pop.
      noise(at, 0.15, 280, 0.16, 860, "bandpass", true, 0.3)
      sub(at + 0.13, 138, 66, 0.22, 0.26, 1.4)
      tone(at + 0.13, 261.6, 0.26, 0.075, 293.7, 980, 0.01, "triangle")
      break
    }
    case "judge": {
      // Stern solemn bronze chime & low gavel sweep.
      noise(at, 0.3, 620, 0.34, 240, "bandpass", false, 0.12)
      sub(at + 0.04, 104, 46, 0.92, 0.74, 2.5)
      tone(at + 0.04, 110, 1.1, 0.09, 108.5, 980, 0.016)
      tone(at + 0.05, 164.8, 1.05, 0.085, 164.8, 1120, 0.02)
      tone(at + 0.06, 233.1, 0.92, 0.065, 220, 1180, 0.025)
      break
    }
    case "back": {
      // Brittle metallic crack, descending dissonance and heavy recoil.
      noise(at, 0.14, 1320, 0.68, 360, "bandpass", false, 0.5)
      sub(at + 0.01, 138, 31, 0.9, 0.86, 3.8)
      tone(at + 0.02, 220, 0.88, 0.11, 155.6, 1180, 0.01)
      tone(at + 0.03, 146.8, 0.92, 0.095, 110, 880, 0.012)
      noise(at + 0.15, 0.12, 920, 0.3, 280, "bandpass", false, 0.7)
      noise(at + 0.28, 0.11, 680, 0.24, 220, "bandpass", false, 0.25)
      break
    }
    case "asks": {
      // Warm double heartbeat (lub-dub x 2) with gentle amber resonance.
      sub(at + 0.04, 86, 42, 0.3, 0.66, 2.0)
      sub(at + 0.24, 70, 38, 0.38, 0.46, 1.8)
      tone(at + 0.04, 196, 0.54, 0.085, 196, 820, 0.022, "triangle")
      tone(at + 0.06, 293.7, 0.5, 0.06, 293.7, 940, 0.028, "triangle")

      sub(at + 0.76, 92, 44, 0.32, 0.72, 2.2)
      sub(at + 0.96, 74, 40, 0.44, 0.5, 1.9)
      tone(at + 0.76, 220, 0.82, 0.095, 220, 920, 0.022, "triangle")
      tone(at + 0.78, 329.6, 0.76, 0.068, 329.6, 1040, 0.028, "triangle")
      break
    }
    case "passed": {
      // Clean rising sweep into warm open major-fifth resolution.
      noise(at, 0.25, 240, 0.24, 780, "bandpass", true, 0.35)
      sub(at + 0.14, 116, 44, 0.9, 0.7, 2.2)
      for (const [i, f] of [146.8, 220, 293.7, 369.99].entries()) {
        tone(at + 0.14 + i * 0.055, f, 0.95 - i * 0.06, 0.075, f, 1250, 0.018)
      }
      break
    }
    case "delivered": {
      // Full feast: warm rise -> deep chime chord -> resonant boom.
      tone(at + 0.04, 44, 0.78, 0.22, 110, 380, 0.42)
      noise(at + 0.04, 0.78, 160, 0.28, 860, "bandpass", true, 0.18)

      const chimeAt = at + 0.84
      sub(chimeAt, 118, 36, 1.38, 0.84, 2.8)
      noise(chimeAt, 0.32, 180, 0.55, 65, "lowpass", false, 0.4)
      for (const f of [110, 164.8, 220, 329.6, 440]) {
        tone(chimeAt, f, 1.8, 0.065, f, 1280, 0.026)
        tone(chimeAt, f * 1.004, 1.8, 0.045, f * 1.004, 1280, 0.026)
      }

      const boomAt = at + 1.32
      sub(boomAt, 140, 29, 1.46, 0.94, 3.8)
      sub(boomAt + 0.02, 70, 24, 1.48, 0.66, 3.0)
      noise(boomAt, 0.56, 210, 0.8, 48, "lowpass", false, 0.62)
      noise(boomAt, 0.06, 1420, 0.2, 580, "bandpass", false, 0.08)
      break
    }
    case "level": {
      // Ascending forged arpeggio with deep bass lift and resonant landing.
      sub(at + 0.02, 73.4, 110, 0.44, 0.54, 2.2)
      noise(at + 0.04, 0.42, 360, 0.26, 1180, "bandpass", true, 0.28)
      const notes = [146.8, 220, 293.7, 369.99, 440]
      for (const [i, f] of notes.entries()) {
        const t0 = at + 0.04 + i * 0.1
        tone(t0, f, 1.2 - i * 0.08, 0.072, f, 1380, 0.016)
        tone(t0, f * 1.003, 1.15 - i * 0.08, 0.048, f * 1.003, 1320, 0.02)
      }
      sub(at + 0.44, 132, 44, 1.3, 0.84, 2.6)
      noise(at + 0.44, 0.22, 300, 0.4, 95, "lowpass", false, 0.52)
      break
    }
    case "stuck": {
      // Two dull, heavy downward-sagging thuds with dark minor-second groan.
      sub(at + 0.02, 98, 38, 0.52, 0.78, 3.2)
      noise(at + 0.02, 0.18, 260, 0.5, 75, "lowpass", false, 0.42)
      sub(at + 0.36, 76, 28, 0.86, 0.76, 3.6)
      tone(at + 0.34, 110, 0.88, 0.095, 92.5, 580, 0.02)
      tone(at + 0.36, 155.6, 0.86, 0.078, 130.8, 540, 0.024)
      noise(at + 0.36, 0.24, 210, 0.42, 58, "lowpass", false, 0.65)
      break
    }
  }

  let stopped = false
  let fadeTimer: ReturnType<typeof setTimeout> | undefined

  const disconnectAll = () => {
    if (fadeTimer !== undefined) {
      clearTimeout(fadeTimer)
      fadeTimer = undefined
    }
    for (const s of sources) {
      try {
        s.stop()
      } catch {}
    }
    for (const n of nodes) {
      try {
        n.disconnect()
      } catch {}
    }
    nodes.length = 0
    sources.length = 0
  }

  return {
    endAt: maxEnd,
    stop(fade = false) {
      if (stopped) return
      stopped = true
      if (!fade || !(ctx instanceof AudioContext) || ctx.state !== "running") {
        disconnectAll()
        return
      }
      try {
        const now = ctx.currentTime
        to.gain.cancelScheduledValues(now)
        to.gain.setValueAtTime(to.gain.value, now)
        to.gain.linearRampToValueAtTime(0.0001, now + 0.035)
      } catch {
        disconnectAll()
        return
      }
      fadeTimer = setTimeout(disconnectAll, 45)
    },
  }
}

// --- Live shared chain (created lazily ONLY after sound is enabled AND a tap/key arrived) ---

let shared: (AudioChain & { ctx: AudioContext }) | undefined
let gestureSeen = false
let unlockAttached = false
const activeSounds = new Set<ActiveSound>()

function detachUnlock() {
  if (!unlockAttached) return
  unlockAttached = false
  removeEventListener("pointerup", onGesture, true)
  removeEventListener("keydown", onGesture, true)
}

function attachUnlock() {
  if (unlockAttached || shared || !prefs().sound || typeof addEventListener !== "function") return
  unlockAttached = true
  addEventListener("pointerup", onGesture, { capture: true, passive: true })
  addEventListener("keydown", onGesture, { capture: true, passive: true })
}

function onGesture() {
  gestureSeen = true
  if (prefs().sound) {
    ensureChain()
    if (shared && !activeSounds.size && shared.ctx.state === "running") {
      void shared.ctx.suspend().catch(() => {})
    }
  }
  detachUnlock()
}

function ensureChain(): (AudioChain & { ctx: AudioContext }) | undefined {
  if (!prefs().sound || !gestureSeen) return undefined
  if (!shared && typeof AudioContext !== "undefined") {
    const ctx = new AudioContext()
    shared = createChain(ctx, prefs().volume) as AudioChain & { ctx: AudioContext }
    detachUnlock()
  }
  return shared
}

/** Call inside a direct user click/key handler (Settings toggle, Offer button, sample click). */
export function noteUserGesture() {
  gestureSeen = true
  if (prefs().sound) ensureChain()
  else detachUnlock()
}

export function syncSoundPrefs() {
  const p = prefs()
  if (shared) shared.loud.gain.value = loudness(p.volume)
  if (!p.sound) {
    detachUnlock()
    stopAllSounds(false)
    suspendAudio()
  } else if (gestureSeen) {
    ensureChain()
  } else {
    attachUnlock()
  }
}

subscribePrefs(syncSoundPrefs)
// Only attach unlock listener at startup if sound was already saved as ON in localStorage.
if (prefs().sound) attachUnlock()

export function playMomentSound(name: MomentName, scale = 1): ActiveSound | undefined {
  if (!prefs().sound) return undefined
  const chain = ensureChain()
  if (!chain) return undefined
  const ctx = chain.ctx
  if (document.hidden) return undefined

  let inner: ActiveSound | undefined
  let cancelled = false

  const start = () => {
    if (cancelled || !prefs().sound || document.hidden) return
    chain.loud.gain.value = loudness(prefs().volume)
    inner = scheduleMomentSound(chain, name, ctx.currentTime + 0.015, scale)
  }

  const handle: ActiveSound = {
    get endAt() {
      return inner?.endAt ?? ctx.currentTime + SOUND_LENGTH[name]
    },
    stop(fade = false) {
      cancelled = true
      activeSounds.delete(handle)
      inner?.stop(fade)
      inner = undefined
      if (!activeSounds.size) {
        if (fade) setTimeout(() => { if (!activeSounds.size) suspendAudio() }, 55)
        else suspendAudio()
      }
    },
  }
  activeSounds.add(handle)

  if (ctx.state === "running") {
    start()
  } else {
    void ctx.resume().then(start, () => {
      activeSounds.delete(handle)
    })
  }
  return handle
}

/** Plays a quick preview sound from a direct user gesture (e.g. turning sound on or adjusting volume). */
export function playPreviewSound(name: MomentName = "taken") {
  noteUserGesture()
  if (!prefs().sound) return
  stopAllSounds(false)
  const h = playMomentSound(name, 0.85)
  if (!h) return
  const ms = Math.ceil((SOUND_LENGTH[name] + 0.12) * 1000)
  setTimeout(() => h.stop(false), ms)
}

export function stopAllSounds(fade = false) {
  for (const s of [...activeSounds]) s.stop(fade)
  activeSounds.clear()
}

export function suspendAudio() {
  if (shared && shared.ctx.state === "running") {
    void shared.ctx.suspend().catch(() => {})
  }
}

/** Diagnostic snapshot used in browser checks. */
export function audioState() {
  return {
    created: !!shared,
    state: shared?.ctx.state ?? "none",
    active: activeSounds.size,
  }
}

/** Offline render helper for verifying peak, length, and frequency distribution with OfflineAudioContext. */
export async function renderOfflineSound(name: MomentName, volume = 100, sampleRate = 44100): Promise<Float32Array> {
  const duration = SOUND_LENGTH[name] + 0.35
  const offline = new OfflineAudioContext(2, Math.ceil(duration * sampleRate), sampleRate)
  const chain = createChain(offline, volume)
  scheduleMomentSound(chain, name, 0.01, 1)
  const rendered = await offline.startRendering()
  const left = rendered.getChannelData(0)
  const right = rendered.getChannelData(1)
  const mono = new Float32Array(rendered.length)
  for (let i = 0; i < rendered.length; i++) mono[i] = (left[i]! + right[i]!) * 0.5
  return mono
}
