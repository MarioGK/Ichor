/**
 * Pure 16 kHz speech detector and utterance cutter. No browser globals.
 * Learns the background noise spectrum, ignores steady noise (fan, car), clicks and breath,
 * catches soft speech, cuts at ~0.4 s pauses with ~0.2 s real sound before and after,
 * joins very short bits to the next utterance, gathers ~7 s per piece once wait() was called, and cuts continuous speech around 12 s
 * at the quietest dip with ~0.6 s of overlap.
 */

export const CUT_RATE = 16_000
import { FRAME_SAMPLES } from "../../wav.ts"
export { FRAME_SAMPLES }

const FFT_SIZE = 512
const PRE_PAD_FRAMES = 10      // 0.2 s real sound before speech
const POST_PAD_FRAMES = 10     // 0.2 s real sound after speech
const PAUSE_FRAMES = 25        // 0.50 s pause triggers a cut for normal speech (avoids splitting brief mid-sentence commas)
const SHORT_SPEECH_FRAMES = 50 // < 1.0 s of speech is a short bit (joins filler/clause fragments to the next utterance)
const SHORT_PAUSE_FRAMES = 65  // wait up to 1.3 s to join a very short bit with the next speech
const FULL_SPEECH_FRAMES = 350 // 7 s: what a patient cutter gathers before a short pause cuts
const LONG_PAUSE_FRAMES = 100  // 2 s: a patient cutter cuts here however little was said
const FORCE_TRIGGER_FRAMES = 620 // 12.4 s triggers a quietest-dip cut around 12 s
const FORCE_SEARCH_START = 480   // search from 9.6 s
const FORCE_SEARCH_END = 605     // search up to 12.1 s
const OVERLAP_BEFORE_DIP = 20    // 0.4 s before dip
const OVERLAP_AFTER_DIP = 10     // 0.2 s after dip -> 0.6 s total overlap
const MIN_PIECE_VOICED = 7       // >= 140 ms of voiced/tonal speech to emit a piece
const MIN_STRONG_VOICED = 4      // >= 80 ms of strong harmonic vowel periodicity rejects babble/crowd noise
const MIN_SPEECH_RMS = 0.0022    // -53 dBFS floor: lets soft speech through, rejects silence
const ZERO_FRAME_RMS = 0.0004    // ignore startup digital zeros from browser mic warmup when calibrating noise floor
const MAX_UNVOICED_CONT = 10     // <= 200 ms of unvoiced consonants/tails before counting as pause
const CONT_REL_FLOOR = 0.14      // continuation must stay within ~17 dB of the speaker's active voice RMS
const ONSET_WINDOW = 8           // 160 ms onset confirmation window
const ONSET_NEEDED = 5           // >= 100 ms voiced frames in 160 ms rejects clicks/taps

export type CutPiece = {
  samples: Float32Array
  startSample: number
  endSample: number
  overlapped: boolean
}

export type FrameInfo = {
  loudness: number // 0..1 smoothed perceptual level
  speech: boolean  // true when frame looks like speech
  allZero: boolean // true when every sample in the frame was literally 0
}

type StoredFrame = {
  samples: Float32Array
  startSample: number
  speechRms: number
  voiced: boolean
  strong: boolean
}

// --- Precomputed 512-point real FFT tables and 320-sample Hann window ---

const HANN = new Float32Array(FRAME_SAMPLES)
let HANN_SQ_SUM = 0
for (let i = 0; i < FRAME_SAMPLES; i++) {
  const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FRAME_SAMPLES - 1)))
  HANN[i] = w
  HANN_SQ_SUM += w * w
}
const SPEC_SCALE = 2 / (FFT_SIZE * HANN_SQ_SUM)

const BIT_REV = new Uint16Array(FFT_SIZE)
for (let i = 0; i < FFT_SIZE; i++) {
  let x = i, r = 0
  for (let b = 0; b < 9; b++) { r = (r << 1) | (x & 1); x >>= 1 }
  BIT_REV[i] = r
}

