/** Web Audio sound engine for quest moments and small UI moves: sub, tone, noise and dark room through a soft limiter. */
import { prefs, subscribePrefs } from "./prefs.ts"
import type { MomentName, MoveFeel, Strength } from "./types.ts"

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
  posted: 1.05,
  taken: 0.98,
  task: 0.54,
  judge: 1.28,
  back: 1.18,
  asks: 1.72,
  passed: 1.26,
  delivered: 2.85,
  level: 1.85,
  stuck: 1.32,
  wound: 0.72,
  healed: 0.88,
  vein: 0.68,
  live: 1.95,
  streak: 1.56,
}

export type MoveSound = MoveFeel | "god"
export const MOVE_SOUND_LENGTH: Record<MoveSound, number> = {
  god: 0.27,
  press: 0.11,
  switch: 0.13,
  open: 0.19,
  close: 0.15,
  tick: 0.14,
  send: 0.24,
  count: 0.08,
  arm: 0.22,
}

export type ActiveSound = {
  /** AudioContext timestamp when the sound finishes naturally. */
  endAt: number
  /** Disconnects all nodes created for this sound. If `fade` is true, ramps to 0 quickly first. */
  stop: (fade?: boolean) => void
}

// A small pitch step between repeats, shared by every voice so the chord stays in tune.
// Keep the diagnostic renders reproducible and independent of what was just played.
const reference = { cents: 0, color: 1, attack: 1, offset: 0 }
const previous = new Map<MoveSound | MomentName, number>()
function variation(name: MoveSound | MomentName, range: number) {
  const last = previous.get(name)
  const step = last === undefined ? Math.random() : (last + .25 + Math.random() * .5) % 1
  previous.set(name, step)
  return {
    cents: (step * 2 - 1) * range,
    color: .88 + Math.random() * .24,
    attack: .85 + Math.random() * .3,
    offset: Math.random() * .8,
  }
}

