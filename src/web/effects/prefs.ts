/** Device preferences for effects and sound, persisted under localStorage key "effects". */
import type { Prefs, Strength } from "./types.ts"

import { readEffects as parse, strengths as STRENGTHS } from "../../device-preferences.ts"
import "./page-activity.ts"

const KEY = "effects"
export const POWER: Record<Strength, number> = { none: 0, calm: 0.42, strong: 1, wild: 2.1 }

let chosen: Prefs = (() => {
  try {
    return parse(localStorage.getItem(KEY))
  } catch {
    return parse(null)
  }
})()

const listeners = new Set<() => void>()
export const prefs = (): Prefs => chosen
export const subscribePrefs = (f: () => void) => {
  listeners.add(f)
  return () => {
    listeners.delete(f)
  }
}

/** The style sheets read this: with it their rules for "reduce motion" do not count. */
function markPage() {
  if (typeof document === "undefined") return
  document.documentElement.dataset.effects = chosen.strength
  if (chosen.anyway) document.documentElement.dataset.motion = "anyway"
  else delete document.documentElement.dataset.motion
}
markPage()

function notify() {
  markPage()
  for (const f of listeners) f()
}

export function savePrefs(change: Partial<Prefs>, requireStorage = false) {
  const next: Prefs = {
    strength: change.strength && (STRENGTHS as readonly string[]).includes(change.strength) ? change.strength : chosen.strength,
    sound: typeof change.sound === "boolean" ? change.sound : chosen.sound,
    volume:
      typeof change.volume === "number" && Number.isFinite(change.volume)
        ? Math.min(100, Math.max(0, Math.round(change.volume)))
        : chosen.volume,
    offered: typeof change.offered === "boolean" ? change.offered : chosen.offered,
    anyway: typeof change.anyway === "boolean" ? change.anyway : chosen.anyway,
  }
  if (next.sound && !next.offered) next.offered = true
  const previous = chosen
  chosen = next
  try {
    localStorage.setItem(KEY, JSON.stringify(chosen))
    if (requireStorage && localStorage.getItem(KEY) !== JSON.stringify(chosen)) throw Error()
  } catch {
    if (requireStorage) { chosen = previous; return false }
    // Private mode or full storage: keep working in memory.
  }
  notify()
  return true
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", e => {
    if (e.key !== KEY) return
    chosen = parse(e.newValue)
    notify()
  })
}

const LESS = "(prefers-reduced-motion: reduce)"

/** Whether the phone or computer asks for less motion, whatever was chosen for Ichor. */
export function deviceAsksLess(): boolean {
  try {
    return matchMedia(LESS).matches
  } catch {
    return false
  }
}

/** Whether nothing may move in Ichor: the device asks for it, and nobody said "Show effects anyway". */
export function reducedMotion(): boolean {
  return !chosen.anyway && deviceAsksLess()
}

/** Hears when the setting of the device changes while Ichor is open. */
export function watchDevice(f: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {}
  const m = matchMedia(LESS)
  m.addEventListener("change", f)
  return () => m.removeEventListener("change", f)
}
