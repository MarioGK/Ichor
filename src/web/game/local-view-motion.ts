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

export function viewDirection(order: readonly string[], fromKey: string, toKey: string): -1 | 1 {
  const fromIdx = order.indexOf(fromKey)
  const toIdx = order.indexOf(toKey)
  if (fromIdx >= 0 && toIdx >= 0 && toIdx < fromIdx) return -1
  return 1
}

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

export function switchFeedback(opts?: { silent?: boolean; vibrate?: boolean }): boolean {
  return feel("switch", { el: null, silent: opts?.silent, vibrate: opts?.vibrate })
}

export type LocalViewMotionOptions = {
  scope: string
  key: string
  order: readonly string[]
  content: () => HTMLElement | null
  selected: () => HTMLElement | null
  enabled?: boolean
}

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