/** Schedules a moment sound and returns a handle that cleans up every node it created. */
export function scheduleMomentSound(
  chain: AudioChain,
  name: MomentName,
  at: number,
  scale = 1,
  voice = variation(name, 24),
): ActiveSound {
  const { ctx, bus, room, hiss } = chain
  const nodes: AudioNode[] = []
  const sources: AudioScheduledSourceNode[] = []

  const to = ctx.createGain()
  to.gain.value = scale
  to.connect(bus)
  const roomSend = ctx.createGain()
  roomSend.gain.value =
    name === "posted" || name === "task" || name === "wound" || name === "vein" ? 0.2 : 0.85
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
    o.detune.value = voice.cents
    const g = ctx.createGain()
    const w = ctx.createWaveShaper()
    const f = ctx.createBiquadFilter()
    o.type = "sine"
    o.frequency.setValueAtTime(from, t)
    o.frequency.exponentialRampToValueAtTime(Math.max(18, end), t + len * 0.45)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(v, t + 0.008 * voice.attack)
    g.gain.setValueAtTime(v, t + len * 0.14)
    g.gain.exponentialRampToValueAtTime(0.0001, t + len)
    w.curve = curve(dirt)
    f.type = "lowpass"
    f.frequency.value = 380 * voice.color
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
    o.detune.value = voice.cents
    const g = ctx.createGain()
    const low = ctx.createBiquadFilter()
    o.type = type
    o.frequency.setValueAtTime(f, t)
    if (end !== f) o.frequency.exponentialRampToValueAtTime(Math.max(20, end), t + len)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(v, t + Math.min(attack * voice.attack, len * 0.5))
    g.gain.exponentialRampToValueAtTime(0.0001, t + len)
    low.type = "lowpass"
    low.frequency.setValueAtTime(Math.min(1800, cut * voice.color), t)
    low.frequency.exponentialRampToValueAtTime(Math.max(90, Math.min(1800, cut * voice.color) * 0.35), t + len)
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
    f.frequency.setValueAtTime(Math.min(1700, freq * voice.color), t)
    f.frequency.exponentialRampToValueAtTime(Math.max(40, Math.min(1700, end * voice.color)), t + len)
    f.Q.value = kind === "bandpass" ? 0.9 : 0.7
    const env = new Float32Array(65)
    for (let i = 0; i < 65; i++) env[i] = v * (up ? i / 64 : 1 - i / 64) ** 2
    g.gain.setValueCurveAtTime(env, t, len)
    s.buffer = hiss
    s.connect(f).connect(g).connect(to)
    s.start(t, (offset + voice.offset) % 0.8, len)
    nodes.push(s, f, g)
    sources.push(s)
    trackEnd(t + len + 0.04)
  }

  switch (name) {
    case "posted": {
      // The blade sweeps down, strikes at 220 ms and rings as the wings open.
      noise(at, 0.22, 420, 0.26, 1560, "bandpass", true)
      sub(at + 0.22, 138, 46, 0.47, 0.58, 2.2)
      noise(at + 0.22, 0.12, 1450, 0.26, 360, "lowpass")
      tone(at + 0.22, 328, 0.7, 0.13, 316, 1420, 0.006, "triangle")
      tone(at + 0.22, 873, 0.38, 0.055, 858, 1600, 0.004, "sine")
      noise(at + 0.42, 0.25, 1120, 0.11, 420)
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
    case "wound": {
      // Sharp forged fracture: crisp steel nick + tight crimson drop.
      noise(at, 0.09, 1380, 0.48, 420, "bandpass", false, 0.33)
      sub(at + 0.01, 134, 42, 0.48, 0.68, 3.4)
      tone(at + 0.015, 233.1, 0.46, 0.085, 174.6, 980, 0.008)
      tone(at + 0.025, 155.6, 0.5, 0.07, 116.5, 760, 0.01)
      break
    }
    case "healed": {
      // Forged suture sealing shut: ascending silver draw into warm resonant fifth.
      noise(at, 0.16, 320, 0.22, 920, "bandpass", true, 0.21)
      sub(at + 0.09, 108, 55, 0.58, 0.56, 1.9)
      tone(at + 0.09, 196, 0.66, 0.08, 220, 1040, 0.014, "triangle")
      tone(at + 0.14, 293.7, 0.64, 0.07, 329.6, 1180, 0.018, "triangle")
      break
    }
    case "vein": {
      // Arterial surge filling a channel: rising liquid rush + firm seal pulse.
      noise(at, 0.22, 240, 0.26, 980, "bandpass", true, 0.41)
      sub(at + 0.15, 126, 52, 0.42, 0.54, 2.1)
      tone(at + 0.15, 164.8, 0.44, 0.078, 220, 1020, 0.012, "triangle")
      tone(at + 0.18, 246.9, 0.4, 0.056, 329.6, 1140, 0.014, "triangle")
      break
    }
    case "live": {
      // Beacon ignition: forge swell + deep iron lock + bright sustained fifth chord.
      noise(at, 0.34, 210, 0.3, 1040, "bandpass", true, 0.16)
      sub(at + 0.22, 136, 36, 1.48, 0.88, 3.0)
      for (const [i, f] of [110, 164.8, 220, 329.6].entries()) {
        const t0 = at + 0.22 + i * 0.035
        tone(t0, f, 1.56 - i * 0.08, 0.072, f, 1340, 0.02)
        tone(t0, f * 1.003, 1.5 - i * 0.08, 0.044, f * 1.003, 1260, 0.024)
      }
      noise(at + 0.22, 0.24, 340, 0.44, 85, "lowpass", false, 0.58)
      break
    }
    case "streak": {
      // First-try streak: three crisp chained forged strikes ascending in a major triad.
      const triad = [196, 246.9, 293.7, 392]
      for (const [i, f] of triad.entries()) {
        const t0 = at + i * 0.11
        sub(t0, 118 + i * 14, 52 + i * 6, 0.46, 0.5 + i * 0.08, 2.2)
        tone(t0, f, 0.92 - i * 0.08, 0.075, f, 1280, 0.012)
        noise(t0, 0.08, 620 + i * 160, 0.22, 260, "bandpass", false, (i * 0.23) % 0.8)
      }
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

/** Schedules a short forged UI move sound on the shared warm chain. */
export function scheduleMoveSound(
  chain: AudioChain,
  kind: MoveSound,
  at: number,
  scale = 1,
  voice = variation(kind, 80),
): ActiveSound {
  const { ctx, bus, room, hiss } = chain
  const nodes: AudioNode[] = []
  const sources: AudioScheduledSourceNode[] = []

  const to = ctx.createGain()
  to.gain.value = scale
  to.connect(bus)
  const roomSend = ctx.createGain()
  roomSend.gain.value = kind === "send" || kind === "open" || kind === "arm" ? 0.22 : 0.08
  to.connect(roomSend)
  roomSend.connect(room)
  nodes.push(to, roomSend)

  let maxEnd = at + MOVE_SOUND_LENGTH[kind]
  const trackEnd = (t: number) => {
    if (t > maxEnd) maxEnd = t
  }

  function click(t: number, f0: number, f1: number, len: number, v: number, type: OscillatorType = "triangle", cut = 1100) {
    const o = ctx.createOscillator()
    o.detune.value = voice.cents
    const g = ctx.createGain()
    const lp = ctx.createBiquadFilter()
    o.type = type
    o.frequency.setValueAtTime(f0, t)
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(24, f1), t + len)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(v, t + Math.min(0.005 * voice.attack, len * 0.25))
    g.gain.exponentialRampToValueAtTime(0.0001, t + len)
    lp.type = "lowpass"
    lp.frequency.value = Math.min(1800, cut * voice.color)
    o.connect(g).connect(lp).connect(to)
    o.start(t)
    o.stop(t + len + 0.02)
    nodes.push(o, g, lp)
    sources.push(o)
    trackEnd(t + len + 0.025)
  }

  function puff(t: number, len: number, f0: number, f1: number, v: number, off = 0.12) {
    const s = ctx.createBufferSource()
    const f = ctx.createBiquadFilter()
    const g = ctx.createGain()
    f.type = "bandpass"
    f.Q.value = 1.1
    f.frequency.setValueAtTime(f0 * voice.color, t)
    f.frequency.exponentialRampToValueAtTime(Math.max(80, f1 * voice.color), t + len)
    const env = new Float32Array(33)
    for (let i = 0; i < 33; i++) env[i] = v * (1 - i / 32) ** 2
    g.gain.setValueCurveAtTime(env, t, len)
    s.buffer = hiss
    s.connect(f).connect(g).connect(to)
    s.start(t, (off + voice.offset) % 0.8, len)
    nodes.push(s, f, g)
    sources.push(s)
    trackEnd(t + len + 0.025)
  }

  switch (kind) {
    case "god":
      // A brief gate bell. The second strike carries on small speakers.
      puff(at, 0.09, 380, 1120, 0.14)
      click(at, 156, 98, 0.18, 0.31, "sine", 490)
      click(at + 0.035, 312, 322, 0.19, 0.18, "triangle", 1250)
      break
    case "press":
      // Crisp iron detent.
      click(at, 138, 62, 0.07, 0.34, "sine", 420)
      puff(at, 0.045, 760, 280, 0.2, 0.14)
      break
    case "switch":
      // Tight two-step forged latch.
      click(at, 185, 240, 0.06, 0.22, "triangle", 980)
      puff(at, 0.04, 920, 460, 0.14, 0.31)
      break
    case "open":
      // Unlatching stone/metal slide up.
      puff(at, 0.11, 280, 860, 0.2, 0.22)
      click(at + 0.02, 128, 196, 0.14, 0.24, "triangle", 920)
      break
    case "close":
      // Seating slide down.
      puff(at, 0.09, 680, 220, 0.16, 0.44)
      click(at + 0.01, 165, 84, 0.11, 0.22, "sine", 540)
      break
    case "tick":
      // Checklist item forge-tick.
      click(at, 260, 392, 0.09, 0.2, "triangle", 1180)
      click(at, 120, 68, 0.07, 0.24, "sine", 380)
      break
    case "send":
      // Decisive forged dispatch impulse.
      puff(at, 0.09, 340, 1120, 0.24, 0.52)
      click(at + 0.015, 164.8, 246.9, 0.16, 0.28, "sawtooth", 960)
      click(at + 0.015, 116, 54, 0.18, 0.42, "sine", 360)
      break
    case "count":
      // Ultra-short dry metallic tick for counting numbers.
      click(at, 310, 220, 0.045, 0.12, "triangle", 900)
      break
    case "arm":
      // Warning metallic half-cock for two-tap danger confirm.
      click(at, 196, 138.6, 0.12, 0.26, "sawtooth", 840)
      click(at + 0.06, 146.8, 98, 0.14, 0.32, "sine", 420)
      puff(at, 0.07, 1080, 420, 0.22, 0.67)
      break
  }

  return shortSound(ctx, to, nodes, sources, maxEnd)
}

function shortSound(ctx: BaseAudioContext, to: GainNode, nodes: AudioNode[], sources: AudioScheduledSourceNode[], maxEnd: number): ActiveSound {
  let stopped = false
  let fadeTimer: ReturnType<typeof setTimeout> | undefined
  const disconnectAll = () => {
    if (fadeTimer !== undefined) {
      clearTimeout(fadeTimer)
      fadeTimer = undefined
    }
    for (const s of sources) { try { s.stop() } catch {} }
    for (const n of nodes) { try { n.disconnect() } catch {} }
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
        to.gain.linearRampToValueAtTime(0.0001, now + 0.02)
      } catch {
        disconnectAll()
        return
      }
      fadeTimer = setTimeout(disconnectAll, 28)
    },
  }
}

