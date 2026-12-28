import { strict as assert } from "node:assert"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

const pageState = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } })
const nodes: RecordedNode[] = []
let contexts = 0
class Param {
  value = 1
  events: unknown[][] = []
  setValueAtTime(v: number, t: number) { this.events.push(["set", v, Math.round(t * 1000)]) }
  linearRampToValueAtTime(v: number, t: number) { this.events.push(["linear", v, Math.round(t * 1000)]) }
  exponentialRampToValueAtTime(v: number, t: number) { this.events.push(["exp", v, Math.round(t * 1000)]) }
}
class RecordedNode {
  type = ""
  frequency = new Param()
  gain = new Param()
  Q = new Param()
  threshold = new Param()
  ratio = new Param()
  attack = new Param()
  release = new Param()
  disconnected = false
  started?: number
  stopped?: number
  constructor() { nodes.push(this) }
  connect(next: RecordedNode) { return next }
  disconnect() { this.disconnected = true }
  start(t: number) { this.started = Math.round(t * 1000) }
  stop(t = 0) { this.stopped = Math.round(t * 1000) }
}
class Context {
  constructor() { contexts++ }
  state = "running"
  sampleRate = 22050
  currentTime = 1
  destination = new RecordedNode()
  createGain = () => new RecordedNode()
  createOscillator = this.createGain
  createBufferSource = this.createGain
  createBiquadFilter = this.createGain
  createConvolver = this.createGain
  createDynamicsCompressor = this.createGain
  createWaveShaper = this.createGain
  createBuffer(_: number, n: number) { return { getChannelData: () => new Float32Array(n) } }
  async suspend() { this.state = "suspended" }
  async resume() { this.state = "running" }
}
Object.defineProperty(globalThis, "localStorage", { value: { getItem: () => null, setItem() {} }, configurable: true })
Object.assign(globalThis, { document: pageState, AudioContext: Context })
const { savePrefs } = await import("../../src/web/effects/prefs.ts")
const sound = await import("../../src/web/effects/sound.ts")
const play = sound.playImpactCue
savePrefs({ sound: false })
assert.equal(play(0, 0), undefined)
savePrefs({ sound: true, volume: 80, strength: "none" })
assert.equal(play(0, 0), undefined)
assert.equal(contexts, 0)
sound.noteUserGesture()
const shared = nodes.length

// Inspect every automation point against the approved strokes, in milliseconds.
type Stroke = [string, number, number, number, number, number?]
const swipe: Stroke[] = [["bandpass",400,4200,210,.36], ["triangle",90,410,130,.26]]
const thud: Stroke[] = [["sine",151,40,250,.86], ["bandpass",2900,160,230,.62]]
const tick: Stroke = ["triangle",620,310,90,.34]
const silver: Stroke[] = [["sine",1230,1180,510,.21,55], ["sine",1930,1840,480,.14,77]]
const ping: Stroke[] = [["bandpass",3300,550,120,.22], ["sine",1360,1010,140,.24]]

async function check(index: number, hit: number, power: number, strokes: Stroke[]) {
  const before = nodes.length
  const handle = play(index, hit)
  assert.ok(handle)
  await Promise.resolve()
  const group = nodes.slice(before)
  assert.equal(group[0]!.gain.value, .28 * power * (index >= 6 ? .66 : 1))
  const voices = group.filter(n => n.frequency.events.length)
  const gains = group.filter(n => n.gain.events.length)
  const sources = group.filter(n => n.started !== undefined)
  assert.deepEqual(voices.map(n => n.type), strokes.map(s => s[0]))
  let last = 0
  for (const [i, [type, from, to, length, peak, delay = 0]] of strokes.entries()) {
    const start = 1000 + delay
    const end = start + length
    assert.equal(sources[i]!.started, start)
    assert.equal(sources[i]!.stopped, end + 10)
    if (type === "bandpass") assert.equal(voices[i]!.Q.value, .75)
    assert.deepEqual(voices[i]!.frequency.events, [["set", from, start], ["exp", to, end]])
    assert.deepEqual(gains[i]!.gain.events, [["set", .0001, start], ["linear", peak, start + 6], ["exp", .0001, end]])
    last = Math.max(last, end + 10)
  }
  assert.equal(Math.round(handle.endAt * 1000), last)
  handle.stop()
  handle.stop()
  assert.ok(group.every(n => n.disconnected))
  assert.ok(sources.every(n => n.stopped === 0))
  assert.equal(sound.audioState().active, 0)
}

