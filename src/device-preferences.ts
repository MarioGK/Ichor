/** Pure decoders. Only the page applies fallback values. Inspection uses the sparse saved fields. */
import type { Prefs, Strength } from "./web/effects/types.ts"

export type Device = { enter: "send" | "line"; read: "usual" | "large" | "largest" }
export const usualDevice: Device = { enter: "send", read: "usual" }
export type PushPrefs = {
  needs: boolean
  live: boolean
  called: boolean
  quiet: boolean
  from: string
  to: string
}

export const defaultPushPrefs = (owner = true): PushPrefs => ({
  needs: true,
  live: !owner,
  called: true,
  quiet: true,
  from: "22:00",
  to: "07:00",
})

export const SPEEDS = [1, 1.5, 2] as const
export type PlaybackSpeed = (typeof SPEEDS)[number]

export const strengths: readonly Strength[] = ["none", "calm", "strong", "wild"]
function record(raw: string | null | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(raw ?? "null")
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch {}
  return {}
}

export function savedDevice(raw?: string | null): Partial<Device> {
  const x = record(raw), result: Partial<Device> = {}
  if (x.enter === "line" || x.enter === "send") result.enter = x.enter
  if (x.read === "large" || x.read === "largest" || x.read === "usual") result.read = x.read
  return result
}
export function readDevice(raw: string | null | undefined): Device {
  return { ...usualDevice, ...savedDevice(raw) }
}

export function savedEffects(raw?: string | null): Partial<Prefs> {
  const x = record(raw), result: Partial<Prefs> = {}
  const strength = strengths.find(s => s === x.strength)
  if (strength) result.strength = strength
  else if (x.bloom === false) result.strength = "none"
  for (const k of ["sound", "offered", "anyway"] as const) if (typeof x[k] === "boolean") result[k] = x[k]
  if (typeof x.volume === "number" && Number.isFinite(x.volume)) result.volume = x.volume
  return result
}
export function readEffects(raw: string | null): Prefs {
  const saved = savedEffects(raw)
  return { strength: "strong", sound: false, offered: false, anyway: false, ...saved,
    volume: Math.min(100, Math.max(0, Math.round(saved.volume ?? 60))) }
}

export function savedPush(x?: Partial<Record<keyof PushPrefs, unknown>>): Partial<PushPrefs> {
  const result: Partial<PushPrefs> = {}
  if (!x || typeof x !== "object") return result
  for (const k of ["needs", "live", "called", "quiet"] as const) if (typeof x[k] === "boolean") result[k] = x[k]
  for (const k of ["from", "to"] as const) if (typeof x[k] === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x[k])) result[k] = x[k]
  return result
}
export function normalizePrefs(raw: Partial<PushPrefs> | undefined, owner: boolean): PushPrefs {
  return { ...defaultPushPrefs(owner), ...savedPush(raw) }
}

export function savedSpeed(raw: unknown) {
  return SPEEDS.find(speed => raw === speed || raw === String(speed))
}
export function parseSpeed(raw: unknown): PlaybackSpeed {
  return savedSpeed(Number(raw)) ?? 1
}