const COS = new Float32Array(FFT_SIZE / 2)
const SIN = new Float32Array(FFT_SIZE / 2)
for (let i = 0; i < FFT_SIZE / 2; i++) {
  const a = (-2 * Math.PI * i) / FFT_SIZE
  COS[i] = Math.cos(a)
  SIN[i] = Math.sin(a)
}

function fft512(re: Float32Array, im: Float32Array) {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REV[i]!
    if (j > i) {
      const tr = re[i]!; re[i] = re[j]!; re[j] = tr
      const ti = im[i]!; im[i] = im[j]!; im[j] = ti
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1
    const step = FFT_SIZE / size
    for (let i = 0; i < FFT_SIZE; i += size) {
      for (let j = 0, tw = 0; j < half; j++, tw += step) {
        const c = COS[tw]!, s = SIN[tw]!
        const k = i + j + half
        const kr = re[k]!, ki = im[k]!
        const tr = kr * c - ki * s
        const ti = kr * s + ki * c
        re[k] = re[i + j]! - tr
        im[k] = im[i + j]! - ti
        re[i + j] = re[i + j]! + tr
        im[i + j] = im[i + j]! + ti
      }
    }
  }
}

// 4 speech subbands covering 187.5 Hz .. 3625 Hz (31.25 Hz per bin):
const BANDS: readonly [number, number][] = [
  [6, 15],   // 187.5 .. 468.75 Hz (fundamental / F1)
  [16, 30],  // 500 .. 937.5 Hz (F1)
  [31, 56],  // 968.75 .. 1750 Hz (F1 / F2)
  [57, 116], // 1781.25 .. 3625 Hz (F2 / F3)
]

function subbandFlatness(power: Float32Array, from: number, to: number): { energy: number; sfm: number } {
  const n = to - from + 1
  let sum = 0
  let logSum = 0
  for (let k = from; k <= to; k++) {
    const p = power[k]!
    sum += p
    logSum += Math.log(p + 1e-20)
  }
  const mean = sum / n
  const geom = Math.exp(logSum / n)
  const sfm = mean > 1e-18 ? Math.min(1, geom / mean) : 1
  return { energy: sum * SPEC_SCALE, sfm }
}

/** Normalized autocorrelation peak in 75..420 Hz on 2x decimated (8 kHz) samples. */
function pitchPeriodicity(frame: Float32Array, decimated: Float32Array): number {
  const n = FRAME_SAMPLES >> 1 // 160 samples at 8 kHz
  let mean = 0
  for (let i = 0; i < n; i++) {
    const v = 0.5 * (frame[i * 2]! + frame[i * 2 + 1]!)
    decimated[i] = v
    mean += v
  }
  mean /= n
  for (let i = 0; i < n; i++) decimated[i] = decimated[i]! - mean

  let best = 0
  // Lags 19..106 at 8 kHz correspond to ~75 Hz..421 Hz.
  for (let lag = 19; lag <= 106; lag++) {
    const len = n - lag
    let num = 0, e0 = 0, e1 = 0
    for (let i = 0; i < len; i++) {
      const a = decimated[i]!
      const b = decimated[i + lag]!
      num += a * b
      e0 += a * a
      e1 += b * b
    }
    const denom = Math.sqrt(e0 * e1)
    if (denom > 1e-9) {
      const r = num / denom
      if (r > best) best = r
    }
  }
  return best
}

function concatFrames(frames: readonly StoredFrame[]): Float32Array {
  const out = new Float32Array(frames.length * FRAME_SAMPLES)
  for (let i = 0; i < frames.length; i++) {
    out.set(frames[i]!.samples, i * FRAME_SAMPLES)
  }
  return out
}

export class Cutter {
  private totalSamples = 0
  private pending = new Float32Array(FRAME_SAMPLES)
  private pendingLen = 0

  // Scratch buffers for FFT & autocorrelation (zero per-frame heap churn).
  private re = new Float32Array(FFT_SIZE)
  private im = new Float32Array(FFT_SIZE)
  private power = new Float32Array(FFT_SIZE / 2 + 1)
  private decimated = new Float32Array(FRAME_SAMPLES >> 1)

