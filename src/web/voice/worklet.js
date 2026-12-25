// Plain JS AudioWorkletProcessor served at /voice-worklet.js (CSP script-src 'self').
// Accepts microphone audio at the AudioContext's native sample rate (e.g. 44100 or 48000 Hz),
// mixes down to mono, applies a DC blocker and anti-aliasing low-pass filter,
// resamples to 16 kHz, and posts 20 ms (320-sample) Float32Array frames.

const TARGET_RATE = 16000
const FRAME_SAMPLES = 320 // 20 ms at 16 kHz

/** Computes 2nd-order Butterworth low-pass biquad coefficients for cutoff fc at rate fs. */
function lowpassCoeffs(fc, fs, q) {
  const w0 = (2 * Math.PI * fc) / fs
  const cos = Math.cos(w0)
  const sin = Math.sin(w0)
  const alpha = sin / (2 * q)
  const a0 = 1 + alpha
  return {
    b0: (1 - cos) / 2 / a0,
    b1: (1 - cos) / a0,
    b2: (1 - cos) / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  }
}

function makeBiquad(c) {
  return { b0: c.b0, b1: c.b1, b2: c.b2, a1: c.a1, a2: c.a2, x1: 0, x2: 0, y1: 0, y2: 0 }
}

function stepBiquad(f, x) {
  let y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2
  if (y > -1e-24 && y < 1e-24) y = 0
  f.x2 = f.x1
  f.x1 = x
  f.y2 = f.y1
  f.y1 = y
  return y
}

class IchorVoiceProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    const fs = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000
    this.step = fs / TARGET_RATE
    this.stopped = false

    // 1st-order DC blocker (~30 Hz cutoff): exact 0 input -> exact 0 output.
    this.dcAlpha = 1 / (1 + (2 * Math.PI * 30) / fs)
    this.dcX = 0
    this.dcY = 0

    // 4th-order Butterworth anti-aliasing LPF (two cascaded biquads at 7000 Hz) when downsampling.
    if (fs > TARGET_RATE + 100) {
      const fc = Math.min(7000, fs * 0.42)
      this.lp1 = makeBiquad(lowpassCoeffs(fc, fs, 0.5411961))
      this.lp2 = makeBiquad(lowpassCoeffs(fc, fs, 1.306563))
    } else {
      this.lp1 = null
      this.lp2 = null
    }

    this.hasPrev = false
    this.prev = 0
    this.phase = 0

    this.out = new Float32Array(FRAME_SAMPLES)
    this.outIdx = 0
    this.frameAllZero = true

    this.port.onmessage = event => {
      const data = event && event.data
      if (data && data.stop) this.stopped = true
    }
  }

  emitSample(sample) {
    this.out[this.outIdx++] = sample
    if (sample !== 0) this.frameAllZero = false
    if (this.outIdx >= FRAME_SAMPLES) {
      const frame = this.out
      const zero = this.frameAllZero
      this.out = new Float32Array(FRAME_SAMPLES)
      this.outIdx = 0
      this.frameAllZero = true
      this.port.postMessage({ samples: frame, zero }, [frame.buffer])
    }
  }

  filter(x) {
    let y = this.dcAlpha * (this.dcY + x - this.dcX)
    if (y > -1e-24 && y < 1e-24) y = 0
    this.dcX = x
    this.dcY = y
    if (this.lp1 && this.lp2) {
      y = stepBiquad(this.lp1, y)
      y = stepBiquad(this.lp2, y)
    }
    return y
  }

  process(inputs) {
    if (this.stopped) return false
    const input = inputs && inputs[0]
    if (!input || !input.length || !input[0]) return true

    const channels = input.length
    const len = input[0].length
    const invCh = 1 / channels

    for (let i = 0; i < len; i++) {
      let mono = 0
      for (let c = 0; c < channels; c++) mono += input[c][i]
      mono *= invCh
      if (mono !== 0) this.frameAllZero = false

      const x = this.filter(mono)

      if (!this.hasPrev) {
        this.prev = x
        this.hasPrev = true
        if (this.phase === 0) {
          this.emitSample(x)
          this.phase += this.step
        }
        continue
      }

      while (this.phase <= 1) {
        const interp = this.prev + (x - this.prev) * this.phase
        this.emitSample(interp)
        this.phase += this.step
      }
      this.prev = x
      this.phase -= 1
    }

    return true
  }
}

registerProcessor("ichor-voice", IchorVoiceProcessor)
