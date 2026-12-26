/**
 * Unit and integration checks for the browser voice engine (src/web/voice/):
 * - wav.ts: 16 kHz mono 16-bit PCM WAV encode/decode, clipping, extra chunks, stereo downmix, errors
 * - seam.ts: overlap deduplication (case/punctuation/accents), intentional repetition kept
 * - worklet.js: 48 kHz & 44.1 kHz -> 16 kHz downsampling, anti-aliasing, stereo->mono, exact zeros, stop
 * - cut.ts: silence, steady white/pink/car/fan noise, mid-stream fan start, clicks, breath,
 *   soft speech, ~0.4 s pause cuts with ~0.2 s pre/post real sound, short-bit joining,
 *   ~12 s quietest-dip cut with ~0.6 s overlap, speech over noise, early preview
 * - keep.ts: person scoping, 7-day expiry, removal, memory-only fallback when IndexedDB is missing
 * - take.ts: exact exports, SSR hooks, mic error sentences, max 2 concurrent uploads, out-of-order
 *   answers in speaking order, lang chaining, 429 retry / waits, 400/401/403/413 no retry,
 *   drop/undo (< 10 s), taken(), fallback whole: true when AudioWorklet fails, level() listener
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CUT_RATE, Cutter, FRAME_SAMPLES } from "../../src/web/voice/cut.ts"
import {
  appendMedia,
  appendPcm,
  closeKeep,
  isMemoryOnly,
  KEEP_MAX_AGE_MS,
  listTakes,
  MEMORY_ONLY_NOTE,
  pruneOld,
  readMedia,
  readPcm,
  removeTake,
  saveTake,
  type StoredTake,
} from "../../src/web/voice/keep.ts"
import { joinParts, trimOverlap } from "../../src/web/voice/seam.ts"
import * as takeMod from "../../src/web/voice/take.ts"
import { decodeWav, encodeWav, floatToInt16, int16ToFloat, SAMPLE_RATE } from "../../src/web/voice/wav.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// Deterministic PRNG for reproducible noise/speech synthesis.
function makeRng(seed = 1234567) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

/** Generates harmonic, syllable-modulated speech-like audio at 16 kHz. */
function makeSpeech(seconds: number, amp = 0.12, f0 = 150, rate = SAMPLE_RATE): Float32Array {
  const n = Math.round(seconds * rate)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / rate
    // Pitch glides slightly and syllables modulate at ~3.5 Hz, staying voiced.
    const pitch = f0 * (1 + 0.08 * Math.sin(2 * Math.PI * 1.3 * t))
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.5 * t)
    const sig =
      0.55 * Math.sin(2 * Math.PI * pitch * t) +
      0.35 * Math.sin(2 * Math.PI * pitch * 2 * t + 0.4) +
      0.28 * Math.sin(2 * Math.PI * pitch * 4 * t + 0.9) +
      0.16 * Math.sin(2 * Math.PI * pitch * 7 * t + 1.2)
    out[i] = amp * env * sig
  }
  return out
}

function makeSilence(seconds: number, rate = SAMPLE_RATE): Float32Array {
  return new Float32Array(Math.round(seconds * rate))
}

function makeWhiteNoise(seconds: number, rms = 0.04, seed = 42, rate = SAMPLE_RATE): Float32Array {
  const rng = makeRng(seed)
  const n = Math.round(seconds * rate)
  const out = new Float32Array(n)
  // Uniform [-1, 1] has RMS 1/sqrt(3)
  const scale = rms * Math.sqrt(3)
  for (let i = 0; i < n; i++) out[i] = (rng() * 2 - 1) * scale
  return out
}

/** Pink/brownish steady car/fan noise with low-frequency rumble + broadband hiss. */
function makeCarNoise(seconds: number, rms = 0.05, seed = 99, rate = SAMPLE_RATE): Float32Array {
  const rng = makeRng(seed)
  const n = Math.round(seconds * rate)
  const out = new Float32Array(n)
  let lp = 0
  let sumSq = 0
  for (let i = 0; i < n; i++) {
    const w = rng() * 2 - 1
    lp = lp * 0.92 + w * 0.08
    const v = lp * 3.5 + w * 0.25 + 0.15 * Math.sin(2 * Math.PI * 60 * (i / rate))
    out[i] = v
    sumSq += v * v
  }
  const curRms = Math.sqrt(sumSq / n) || 1
  const gain = rms / curRms
  for (let i = 0; i < n; i++) out[i] = out[i]! * gain
  return out
}

/** High-pass filtered broadband noise mimicking human breath/exhale. */
function makeBreath(seconds: number, rms = 0.025, seed = 77, rate = SAMPLE_RATE): Float32Array {
  const rng = makeRng(seed)
  const n = Math.round(seconds * rate)
  const out = new Float32Array(n)
  let prev = 0
  let sumSq = 0
  for (let i = 0; i < n; i++) {
    const w = rng() * 2 - 1
    const hp = w - 0.85 * prev
    prev = w
    const env = Math.sin((Math.PI * i) / n)
    const v = hp * env
    out[i] = v
    sumSq += v * v
  }
  const curRms = Math.sqrt(sumSq / n) || 1
  const gain = rms / curRms
  for (let i = 0; i < n; i++) out[i] = out[i]! * gain
  return out
}

function concat(...arrays: Float32Array[]): Float32Array {
  let len = 0
  for (const a of arrays) len += a.length
  const out = new Float32Array(len)
  let off = 0
  for (const a of arrays) { out.set(a, off); off += a.length }
  return out
}

