/**
 * Reports the first numeric ETA actually shown to the owner.
 * Only formatter-produced promises with a stable quest id are watched, and only while visible.
 */
import { MAX_SENTENCE } from "../status/shared.ts"

export type EtaSeenForm = "full" | "short"
type Seen = { quest: string; form: EtaSeenForm; text: string }

const QUEST = /^[\w.-]{1,120}$/
const AMOUNT = "(?:about|at most) \\d+(?: min| h(?: \\d+)?)"
const SHORT = new RegExp(`^${AMOUNT}$`)
const FULL = new RegExp(`^(?:Live|Done)\\b.*${AMOUNT}\\b`)

const sent = new Set<string>()
const inflight = new Set<string>()
const nothing = () => {}

function validQuest(quest: string | undefined): quest is string {
  return typeof quest === "string" && QUEST.test(quest)
}

function validText(form: EtaSeenForm, text: string | undefined): text is string {
  return typeof text === "string" && text.length > 0 && text.length <= MAX_SENTENCE
    && (form === "short" ? SHORT.test(text) : FULL.test(text))
}

function keyOf(seen: Seen): string {
  return `${seen.quest}\0${seen.form}\0${seen.text}`
}

function visible(node: HTMLElement): boolean {
  if (!node.isConnected) return false
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return false
  if (typeof getComputedStyle === "function") {
    const style = getComputedStyle(node)
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false
  }
  return typeof node.getClientRects === "function" ? node.getClientRects().length > 0 : true
}

function report(seen: Seen) {
  const key = keyOf(seen)
  if (sent.has(key) || inflight.has(key)) return
  if (typeof fetch !== "function") return
  inflight.add(key)
  let pending: Promise<Response> | undefined
  try {
    pending = fetch("/eta/seen", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quest: seen.quest, form: seen.form, text: seen.text }),
      keepalive: true,
    })
  } catch {}
  if (!pending) {
    inflight.delete(key)
    return
  }
  void pending
    .then(response => {
      if (response.ok) sent.add(key)
    })
    .catch(() => {})
    .finally(() => { inflight.delete(key) })
}

function watch(node: HTMLElement, seen: Seen): () => void {
  if (typeof IntersectionObserver === "undefined") return nothing
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.target !== node || !entry.isIntersecting) continue
      if (visible(node)) report(seen)
    }
  }, { threshold: 0 })
  observer.observe(node)
  return () => observer.disconnect()
}

/** Callback ref for the existing numeric ETA element. Invalid or unknown text never reports. */
export function etaSeenRef(
  quest: string | undefined,
  form: EtaSeenForm,
  text: string | undefined,
): (node: HTMLElement | null) => void {
  if (!validQuest(quest) || !validText(form, text)) return nothing
  const seen: Seen = { quest, form, text }
  let current: HTMLElement | null = null
  let stop: (() => void) | undefined
  return node => {
    if (node === current) return
    stop?.()
    stop = undefined
    current = node
    if (node) stop = watch(node, seen)
  }
}
