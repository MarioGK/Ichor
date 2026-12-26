/** What effects say in words: the line for a screen reader, and the one offer of sound. Drawn by <Feast />. */
import { prefs, savePrefs, subscribePrefs } from "./prefs.ts"

let offerVisible = false
let quietStatus: { text: string; key: number } | undefined
let quietTimer: ReturnType<typeof setTimeout> | undefined
const uiListeners = new Set<() => void>()
const notifyUi = () => {
  for (const f of uiListeners) f()
}

export const subscribeFeastUi = (f: () => void) => {
  uiListeners.add(f)
  return () => {
    uiListeners.delete(f)
  }
}

let cachedUi = { offer: false, status: undefined as typeof quietStatus }
export function feastUiSnapshot() {
  if (cachedUi.offer !== offerVisible || cachedUi.status !== quietStatus) {
    cachedUi = { offer: offerVisible, status: quietStatus }
  }
  return cachedUi
}

/** Read out, not shown. */
export function announceQuiet(text: string) {
  if (quietTimer !== undefined) clearTimeout(quietTimer)
  quietStatus = { text, key: Date.now() }
  notifyUi()
  quietTimer = setTimeout(() => {
    quietTimer = undefined
    quietStatus = undefined
    notifyUi()
  }, 3200)
}

/**
 * The one offer of sound: at the first quest that goes live while one looks, or when one comes back to quests that did.
 * It comes once in a lifetime of this device, also when nobody answers it, and never while somebody writes.
 */
export function offerSound() {
  const p = prefs()
  if (p.offered || p.sound || offerVisible) return
  if (document.activeElement?.matches("input:not([type=checkbox], [type=radio], [type=range]), textarea, select, [contenteditable]")) return
  offerVisible = true
  savePrefs({ offered: true })
  notifyUi()
  // It does not stay in the way: it goes with the page it came on, or after a while. The switch stays in the settings.
  const gone = () => { clearTimeout(timer); removeEventListener("hashchange", gone); if (offerVisible) dismissOffer(false) }
  const timer = setTimeout(gone, 15_000)
  addEventListener("hashchange", gone)
}

export function dismissOffer(turnOn: boolean) {
  offerVisible = false
  if (turnOn) savePrefs({ sound: true })
  notifyUi()
}

// Turned on in the settings, or in another window: nothing to offer any more.
subscribePrefs(() => {
  if (offerVisible && prefs().sound) dismissOffer(false)
})