function mix(a: Float32Array, b: Float32Array): Float32Array {
  const n = Math.max(a.length, b.length)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = (a[i] ?? 0) + (b[i] ?? 0)
  return out
}

// =========================================================================
// 1. wav.ts checks
// =========================================================================
{
  const src = makeSpeech(0.5, 0.5)
  const wav = encodeWav(src, SAMPLE_RATE)
  need(wav.byteLength === 44 + src.length * 2, `unexpected wav size: ${wav.byteLength}`)
  need(String.fromCharCode(...wav.subarray(0, 4)) === "RIFF", "missing RIFF header")
  need(String.fromCharCode(...wav.subarray(8, 12)) === "WAVE", "missing WAVE header")

  const decoded = decodeWav(wav)
  need(decoded.sampleRate === 16000, `expected 16000 Hz, got ${decoded.sampleRate}`)
  need(decoded.channels === 1, `expected 1 channel, got ${decoded.channels}`)
  need(decoded.samples.length === src.length, "decoded sample length mismatch")

  let maxErr = 0
  for (let i = 0; i < src.length; i++) {
    const e = Math.abs(decoded.samples[i]! - src[i]!)
    if (e > maxErr) maxErr = e
  }
  need(maxErr < 0.0001, `WAV round-trip error too high: ${maxErr}`)

  // Clipping and Int16 round-trip
  const clipped = floatToInt16(new Float32Array([-2, -1, 0, 1, 2]))
  need(clipped[0] === -32768 && clipped[2] === 0 && clipped[4] === 32767, "floatToInt16 clipping failed")
  const back = int16ToFloat(clipped)
  need(back[2] === 0 && Math.abs(back[0]! + 1) < 1e-6, "int16ToFloat failed")

  // Extra JUNK chunk before data & stereo downmix
  const extra = new ArrayBuffer(44 + 12 + 8)
  const dv = new DataView(extra)
  const putStr = (o: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)) }
  putStr(0, "RIFF"); dv.setUint32(4, extra.byteLength - 8, true); putStr(8, "WAVE")
  putStr(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true)
  dv.setUint32(24, 16000, true); dv.setUint32(28, 64000, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true)
  putStr(36, "JUNK"); dv.setUint32(40, 4, true)
  putStr(48, "data"); dv.setUint32(52, 8, true)
  // Frame 0: L=16384, R=0 -> mono=0.25; Frame 1: L=-16384, R=16384 -> mono=0
  dv.setInt16(56, 16384, true); dv.setInt16(58, 0, true)
  dv.setInt16(60, -16384, true); dv.setInt16(62, 16384, true)
  const dec2 = decodeWav(extra)
  need(dec2.channels === 2 && dec2.samples.length === 2, "stereo WAV with JUNK chunk failed")
  need(Math.abs(dec2.samples[0]! - 0.25) < 1e-4 && Math.abs(dec2.samples[1]!) < 1e-4, "stereo downmix mismatch")

  // Malformed WAV throws
  let threw = false
  try { decodeWav(new Uint8Array(10)) } catch { threw = true }
  need(threw, "decodeWav should throw on truncated input")
}

// =========================================================================
// 2. seam.ts checks
// =========================================================================
{
  // Overlapped multi-word dedupe ignoring case & punctuation
  need(
    trimOverlap("We should deploy TerraScale.", "terrascale, right away!", true) === "right away!",
    "single-word overlap with case/punct failed",
  )
  need(
    trimOverlap("I went to the store,", "To the store and bought milk.", true) === "and bought milk.",
    "multi-word overlap failed",
  )
  // Portuguese accented words
  need(
    trimOverlap("Não, espera aí.", "Espera aí, vamos testar.", true) === "vamos testar.",
    "Portuguese accented overlap failed",
  )
  // Whole next piece was overlap
  need(trimOverlap("hello world", "Hello, world!", true) === "", "full overlap should become empty")

  // NOT overlapped: words said twice on purpose across a pause MUST stay
  need(trimOverlap("go", "go", false) === "go", "intentional repetition without overlap must stay")
  need(trimOverlap("Sim.", "Sim, claro.", false) === "Sim, claro.", "Portuguese repetition without overlap must stay")

  // Intentional double word right at an overlap boundary stays doubled
  need(
    joinParts([
      { text: "that is very very", overlapped: false },
      { text: "very good", overlapped: true },
    ]) === "that is very very good",
    "intentional double word at overlap should keep both words",
  )
  need(
    joinParts([
      { text: "go", overlapped: false },
      { text: "go go now", overlapped: true },
    ]) === "go go now",
    "intentional double word starting next piece should keep both words",
  )
  need(
    joinParts([
      { text: "First sentence.", overlapped: false },
      { text: "Second sentence.", overlapped: false },
      { text: "sentence with overlap", overlapped: true },
    ]) === "First sentence. Second sentence. with overlap",
    "joinParts mixed overlapped and non-overlapped failed",
  )
}

