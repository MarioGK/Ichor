/**
 * Shared committed-state feedback for disclosures, toggles, and truthful local action outcomes.
 * Installed once from game/kit.tsx. Uses only scoped per-control observation (no broad DOM scans),
 * verifies committed state changes before animating, captures collapsing disclosures synchronously
 * before removal, and never infers success from clicks, busy endings, timeouts, or absent values.
 */
import type { Tone } from "../game/types.ts"
import type { Now } from "../settings/save.ts"
import { cancelControlMotion, controlMotion } from "./control-motion.ts"

export type KeeperState = Now<unknown>["state"]
export type ResultPhase = "pending" | "success" | "failure" | "neutral"
export type ResultKind = "pending" | "saved" | "device" | "waiting" | "lost" | "rejected" | "retry" | "neutral"

export type ResultMapping = {
  phase: ResultPhase
  kind: ResultKind
}

const SAMPLE_SKIP = ".fx-lists, .fx-go, .fx-preview, .fx-row, [data-fx-sample], [data-sample]"
const MENU_SKIP = '[role="menu"], [role="menuitem"], [role="menubar"], [role="menuitemcheckbox"], [role="menuitemradio"], .context-menu, [aria-haspopup="menu"], [aria-haspopup="dialog"], [aria-haspopup="listbox"]'
const ROUTE_SKIP = 'a[href], [role="link"], [role="tab"], [aria-current], [data-nav], [data-god], .gb-state-tabs, .chg-seg'
const CONTROL_MATCH = 'summary, [aria-expanded], input[type="checkbox"], input[type="radio"], [role="switch"], [role="checkbox"], [role="radio"], [aria-pressed]'
const DISCLOSURE_ATTRS = ["aria-expanded", "open"]
const TOGGLE_ATTRS = ["aria-checked", "aria-pressed", "checked"]
const COMMIT_WAIT_MS = 180
const GESTURE_TTL_MS = 450
const COALESCE_MS = 40

type ControlKind = "disclosure" | "toggle"

type PendingCommit = {
  el: Element
  kind: ControlKind
  before: boolean
  capturedContent: Element | null
  observer: MutationObserver | null
  timer: ReturnType<typeof setTimeout> | undefined
  raf: number | undefined
  invocation: symbol
  at: number
}

const installs = new Set<symbol>()
let sharedAbort: AbortController | undefined
const pendingByControl = new WeakMap<Element, PendingCommit>()
const activePendings = new Set<PendingCommit>()
const lastCommit = new WeakMap<Element, { phase: string; at: number }>()
const detailsGestureAt = new WeakMap<Element, number>()
const seenToasts = new Set<string>()
const SEEN_TOAST_LIMIT = 200

function isExcluded(el: Element): boolean {
  if (el.closest(':disabled, [aria-disabled="true"]')) return true
  if (el.closest(SAMPLE_SKIP)) return true
  if (el.closest(MENU_SKIP)) return true
  if (el.matches(ROUTE_SKIP) || (el.closest(ROUTE_SKIP) && el.tagName !== "SUMMARY")) return true
  return false
}

function classifyControl(el: Element): ControlKind | null {
  if (el.tagName === "SUMMARY") return "disclosure"
  if (el.matches('input[type="checkbox"], input[type="radio"], [role="switch"], [role="checkbox"], [role="radio"]')) return "toggle"
  if (el.hasAttribute("aria-expanded")) return "disclosure"
  if (el.hasAttribute("aria-pressed")) return "toggle"
  return null
}

function readControlState(el: Element, kind: ControlKind): boolean {
  if (kind === "disclosure") {
    if (el.tagName === "SUMMARY") {
      return Boolean(el.closest("details")?.hasAttribute("open"))
    }
    if (el.tagName === "DETAILS") {
      return el.hasAttribute("open")
    }
    return el.getAttribute("aria-expanded") === "true"
  }
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    return el.checked
  }
  if (el.hasAttribute("aria-checked")) return el.getAttribute("aria-checked") === "true"
  return el.getAttribute("aria-pressed") === "true"
}

function findDisclosureContent(trigger: Element): Element | null {
  if (trigger.tagName === "SUMMARY") {
    const details = trigger.closest("details")
    if (!details) return null
    for (const child of details.children) {
      if (child !== trigger) return child
    }
    return details
  }
  const controls = trigger.getAttribute("aria-controls")
  if (controls) {
    for (const id of controls.trim().split(/\s+/)) {
      if (!id) continue
      const target = document.getElementById(id)
      if (target) return target
    }
  }
  const next = trigger.nextElementSibling
  if (next && !next.matches("button, a, input, summary")) return next
  const parentNext = trigger.parentElement?.nextElementSibling
  if (parentNext && !parentNext.matches("button, a, input, summary")) return parentNext
  return null
}