/** One crossing at a time. The stage owns the clock, including Wild's brief pause. */
export function scheduleImpactCue(
  chain: AudioChain, index: number, hit: number, at: number, strength: Strength = prefs().strength,
): ActiveSound {
  const { ctx, bus, hiss } = chain
  const landing = index === 2 || index === 5 || index === 8
  const returning = index === 4
  const power = { none: .42, calm: .42, strong: landing ? 1 : .8, wild: 1 }[strength]
  const to = ctx.createGain()
  to.gain.value = .28 * power * (index >= 6 ? .66 : 1)
  to.connect(bus)
  const nodes: AudioNode[] = [to]
  const sources: AudioScheduledSourceNode[] = []
  let endAt = at

  function stroke(type: "noise" | OscillatorType, from: number, end: number, duration: number, volume: number, delay = 0) {
    const start = at + delay
    const finish = start + duration
    let source: AudioScheduledSourceNode
    let voice: BiquadFilterNode | OscillatorNode
    if (type === "noise") {
      const noise = ctx.createBufferSource()
      noise.buffer = hiss
      voice = ctx.createBiquadFilter()
      voice.type = "bandpass"
      voice.Q.value = .75
      noise.connect(voice)
      source = noise
      nodes.push(noise)
    } else {
      voice = ctx.createOscillator()
      voice.type = type
      source = voice
    }
    const gain = ctx.createGain()
    voice.frequency.setValueAtTime(from, start)
    voice.frequency.exponentialRampToValueAtTime(end, finish)
    gain.gain.setValueAtTime(.0001, start)
    gain.gain.linearRampToValueAtTime(volume, start + .006)
    gain.gain.exponentialRampToValueAtTime(.0001, finish)
    voice.connect(gain).connect(to)
    source.start(start)
    source.stop(finish + .01)
    endAt = Math.max(endAt, finish + .01)
    sources.push(source)
    nodes.push(voice, gain)
  }

  if (hit === 0) {
    stroke("noise", returning ? 4200 : 400, returning ? 150 : 4200, .21, .36)
    stroke("triangle", returning ? 390 : 90, returning ? 52 : 410, .13, .26)
  } else if (hit === 2) {
    stroke("noise", 3300, 550, .12, .22)
    stroke("sine", 1360, 1010, .14, .24)
  } else {
    stroke("sine", landing ? 188 : 151, 40, landing ? .49 : .25, .86)
    stroke("noise", landing ? 4500 : 2900, 160, landing ? .42 : .23, .62)
    if (returning) {
      stroke("sawtooth", 190, 41, .19, .18)
      stroke("noise", 540, 150, .28, .45, .07)
    } else {
      stroke("triangle", 620, 310, .09, .34)
      if (landing || index === 3) {
        stroke("sine", 1230, 1180, .51, .21, .055)
        stroke("sine", 1930, 1840, .48, .14, .077)
      }
    }
  }
  return shortSound(ctx, to, nodes, sources, endAt)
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
  noteUserGesture()
  detachUnlock()
}