// =========================================================================
// 3. worklet.js checks (evaluated in a lightweight mock AudioWorkletGlobalScope)
// =========================================================================
{
  const workletSrc = readFileSync(join(import.meta.dir, "../../src/web/voice/worklet.js"), "utf8")

  function runWorklet(inRate: number, channels: Float32Array[], stopAfterBlocks?: number) {
    let ProcessorCtor: any
    class MockAudioWorkletProcessor {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: (msg: { samples: Float32Array; zero: boolean }) => {
          frames.push({ samples: new Float32Array(msg.samples), zero: msg.zero })
        },
      }
    }
    const frames: { samples: Float32Array; zero: boolean }[] = []
    const fn = new Function(
      "AudioWorkletProcessor",
      "registerProcessor",
      "sampleRate",
      workletSrc,
    )
    fn(
      MockAudioWorkletProcessor,
      (name: string, ctor: any) => {
        need(name === "ichor-voice", `unexpected processor name: ${name}`)
        ProcessorCtor = ctor
      },
      inRate,
    )
    need(ProcessorCtor, "worklet did not register ichor-voice")
    const proc = new ProcessorCtor()
    const totalLen = channels[0]!.length
    let blocks = 0
    let lastAlive = true
    for (let off = 0; off < totalLen; off += 128) {
      if (stopAfterBlocks !== undefined && blocks === stopAfterBlocks) {
        proc.port.onmessage?.({ data: { stop: true } })
      }
      const end = Math.min(totalLen, off + 128)
      const block = channels.map(ch => ch.subarray(off, end))
      lastAlive = proc.process([block])
      blocks++
      if (!lastAlive) break
    }
    return { frames, lastAlive }
  }

  // 48 kHz -> 16 kHz resampling (1 second of 500 Hz tone)
  const sr48 = 48_000
  const tone48 = new Float32Array(sr48)
  for (let i = 0; i < sr48; i++) tone48[i] = 0.5 * Math.sin(2 * Math.PI * 500 * (i / sr48))
  const r48 = runWorklet(sr48, [tone48])
  need(r48.frames.length >= 49 && r48.frames.length <= 51, `expected ~50 frames from 1s@48kHz, got ${r48.frames.length}`)
  need(r48.frames[0]!.samples.length === FRAME_SAMPLES, "worklet frame size must be 320 samples (20 ms)")
  need(r48.frames.every(f => !f.zero), "500 Hz tone should not be flagged zero")

  // Verify 500 Hz tone energy is preserved after LPF + resample
  const out48 = concat(...r48.frames.map(f => f.samples))
  let sq500 = 0
  for (let i = 1600; i < out48.length; i++) sq500 += out48[i]! * out48[i]!
  const rms500 = Math.sqrt(sq500 / (out48.length - 1600))
  need(rms500 > 0.30 && rms500 < 0.40, `500 Hz tone RMS after 48k->16k expected ~0.35, got ${rms500}`)

  // Anti-aliasing check: 14 kHz tone at 48 kHz should be heavily attenuated (> 20 dB down)
  const alias48 = new Float32Array(sr48)
  for (let i = 0; i < sr48; i++) alias48[i] = 0.5 * Math.sin(2 * Math.PI * 14_000 * (i / sr48))
  const rAlias = runWorklet(sr48, [alias48])
  const outAlias = concat(...rAlias.frames.map(f => f.samples))
  let sqAlias = 0
  for (let i = 1600; i < outAlias.length; i++) sqAlias += outAlias[i]! * outAlias[i]!
  const rmsAlias = Math.sqrt(sqAlias / (outAlias.length - 1600))
  need(rmsAlias < 0.03, `14 kHz alias was not sufficiently attenuated: RMS=${rmsAlias}`)

  // 44.1 kHz -> 16 kHz resampling (1 second)
  const sr44 = 44_100
  const tone44 = new Float32Array(sr44)
  for (let i = 0; i < sr44; i++) tone44[i] = 0.5 * Math.sin(2 * Math.PI * 440 * (i / sr44))
  const r44 = runWorklet(sr44, [tone44])
  need(r44.frames.length >= 49 && r44.frames.length <= 51, `expected ~50 frames from 1s@44.1kHz, got ${r44.frames.length}`)

  // Stereo mixdown: opposite phases cancel to ~0
  const neg48 = new Float32Array(sr48)
  for (let i = 0; i < sr48; i++) neg48[i] = -tone48[i]!
  const rStereo = runWorklet(sr48, [tone48, neg48])
  need(rStereo.frames.every(f => f.zero), "canceling stereo channels should mix to exact zero")

  // Exact zeros stay exact zeros
  const zeros = new Float32Array(sr48)
  const rZero = runWorklet(sr48, [zeros])
  need(rZero.frames.length >= 49, "zero input should still post 20 ms frames")
  need(rZero.frames.every(f => f.zero && f.samples.every(v => v === 0)), "zero input must output exact zeros")

  // Stop message terminates processor (returns false)
  const rStop = runWorklet(sr48, [tone48], 5)
  need(rStop.lastAlive === false, "worklet process() must return false after stop message")
}

