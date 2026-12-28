/** Small tactile answers (sound + phone vibration + a movement, see answer.ts) and moment haptics.
 * All obey prefs().strength (none/calm/strong/wild), prefs().sound, reducedMotion(), and document.hidden.
 * Coalesced per kind so ten simultaneous triggers sound and feel like one.
 */
import { answer, controlOf } from "./answer.ts"
import { onControlMotion } from "./control-motion.ts"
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
type Activation = {
  event: Event
  target: Element | null
  kind?: MoveSound
  visual?: MoveFeel
  handled: boolean
  owned: boolean
  scale: number
  god?: string
}
let activation: Activation | undefined
const selection = '[role=tab],.chg-seg'

function queueCue(event: Event, target: Element | null, kind?: MoveFeel) {
  const action: Activation = {
    event, target, kind, visual: kind, handled: false, owned: false,
    scale: prefs().strength === "calm" ? .38 : .56,
  }
  activation = action
  setTimeout(() => {
    if (activation === action) activation = undefined
    if (!action.handled && action.event.defaultPrevented && action.event.type !== "submit") return
    if (action.kind && soundEligible()) playMoveSound(action.kind, action.scale, action.god)
    if (action.visual && !action.owned && !action.target?.closest(selection)) {
      answer(action.visual, action.target)
    }
  }, 0)
}

onControlMotion(el => {
  const action = activation
  if (action && (action.event.eventPhase || action.target === el || el.contains(action.target) ||
      (el.id && action.target?.getAttribute("aria-controls") === el.id))) {
    action.owned = true
  }
})

if (typeof window !== "undefined") {
  window.addEventListener("click", event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return
    const el = controlOf(event)
    // Only the forwarded click on a labelled input counts. A label can also
    // contain an independent button, which keeps its own activation.
    if (!el) {
      const label = event.target.closest("label")
      if (label?.control && !label.control.matches(":disabled,[aria-disabled=true]") && !label.closest(".fx-lists,.fx-go")) queueCue(event, label.control)
      return
    }
    const previous = activation
    const expanded = el.getAttribute("aria-expanded")
    const kind = expanded !== null ? expanded === "true" ? "close" : "open"
      : el.matches("summary") ? el.parentElement?.hasAttribute("open") ? "close" : "open"
      : el.matches("input[type=submit]") ? "send"
      : el.matches("input,[role=switch],[role=option],[role=checkbox],[role=radio]") ? "tick"
      : el.matches("[role=tab],[aria-pressed]") ? "switch"
      : el.matches("a,select,[role=link],[aria-haspopup]") ? "open" : "press"
    if (previous?.target === el) {
      const source = previous.event.target
      const forwarded = source instanceof Element && source !== el && source.closest("label")?.control === el
      const keyboard = previous.event instanceof KeyboardEvent && event.detail === 0
      if (forwarded || keyboard) {
        previous.event = event
        if (!previous.handled) previous.kind = previous.visual = kind
        return
      }
    }
    queueCue(event, el, kind)
  }, { capture: true, passive: true })
  // Native checkbox input/change and form submission follow the click in the same task.
  for (const type of ["input", "change"]) {
    window.addEventListener(type, event => {
      if (event.isTrusted && activation && activation.target === event.target) activation.event = event
    }, true)
  }
  window.addEventListener("submit", event => {
    if (!event.isTrusted || !event.submitter) return
    if (activation?.target === event.submitter) {
      activation.event = event
      if (!activation.handled) activation.visual = "send"
    } else queueCue(event, event.submitter, "send")
  }, true)
  window.addEventListener("keydown", event => {
    if (event.isTrusted && !event.repeat && (event.altKey || ["Enter", " ", "Escape", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))) {
      queueCue(event, controlOf(event))
    }
  }, true)
}

/** Only a gesture in progress can announce navigation. Redirects and live updates are quiet. */
export function routeSound(from: string, to: string) {
  const action = activation
  if (!action?.event.eventPhase) return
  if (from !== to) action.owned = true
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
  // Record the visual before sound/haptic coalescing. Two quick targets both answer.
  if (click && !opts?.sample) {
    if (!click.handled || kind === "arm" || (kind === "send" && click.visual === "press")) {
      click.visual = kind
      click.target = opts?.el !== undefined ? opts.el : click.target
    }
  } else if (opts?.sample || !opts?.el?.closest(selection)) {
    answer(kind, opts?.el)
  }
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