function ensureChain(): (AudioChain & { ctx: AudioContext }) | undefined {
  if (!prefs().sound || !gestureSeen) return undefined
  if (!shared && typeof AudioContext !== "undefined") {
    let ctx: AudioContext | undefined
    try {
      ctx = new AudioContext()
      shared = createChain(ctx, prefs().volume) as AudioChain & { ctx: AudioContext }
      detachUnlock()
      // The lazy loader can unlock on pointerdown before our pointerup listener.
      // Let a cue claim the new context, then suspend an unused one either way.
      queueMicrotask(suspendAudio)
    } catch {
      void ctx?.close().catch(() => {})
      return undefined
    }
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
  if (!p.sound || !p.volume) {
    if (!p.sound) detachUnlock()
    else if (!gestureSeen) attachUnlock()
    stopAllSounds(false)
    suspendAudio()
  } else if (gestureSeen) {
    ensureChain()
    queueMicrotask(suspendAudio)
  } else {
    attachUnlock()
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopAllSounds() })
}
subscribePrefs(syncSoundPrefs)
// Only attach unlock listener at startup if sound was already saved as ON in localStorage.
if (prefs().sound) attachUnlock()

const lastMomentAt = new Map<MomentName, number>()
const lastMoveAt = new Map<MoveSound, number>()
let soundPlayedCount = 0
let soundCoalescedCount = 0