// =========================================================================
// 4. cut.ts checks (pure sample-array tests)
// =========================================================================
{
  function runCutter(audio: Float32Array) {
    const c = new Cutter()
    const pieces = []
    for (let off = 0; off < audio.length; off += FRAME_SAMPLES) {
      const { pieces: got } = c.push(audio.subarray(off, Math.min(audio.length, off + FRAME_SAMPLES)))
      pieces.push(...got)
    }
    pieces.push(...c.flush())
    return pieces
  }

  // 4a. Silence -> 0 pieces
  need(runCutter(makeSilence(8)).length === 0, "silence must never emit a piece")

  // 4b. Steady white (fan) noise -> 0 pieces
  need(runCutter(makeWhiteNoise(8, 0.04, 1)).length === 0, "steady white/fan noise must never emit a piece")

  // 4c. Steady car noise (rumble + broadband) -> 0 pieces
  need(runCutter(makeCarNoise(8, 0.05, 2)).length === 0, "steady car noise must never emit a piece")

  // 4d. Fan turns on mid-recording -> 0 pieces
  need(
    runCutter(concat(makeSilence(2), makeWhiteNoise(5, 0.045, 3))).length === 0,
    "fan turning on mid-recording must not emit a piece",
  )

  // 4e. Repeated loud clicks / taps (25 ms each) -> 0 pieces
  {
    const clicks = makeSilence(6)
    for (let sec = 0.5; sec < 5.5; sec += 0.9) {
      const start = Math.round(sec * CUT_RATE)
      for (let i = 0; i < 400; i++) clicks[start + i] = 0.45 * Math.exp(-i / 60) * Math.sin(i * 0.6)
    }
    need(runCutter(clicks).length === 0, "clicks and taps must not emit a piece")
  }

  // 4f. Standalone breaths -> 0 pieces
  {
    const breaths = concat(makeSilence(1), makeBreath(0.45, 0.03, 10), makeSilence(1.2), makeBreath(0.5, 0.025, 11), makeSilence(1))
    need(runCutter(breaths).length === 0, "breaths must not emit a piece")
  }

  // 4g. Soft speech (RMS ~0.005) -> 1 piece emitted
  {
    const soft = concat(makeSilence(1.0), makeSpeech(1.5, 0.010, 175), makeSilence(1.0))
    const p = runCutter(soft)
    need(p.length === 1, `soft speech should emit 1 piece, got ${p.length}`)
    need(!p[0]!.overlapped, "single soft speech piece should not be marked overlapped")
  }

  // 4h. Pause cuts (~0.4 s) with ~0.2 s real sound before and after
  {
    const s1Start = 1.0
    const s1Len = 1.8
    const pauseLen = 0.6
    const s2Start = s1Start + s1Len + pauseLen
    const s2Len = 1.6
    const audio = concat(
      makeSilence(s1Start),
      makeSpeech(s1Len, 0.14, 145),
      makeSilence(pauseLen),
      makeSpeech(s2Len, 0.14, 185),
      makeSilence(1.0),
    )
    const p = runCutter(audio)
    need(p.length === 2, `two utterances separated by 0.6 s pause must emit 2 pieces, got ${p.length}`)
    need(!p[0]!.overlapped && !p[1]!.overlapped, "pause-cut pieces must have overlapped=false")

    const p0StartSec = p[0]!.startSample / CUT_RATE
    const p0EndSec = p[0]!.endSample / CUT_RATE
    need(
      p0StartSec <= s1Start - 0.12 && p0StartSec >= s1Start - 0.30,
      `piece 0 pre-pad should be ~0.2 s before ${s1Start}s, got start=${p0StartSec.toFixed(3)}s`,
    )
    need(
      p0EndSec >= s1Start + s1Len + 0.12 && p0EndSec <= s1Start + s1Len + 0.32,
      `piece 0 post-pad should be ~0.2 s after ${(s1Start + s1Len).toFixed(2)}s, got end=${p0EndSec.toFixed(3)}s`,
    )

    const p1StartSec = p[1]!.startSample / CUT_RATE
    const p1EndSec = p[1]!.endSample / CUT_RATE
    need(
      p1StartSec <= s2Start - 0.12 && p1StartSec >= s2Start - 0.32,
      `piece 1 pre-pad should be ~0.2 s before ${s2Start}s, got start=${p1StartSec.toFixed(3)}s`,
    )
    need(
      p1EndSec >= s2Start + s2Len + 0.12 && p1EndSec <= s2Start + s2Len + 0.32,
      `piece 1 post-pad should be ~0.2 s after ${(s2Start + s2Len).toFixed(2)}s, got end=${p1EndSec.toFixed(3)}s`,
    )
  }

  // 4i. Very short bit joined to the next utterance vs standalone short bit
  {
    const joined = concat(
      makeSilence(0.8),
      makeSpeech(0.35, 0.12, 160), // very short bit
      makeSilence(0.5),            // > 0.4 s pause, but short bit waits to join
      makeSpeech(1.8, 0.12, 165),
      makeSilence(0.8),
    )
    const pJoined = runCutter(joined)
    need(pJoined.length === 1, `short bit followed shortly by speech should join into 1 piece, got ${pJoined.length}`)

    const alone = concat(
      makeSilence(0.8),
      makeSpeech(0.35, 0.12, 160),
      makeSilence(2.0),
    )
    const pAlone = runCutter(alone)
    need(pAlone.length === 1, `standalone short bit after long silence should emit 1 piece, got ${pAlone.length}`)
  }

  // 4j. Continuous ~26 s speech without pause: cuts around 12 s at the quietest dip with ~0.6 s overlap
  {
    const continuous = makeSpeech(26, 0.16, 155)
    // Inject a deliberate quiet 120 ms dip at t = 10.6 s (inside [9.6 s, 12.1 s] search window)
    const dipCenter = Math.round(10.6 * CUT_RATE)
    for (let i = dipCenter - 960; i < dipCenter + 960; i++) {
      continuous[i] = continuous[i]! * 0.05
    }
    const audio = concat(makeSilence(0.5), continuous, makeSilence(0.8))
    const p = runCutter(audio)
    need(p.length >= 3, `26 s continuous speech should cut into >= 3 pieces, got ${p.length}`)
    need(!p[0]!.overlapped, "first piece of continuous speech must have overlapped=false")
    need(p[1]!.overlapped, "second piece after forced cut must have overlapped=true")

    // Check overlap duration between piece 0 and piece 1 (~0.6 s)
    const overlapSec = (p[0]!.endSample - p[1]!.startSample) / CUT_RATE
    need(
      overlapSec >= 0.45 && overlapSec <= 0.75,
      `forced cut overlap should be ~0.6 s, got ${overlapSec.toFixed(3)}s`,
    )

    // Check piece 0 cut landed near the deliberate quiet dip (0.5 s pre-silence + 10.6 s = 11.1 s, + 0.2 s after dip = ~11.3 s)
    const expectedCut = 0.5 + 10.6 + 0.2
    const actualCut = p[0]!.endSample / CUT_RATE
    need(
      Math.abs(actualCut - expectedCut) < 0.35,
      `forced cut should land at quietest dip (~${expectedCut.toFixed(2)}s), got ${actualCut.toFixed(2)}s`,
    )
  }

  // 4k. Speech over steady car/fan background noise
  {
    const bg = makeCarNoise(7, 0.018, 55)
    const voice = concat(makeSilence(1.2), makeSpeech(1.8, 0.12, 165), makeSilence(1.0), makeSpeech(1.5, 0.12, 190), makeSilence(1.5))
    const mixed = mix(bg, voice)
    const p = runCutter(mixed)
    need(p.length === 2, `speech over steady car noise should emit 2 pieces, got ${p.length}`)
  }

  // 4l. Early preview() available after 3 s continuous speech, undefined during silence
  {
    const c = new Cutter()
    c.push(makeSilence(2))
    need(c.preview() === undefined, "preview() should be undefined during silence")
    c.push(makeSpeech(4.0, 0.14, 150))
    const prev = c.preview()
    need(prev !== undefined && prev.durationMs >= 3000, "preview() should return >= 3 s audio during continuous speech")
  }
}

