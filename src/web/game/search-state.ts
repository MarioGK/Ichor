/**
 * Lightweight shared open/close state and jump signal for the command & search palette,
 * allowing callers (Menu, App, worker, pages) to avoid pulling search.tsx into first load.
 */
import { useSyncExternalStore } from "react"
import { feel } from "../effects/feel.ts"

let isOpen = false
let restoreEl: HTMLElement | null = null
const openListeners = new Set<() => void>()
const subscribeOpen = (f: () => void) => (openListeners.add(f), () => void openListeners.delete(f))
const tellOpen = () => { for (const f of openListeners) f() }

let jumpSeq = 0
const jumpListeners = new Set<() => void>()
const subscribeJump = (f: () => void) => (jumpListeners.add(f), () => void jumpListeners.delete(f))

export const useSearchOpen = () => useSyncExternalStore(subscribeOpen, () => isOpen, () => false)
export const subscribeSearchOpen = subscribeOpen
export const getSearchOpen = () => isOpen

export const useJumpSeq = () => useSyncExternalStore(subscribeJump, () => jumpSeq, () => jumpSeq)

export function emitJump() {
  jumpSeq++
  for (const f of jumpListeners) f()
}

export function openSearch() {
  if (!isOpen) {
    restoreEl = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    isOpen = true
    feel("open")
    tellOpen()
  }
}

export function closeSearch(restoreFocus = true) {
  if (!isOpen) return
  const target = restoreEl
  restoreEl = null
  isOpen = false
  feel("close")
  tellOpen()
  if (restoreFocus && target && target.isConnected) {
    requestAnimationFrame(() => { if (target.isConnected) target.focus() })
  }
}