  // Adaptive per-subband background noise floor (mean-square energy per band).
  private noiseBand = new Float64Array([1e-8, 1e-8, 1e-8, 1e-8])
  private calibrated = false
  private nonZeroFrames = 0
  private smoothLoudness = 0

  // Sliding onset buffer (to require sustained voiced speech and reject clicks).
  private onsetBuf: StoredFrame[] = []
  private onsetVoiced = 0
  private preRing: StoredFrame[] = []

  // Active utterance buffer.
  private active: StoredFrame[] = []
  private inSpeech = false
  private pauseFrames = 0
  private unvoicedRun = 0
  private activeSpeechRms = 0
  private activeVoicedFrames = 0
  private activeStrongFrames = 0
  private activeSpokenFrames = 0
  private patient = false
  private activeOverlapped = false
  private overlapPrefixFrames = 0
  private newVoicedAfterOverlap = 0
  private newStrongAfterOverlap = 0
  private lastSpeechIdx = -1

  private lastInfo: FrameInfo = { loudness: 0, speech: false, allZero: true }

  /** Feeds arbitrary-length 16 kHz mono samples and returns any completed speech pieces. */
  push(input: Float32Array): { pieces: CutPiece[]; info: FrameInfo } {
    const pieces: CutPiece[] = []
    let offset = 0
    let confirmedSpeech = this.hasConfirmedSpeech()
    let allZero = true

    for (let i = 0; i < input.length; i++) {
      if (input[i] !== 0) { allZero = false; break }
    }

    while (offset < input.length) {
      const take = Math.min(FRAME_SAMPLES - this.pendingLen, input.length - offset)
      this.pending.set(input.subarray(offset, offset + take), this.pendingLen)
      this.pendingLen += take
      offset += take
      if (this.pendingLen === FRAME_SAMPLES) {
        const frame = new Float32Array(this.pending)
        const startSample = this.totalSamples
        this.totalSamples += FRAME_SAMPLES
        this.pendingLen = 0
        this.stepFrame(frame, startSample, pieces)
        if (this.hasConfirmedSpeech() || pieces.length > 0) confirmedSpeech = true
      }
    }

    this.lastInfo = {
      loudness: this.smoothLoudness,
      speech: confirmedSpeech,
      allZero,
    }
    return { pieces, info: this.lastInfo }
  }

  private hasConfirmedSpeech(): boolean {
    if (!this.inSpeech) return false
    const voiced = this.activeOverlapped ? this.newVoicedAfterOverlap : this.activeVoicedFrames
    const strong = this.activeOverlapped ? this.newStrongAfterOverlap : this.activeStrongFrames
    return voiced >= MIN_PIECE_VOICED && strong >= MIN_STRONG_VOICED
  }

  /**
   * Returns a preview of the currently active utterance if it has sustained speech,
   * so the caller can send an `early=1` look after ~3 s without a pause.
   */
  preview(): { samples: Float32Array; durationMs: number; overlapped: boolean } | undefined {
    if (!this.inSpeech || this.active.length === 0) return undefined
    if (!this.hasConfirmedSpeech()) return undefined
    const slice = this.active.length > FORCE_TRIGGER_FRAMES ? this.active.slice(0, FORCE_TRIGGER_FRAMES) : this.active
    return {
      samples: concatFrames(slice),
      durationMs: slice.length * 20,
      overlapped: this.activeOverlapped,
    }
  }

  /**
   * From now on gather longer pieces. Every piece is one request to a shared speech service,
   * so only the opening words are cut at the first short pause.
   */
  wait(): void {
    this.patient = true
  }

  /** How long the current utterance has been quiet, or 0 while speaking and when idle. */
  pauseMs(): number {
    return this.inSpeech ? this.pauseFrames * 20 : 0
  }

  /** Duration in ms of the currently active uncut speech segment, or 0 if idle. */
  activeDurationMs(): number {
    return this.inSpeech ? this.active.length * 20 : 0
  }

