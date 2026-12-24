/** The small feast of a delivery: the winged bloom opens, the blades close around it, and a deep tone if the person wants one. */
import { useEffect, useState, useSyncExternalStore } from "react"
import { onDelivered } from "./live.ts"

// --- What this device wants ---

type Prefs = { bloom: boolean; sound: boolean; volume: number }
let chosen: Prefs = { bloom: true, sound: false, volume: 60 }
try { chosen = { ...chosen, ...JSON.parse(localStorage.getItem("effects") ?? "{}") } } catch {}
const listeners = new Set<() => void>()
export const prefs = () => chosen
export const subscribePrefs = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
export function savePrefs(x: Partial<Prefs>) {
  chosen = { ...chosen, ...x }
  localStorage.setItem("effects", JSON.stringify(chosen))
  for (const f of listeners) f()
}

// --- Sound ---

let audio: AudioContext | undefined
// A browser lets a page sound only after a tap or a key, so the first one opens the way.
function unlock() {
  if (!chosen.sound) return
  audio ??= new AudioContext()
  if (audio.state === "suspended") void audio.resume().catch(() => {})
}
for (const name of ["pointerup", "keydown"]) addEventListener(name, unlock, { capture: true, passive: true })

/** A soft deep hit that falls, and a short chord over it. */
export function play() {
  unlock()
  if (!chosen.sound || !audio) return
  const a = audio, at = a.currentTime + 0.02, loud = a.createGain()
  loud.gain.value = (chosen.volume / 100) ** 1.6 * 0.5
  loud.connect(a.destination)
  const tone = (type: OscillatorType, from: number, to: number, start: number, length: number, level: number) => {
    const o = a.createOscillator(), g = a.createGain()
    o.type = type
    o.frequency.setValueAtTime(from, at + start)
    o.frequency.exponentialRampToValueAtTime(to, at + start + length * 0.45)
    g.gain.setValueAtTime(0.0001, at + start)
    g.gain.exponentialRampToValueAtTime(level, at + start + 0.015)
    g.gain.exponentialRampToValueAtTime(0.0001, at + start + length)
    o.connect(g).connect(loud)
    o.start(at + start)
    o.stop(at + start + length + 0.05)
  }
  tone("sine", 130, 41, 0, 1.3, 0.9)
  for (const [i, f] of [220, 329.6, 440, 659.3].entries()) tone("triangle", f, f, 0.12 + i * 0.07, 1.5 - i * 0.15, 0.09)
  setTimeout(() => loud.disconnect(), 2500)
}

// --- The bloom ---

let now: { words: string; n: number; key: number } | undefined, owed: string[] = []
const watchers = new Set<() => void>()
const show = (x: typeof now) => { now = x; for (const f of watchers) f() }
export function bloom(words: string) {
  // Several at once are one feast. A hidden page saves it for when somebody looks.
  if (document.hidden) return void owed.push(words)
  const n = (now?.n ?? 0) + 1
  show({ words: n > 1 ? `${n} quests are delivered` : words, n, key: now?.key ?? Date.now() })
  if (n === 1) play()
}
onDelivered(q => { if (chosen.bloom || chosen.sound) bloom(q.n !== undefined ? `Quest ${q.n} is delivered` : "A quest is delivered") })
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !owed.length) return
  const list = owed
  owed = []
  for (const w of list) bloom(w)
})

export function Feast() {
  const feast = useSyncExternalStore(f => (watchers.add(f), () => void watchers.delete(f)), () => now)
  const [quiet, setQuiet] = useState(false)
  useEffect(() => {
    if (!feast) return
    setQuiet(!chosen.bloom)
    const t = setTimeout(() => show(undefined), 3200)
    return () => clearTimeout(t)
  }, [feast?.key])
  // It takes no clicks and lies above the middle, away from where somebody writes.
  return <div className="feast-place" role="status">
    {feast && <div className="feast" key={feast.key} data-quiet={quiet || undefined}>
      {!quiet && <svg viewBox="40 40 432 432" width="190" height="190" aria-hidden="true">
        <defs><linearGradient id="feast-silver" x1="0" y1="0" x2=".55" y2="1"><stop offset="0" stopColor="#fff" /><stop offset=".32" stopColor="#dde2eb" /><stop offset=".68" stopColor="#9aa3b2" /><stop offset="1" stopColor="#606978" /></linearGradient></defs>
        <circle className="ring" cx="256" cy="260" r="180" />
        <g className="heart">
          <path fill="#a80d20" d="M256 76C284 146 314 194 314 248c0 52-26 90-58 116-32-26-58-64-58-116 0-54 30-102 58-172z" />
          <path fill="#ff2b40" className="petal left" d="M144 150c-6 68 20 138 76 184 14 12 26 22 36 30-12-62-34-124-72-174-15-20-28-32-40-40z" />
          <path fill="#ff2b40" className="petal right" d="M368 150c6 68-20 138-76 184-14 12-26 22-36 30 12-62 34-124 72-174 15-20 28-32 40-40z" />
          <path fill="#ffc2c9" opacity=".45" d="M244 126c-19 42-31 80-29 118 3-24 14-62 31-104z" />
        </g>
        <path className="wing left" d="M164 64C102 108 70 176 70 244c0 62 28 114 78 146 38-14 76 12 101 62v-46c0-18-9-34-25-46-46-32-66-64-48-90-38-38-52-86-44-136 5-30 16-52 32-70z" />
        <path className="wing right" d="M348 64c62 44 94 112 94 180 0 62-28 114-78 146-38-14-76 12-101 62v-46c0-18 9-34 25-46 46-32 66-64 48-90 38-38 52-86 44-136-5-30-16-52-32-70z" />
      </svg>}
      <p>{feast.words}</p>
    </div>}
  </div>
}
