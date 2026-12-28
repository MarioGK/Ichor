/** What this device keeps for itself: what Enter does, and how large the words are that one reads. */
import { useSyncExternalStore } from "react"

import { readDevice, type Device } from "../device-preferences.ts"
export { readDevice, usualDevice, type Device } from "../device-preferences.ts"
const KEY = "device", LARGER = { usual: "", large: "1.14", largest: "1.3" } as const

const stored = () => { try { return localStorage.getItem(KEY) } catch { return null } }
let now = readDevice(stored())
const listeners = new Set<() => void>()
function show() {
  if (typeof document !== "undefined") document.documentElement.style.setProperty("--read", LARGER[now.read] || null)
  for (const f of listeners) f()
}
show()
if (typeof window !== "undefined") window.addEventListener("storage", e => { if (e.key === KEY) { now = readDevice(e.newValue); show() } })

export const device = () => now
export const useDevice = () => useSyncExternalStore(f => { listeners.add(f); return () => { listeners.delete(f) } }, device, device)
/** Says whether this device really keeps it. A private window may not. */
export function saveDevice(change: Partial<Device>, requireStorage = false): boolean {
  const previous = now
  now = { ...now, ...change }
  try {
    localStorage.setItem(KEY, JSON.stringify(now))
    if (requireStorage && localStorage.getItem(KEY) !== JSON.stringify(now)) throw Error()
  } catch {
    if (requireStorage) { now = previous; return false }
  }
  show()
  return JSON.stringify(readDevice(stored())) === JSON.stringify(now)
}

type Key = { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; nativeEvent: { isComposing: boolean } }
/** Whether this key sends what one writes. Ctrl or Cmd with Enter always does. */
export const sends = (e: Key) => e.key === "Enter" && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey || (now.enter === "send" && !e.shiftKey))
/** Where a tap on a God leads. */
export const godAt = (id: string) => `w/${encodeURIComponent(id)}/chat`