function resolveControl(rawTarget: EventTarget | null): Element | null {
  if (!(rawTarget instanceof Element)) return null
  // Deduplicate label clicks: let the associated checkbox/radio handle its own click/change event.
  const label = rawTarget.closest("label")
  if (label && label.control instanceof HTMLInputElement && (label.control.type === "checkbox" || label.control.type === "radio")) {
    return null
  }
  const el = rawTarget.closest(CONTROL_MATCH)
  if (!el || isExcluded(el)) return null
  return el
}

function clearPending(entry: PendingCommit) {
  entry.observer?.disconnect()
  entry.observer = null
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  if (entry.raf !== undefined) {
    cancelAnimationFrame(entry.raf)
    entry.raf = undefined
  }
  if (pendingByControl.get(entry.el) === entry) {
    pendingByControl.delete(entry.el)
  }
  activePendings.delete(entry)
}

function fireMotion(target: Element, phase: "expand" | "collapse" | "on" | "off", shape: "disclosure" | "toggle", fallback?: Element) {
  const actual = target instanceof HTMLElement && target.isConnected ? target : fallback
  if (!(actual instanceof HTMLElement) || !actual.isConnected || document.hidden) return
  const now = performance.now()
  const prev = lastCommit.get(actual)
  if (prev && prev.phase === phase && now - prev.at < COALESCE_MS) return
  lastCommit.set(actual, { phase, at: now })
  cancelControlMotion(actual)
  if (fallback instanceof HTMLElement && fallback !== actual && fallback.isConnected) {
    cancelControlMotion(fallback)
  }
  controlMotion(actual, phase, shape)
}

function settlePending(entry: PendingCommit, force = false) {
  if (!entry.el.isConnected) {
    if (entry.kind === "disclosure" && entry.before && entry.capturedContent?.isConnected) {
      fireMotion(entry.capturedContent, "collapse", "disclosure")
    }
    clearPending(entry)
    return
  }
  const after = readControlState(entry.el, entry.kind)
  if (after === entry.before) {
    if (force) clearPending(entry)
    return
  }
  clearPending(entry)
  if (entry.kind === "disclosure") {
    const phase = after ? "expand" : "collapse"
    const content = after
      ? (findDisclosureContent(entry.el) ?? entry.capturedContent)
      : entry.capturedContent
    const target = content && content.isConnected ? content : entry.el
    fireMotion(target, phase, "disclosure", entry.el)
  } else {
    const phase = after ? "on" : "off"
    fireMotion(entry.el, phase, "toggle")
  }
}

function watchCommit(el: Element, kind: ControlKind, invocation: symbol) {
  if (document.hidden) return
  const existing = pendingByControl.get(el)
  if (existing) clearPending(existing)

  const before = readControlState(el, kind)
  const capturedContent = kind === "disclosure" ? findDisclosureContent(el) : null
  const observed = el.tagName === "SUMMARY" ? el.closest("details") ?? el : el

  if (el.tagName === "SUMMARY" && observed.tagName === "DETAILS") {
    detailsGestureAt.set(observed, performance.now())
  }

  const entry: PendingCommit = {
    el,
    kind,
    before,
    capturedContent,
    observer: null,
    timer: undefined,
    raf: undefined,
    invocation,
    at: performance.now(),
  }

  pendingByControl.set(el, entry)
  activePendings.add(entry)

  if (typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(() => {
      if (pendingByControl.get(el) !== entry) {
        observer.disconnect()
        return
      }
      settlePending(entry, false)
    })
    observer.observe(observed, {
      attributes: true,
      attributeFilter: kind === "disclosure" ? DISCLOSURE_ATTRS : TOGGLE_ATTRS,
    })
    entry.observer = observer
  }

  entry.raf = requestAnimationFrame(() => {
    entry.raf = undefined
    if (pendingByControl.get(el) === entry) settlePending(entry, false)
  })
  entry.timer = setTimeout(() => {
    entry.timer = undefined
    if (pendingByControl.get(el) === entry) settlePending(entry, true)
  }, COMMIT_WAIT_MS)
}

function currentInvocation(): symbol | undefined {
  let latest: symbol | undefined
  for (const token of installs) latest = token
  return latest
}

function onClick(e: MouseEvent) {
  if (!e.isTrusted && !(e.target instanceof Element && e.target.closest(CONTROL_MATCH))) return
  const el = resolveControl(e.target)
  if (!el) return
  const kind = classifyControl(el)
  const token = currentInvocation()
  if (!kind || !token) return
  watchCommit(el, kind, token)
}

function onKeyDown(e: KeyboardEvent) {
  if (e.repeat || (e.key !== "Enter" && e.key !== " ")) return
  const el = resolveControl(e.target)
  if (!el) return
  const kind = classifyControl(el)
  const token = currentInvocation()
  if (!kind || !token) return
  watchCommit(el, kind, token)
}

function onChange(e: Event) {
  const target = e.target
  if (!(target instanceof HTMLInputElement)) return
  if (target.type !== "checkbox" && target.type !== "radio") return
  if (isExcluded(target)) return
  const existing = pendingByControl.get(target)
  if (existing) {
    settlePending(existing, true)
    return
  }
  if (document.hidden) return
  const phase = target.checked ? "on" : "off"
  fireMotion(target, phase, "toggle")
}