await check(0, 0, .42, swipe)
savePrefs({ strength: "calm" })
await check(6, 0, .42, swipe)
savePrefs({ strength: "strong" })
await check(1, 1, .8, [...thud, tick])
await check(3, 1, .8, [...thud, tick, ...silver])
for (const index of [2, 5, 8]) {
  await check(index, 1, 1, [["sine",188,40,490,.86], ["bandpass",4500,160,420,.62], tick, ...silver])
}
savePrefs({ strength: "wild" })
await check(4, 0, 1, [["bandpass",4200,150,210,.36], ["triangle",390,52,130,.26]])
await check(4, 1, 1, [...thud, ["sawtooth",190,41,190,.18], ["bandpass",540,150,280,.45,70]])
await check(7, 2, 1, ping)
sound.resetAudioCounters()
play(5, 0)
await Promise.resolve()
play(5, 1)
play(5, 2)
assert.equal(sound.audioState().active, 3)
assert.equal(sound.audioState().played, 1)
pageState.hidden = true
pageState.dispatchEvent(new Event("visibilitychange"))
assert.equal(sound.audioState().active, 0)
assert.equal(play(5, 0), undefined)
pageState.hidden = false
for (const mute of [{ volume: 0 }, { sound: false }]) {
  savePrefs({ sound: true, volume: 60 })
  assert.ok(play(2, 1))
  await Promise.resolve()
  savePrefs(mute)
  assert.equal(sound.audioState().active, 0)
  assert.equal(play(2, 0), undefined)
}
savePrefs({ sound: true, volume: 60 })
const pending = play(8, 1)
assert.ok(pending)
const beforeResume = nodes.length
sound.stopAllSounds()
await Promise.resolve()
assert.equal(nodes.length, beforeResume, "An interrupted resume must not start delayed tones")
assert.equal(contexts, 1)
assert.ok(nodes.slice(shared).every(n => n.disconnected))
assert.ok(nodes.slice(0, shared).every(n => !n.disconnected))
console.log("All nine scenes matched the expected envelopes, gain, unlock, mute, visibility and disposal checks.")

for (const key of ["document", "AudioContext", "localStorage"]) Reflect.deleteProperty(globalThis, key)
if (findChromium()) {
  const module = await serveModule({ entry: "src/web/effects/sound.ts" })
  try {
    await withPage({ viewport: "phone" }, async page => {
      await page.goto(module.url)
      const energies = await page.eval<number[]>(`(async () => {
        const s = await import(document.scripts[0].src)
        async function render(index, hit, volume = 100, cancel = false) {
          const ctx = new OfflineAudioContext(1, 22050, 22050)
          const cue = s.scheduleImpactCue(s.createChain(ctx, volume), index, hit, .1, "wild")
          if (cancel) cue.stop()
          const samples = (await ctx.startRendering()).getChannelData(0)
          let energy = 0
          for (const [i, value] of samples.entries()) {
            if (!Number.isFinite(value) || Math.abs(value) >= 1) throw Error("Invalid sample")
            if ((i < 2000 || i > 18000) && Math.abs(value) > .00001) throw Error("Outside cue window")
            energy += value * value
          }
          return energy
        }
        return [await render(0,0), await render(6,0), await render(7,2), await render(4,1),
          await render(2,1), await render(2,1,0), await render(2,1,100,true)]
      })()`)
      assert.ok(energies.slice(0, 5).every(e => e > .001))
      assert.ok(energies[1]! < energies[0]!)
      assert.deepEqual(energies.slice(5), [0, 0])
      console.log("Offline swipe, chat, ping, return, landing, zero volume and cancelled energies", energies)
    })
  } finally { module.close() }
} else console.log("Offline waveform render skipped without Chromium.")
