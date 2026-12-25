/** Device preferences for effects and sound, persisted under localStorage key "effects". */
import type { Prefs, Strength } from "./types.ts"

const KEY = "effects"
const STRENGTHS: readonly Strength[] = ["none", "calm", "strong", "wild"]
export const POWER: Record<Strength, number> = { none: 0, calm: 0.42, strong: 1, wild: 2.1 }

const DEFAULTS: Prefs = { strength: "strong", sound: false, volume: 60, offered: false }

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
    return { strength, sound, volume, offered }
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

function notify() {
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

export function reducedMotion(): boolean {
  try {
    return matchMedia("(prefers-reduced-motion: reduce)").matches
  } catch {
    return false
  }
}

export function isLightTheme(): boolean {
  try {
    return matchMedia("(prefers-color-scheme: light)").matches
  } catch {
    return false
  }
}