function onDetailsToggle(e: Event) {
  const target = e.target
  if (!(target instanceof HTMLDetailsElement)) return
  if (isExcluded(target)) return
  const gestureAt = detailsGestureAt.get(target)
  if (gestureAt === undefined || performance.now() - gestureAt > GESTURE_TTL_MS) {
    // Ignore initial-render toggles and unrelated live updates without a user gesture.
    return
  }
  detailsGestureAt.delete(target)
  const summary = target.querySelector("summary")
  if (summary) {
    const existing = pendingByControl.get(summary)
    if (existing) {
      settlePending(existing, true)
      return
    }
  }
  if (document.hidden) return
  const content = summary ? findDisclosureContent(summary) : target
  fireMotion(content ?? target, target.open ? "expand" : "collapse", "disclosure", target)
}

function attachSharedListeners() {
  if (sharedAbort) return
  sharedAbort = new AbortController()
  const { signal } = sharedAbort
  document.addEventListener("click", onClick, { capture: true, signal })
  document.addEventListener("keydown", onKeyDown, { capture: true, signal })
  document.addEventListener("change", onChange, { capture: true, signal })
  document.addEventListener("toggle", onDetailsToggle, { capture: true, signal })
}

function detachSharedListeners() {
  sharedAbort?.abort()
  sharedAbort = undefined
  for (const entry of [...activePendings]) clearPending(entry)
}

/**
 * Installs shared committed-state listeners for disclosures and toggles.
 * Multiple calls share a single set of DOM listeners. Returned cleanup is invocation-scoped
 * and idempotent: tearing down an older handle never removes a newer active installation.
 */
export function installControlState(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {}
  const token = Symbol("control-state")
  if (installs.size === 0) attachSharedListeners()
  installs.add(token)

  return () => {
    if (!installs.delete(token)) return
    for (const entry of [...activePendings]) {
      if (entry.invocation === token) clearPending(entry)
    }
    if (installs.size === 0) detachSharedListeners()
  }
}

/** Maps a settings Keeper state to its truthful control-motion result phase and kind. */
export function mapKeeperResult(state: KeeperState | undefined, prevState?: KeeperState): ResultMapping | null {
  switch (state) {
    case "saving":
      return {
        phase: "pending",
        kind: prevState === "wrong" || prevState === "waiting" ? "retry" : "pending",
      }
    case "saved":
      return { phase: "success", kind: "saved" }
    case "here":
      return { phase: "neutral", kind: "device" }
    case "waiting":
      return { phase: "pending", kind: "waiting" }
    case "lost":
      return { phase: "failure", kind: "lost" }
    case "wrong":
      return { phase: "failure", kind: "rejected" }
    case "others":
      return { phase: "neutral", kind: "neutral" }
    case "still":
    case "typing":
    case undefined:
    default:
      // Never infer success from idle, typing, busy ending, timeout, or absent value.
      return null
  }
}

/** Plays truthful local result feedback for a committed Keeper state transition. */
export function reportKeeperResult(
  el: HTMLElement | null | undefined,
  state: KeeperState | undefined,
  prevState: KeeperState | undefined,
): ResultMapping | null {
  if (!el?.isConnected || state === prevState) return null
  if (state === undefined || state === "still" || state === "typing") {
    if (prevState === "saving") cancelControlMotion(el)
    return null
  }
  const mapped = mapKeeperResult(state, prevState)
  if (!mapped || document.hidden) return null
  cancelControlMotion(el)
  controlMotion(el, mapped.phase, "result")
  return mapped
}

/** Maps a kit Toast tone to its truthful control-motion result phase and kind. */
export function mapToastResult(tone: Tone | undefined): ResultMapping {
  switch (tone) {
    case "done":
      return { phase: "success", kind: "saved" }
    case "bad":
      return { phase: "failure", kind: "rejected" }
    case "run":
    case "wait":
      return { phase: "pending", kind: "pending" }
    case "you":
    case "calm":
    case undefined:
    default:
      return { phase: "neutral", kind: "neutral" }
  }
}

/** Plays truthful local result feedback once per Toast identity using its supplied tone. */
export function reportToastResult(
  el: HTMLElement | null | undefined,
  id: string,
  tone: Tone | undefined,
): ResultMapping | null {
  if (!el?.isConnected || !id || seenToasts.has(id)) return null
  if (seenToasts.size >= SEEN_TOAST_LIMIT) {
    const first = seenToasts.values().next().value
    if (first !== undefined) seenToasts.delete(first)
  }
  seenToasts.add(id)
  if (document.hidden) return null
  const mapped = mapToastResult(tone)
  cancelControlMotion(el)
  controlMotion(el, mapped.phase, "result")
  return mapped
}

/** Clears a Toast identity and cancels any active result motion on dismissal or unmount. */
export function clearToastResult(id: string, el?: HTMLElement | null) {
  seenToasts.delete(id)
  if (el) cancelControlMotion(el)
}
