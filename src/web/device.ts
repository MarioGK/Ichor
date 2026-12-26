/** What this device keeps for itself: what Enter does, where Ichor opens, and how large the words are that one reads. */
import { useSyncExternalStore } from "react"

export type Device = { enter: "send" | "line"; start: "map" | "chat"; read: "usual" | "large" | "largest" }
export const usualDevice: Device = { enter: "send", start: "map", read: "usual" }
const KEY = "device", LARGER = { usual: "", large: "1.14", largest: "1.3" } as const

export function readDevice(raw: string | null | undefined): Device {
  let x: Partial<Device> = {}
  try { x = JSON.parse(raw ?? "{}") ?? {} } catch {}
  return { enter: x.enter === "line" ? "line" : "send", start: x.start === "chat" ? "chat" : "map", read: x.read === "large" || x.read === "largest" ? x.read : "usual" }
}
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
export function saveDevice(change: Partial<Device>): boolean {
  now = { ...now, ...change }
  try { localStorage.setItem(KEY, JSON.stringify(now)) } catch {}
  show()
  return JSON.stringify(readDevice(stored())) === JSON.stringify(now)
}

type Key = { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; nativeEvent: { isComposing: boolean } }
/** Whether this key sends what one writes. Ctrl or Cmd with Enter always does. */
export const sends = (e: Key) => e.key === "Enter" && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey || (now.enter === "send" && !e.shiftKey))
/** Where a tap on a God leads. */
export const godAt = (id: string) => now.start === "chat" ? `w/${id}/chat` : `w/${id}`