  /** Flushes any remaining active speech on Stop. Never emits a piece without speech. */
  flush(): CutPiece[] {
    const pieces: CutPiece[] = []
    if (this.pendingLen > 0) {
      // Zero-pad the final partial 20 ms frame and process it so the last syllable isn't lost.
      this.pending.fill(0, this.pendingLen)
      const frame = new Float32Array(this.pending)
      const startSample = this.totalSamples
      this.totalSamples += this.pendingLen
      this.pendingLen = 0
      this.stepFrame(frame, startSample, pieces)
    }

    // If an onset was building right at Stop with enough voiced frames, promote it.
    if (!this.inSpeech && this.onsetVoiced >= MIN_PIECE_VOICED && this.onsetBuf.length > 0) {
      this.beginActiveFromOnset()
    }

    if (this.inSpeech && this.active.length > 0) {
      if (this.hasConfirmedSpeech()) {
        const end = this.lastSpeechIdx >= 0
          ? Math.min(this.active.length, this.lastSpeechIdx + 1 + POST_PAD_FRAMES)
          : this.active.length
        const seg = this.active.slice(0, end)
        if (seg.length > 0) {
          pieces.push({
            samples: concatFrames(seg),
            startSample: seg[0]!.startSample,
            endSample: seg[seg.length - 1]!.startSample + FRAME_SAMPLES,
            overlapped: this.activeOverlapped,
          })
        }
      }
    }

    this.resetActive()
    return pieces
  }

  /** Resets utterance buffers while keeping learned noise state. */
  private resetActive() {
    this.active = []
    this.inSpeech = false
    this.pauseFrames = 0
    this.unvoicedRun = 0
    this.activeSpeechRms = 0
    this.activeVoicedFrames = 0
    this.activeStrongFrames = 0
    this.activeSpokenFrames = 0
    this.activeOverlapped = false
    this.overlapPrefixFrames = 0
    this.newVoicedAfterOverlap = 0
    this.newStrongAfterOverlap = 0
    this.lastSpeechIdx = -1
    this.onsetBuf = []
    this.onsetVoiced = 0
  }

  private stepFrame(frame: Float32Array, startSample: number, out: CutPiece[]): boolean {

    // 1. Window + 512-pt FFT
    let sumSq = 0
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const s = frame[i]!
      sumSq += s * s
      this.re[i] = s * HANN[i]!
      this.im[i] = 0
    }
    for (let i = FRAME_SAMPLES; i < FFT_SIZE; i++) {
      this.re[i] = 0
      this.im[i] = 0
    }
    fft512(this.re, this.im)

    for (let k = 0; k <= FFT_SIZE / 2; k++) {
      const r = this.re[k]!, m = this.im[k]!
      this.power[k] = r * r + m * m
    }

    // 2. Band energies & local spectral flatness
    let lowEnergy = 0
    for (let k = 1; k <= 5; k++) lowEnergy += this.power[k]!
    lowEnergy *= SPEC_SCALE

    let highEnergy = 0
    for (let k = 117; k <= 250; k++) highEnergy += this.power[k]!
    highEnergy *= SPEC_SCALE

    const bEnergy = [0, 0, 0, 0]
    const bSfm = [1, 1, 1, 1]
    let speechEnergy = 0
    let weightedSfmNum = 0
    let minCoreSfm = 1

    for (let b = 0; b < 4; b++) {
      const [from, to] = BANDS[b]!
      const res = subbandFlatness(this.power, from, to)
      bEnergy[b] = res.energy
      bSfm[b] = res.sfm
      speechEnergy += res.energy
      weightedSfmNum += res.sfm * res.energy
      if (b < 3 && res.sfm < minCoreSfm) minCoreSfm = res.sfm
    }

    const coreEnergy = bEnergy[0]! + bEnergy[1]! + bEnergy[2]!
    const speechRms = Math.sqrt(speechEnergy)
    const fullRms = Math.sqrt(sumSq / FRAME_SAMPLES)
    const weightedSfm = speechEnergy > 1e-18 ? weightedSfmNum / speechEnergy : 1

    // 3. Pitch periodicity (only compute when energy is above silence floor)
    const periodicity = speechRms >= MIN_SPEECH_RMS * 0.6 ? pitchPeriodicity(frame, this.decimated) : 0

