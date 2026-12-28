/** Reports the first visible owner estimate once per quest through same-origin POST /eta/seen. */
import { MAX_SENTENCE } from "../status/shared.ts"
import { useLiveStore } from "./live.ts"

type Form = "full" | "short"
export type EtaSeenForm = Form
type Payload = { quest: string; form: Form; text: string }

type Observation = {
  node: HTMLElement
  quest: string
  form: Form
  text: string
  account: string
  intersecting: boolean
  stopped: boolean
  onVisible?: () => void
  io?: IntersectionObserver
}

type Pending = {
  payload: Payload
  account: string
  retries: number
  inFlight: boolean
  timer?: ReturnType<typeof setTimeout>
}

const TRY_USER = "ichor-try"
const QUEST_ID = /^[\w.-]{1,120}$/
const AMOUNT = "(?:about|at most) \\d+(?: min| h(?: \\d+)?)"
const SHORT = new RegExp(`^${AMOUNT}$`)
const FULL = new RegExp(`^(?:Live|Done)\\b.*${AMOUNT}\\b`)
const RETRY_BASE_MS = 300
const RETRY_MAX_MS = 4000
const RETRY_LIMIT = 5
const NOOP = () => {}

const observations = new Set<Observation>()
const pending = new Map<string, Pending>()
const handled = new Set<string>()
let generation = 0
let installed = false
let managerIdentity: string | undefined

function validText(form: Form, text: string | undefined): text is string {
  return typeof text === "string" && text.length > 0 && text.length <= MAX_SENTENCE
    && text.trim() === text
    && (form === "short" ? SHORT.test(text) : FULL.test(text))
}

function currentAccount(): string | undefined {
  const me = useLiveStore.getState().me
  return me ? `${me.role}:${me.id}` : undefined
}

function observedOwner(): string | undefined {
  if (typeof document === "undefined") return
  const state = useLiveStore.getState()
  if (state.state !== "open") return
  const me = state.me
  if (!me || me.role !== "owner" || me.id === TRY_USER) return
  return `${me.role}:${me.id}`
}

function resetFor(next: string | undefined) {
  generation += 1
  for (const entry of pending.values()) {
    if (entry.timer !== undefined) clearTimeout(entry.timer)
  }
  pending.clear()
  handled.clear()
  for (const observation of [...observations]) {
    observation.stopped = true
    observations.delete(observation)
    try { observation.io?.disconnect() } catch {}
  }
  managerIdentity = next
}

function checkIdentity(): string | undefined {
  const next = currentAccount()
  if (next !== managerIdentity) resetFor(next)
  return next
}

function documentVisible(): boolean {
  return typeof document !== "undefined" && !document.hidden && document.visibilityState === "visible"
}

function elementVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false
  if (el.closest('[hidden], [inert], [aria-hidden="true"], [data-hidden="true"]')) return false
  if (typeof el.checkVisibility === "function") {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
  } else {
    const style = getComputedStyle(el)
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false
  }
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function transientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

function retryAfterMs(response: Response | undefined): number {
  const header = response?.headers.get("retry-after")
  if (!header) return 0
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const at = Date.parse(header)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0
}

function retryDelay(retries: number, response: Response | undefined): number {
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** retries)
  return Math.min(RETRY_MAX_MS, Math.max(base, retryAfterMs(response)))
}

