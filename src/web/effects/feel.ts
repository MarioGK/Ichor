/** Small tactile answers (sound + phone vibration + a movement, see answer.ts) and moment haptics.
 * All obey prefs().strength (none/calm/strong/wild), prefs().sound, reducedMotion(), and document.hidden.
 * Coalesced per kind so ten simultaneous triggers sound and feel like one.
 */
import { answer, tapped } from "./answer.ts"
import { metMove } from "./met.ts"
import { POWER, prefs, reducedMotion } from "./prefs.ts"
import { noteUserGesture, playMoveSound, soundEligible } from "./sound.ts"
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

// Allow the control's own handler (including an explicitly silent one) first choice.
// Wait until after dispatch, even when a menu stops propagation or disappears.
let activation: { event: MouseEvent; handled: boolean } | undefined
if (typeof window !== "undefined") {
  window.addEventListener("click", event => {
    if (!event.isTrusted || !soundEligible() || !(event.target instanceof Element)) return
    const el = event.target.closest("button,a[href],summary,input[type=checkbox],input[type=radio],[role=button],[role=tab],[role=option],[role=switch]")
    if (!el || el.closest(':disabled,[aria-disabled="true"],.fx-lists')) return
    const click = activation = { event, handled: false }
    const expanded = el.getAttribute("aria-expanded")
    const kind = el.matches("button.gk-btn") ? null // Shared buttons own their sound, including feelKind=false.
      : expanded !== null ? expanded === "true" ? "close" : "open"
      : el.matches("summary") ? el.parentElement?.hasAttribute("open") ? "close" : "open"
      : el.matches("input,[role=switch],[role=option]") ? "tick"
      : el.matches("[role=tab],[aria-pressed]") ? "switch"
      : el.matches("a,[aria-haspopup]") ? "open" : "press"
    setTimeout(() => {
      if (activation === click) activation = undefined
      if (kind && !click.handled && !event.defaultPrevented) playMoveSound(kind, prefs().strength === "calm" ? .38 : .56)
    }, 0)
  }, { capture: true, passive: true })
}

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
  const click = opts?.gesture !== false && activation?.event.eventPhase ? activation : undefined
  const alreadyAnswered = click?.handled
  if (click) click.handled = true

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

  if (!alreadyAnswered && !opts?.silent && p.sound) {
    playMoveSound(kind, scale)
  }
  if (opts?.vibrate !== false && power > 0) {
    vibrate(MOVE_VIBRATE[kind])
  }

  // To the eye: on what was named, else on what was tapped. What Ichor does by itself has no finger to answer.
  answer(kind, opts?.el ?? (opts?.gesture === false ? null : tapped()))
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