    // 4. Voicing & noise structure checks
    // Breath: unvoiced, high-frequency skewed, flat noise spectrum.
    const isBreathLike = highEnergy > coreEnergy * 0.75 && periodicity < 0.36 && weightedSfm > 0.38
    // Low rumble (car engine, handling thump): heavy < 187 Hz, unvoiced flat spectrum.
    const isRumbleLike = lowEnergy > speechEnergy * 3.5 && periodicity < 0.36 && weightedSfm > 0.36
    // Genuine single-speaker voice structure: strong harmonic pitch periodicity (vowels are 0.65..0.99,
    // whereas multi-voice babble stays around 0.40..0.52) or sharp core formant peaks with pitch.
    const hasVoiceStructure =
      periodicity >= 0.56 ||
      (periodicity >= 0.44 && minCoreSfm <= 0.22) ||
      (weightedSfm <= 0.26 && coreEnergy > highEnergy * 1.8 && periodicity >= 0.36)
    const strongVoice = periodicity >= 0.62

    // 5. Initialize / adapt per-subband noise floor (skip browser startup digital zero frames)
    const isNonZero = speechRms >= ZERO_FRAME_RMS
    if (isNonZero) this.nonZeroFrames++
    if (!this.calibrated && isNonZero) {
      this.calibrated = true
      if (!strongVoice || speechRms < MIN_SPEECH_RMS) {
        for (let b = 0; b < 4; b++) this.noiseBand[b] = Math.max(1e-8, bEnergy[b]!)
      }
    }

    let noiseSpeechEnergy = 0
    let maxBandSnr = 0
    for (let b = 0; b < 4; b++) {
      const nb = Math.max(1e-8, this.noiseBand[b]!)
      noiseSpeechEnergy += nb
      const ratio = bEnergy[b]! / nb
      if (ratio > maxBandSnr) maxBandSnr = ratio
    }
    const snr = speechEnergy / Math.max(noiseSpeechEnergy, 1e-8)

    // Loudness meter 0..1 (perceptual dB mapping of full/speech RMS)
    const meterRms = Math.max(speechRms, fullRms * 0.5)
    const targetLoud = meterRms <= 0.0012
      ? 0
      : Math.max(0, Math.min(1, (20 * Math.log10(meterRms) + 52) / 44))
    this.smoothLoudness = targetLoud > this.smoothLoudness
      ? this.smoothLoudness * 0.45 + targetLoud * 0.55
      : this.smoothLoudness * 0.75 + targetLoud * 0.25
    if (this.smoothLoudness < 0.004) this.smoothLoudness = 0

    // Frame classification
    const aboveFloor = speechRms >= MIN_SPEECH_RMS && (snr >= 3.2 || (maxBandSnr >= 5.0 && snr >= 2.0))
    const relFloor = this.inSpeech ? Math.max(MIN_SPEECH_RMS, this.activeSpeechRms * CONT_REL_FLOOR) : MIN_SPEECH_RMS
    const voiced = aboveFloor && !isBreathLike && !isRumbleLike && hasVoiceStructure && (!this.inSpeech || speechRms >= relFloor * 0.8)
    const strong = voiced && strongVoice
    const continuation =
      this.inSpeech &&
      this.unvoicedRun < MAX_UNVOICED_CONT &&
      speechRms >= relFloor &&
      snr >= 2.4 &&
      !isRumbleLike &&
      !isBreathLike

    // Update adaptive noise floor:
    // - Ignore exact startup zeros so initial Chrome/Safari mute frames never pin the floor to 1e-8.
    // - Decay downward on quieter real frames; adapt upward on non-speech frames (and low-energy pause frames).
    const fastWarmup = this.nonZeroFrames <= 15
    const pauseLike = this.inSpeech && !voiced && speechRms < this.activeSpeechRms * 0.22
    if (isNonZero) {
      for (let b = 0; b < 4; b++) {
        const cur = Math.max(1e-8, bEnergy[b]!)
        const nb = this.noiseBand[b]!
        if (cur < nb) {
          this.noiseBand[b] = nb * 0.78 + cur * 0.22
        } else if (!voiced && (!this.inSpeech || !hasVoiceStructure || pauseLike)) {
          const alpha = fastWarmup ? 0.30 : (!hasVoiceStructure ? 0.16 : 0.06)
          this.noiseBand[b] = nb * (1 - alpha) + cur * alpha
        }
      }
    }