/** Coalescing window (ms): multiple triggers of the same kind in one burst play as one sound. */
const MOMENT_COALESCE_MS = 140
const MOVE_COALESCE_MS = 75
const RESUME_LIMIT_MS = 140

/** Capture this before waiting for the stage, its place or an earlier scene. */
export const soundEligible = () => gestureSeen && prefs().sound && prefs().volume > 0 && (typeof document === "undefined" || !document.hidden)

/** A resume is only good for this instant. In particular, Safari can leave it pending until another tap. */
function playNow(chain: AudioChain & { ctx: AudioContext }, length: number, schedule: (at: number) => ActiveSound, countPlayback = true) {
  const { ctx } = chain
  let inner: ActiveSound | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const handle: ActiveSound = {
    get endAt() { return inner?.endAt ?? ctx.currentTime + length },
    stop(fade = false) {
      if (!activeSounds.delete(handle)) return
      clearTimeout(timer)
      inner?.stop(fade)
      inner = undefined
      if (!activeSounds.size) {
        if (fade) setTimeout(idle, 55)
        else idle()
      }
    },
  }
  const idle = () => { if (!activeSounds.size) suspendAudio() }
  const missed = () => { if (activeSounds.has(handle)) handle.stop(); else idle() }
  const deadline = performance.now() + RESUME_LIMIT_MS
  const start = () => {
    if (!activeSounds.has(handle) || ctx.state !== "running" || !soundEligible() || performance.now() > deadline) return missed()
    clearTimeout(timer)
    chain.loud.gain.value = loudness(prefs().volume)
    inner = schedule(ctx.currentTime)
    if (countPlayback) soundPlayedCount++
    // Also release sounds without a stage (the return lights on other pages).
    timer = setTimeout(() => handle.stop(), Math.ceil((length + .08) * 1000))
  }
  activeSounds.add(handle)
  if (ctx.state === "running") start()
  else {
    timer = setTimeout(missed, RESUME_LIMIT_MS)
    try { void ctx.resume().then(start, missed) } catch { missed() }
  }
  return handle
}

