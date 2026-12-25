/** Small tactile answers (sound + phone vibration + micro-impulse) and moment haptics.
 * All obey prefs().strength (none/calm/strong/wild), prefs().sound, reducedMotion(), and document.hidden.
 * Coalesced per kind so ten simultaneous triggers sound and feel like one.
 */
import { metMove } from "./met.ts"
import { POWER, prefs, reducedMotion } from "./prefs.ts"
import { noteUserGesture, playMoveSound } from "./sound.ts"
import type { MomentName, MoveFeel, Strength } from "./types.ts"

const MOVE_VIBRATE: Record<MoveFeel, number | number[]> = {
  press: 8,
  switch: 6,
  open: [8, 18, 12],
  close: 7,
  tick: 10,
  send: [12, 22, 16],
  count: 4,
  arm: [16, 28, 16],
}

const MOMENT_VIBRATE: Record<MomentName, number | number[]> = {
  posted: 8,
  taken: [10, 20, 14],
  task: 10,
  judge: [14, 30, 14],
  back: [20, 30, 28],
  asks: [14, 32, 18, 46, 16],
  passed: [12, 24, 18],
  delivered: [16, 26, 24, 32, 34],
  level: [12, 22, 14, 22, 26],
  stuck: [26, 38, 26],
  wound: [22, 24, 14],
  healed: [10, 24, 18],
  vein: [10, 16, 12],
  live: [14, 24, 20, 26, 30],
  streak: [10, 18, 12, 18, 16, 20, 22],
}

const VIBRATE_SCALE: Record<Strength, number> = {
  none: 0,
  calm: 0.65,
  strong: 1,
  wild: 1.35,
}

const lastFeelAt = new Map<string, number>()
const FEEL_COALESCE_MS = 75
let feelCount = 0
let feelCoalesced = 0
let vibrateCount = 0

function scalePattern(pat: number | number[], strength: Strength): number | number[] | null {
  const k = VIBRATE_SCALE[strength]
  if (k <= 0) return null
  if (typeof pat === "number") return Math.max(4, Math.round(pat * k))
  return pat.map((v, i) => (i % 2 === 0 ? Math.max(4, Math.round(v * k)) : v))
}

/** Triggers phone vibration where supported, respecting strength, reducedMotion, and hidden tab. */
export function vibrate(pattern: number | number[]): boolean {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return false
  if (typeof document !== "undefined" && document.hidden) return false
  if (reducedMotion()) return false
  const p = prefs()
  const scaled = scalePattern(pattern, p.strength)
  if (!scaled) return false
  try {
    vibrateCount++
    return navigator.vibrate(scaled)
  } catch {
    return false
  }
}

export function vibrateMoment(name: MomentName): boolean {
  return vibrate(MOMENT_VIBRATE[name])
}

/** Trigger a small tactile answer for a UI move: coalesced per kind so ten at once feel like one. */
export function feel(
  kind: MoveFeel,
  opts?: { el?: HTMLElement | null; silent?: boolean; vibrate?: boolean; gesture?: boolean; /** Played from the list of effects: not counted as met. */ sample?: boolean },
): boolean {
  if (typeof document !== "undefined" && document.hidden) return false
  if (opts?.gesture !== false) noteUserGesture()

  const now = performance.now()
  const prev = lastFeelAt.get(kind) ?? -1e9
  if (now - prev < FEEL_COALESCE_MS) {
    feelCoalesced++
    return false
  }
  lastFeelAt.set(kind, now)
  feelCount++
  if (!opts?.sample) metMove(kind)

  const p = prefs()
  const power = POWER[p.strength]
  const scale = p.strength === "wild" ? 0.92 : p.strength === "calm" ? 0.48 : 0.72

  if (!opts?.silent && p.sound) {
    playMoveSound(kind, scale)
  }
  if (opts?.vibrate !== false && power > 0) {
    vibrate(MOVE_VIBRATE[kind])
  }

  // Optional subtle transform-only micro-impulse on the touched element (never in reducedMotion or strength=none).
  const el = opts?.el
  if (el && power > 0 && !reducedMotion() && typeof el.animate === "function") {
    const s = p.strength === "wild" ? 0.96 : p.strength === "calm" ? 0.988 : 0.975
    if (kind === "press" || kind === "send" || kind === "tick") {
      el.animate(
        [{ transform: "scale(1)" }, { transform: `scale(${s})` }, { transform: "scale(1)" }],
        { duration: 110, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
      )
    } else if (kind === "arm") {
      const dx = p.strength === "wild" ? 4 : 2.5
      el.animate(
        [
          { transform: "translateX(0)" },
          { transform: `translateX(${-dx}px)` },
          { transform: `translateX(${dx}px)` },
          { transform: "translateX(0)" },
        ],
        { duration: 160, easing: "ease-out" },
      )
    }
  }
  return true
}

export function feelStats() {
  return { fired: feelCount, coalesced: feelCoalesced, vibrated: vibrateCount }
}

export function resetFeelStats() {
  feelCount = 0
  feelCoalesced = 0
  vibrateCount = 0
  lastFeelAt.clear()
}
