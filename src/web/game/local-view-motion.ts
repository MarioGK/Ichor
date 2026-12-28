/**
 * Shared local selection motion for tabs, route-backed sections, filters, and segmented controls.
 * Coordinates panel and selected-indicator motion through moveView while avoiding double playback
 * with feel("switch")'s standalone sliding tap line.
 */
import { useLayoutEffect, useRef } from "react"
import { feel } from "../effects/feel.ts"
import { moveView } from "../effects/view-motion.ts"
import { parseRoute } from "../routes.ts"
import { tabForTarget } from "./quest/helpers.ts"

const BOARD_SECTION_ROUTES = new Set([
  "workspace-board",
  "workspace-todo",
  "workspace-leaders",
  "workspace-trophies",
])

const PANEL_SELECTOR = [
  "[role=\"tabpanel\"]",
  "[data-tab-panel]",
  ".gb-panel",
  ".gb-deck",
  ".gk-empty",
  ".ib-list",
  ".ib-empty",
  ".chg-body",
  ".sk-reader-files",
  ".folder-then-card",
  ".vf-table-wrap",
  ".vf-state",
  ".mission-scroll",
  ".sv-main",
  ".sv-orders",
  ".pol-list",
  ".pol-editor",
  ".pol-history",
  ".si-sections",
  ".sk-empty",
  ".gl-pair-btn",
  ".gl-pair-stage",
  ".gh-picker-group",
].join(", ")

const NON_PANEL_TAGS = new Set(["STYLE", "SCRIPT", "TEMPLATE", "SELECT", "SPAN", "LABEL", "INPUT"])
const STOP_BOUNDARY_SELECTOR = "main, body, html, .app, .gk-shell"

function stripQuery(target?: string): string | undefined {
  if (!target) return undefined
  const idx = target.indexOf("?")
  return idx >= 0 ? target.slice(0, idx) : target
}

/**
 * Recognizes route transitions that stay inside the same local view group:
 * - same-workspace board sections (board / todo / leaders / trophies)
 * - same-quest top-level tabs (quest / agents / changes / proof)
 */
export function isLocalViewChange(from: string, to: string): boolean {
  const a = parseRoute(from)
  const b = parseRoute(to)
  if (!a.matched || !b.matched) return false

  if (BOARD_SECTION_ROUTES.has(a.name) && BOARD_SECTION_ROUTES.has(b.name)) {
    return a.id !== "" && a.id === b.id && a.name !== b.name
  }

  if (a.name === "workspace-quest" && b.name === "workspace-quest") {
    if (!a.id || a.id !== b.id || !a.quest || a.quest !== b.quest) return false
    const fromTab = tabForTarget(stripQuery(a.target))
    const toTab = tabForTarget(stripQuery(b.target))
    return fromTab !== toTab
  }

  return false
}

/** Computes directional travel (-1 backward, 1 forward) from item order. */
export function viewDirection(order: readonly string[], fromKey: string, toKey: string): -1 | 1 {
  const fromIdx = order.indexOf(fromKey)
  const toIdx = order.indexOf(toKey)
  if (fromIdx >= 0 && toIdx >= 0 && toIdx < fromIdx) return -1
  return 1
}

/** Returns true when an element is connected and visibly rendered. */
export function isVisiblePanel(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false
  if (typeof getComputedStyle === "function") {
    const cs = getComputedStyle(el)
    if (cs.display === "none" || cs.visibility === "hidden") return false
  }
  return true
}

function isCandidatePanel(el: Element, tablist: HTMLElement): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false
  if (el === tablist || el.contains(tablist) || tablist.contains(el)) return false
  if (NON_PANEL_TAGS.has(el.tagName)) return false
  if (el.tagName === "BUTTON" && !el.matches(PANEL_SELECTOR)) return false
  return isVisiblePanel(el)
}

/**
 * Resolves the visible content panel associated with a tablist or segmented control:
 * 1. Explicit panel ref/element
 * 2. Selected tab's aria-controls target
 * 3. Tightly scoped sibling relationship within the owning container
 */
export function resolveTabPanel(
  tablist: HTMLElement | null | undefined,
  selected?: HTMLElement | null,
  explicitPanel?: HTMLElement | null,
): HTMLElement | null {
  if (isVisiblePanel(explicitPanel)) return explicitPanel

  const doc = selected?.ownerDocument ?? tablist?.ownerDocument
  const controls = selected?.getAttribute("aria-controls")
  if (controls && doc) {
    const controlled = doc.getElementById(controls)
    if (isVisiblePanel(controlled)) return controlled
  }

  if (!tablist) return null

  let cur: HTMLElement | null = tablist
  for (let depth = 0; depth < 3 && cur; depth++) {
    let fallback: HTMLElement | null = null
    for (let sib = cur.nextElementSibling; sib; sib = sib.nextElementSibling) {
      if (!(sib instanceof HTMLElement)) continue
      if (sib.matches("[role=\"tabpanel\"], [data-tab-panel]") && isCandidatePanel(sib, tablist)) {
        return sib
      }
      if (sib.matches(PANEL_SELECTOR) && isCandidatePanel(sib, tablist)) {
        return sib
      }
      if (!fallback && isCandidatePanel(sib, tablist) && !sib.matches(".chg-notice, .sched-offline")) {
        fallback = sib
      }
    }
    if (fallback) return fallback
    const parent: HTMLElement | null = cur.parentElement
    if (!parent || parent.matches(STOP_BOUNDARY_SELECTOR)) break
    cur = parent
  }

  return null
}

/**
 * Plays switch sound/haptics/gesture tracking without spawning feel.ts's duplicate
 * sliding tap-line overlay, because moveView animates the selected indicator and panel together.
 */
export function switchFeedback(opts?: { silent?: boolean; vibrate?: boolean }): boolean {
  return feel("switch", { el: null, silent: opts?.silent, vibrate: opts?.vibrate })
}

export type LocalViewMotionOptions = {
  /** Stable identifier for this selection group (e.g. "board-sections:p1"). */
  scope: string
  /** Committed selection key. Motion runs only when this value changes after mount. */
  key: string
  /** Ordered keys defining left (-1) vs right (1) direction. */
  order: readonly string[]
  /** Resolver for the visible panel element after commit. */
  content: () => HTMLElement | null
  /** Resolver for the selected tab/segment element after commit. */
  selected: () => HTMLElement | null
  /** Disable motion when a group is hidden or inactive. */
  enabled?: boolean
}

/**
 * Animates a local tab/filter/segmented view only after the committed selection key changes.
 * Keeps live counters, typing, initial mount, and unchanged values completely quiet.
 */
export function useLocalViewMotion({
  scope,
  key,
  order,
  content,
  selected,
  enabled = true,
}: LocalViewMotionOptions): void {
  const prevKeyRef = useRef(key)
  const orderRef = useRef(order)
  const contentRef = useRef(content)
  const selectedRef = useRef(selected)
  orderRef.current = order
  contentRef.current = content
  selectedRef.current = selected

  useLayoutEffect(() => {
    const prevKey = prevKeyRef.current
    prevKeyRef.current = key
    if (!enabled || key === prevKey) return

    const contentEl = contentRef.current()
    const selectedEl = selectedRef.current()
    if (!contentEl && !selectedEl) return

    const direction = viewDirection(orderRef.current, prevKey, key)
    moveView({
      scope,
      key,
      content: contentEl,
      selected: selectedEl,
      direction,
    })
  }, [enabled, key, scope])
}
