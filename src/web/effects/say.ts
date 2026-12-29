/** What effects say in words: the line for a screen reader, and the one offer of sound. Drawn by <Feast />. */
import { guardOffer } from "./offer-gesture.ts"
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

let pending = false
let expiry: ReturnType<typeof setTimeout> | undefined
const busy = typeof window === "undefined" ? () => false : guardOffer(present, () => dismissOffer(false))

function eligible() {
  const p = prefs()
  return !p.offered && !p.sound && !document.hidden &&
    !document.activeElement?.matches("input:not([type=checkbox], [type=radio], [type=range]), textarea, select, [contenteditable]")
}

/** Coalesce delivery and replay until the current interaction finishes. */
export function offerSound() {
  if (pending || offerVisible || !eligible()) return
  pending = true
  present()
}

function present() {
  if (!pending || busy()) return
  pending = false
  if (!eligible()) return
  offerVisible = true
  expiry = setTimeout(() => dismissOffer(false), 15_000)
  savePrefs({ offered: true })
  notifyUi()
}

export function dismissOffer(turnOn: boolean) {
  pending = false
  if (!offerVisible) return
  offerVisible = false
  clearTimeout(expiry)
  expiry = undefined
  if (turnOn) savePrefs({ sound: true })
  notifyUi()
}

// A choice in Settings or another tab supersedes a queued invitation.
subscribePrefs(() => {
  if (prefs().sound || (pending && prefs().offered)) dismissOffer(false)
})
