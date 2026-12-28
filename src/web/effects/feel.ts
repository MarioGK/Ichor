/** Small tactile answers (sound + phone vibration + a movement, see answer.ts) and moment haptics.
 * All obey prefs().strength (none/calm/strong/wild), prefs().sound, reducedMotion(), and document.hidden.
 * Coalesced per kind so ten simultaneous triggers sound and feel like one.
 */
import { answer, tapped } from "./answer.ts"
import { metMove } from "./met.ts"
import { POWER, prefs, reducedMotion } from "./prefs.ts"
import { noteUserGesture, playMoveSound, soundEligible, type MoveSound } from "./sound-lazy.ts"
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

// A control, its action and the router can all handle the same click. Play one
// cue when dispatch finishes, including when a menu stopped propagation.
type Activation = { event: Event; kind?: MoveSound; handled: boolean; scale: number; god?: string }
let activation: Activation | undefined
function queueCue(event: Event, kind?: MoveSound) {
  const action: Activation = { event, kind, handled: false, scale: prefs().strength === "calm" ? .38 : .56 }
  activation = action
  setTimeout(() => {
    if (activation === action) activation = undefined
    if (action.kind && (action.handled || !event.defaultPrevented)) playMoveSound(action.kind, action.scale, action.god)
  }, 0)
}

if (typeof window !== "undefined") {
  window.addEventListener("click", event => {
    if (!event.isTrusted || !soundEligible() || !(event.target instanceof Element)) return
    const el = event.target.closest("button,a[href],summary,select,input:is([type=checkbox],[type=radio],[type=submit],[type=button],[type=file]),[role=button],[role=tab],[role=option],[role=switch],[role=menuitem],[role=link],[role=checkbox],[role=radio],[role=treeitem]")
    if (!el || el.closest(':disabled,[aria-disabled="true"],.fx-lists,.fx-go')) return
    const expanded = el.getAttribute("aria-expanded")
    queueCue(event, expanded !== null ? expanded === "true" ? "close" : "open"
      : el.matches("summary") ? el.parentElement?.hasAttribute("open") ? "close" : "open"
      : el.matches("input[type=submit]") ? "send"
      : el.matches("input,[role=switch],[role=option],[role=checkbox],[role=radio]") ? "tick"
      : el.matches("[role=tab],[aria-pressed]") ? "switch"
      : el.matches("a,select,[role=link],[aria-haspopup]") ? "open" : "press")
  }, { capture: true, passive: true })
  // The browser dispatches submit after the click handler has returned.
  window.addEventListener("submit", event => {
    if (event.isTrusted && activation?.event.target instanceof Node && event.submitter?.contains(activation.event.target)) activation.event = event
  }, true)
  window.addEventListener("keydown", event => {
    if (event.isTrusted && !event.repeat && (event.altKey || event.key === "Enter" || event.key === "Escape") && soundEligible()) queueCue(event)
  }, true)
}

/** Only a gesture in progress can announce navigation. Redirects and live updates are quiet. */
export function routeSound(from: string, to: string) {
  const action = activation
  if (!action?.event.eventPhase) return
  const god = /^w\/([^/?]+)/.exec(to)?.[1]
  if (god && god !== /^w\/([^/?]+)/.exec(from)?.[1]) {
    action.kind = "god"
    action.god = god
  } else if (!action.kind && !action.handled) {
    action.kind = action.event instanceof KeyboardEvent && action.event.key === "Escape" ? "close" : "open"
  }
  action.handled = true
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
  if (click && !alreadyAnswered) {
    click.handled = true
    click.kind = opts?.silent ? undefined : kind
  }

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

  if (click && !alreadyAnswered) click.scale = scale
  if (!click && !opts?.silent && p.sound) {
    playMoveSound(kind, scale)
  }
  if (opts?.vibrate !== false && power > 0) {
    vibrate(MOVE_VIBRATE[kind])
  }

  // To the eye: on what was named, else on what was tapped. Explicit null skips the standalone tap line.
  answer(kind, opts?.el !== undefined ? opts.el : (opts?.gesture === false ? null : tapped()))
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