export function playImpactCue(index: number, hit: number): ActiveSound | undefined {
  if (!soundEligible()) return
  const chain = ensureChain()
  if (!chain) return
  // Keep the diagnostic count in moments. Each stroke group still gets its own cancellation handle.
  const length = hit === 0 ? .22 : hit === 2 ? .15 : .575
  return playNow(chain, length, at => scheduleImpactCue(chain, index, hit, at), hit === 0)
}

export function playMomentSound(name: MomentName, scale = 1): ActiveSound | undefined {
  if (!soundEligible()) return
  const nowMs = performance.now()
  if (nowMs - (lastMomentAt.get(name) ?? -1e9) < MOMENT_COALESCE_MS) {
    soundCoalescedCount++
    return
  }
  const chain = ensureChain()
  if (!chain) return
  lastMomentAt.set(name, nowMs)
  return playNow(chain, SOUND_LENGTH[name], at => scheduleMomentSound(chain, name, at + .015, scale))
}

/** Plays a short forged UI move sound, coalesced per kind so ten at once sound like one. */
export function playMoveSound(kind: MoveSound, scale = 0.72, god = ""): ActiveSound | undefined {
  if (!soundEligible()) return
  const nowMs = performance.now()
  if (nowMs - (lastMoveAt.get(kind) ?? -1e9) < MOVE_COALESCE_MS) {
    soundCoalescedCount++
    return
  }
  const chain = ensureChain()
  if (!chain) return
  lastMoveAt.set(kind, nowMs)
  const voice = variation(kind, kind === "god" ? 30 : 80)
  // A consistent pitch for each workspace, with a small variation on each visit.
  if (god) {
    let seed = 0
    for (const ch of god) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0
    voice.cents += (seed % 9 - 4) * 100
  }
  return playNow(chain, MOVE_SOUND_LENGTH[kind], at => scheduleMoveSound(chain, kind, at + .008, scale, voice))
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
  if (!activeSounds.size && shared && shared.ctx.state === "running") {
    void shared.ctx.suspend().catch(() => {})
  }
}

/** Diagnostic snapshot used in browser checks. */
export function audioState() {
  return {
    created: !!shared,
    state: shared?.ctx.state ?? "none",
    active: activeSounds.size,
    played: soundPlayedCount,
    coalesced: soundCoalescedCount,
  }
}

export function resetAudioCounters() {
  soundPlayedCount = 0
  soundCoalescedCount = 0
  lastMomentAt.clear()
  lastMoveAt.clear()
}

/** Offline render helper for verifying peak, length, and frequency distribution with OfflineAudioContext. */
export async function renderOfflineSound(name: MomentName, volume = 100, sampleRate = 44100): Promise<Float32Array> {
  const duration = SOUND_LENGTH[name] + 0.35
  const offline = new OfflineAudioContext(2, Math.ceil(duration * sampleRate), sampleRate)
  const chain = createChain(offline, volume)
  scheduleMomentSound(chain, name, 0.01, 1, reference)
  const rendered = await offline.startRendering()
  const left = rendered.getChannelData(0)
  const right = rendered.getChannelData(1)
  const mono = new Float32Array(rendered.length)
  for (let i = 0; i < rendered.length; i++) mono[i] = (left[i]! + right[i]!) * 0.5
  return mono
}

/** Offline render helper for verifying move sounds with OfflineAudioContext. */
export async function renderOfflineMoveSound(kind: MoveFeel, volume = 100, sampleRate = 44100): Promise<Float32Array> {
  const duration = MOVE_SOUND_LENGTH[kind] + 0.25
  const offline = new OfflineAudioContext(2, Math.ceil(duration * sampleRate), sampleRate)
  const chain = createChain(offline, volume)
  scheduleMoveSound(chain, kind, 0.01, 1, reference)
  const rendered = await offline.startRendering()
  const left = rendered.getChannelData(0)
  const right = rendered.getChannelData(1)
  const mono = new Float32Array(rendered.length)
  for (let i = 0; i < rendered.length; i++) mono[i] = (left[i]! + right[i]!) * 0.5
  return mono
}
