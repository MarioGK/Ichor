// Turns the sound of a microphone into 16-bit samples, 16,000 in a second, in pieces of a tenth of a second.
class IchorCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.step = sampleRate / 16000
    this.left = this.step
    this.sum = 0
    this.weight = 0
    this.out = new Int16Array(1600)
    this.at = 0
    this.power = 0
  }
  process([input]) {
    const lines = input.length
    if (!lines) return true
    for (let i = 0; i < input[0].length; i++) {
      let x = 0
      for (let c = 0; c < lines; c++) x += input[c][i]
      x /= lines
      // Each new sample is the mean of the old ones that it covers, so nothing above its range stays in the sound.
      const part = Math.min(1, this.left)
      this.sum += x * part
      this.weight += part
      this.left -= part
      if (this.left > 1e-9) continue
      const y = Math.max(-1, Math.min(1, this.sum / this.weight))
      this.out[this.at++] = y * 32767
      this.power += y * y
      const rest = 1 - part
      this.sum = x * rest
      this.weight = rest
      this.left = this.step - rest
      if (this.at < this.out.length) continue
      this.port.postMessage({ samples: this.out, level: Math.sqrt(this.power / this.at) }, [this.out.buffer])
      this.out = new Int16Array(1600)
      this.at = 0
      this.power = 0
    }
    return true
  }
}
registerProcessor('ichor-capture', IchorCapture)