async function attempt(entry: Pending): Promise<void> {
  const gen = generation
  const quest = entry.payload.quest
  if (entry.inFlight) return
  entry.inFlight = true
  let response: Response | undefined
  try {
    response = await fetch("/eta/seen", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(entry.payload),
      credentials: "same-origin",
      redirect: "error",
    })
  } catch {
    response = undefined
  }
  if (gen !== generation || pending.get(quest) !== entry) {
    const body = response?.body
    if (body) {
      try { void body.cancel().catch(() => {}) } catch {}
    }
    return
  }
  entry.inFlight = false
  if (response?.ok) {
    pending.delete(quest)
    handled.add(quest)
    return
  }
  if (response?.body) {
    try { void response.body.cancel().catch(() => {}) } catch {}
  }
  if (response && !transientStatus(response.status)) {
    pending.delete(quest)
    handled.add(quest)
    return
  }
  if (entry.retries >= RETRY_LIMIT) {
    pending.delete(quest)
    handled.add(quest)
    return
  }
  const delay = retryDelay(entry.retries, response)
  entry.retries += 1
  entry.timer = setTimeout(() => {
    entry.timer = undefined
    if (gen !== generation || pending.get(quest) !== entry) return
    if (currentAccount() !== entry.account) {
      checkIdentity()
      return
    }
    void attempt(entry).catch(() => {})
  }, delay)
}

function enqueue(account: string, quest: string, form: Form, text: string) {
  if (pending.has(quest) || handled.has(quest)) return
  const owner = observedOwner()
  if (!owner || owner !== account) return
  const entry: Pending = { payload: { quest, form, text }, account, retries: 0, inFlight: false }
  pending.set(quest, entry)
  void attempt(entry).catch(() => {})
}

function nodeShows(node: HTMLElement, form: Form, text: string): boolean {
  const shown = node.textContent?.trim() ?? ""
  return shown === text || (form === "short" && shown === `· ${text}`)
}

function consider(observation: Observation) {
  if (observation.stopped) return
  checkIdentity()
  if (observation.stopped) return
  if (!documentVisible()) return
  if (!observation.intersecting) return
  const owner = observedOwner()
  if (!owner || owner !== observation.account) return
  const node = observation.node
  if (!node.isConnected) return
  if (!nodeShows(node, observation.form, observation.text)) return
  if (!elementVisible(node)) return
  enqueue(observation.account, observation.quest, observation.form, observation.text)
  observation.onVisible?.()
}

function onVisibility() {
  if (!documentVisible()) return
  for (const observation of [...observations]) {
    if (observation.stopped) continue
    if (observation.intersecting) consider(observation)
  }
}

function install() {
  if (installed || typeof window === "undefined" || typeof document === "undefined") return
  installed = true
  useLiveStore.subscribe(() => { checkIdentity() })
  document.addEventListener("visibilitychange", onVisibility)
}

function observe(node: HTMLElement, quest: string, form: Form, text: string, onVisible?: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined" || typeof IntersectionObserver !== "function") return NOOP
  install()
  checkIdentity()
  const owner = observedOwner()
  if (!owner || currentAccount() !== owner) return NOOP
  if (!onVisible && (pending.has(quest) || handled.has(quest))) return NOOP
  const observation: Observation = { node, quest, form, text, onVisible, account: owner, intersecting: false, stopped: false }
  let observer: IntersectionObserver | undefined
  try {
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target !== node) continue
        observation.intersecting = entry.isIntersecting
        if (entry.isIntersecting) consider(observation)
      }
    }, { threshold: 0 })
    observation.io = observer
    observations.add(observation)
    observer.observe(node)
  } catch {
    observation.stopped = true
    observations.delete(observation)
    try { observer?.disconnect() } catch {}
    return NOOP
  }
  return () => {
    if (observation.stopped) return
    observation.stopped = true
    observations.delete(observation)
    try { observer?.disconnect() } catch {}
  }
}

/** Callback ref for an EtaLine's text: reports the first visible, on-screen numeric estimate. */
export function etaSeenRef(
  quest: string | undefined,
  form: Form,
  text: string | undefined,
  onVisible?: () => void,
): (node: HTMLElement | null) => void {
  if (
    typeof quest !== "string" || !QUEST_ID.test(quest)
    || (form !== "full" && form !== "short")
    || !validText(form, text)
  ) return NOOP
  const id = quest
  const kind = form
  const shown = text
  let stop: (() => void) | undefined
  const ref = (node: HTMLElement | null) => {
    if (stop) {
      stop()
      stop = undefined
    }
    if (!node) return
    stop = observe(node, id, kind, shown, onVisible)
    return stop
  }
  return ref
}
