/**
 * Scoped sticky/in-flow action positioning helper for ordinary multi-answer
 * QuestionCard progress rows and Plan first brain-multi-actions.
 *
 * Keeps the question's live count and Send control reachable on tall questions
 * within their own scrolling card/round, and releases sticky back to normal flow
 * when the question is short, when the user is typing, or when the keyboard or
 * available height makes sticky unsafe.
 */
import { useEffect, useRef, useState, type RefObject } from "react"
import { injectStyleOnce } from "../style-once.ts"
import css from "./question-actions.css" with { type: "text" }

injectStyleOnce("question-actions", css)

export type QuestionActionsMode = "flow" | "sticky"

export type QuestionActionsInput = {
  /** True only for open, ordinary multi-answer or multi-part controls. */
  eligible: boolean
  /** True while the user is actively typing, recording, or has a custom draft open. */
  writing: boolean
  /** True when the on-screen keyboard appears to reduce the visible viewport. */
  keyboardOpen: boolean
  /** Height of the owning question card/round in CSS pixels. */
  cardHeight: number
  /** Visible height of the scroll container (or visual viewport) in CSS pixels. */
  viewportHeight: number
  /** Height of the action bar itself in CSS pixels. */
  actionHeight: number
}

/** Minimum visible height needed before a sticky bar leaves room to read and tap choices. */
export const MIN_STICKY_VIEWPORT = 260
/** Extra height a card must exceed the visible area before sticky helps. */
export const MIN_STICKY_OVERFLOW = 24

/** Pure decision helper: returns "sticky" only when safe and genuinely tall. */
export function questionActionsMode(input: QuestionActionsInput): QuestionActionsMode {
  if (!input.eligible || input.writing || input.keyboardOpen) return "flow"
  if (!Number.isFinite(input.viewportHeight) || !Number.isFinite(input.cardHeight)) return "flow"
  if (input.viewportHeight <= 0 || input.cardHeight <= 0) return "flow"
  const safeFloor = Math.max(MIN_STICKY_VIEWPORT, Math.max(0, input.actionHeight) * 3)
  if (input.viewportHeight < safeFloor) return "flow"
  return input.cardHeight - input.viewportHeight > MIN_STICKY_OVERFLOW ? "sticky" : "flow"
}

function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target instanceof HTMLTextAreaElement) return true
  if (target instanceof HTMLInputElement) {
    return !/^(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test(target.type)
  }
  return target instanceof HTMLElement && target.isContentEditable
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node && node !== document.body && node !== document.documentElement) {
    const overflowY = getComputedStyle(node).overflowY
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return node
    node = node.parentElement
  }
  return null
}

function readViewportHeight(): number {
  const vv = window.visualViewport
  if (vv && Number.isFinite(vv.height) && vv.height > 0) return vv.height
  return window.innerHeight || document.documentElement.clientHeight || 0
}

function readKeyboardOpen(): boolean {
  const vv = window.visualViewport
  const layoutHeight = window.innerHeight || document.documentElement.clientHeight || 0
  if (!vv || !Number.isFinite(vv.height) || layoutHeight <= 0) return false
  return layoutHeight - vv.height > 120
}

/**
 * Tracks card size, scroll container size, visualViewport keyboard state, and
 * text focus so `[data-question-actions]` switches cleanly between "flow" and "sticky".
 * Always returns "flow" during SSR and when ineligible.
 */
export function useQuestionActionsMode(
  ref: RefObject<HTMLDivElement | null>,
  opts: {
    eligible: boolean
    writing?: boolean
    cardSelector?: string
    typingSelector?: string
  },
): QuestionActionsMode {
  const {
    eligible,
    writing = false,
    cardSelector = ".gask, .brain-round",
    typingSelector = ".gask, .brainstorm",
  } = opts
  const [mode, setMode] = useState<QuestionActionsMode>("flow")
  const frameRef = useRef<number | null>(null)

  useEffect(() => {
    if (!eligible || typeof window === "undefined") {
      setMode("flow")
      return
    }
    const actionsEl = ref.current
    if (!actionsEl) {
      setMode("flow")
      return
    }
    const cardEl = actionsEl.closest<HTMLElement>(cardSelector) ?? actionsEl.parentElement
    const typingEl = actionsEl.closest<HTMLElement>(typingSelector) ?? cardEl
    const scroller = findScrollContainer(actionsEl)

    // Browsers can consider a button visible even when its centre is behind
    // a sticky sibling. Keep focus on that button and reveal the whole row.
    const revealChoice = () => {
      const choice = document.activeElement
      if (!(choice instanceof HTMLElement) || !choice.matches("[data-option-btn]") || !cardEl?.contains(choice)) return
      if (getComputedStyle(actionsEl).position !== "sticky") return
      const row = choice.closest(".gqopt-item") ?? choice
      const rect = row.getBoundingClientRect()
      const bar = actionsEl.getBoundingClientRect()
      if (rect.bottom > bar.top) {
        choice.scrollIntoView({ block: "center", behavior: "instant" })
      }
    }

    const measure = () => {
      frameRef.current = null
      const vvHeight = readViewportHeight()
      const containerHeight = scroller ? scroller.clientHeight : vvHeight
      const visibleHeight = containerHeight > 0 ? Math.min(containerHeight, vvHeight) : vvHeight
      const cardHeight = cardEl ? cardEl.getBoundingClientRect().height : 0
      const actionHeight = actionsEl.getBoundingClientRect().height
      // Sticky bottom:0 stops at the content edge of a padded scrollport.
      actionsEl.style.setProperty("--question-scroll-padding", scroller ? getComputedStyle(scroller).paddingBottom : "0px")
      cardEl?.style.setProperty("--question-action-height", actionHeight + "px")
      const focusedText = !!typingEl && isTextEntry(document.activeElement) && typingEl.contains(document.activeElement)
      const next = questionActionsMode({
        eligible,
        writing: writing || focusedText,
        keyboardOpen: readKeyboardOpen(),
        cardHeight,
        viewportHeight: visibleHeight,
        actionHeight,
      })
      setMode(prev => (prev === next ? prev : next))
    }

    const schedule = () => {
      if (frameRef.current !== null) return
      frameRef.current = window.requestAnimationFrame(measure)
    }

    measure()

    const vv = window.visualViewport
    window.addEventListener("resize", schedule, { passive: true })
    vv?.addEventListener("resize", schedule, { passive: true })
    vv?.addEventListener("scroll", schedule, { passive: true })
    cardEl?.addEventListener("focusin", revealChoice)
    typingEl?.addEventListener("focusin", schedule)
    typingEl?.addEventListener("focusout", schedule)

    let ro: ResizeObserver | undefined
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule)
      if (cardEl) ro.observe(cardEl)
      if (scroller) ro.observe(scroller)
      ro.observe(actionsEl)
    }

    return () => {
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
      window.removeEventListener("resize", schedule)
      vv?.removeEventListener("resize", schedule)
      vv?.removeEventListener("scroll", schedule)
      cardEl?.removeEventListener("focusin", revealChoice)
      cardEl?.style.removeProperty("--question-action-height")
      actionsEl.style.removeProperty("--question-scroll-padding")
      typingEl?.removeEventListener("focusin", schedule)
      typingEl?.removeEventListener("focusout", schedule)
      ro?.disconnect()
    }
  }, [ref, eligible, writing, cardSelector, typingSelector])

  return eligible ? mode : "flow"
}