    const stored: StoredFrame = { samples: frame, startSample, speechRms, voiced, strong }

    // 6. State machine
    if (!this.inSpeech) {
      if (voiced) {
        this.onsetBuf.push(stored)
        this.onsetVoiced++
        if (this.onsetBuf.length > ONSET_WINDOW) {
          const old = this.onsetBuf.shift()!
          if (old.voiced) this.onsetVoiced--
          this.pushPreRing(old)
        }
        if (this.onsetVoiced >= ONSET_NEEDED) {
          this.beginActiveFromOnset()
        }
      } else {
        if (this.onsetBuf.length > 0) {
          this.onsetBuf.push(stored)
          if (this.onsetBuf.length > ONSET_WINDOW) {
            const old = this.onsetBuf.shift()!
            if (old.voiced) this.onsetVoiced--
            this.pushPreRing(old)
          }
          if (this.onsetVoiced === 0) {
            for (const f of this.onsetBuf) this.pushPreRing(f)
            this.onsetBuf = []
          }
        } else {
          this.pushPreRing(stored)
        }
      }
      return voiced
    }

    // Currently in active speech:
    this.active.push(stored)
    const activeIdx = this.active.length - 1
    if (voiced || continuation) this.activeSpokenFrames++
    if (voiced) {
      this.activeVoicedFrames++
      if (strong) this.activeStrongFrames++
      if (activeIdx >= this.overlapPrefixFrames) {
        this.newVoicedAfterOverlap++
        if (strong) this.newStrongAfterOverlap++
      }
      this.activeSpeechRms = this.activeSpeechRms > 0 ? this.activeSpeechRms * 0.85 + speechRms * 0.15 : speechRms
      this.lastSpeechIdx = activeIdx
      this.pauseFrames = 0
      this.unvoicedRun = 0
    } else if (continuation) {
      this.lastSpeechIdx = activeIdx
      this.pauseFrames = 0
      this.unvoicedRun++
    } else {
      this.pauseFrames++
      this.unvoicedRun++
    }

    // Pause cut: at first ~0.5 s (~1.3 s for very short bits, so they join the next word). A patient
    // cutter does that only once the piece is full enough, and otherwise needs a long pause.
    const isShort = this.activeVoicedFrames < SHORT_SPEECH_FRAMES && this.active.length < 75
    const pauseNeed = !this.patient ? (isShort ? SHORT_PAUSE_FRAMES : PAUSE_FRAMES)
      : this.activeSpokenFrames >= FULL_SPEECH_FRAMES ? PAUSE_FRAMES : LONG_PAUSE_FRAMES
    if (this.pauseFrames >= pauseNeed) {
      const end = Math.min(this.active.length, this.lastSpeechIdx + 1 + POST_PAD_FRAMES)
      const tail = this.active.slice(end)
      if (this.hasConfirmedSpeech() && end > 0) {
        const seg = this.active.slice(0, end)
        out.push({
          samples: concatFrames(seg),
          startSample: seg[0]!.startSample,
          endSample: seg[seg.length - 1]!.startSample + FRAME_SAMPLES,
          overlapped: this.activeOverlapped,
        })
      }
      this.resetActive()
      // Keep the remaining frames of the pause as pre-pad for the next utterance.
      this.preRing = tail.slice(-PRE_PAD_FRAMES)
      return false
    }