// =========================================================================
// 5. keep.ts checks (memory-only fallback, person scoping, 7-day expiry)
// =========================================================================
{
  closeKeep()
  const now = Date.now()
  const makeStored = (id: string, person: string, updated: number): StoredTake => ({
    id,
    person,
    field: "chat:p1",
    target: { project: "p1" },
    since: updated - 5000,
    updated,
    seconds: 5,
    finished: false,
    whole: false,
    pieces: [{ n: 0, startSample: 0, endSample: 32000, overlapped: false, text: "hello", lang: "en", done: true }],
    rawSamples: 32000,
    mediaCount: 1,
  })

  // Without browser indexedDB, keep.ts falls back cleanly to memory and reports isMemoryOnly().
  const persisted = await saveTake(makeStored("a".repeat(24), "alice", now))
  need(persisted === false && isMemoryOnly() === true, "missing indexedDB must activate memory-only fallback")
  await saveTake(makeStored("b".repeat(24), "bob", now))
  await saveTake(makeStored("c".repeat(24), "alice", now - KEEP_MAX_AGE_MS - 60_000))

  const pcmSrc = floatToInt16(makeSpeech(0.5, 0.2))
  await appendPcm("a".repeat(24), 0, pcmSrc)
  await appendMedia("a".repeat(24), 0, new Uint8Array([1, 2, 3, 4]).buffer, "audio/webm")

  // Person scoping + 7-day expiry prune
  const aliceTakes = await listTakes("alice", now)
  need(aliceTakes.length === 1 && aliceTakes[0]!.id === "a".repeat(24), `alice should see only her fresh take, got ${aliceTakes.length}`)
  const bobTakes = await listTakes("bob", now)
  need(bobTakes.length === 1 && bobTakes[0]!.id === "b".repeat(24), `bob should see only his take, got ${bobTakes.length}`)

  const gotPcm = await readPcm("a".repeat(24))
  need(gotPcm.length === pcmSrc.length, "readPcm length mismatch in memory fallback")
  const gotMedia = await readMedia("a".repeat(24))
  need(gotMedia.length === 1 && gotMedia[0]!.data.byteLength === 4, "readMedia mismatch in memory fallback")

  // Prune removes expired takes
  await saveTake(makeStored("d".repeat(24), "alice", now - KEEP_MAX_AGE_MS - 1))
  const removed = await pruneOld(now)
  need(removed === 1, `expected pruneOld to remove 1 take, got ${removed}`)

  // removeTake removes take and chunks
  await removeTake("a".repeat(24))
  need((await listTakes("alice", now)).length === 0, "removeTake did not remove alice's take")
  need((await readPcm("a".repeat(24))).length === 0, "removeTake did not remove PCM chunks")
  closeKeep()
}

