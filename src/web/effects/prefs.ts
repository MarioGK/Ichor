/** Device preferences for effects and sound, persisted under localStorage key "effects". */
import type { Prefs, Strength } from "./types.ts"

const KEY = "effects"
const STRENGTHS: readonly Strength[] = ["none", "calm", "strong", "wild"]
export const POWER: Record<Strength, number> = { none: 0, calm: 0.42, strong: 1, wild: 2.1 }

const DEFAULTS: Prefs = { strength: "strong", sound: false, volume: 60, offered: false, anyway: false }

function parse(raw: string | null): Prefs {
  if (!raw) return { ...DEFAULTS }
  try {
    const o = JSON.parse(raw) as Record<string, unknown>
    if (!o || typeof o !== "object") return { ...DEFAULTS }
    let strength: Strength = DEFAULTS.strength
    if (typeof o.strength === "string" && (STRENGTHS as readonly string[]).includes(o.strength)) {
      strength = o.strength as Strength
    } else if (o.bloom === false) {
      // Migrate old `{ bloom: false }` preference cleanly.
      strength = "none"
    }
    const sound = typeof o.sound === "boolean" ? o.sound : DEFAULTS.sound
    const volume =
      typeof o.volume === "number" && Number.isFinite(o.volume)
        ? Math.min(100, Math.max(0, Math.round(o.volume)))
        : DEFAULTS.volume
    const offered = typeof o.offered === "boolean" ? o.offered : DEFAULTS.offered
    return { strength, sound, volume, offered, anyway: o.anyway === true }
  } catch {
    return { ...DEFAULTS }
  }
}

let chosen: Prefs = (() => {
  try {
    return parse(localStorage.getItem(KEY))
  } catch {
    return { ...DEFAULTS }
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
  if (chosen.anyway) document.documentElement.dataset.motion = "anyway"
  else delete document.documentElement.dataset.motion
}
markPage()

function notify() {
  markPage()
  for (const f of listeners) f()
}

export function savePrefs(change: Partial<Prefs>) {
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
  chosen = next
  try {
    localStorage.setItem(KEY, JSON.stringify(chosen))
  } catch {
    // Private mode or full storage: keep working in memory.
  }
  notify()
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