    // Check continuous-speech cut around 12 s at the quietest dip with ~0.6 s overlap
    if (this.active.length >= FORCE_TRIGGER_FRAMES) {
      const dip = this.findQuietestDip(FORCE_SEARCH_START, Math.min(FORCE_SEARCH_END, this.active.length - 1))
      const emitEnd = Math.min(this.active.length, dip + OVERLAP_AFTER_DIP)
      const nextStart = Math.max(0, dip - OVERLAP_BEFORE_DIP)
      const seg = this.active.slice(0, emitEnd)
      if (this.hasConfirmedSpeech() && seg.length > 0) {
        out.push({
          samples: concatFrames(seg),
          startSample: seg[0]!.startSample,
          endSample: seg[seg.length - 1]!.startSample + FRAME_SAMPLES,
          overlapped: this.activeOverlapped,
        })
      }

      const remaining = this.active.slice(nextStart)
      const overlapLen = Math.max(0, emitEnd - nextStart)
      this.active = remaining
      this.activeOverlapped = true
      this.overlapPrefixFrames = overlapLen
      this.activeVoicedFrames = 0
      this.activeStrongFrames = 0
      this.newVoicedAfterOverlap = 0
      this.newStrongAfterOverlap = 0
      this.lastSpeechIdx = -1
      for (let i = 0; i < remaining.length; i++) {
        if (remaining[i]!.voiced) {
          this.activeVoicedFrames++
          if (remaining[i]!.strong) this.activeStrongFrames++
          if (i >= overlapLen) {
            this.newVoicedAfterOverlap++
            if (remaining[i]!.strong) this.newStrongAfterOverlap++
          }
          this.lastSpeechIdx = i
        }
      }
      if (this.lastSpeechIdx < 0) this.lastSpeechIdx = remaining.length - 1
      this.activeSpokenFrames = this.activeVoicedFrames
      this.pauseFrames = Math.max(0, remaining.length - 1 - this.lastSpeechIdx)
    }

    return voiced || continuation
  }

  private pushPreRing(frame: StoredFrame) {
    this.preRing.push(frame)
    if (this.preRing.length > PRE_PAD_FRAMES) this.preRing.shift()
  }

  private beginActiveFromOnset() {
    this.active = [...this.preRing, ...this.onsetBuf]
    this.preRing = []
    this.inSpeech = true
    this.activeOverlapped = false
    this.overlapPrefixFrames = 0
    this.activeVoicedFrames = 0
    this.activeStrongFrames = 0
    this.activeSpokenFrames = 0
    this.newVoicedAfterOverlap = 0
    this.newStrongAfterOverlap = 0
    this.activeSpeechRms = 0
    this.unvoicedRun = 0
    this.lastSpeechIdx = -1
    for (let i = 0; i < this.active.length; i++) {
      const f = this.active[i]!
      if (f.voiced) {
        this.activeVoicedFrames++
        this.activeSpokenFrames++
        this.newVoicedAfterOverlap++
        if (f.strong) {
          this.activeStrongFrames++
          this.newStrongAfterOverlap++
        }
        this.activeSpeechRms = this.activeSpeechRms > 0 ? this.activeSpeechRms * 0.8 + f.speechRms * 0.2 : f.speechRms
        this.lastSpeechIdx = i
      }
    }
    this.pauseFrames = this.lastSpeechIdx >= 0 ? this.active.length - 1 - this.lastSpeechIdx : 0
    this.onsetBuf = []
    this.onsetVoiced = 0
  }

  /** Finds the quietest 60 ms (3-frame) dip in [from, to], preferring unvoiced frames between words. */
  private findQuietestDip(from: number, to: number): number {
    let bestIdx = Math.floor((from + to) / 2)
    let bestScore = Infinity
    const lo = Math.max(1, from)
    const hi = Math.min(this.active.length - 2, to)
    for (let i = lo; i <= hi; i++) {
      const a = this.active[i - 1]!
      const b = this.active[i]!
      const c = this.active[i + 1]!
      const avgRms = (a.speechRms + b.speechRms + c.speechRms) / 3
      // Slightly penalize voiced frames so dips between words win over quiet vowels.
      const penalty = b.voiced ? 1.5 : 1.0
      const score = avgRms * penalty
      if (score < bestScore) {
        bestScore = score
        bestIdx = i
      }
    }
    return bestIdx
  }
}