// =========================================================================
// 6. take.ts checks (exact exports, SSR hooks, error sentences, engine behavior)
// =========================================================================
{
  // Exact required runtime exports
  for (const name of ["start", "stop", "drop", "undo", "taken", "useVoice", "waiting", "useWaiting", "level"] as const) {
    need(typeof takeMod[name] === "function", `take.ts missing export ${name}`)
  }

  // SSR rendering of hooks must not throw
  function Probe() {
    const v = takeMod.useVoice("chat:ssr")
    const w = takeMod.useWaiting("owner")
    return createElement("div", null, `${v ? v.state : "none"}:${w.length}`)
  }
  const html = renderToStaticMarkup(createElement(Probe))
  need(html.includes("none:0"), `unexpected SSR output: ${html}`)

  // Mock browser APIs to exercise take.ts state machine, concurrency, ordering, 429, 400, drop/undo, fallback
  const origWindow = (globalThis as any).window
  const origNav = (globalThis as any).navigator
  const origDoc = (globalThis as any).document
  const origAudioCtx = (globalThis as any).AudioContext
  const origWorkletNode = (globalThis as any).AudioWorkletNode
  const origMediaRecorder = (globalThis as any).MediaRecorder
  const origFetch = globalThis.fetch

  try {
    // 6a. Insecure context (no HTTPS) message
    ;(globalThis as any).window = { isSecureContext: false, addEventListener() {}, removeEventListener() {} }
    ;(globalThis as any).document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    ;(globalThis as any).navigator = { onLine: true }
    await takeMod.start({ field: "f-https", person: "u1", target: { project: "p1" } })
    const vHttps = takeMod.waiting("u1").find(v => v.field === "f-https")
    need(vHttps?.state === "failed" && /HTTPS/i.test(vHttps.why ?? ""), `expected HTTPS message, got ${vHttps?.why}`)
    takeMod.taken(vHttps!.id)

    // 6b. Mic permission denied, no mic, in use
    ;(globalThis as any).window.isSecureContext = true
    for (const [errName, pattern] of [
      ["NotAllowedError", /allow/i],
      ["NotFoundError", /no microphone/i],
      ["NotReadableError", /another app|busy/i],
    ] as const) {
      ;(globalThis as any).navigator = {
        onLine: true,
        mediaDevices: {
          getUserMedia: async () => {
            const e = new Error(errName)
            e.name = errName
            throw e
          },
        },
      }
      await takeMod.start({ field: `f-${errName}`, person: "u1", target: { project: "p1" } })
      const v = takeMod.waiting("u1").find(x => x.field === `f-${errName}`)
      need(v?.state === "failed" && pattern.test(v.why ?? ""), `${errName}: unexpected why="${v?.why}"`)
      takeMod.taken(v!.id)
    }

    // 6c. Full pipeline with mocked AudioContext / AudioWorkletNode / MediaRecorder / fetch:
    //     - max 2 concurrent requests
    //     - out-of-order answers stay in speaking order
    //     - lang chaining from previous piece
    //     - level() fires with loudness in [0, 1]
    //     - memory-only note surfaces when IndexedDB is unavailable
    let activePort: { onmessage: ((ev: { data: any }) => void) | null; postMessage(m: any): void } | null = null
    let openCtxCount = 0
    let connectedNodes = 0
    let stoppedTracks = 0

    class MockTrack {
      listeners = new Map<string, Set<() => void>>()
      addEventListener(t: string, f: () => void) {
        let s = this.listeners.get(t)
        if (!s) this.listeners.set(t, s = new Set())
        s.add(f)
      }
      removeEventListener(t: string, f: () => void) { this.listeners.get(t)?.delete(f) }
      stop() { stoppedTracks++ }
    }
    class MockStream {
      track = new MockTrack()
      getTracks() { return [this.track] }
      getAudioTracks() { return [this.track] }
    }
    class MockNode {
      connect() { connectedNodes++ }
      disconnect() { connectedNodes = Math.max(0, connectedNodes - 1) }
    }
    class MockGain extends MockNode {
      gain = { value: 1 }
    }
    class MockWorkletNode extends MockNode {
      port = {
        onmessage: null as ((ev: { data: any }) => void) | null,
        postMessage(_msg: any) {},
      }
      constructor(_ctx: any, _name: string) {
        super()
        activePort = this.port
      }
    }
    let workletShouldFail = false
    class MockAudioContext {
      state = "running"
      destination = new MockNode()
      audioWorklet = {
        addModule: async (url: string) => {
          need(url === "/voice-worklet.js", `unexpected worklet URL: ${url}`)
          if (workletShouldFail) throw new Error("worklet blocked")
        },
      }
      constructor() { openCtxCount++ }
      async resume() { this.state = "running" }
      async close() { if (this.state !== "closed") { this.state = "closed"; openCtxCount-- } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return new MockGain() }
      addEventListener() {}
      removeEventListener() {}
    }
    class MockMediaRecorder {
      static isTypeSupported(m: string) { return m === "audio/webm" }
      mimeType = "audio/webm"
      state = "inactive"
      ondataavailable: ((ev: { data: Blob }) => void) | null = null
      onstop: ((ev: any) => void) | null = null
      onerror: ((ev: any) => void) | null = null
      start() {
        this.state = "recording"
        this.ondataavailable?.({ data: new Blob([new Uint8Array([9, 8, 7, 6])], { type: "audio/webm" }) })
      }
      stop() {
        this.state = "inactive"
        this.ondataavailable?.({ data: new Blob([new Uint8Array([5, 4, 3, 2])], { type: "audio/webm" }) })
        this.onstop?.({})
      }
    }

    ;(globalThis as any).window.AudioContext = MockAudioContext
    ;(globalThis as any).AudioContext = MockAudioContext
    ;(globalThis as any).AudioWorkletNode = MockWorkletNode
    ;(globalThis as any).MediaRecorder = MockMediaRecorder
    ;(globalThis as any).navigator = {
      onLine: true,
      mediaDevices: {
        getUserMedia: async (c: any) => {
          need(
            c?.audio?.echoCancellation === true && c?.audio?.noiseSuppression === true && c?.audio?.autoGainControl === true,
            "getUserMedia must enable echoCancellation, noiseSuppression, and autoGainControl",
          )
          return new MockStream()
        },
      },
    }

    // Mock /voice server that delays n=0 until n=1 has already returned, verifying concurrency <= 2 & in-order text!
    let curInFlight = 0
    let maxInFlight = 0
    const seenUrls: string[] = []
    let releasePiece0: (() => void) | null = null
    const piece0Gate = new Promise<void>(r => { releasePiece0 = r })

    const emitFrame = (f: Float32Array) => {
      const port = activePort as { onmessage: ((ev: { data: any }) => void) | null } | null
      port?.onmessage?.({ data: { samples: new Float32Array(f), zero: false } })
    }

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      seenUrls.push(url)
      curInFlight++
      if (curInFlight > maxInFlight) maxInFlight = curInFlight
      try {
        const u = new URL(url, "http://localhost")
        need(u.pathname === "/voice", `unexpected path: ${u.pathname}`)
        need(/^[0-9a-f]{24}$/.test(u.searchParams.get("take") ?? ""), "invalid take id")
        need(u.searchParams.get("project") === "p1", "missing project param")
        const body = init?.body as Uint8Array
        const dec = decodeWav(body)
        need(dec.sampleRate === 16000 && dec.channels === 1, "uploaded body must be 16 kHz mono WAV")
        need(dec.samples.length >= 3200 && body.byteLength <= 700 * 1024, "WAV must be 0.2..20s and <= 700 KB")

        const n = Number(u.searchParams.get("n"))
        if (n === 0) await piece0Gate
        if (n === 1) releasePiece0?.()

        const texts = ["First piece.", "Second piece.", "Third piece."]
        return Response.json({ text: texts[n] ?? `Piece ${n}.`, lang: n === 0 ? "pt" : "en" })
      } finally {
        curInFlight--
      }
    }) as unknown as typeof fetch

    const levels: number[] = []
    const offLevel = takeMod.level(l => levels.push(l))

    await takeMod.start({ field: "f-main", person: "u1", target: { project: "p1" } })
    need(activePort !== null, "worklet port was not created")

    // Feed 3 utterances separated by 0.6 s pauses -> 3 pieces cut
    const threeUtterances = concat(
      makeSilence(0.4),
      makeSpeech(1.5, 0.14, 150),
      makeSilence(2.4),
      makeSpeech(1.5, 0.14, 175),
      makeSilence(2.4),
      makeSpeech(1.5, 0.14, 165),
      makeSilence(0.6),
    )
    for (let off = 0; off < threeUtterances.length; off += FRAME_SAMPLES) {
      const frame = threeUtterances.subarray(off, Math.min(threeUtterances.length, off + FRAME_SAMPLES))
      if (frame.length === FRAME_SAMPLES) emitFrame(frame)
    }
    takeMod.stop()
    offLevel()

    // Wait for all 3 pieces to finish
    for (let i = 0; i < 600; i++) {
      const v = takeMod.waiting("u1").find(x => x.field === "f-main")
      if (v?.state === "done") break
      await Bun.sleep(20)
    }

    const doneVoice = takeMod.waiting("u1").find(x => x.field === "f-main")
    need(doneVoice?.state === "done", `expected done state, got ${doneVoice?.state}`)
    need(maxInFlight <= 2, `concurrency exceeded 2: maxInFlight=${maxInFlight}`)
    need(
      doneVoice.parts.map(p => p.text).join(" ") === "First piece. Second piece. Third piece.",
      `out-of-order pieces were not ordered: ${JSON.stringify(doneVoice.parts)}`,
    )
    need(doneVoice.parts.every(p => p.firm), "finished parts must be firm: true")
    need(seenUrls.some(u => u.includes("n=2") && u.includes("lang=")), `expected lang chaining on piece 2, urls=${JSON.stringify(seenUrls)}`)
    need(doneVoice.recording instanceof Blob && doneVoice.recording.size > 0, "expected recording Blob")
    need(/^voice-.*\.wav$/.test(doneVoice.name ?? ""), `unexpected recording name (expected 16 kHz mono WAV): ${doneVoice.name}`)
    need(doneVoice.recording.type === "audio/wav", `expected audio/wav recording, got ${doneVoice.recording.type}`)
    need(Array.isArray(doneVoice.peaks) && doneVoice.peaks.length === 64, `expected 64 waveform peaks, got ${doneVoice.peaks?.length}`)
    need(doneVoice.why === MEMORY_ONLY_NOTE, `expected memory-only note in state.why, got ${doneVoice.why}`)
    need(levels.some(l => l > 0.1) && levels.at(-1) === 0, "level() should report speech and settle to 0 on stop")
    need(openCtxCount === 0 && connectedNodes === 0 && stoppedTracks > 0, `resource leak: ctx=${openCtxCount} nodes=${connectedNodes} tracks=${stoppedTracks}`)
    takeMod.taken(doneVoice.id)

    // 6d. 429 retry -> waits -> recovers on retry
    // A response after the recording is ready must update the state on its own.
    // Otherwise Stop's final reconciliation can hide a missed retry transition.
    let release429!: () => void
    const delayed429 = new Promise<void>(resolve => { release429 = resolve })
    let tries429 = 0
    globalThis.fetch = (async () => {
      tries429++
      if (tries429 === 1) {
        await delayed429
        return Response.json({ wrong: "Too busy right now.", retry: 0.2 }, { status: 429 })
      }
      return Response.json({ text: "Recovered after 429.", lang: "en" })
    }) as unknown as typeof fetch

    await takeMod.start({ field: "f-429", person: "u1", target: { project: "p1" } })
    const oneUtterance = concat(makeSilence(0.3), makeSpeech(1.4, 0.14, 155), makeSilence(0.3))
    for (let off = 0; off < oneUtterance.length; off += FRAME_SAMPLES) {
      const f = oneUtterance.subarray(off, Math.min(oneUtterance.length, off + FRAME_SAMPLES))
      if (f.length === FRAME_SAMPLES) emitFrame(f)
    }
    takeMod.stop()

    const recordingReady = () => takeMod.waiting("u1").some(v => v.field === "f-429" && v.recording)
    for (let i = 0; i < 100 && !recordingReady(); i++) await Bun.sleep(25)
    release429()
    need(recordingReady(), "Recording should be available while the speech request is pending")
    let sawWaits = false
    for (let i = 0; i < 80; i++) {
      const v = takeMod.waiting("u1").find(x => x.field === "f-429")
      if (v?.state === "waits") sawWaits = true
      if (v?.state === "done") break
      await Bun.sleep(25)
    }
    const v429 = takeMod.waiting("u1").find(x => x.field === "f-429")
    need(sawWaits, "429 response should enter state 'waits'")
    need(v429?.state === "done" && v429.parts[0]?.text === "Recovered after 429.", `429 did not recover: ${JSON.stringify(v429)}`)
    takeMod.taken(v429!.id)

    // 6e. Permanent 403 does not retry and enters 'failed'
    let calls403 = 0
    globalThis.fetch = (async () => {
      calls403++
      return Response.json({ wrong: "Not allowed here." }, { status: 403 })
    }) as unknown as typeof fetch

    await takeMod.start({ field: "f-403", person: "u1", target: { project: "p1" } })
    for (let off = 0; off < oneUtterance.length; off += FRAME_SAMPLES) {
      const f = oneUtterance.subarray(off, Math.min(oneUtterance.length, off + FRAME_SAMPLES))
      if (f.length === FRAME_SAMPLES) emitFrame(f)
    }
    takeMod.stop()
    for (let i = 0; i < 40; i++) {
      const v = takeMod.waiting("u1").find(x => x.field === "f-403")
      if (v?.state === "failed") break
      await Bun.sleep(20)
    }
    const v403 = takeMod.waiting("u1").find(x => x.field === "f-403")
    need(v403?.state === "failed" && v403.why === "Not allowed here.", `403 failed check: ${JSON.stringify(v403)}`)
    need(calls403 === 1, `403 must not retry, got ${calls403} calls`)
    takeMod.taken(v403!.id)

    // 6f. drop() + undo() brings take back within 10 s and transcribes it
    globalThis.fetch = (async () => Response.json({ text: "Brought back by undo.", lang: "en" })) as unknown as typeof fetch
    await takeMod.start({ field: "f-undo", person: "u1", target: { project: "p1" } })
    for (let off = 0; off < oneUtterance.length; off += FRAME_SAMPLES) {
      const f = oneUtterance.subarray(off, Math.min(oneUtterance.length, off + FRAME_SAMPLES))
      if (f.length === FRAME_SAMPLES) emitFrame(f)
    }
    takeMod.drop()
    need(!takeMod.waiting("u1").some(x => x.field === "f-undo"), "drop() must remove take")
    need(takeMod.undo() === true, "undo() within 10 s must return true")
    need(takeMod.undo() === false, "second undo() must return false")
    for (let i = 0; i < 40; i++) {
      const v = takeMod.waiting("u1").find(x => x.field === "f-undo")
      if (v?.state === "done") break
      await Bun.sleep(20)
    }
    const vUndo = takeMod.waiting("u1").find(x => x.field === "f-undo")
    need(vUndo?.state === "done" && vUndo.parts[0]?.text === "Brought back by undo.", `undo failed: ${JSON.stringify(vUndo)}`)
    takeMod.taken(vUndo!.id)

    // 6g. AudioWorklet failure falls back cleanly to MediaRecorder-only (whole: true, parts: [])
    workletShouldFail = true
    await takeMod.start({ field: "f-whole", person: "u1", target: { project: "p1" } })
    const vWholeOn = takeMod.waiting("u1").find(x => x.field === "f-whole")
    need(vWholeOn?.state === "on" && vWholeOn.whole === true, `expected whole: true fallback, got ${JSON.stringify(vWholeOn)}`)
    takeMod.stop()
    for (let i = 0; i < 40; i++) {
      const v = takeMod.waiting("u1").find(x => x.field === "f-whole")
      if (v?.state === "done") break
      await Bun.sleep(20)
    }
    const vWholeDone = takeMod.waiting("u1").find(x => x.field === "f-whole")
    need(
      vWholeDone?.state === "done" && vWholeDone.whole === true && vWholeDone.parts.length === 0 && vWholeDone.recording instanceof Blob && /^voice-.*\.webm$/.test(vWholeDone.name ?? ""),
      `whole fallback finish failed: ${JSON.stringify(vWholeDone)}`,
    )
    takeMod.taken(vWholeDone!.id)
    need(openCtxCount === 0 && connectedNodes === 0, "leaked AudioContext/nodes after fallback")
  } finally {
    ;(globalThis as any).window = origWindow
    ;(globalThis as any).navigator = origNav
    ;(globalThis as any).document = origDoc
    ;(globalThis as any).AudioContext = origAudioCtx
    ;(globalThis as any).AudioWorkletNode = origWorkletNode
    ;(globalThis as any).MediaRecorder = origMediaRecorder
    globalThis.fetch = origFetch
    closeKeep()
  }
}

console.log("voice-engine checks passed")
