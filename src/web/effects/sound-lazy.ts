/**
 * Lazy loader and thin wrappers around `./sound.ts` (930 L Web Audio synth) so the synth
 * stays out of the first-load entry chunk when sound is turned off.
 */
import { prefs } from "./prefs.ts"
import type { MomentName, MoveFeel } from "./types.ts"

export type SoundModule = typeof import("./sound.ts")
export type MoveSound = import("./sound.ts").MoveSound
export type ActiveSound = import("./sound.ts").ActiveSound

let loaded: SoundModule | undefined
let pending: Promise<SoundModule> | undefined
let gestureSeen = false

function attachGestureListener() {
  if (typeof window === "undefined" || gestureSeen) return
  const onGesture = () => {
    gestureSeen = true
    window.removeEventListener("pointerdown", onGesture, true)
    window.removeEventListener("keydown", onGesture, true)
    if (prefs().sound) void loadSound().then(m => m.noteUserGesture(), () => {})
  }
  window.addEventListener("pointerdown", onGesture, { capture: true, passive: true })
  window.addEventListener("keydown", onGesture, { capture: true, passive: true })
}
attachGestureListener()

export function loadSound(): Promise<SoundModule> {
  if (loaded) return Promise.resolve(loaded)
  return pending ??= import("./sound.ts").then(
    m => {
      loaded = m
      if (gestureSeen) m.noteUserGesture()
      return m
    },
    err => {
      pending = undefined
      throw err
    },
  )
}

export const soundEligible = (): boolean => {
  if (loaded) return loaded.soundEligible()
  return gestureSeen && prefs().sound && prefs().volume > 0 && (typeof document === "undefined" || !document.hidden)
}

export function noteUserGesture(): void {
  gestureSeen = true
  if (loaded) {
    loaded.noteUserGesture()
    return
  }
  if (prefs().sound) void loadSound().catch(() => {})
}

export function playMoveSound(kind: MoveSound, scale = 0.72, god = ""): ActiveSound | undefined {
  if (!soundEligible()) return undefined
  if (loaded) return loaded.playMoveSound(kind, scale, god)
  let stopped = false
  let handle: ActiveSound | undefined
  void loadSound().then(m => {
    if (stopped) return
    handle = m.playMoveSound(kind, scale, god)
  }, () => {})
  return {
    endAt: 0,
    stop(fade?: boolean) {
      stopped = true
      handle?.stop(fade)
    },
  }
}

export function playMomentSound(name: MomentName, scale = 1): ActiveSound | undefined {
  if (!soundEligible()) return undefined
  if (loaded) return loaded.playMomentSound(name, scale)
  let stopped = false
  let handle: ActiveSound | undefined
  void loadSound().then(m => {
    if (stopped) return
    handle = m.playMomentSound(name, scale)
  }, () => {})
  return {
    endAt: 0,
    stop(fade?: boolean) {
      stopped = true
      handle?.stop(fade)
    },
  }
}

export function playPreviewSound(name: MomentName = "taken"): void {
  noteUserGesture()
  if (!prefs().sound) return
  if (loaded) {
    loaded.playPreviewSound(name)
    return
  }
  void loadSound().then(m => m.playPreviewSound(name), () => {})
}

export function audioState() {
  return loaded?.audioState() ?? {
    created: false,
    state: "none" as const,
    active: 0,
    played: 0,
    coalesced: 0,
  }
}

export function resetAudioCounters(): void {
  loaded?.resetAudioCounters()
}

export async function renderOfflineSound(name: MomentName, volume = 100, sampleRate = 44100): Promise<Float32Array> {
  const m = await loadSound()
  return m.renderOfflineSound(name, volume, sampleRate)
}

export async function renderOfflineMoveSound(kind: MoveFeel, volume = 100, sampleRate = 44100): Promise<Float32Array> {
  const m = await loadSound()
  return m.renderOfflineMoveSound(kind, volume, sampleRate)
}

// If the owner already enabled sound in localStorage, warm up the synth right away.
if (typeof window !== "undefined" && prefs().sound) {
  void loadSound().catch(() => {})
}
