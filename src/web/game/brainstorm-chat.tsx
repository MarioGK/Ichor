/** The planner has its own scroll position, text field and private delivery path. */
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react"
import { protectedQuestionText, restrictedMetadata } from "../../answer-suggestion.ts"
import type { PlanReply, PlanTurn } from "../../plan-draft.ts"
import { writtenPlanSuggestion } from "../../plan-suggestion.ts"
import { editableRecommendation } from "../../question-recommendation.ts"
import { useLiveStore } from "../live.ts"
import { AnswerSuggestionControl, useSuggestionEdits, useSuggestionKey } from "./answer-suggestion.tsx"
import { BeingArt } from "./art.tsx"

export function PlanAuthor({ being, grand }: { being: string; grand: boolean }) {
  return <span className="brain-author">
    <BeingArt being={being} theme="dark" level={grand ? 20 : 1} size={32} />
    <b>{grand ? "Grand God" : "God"}</b>
  </span>
}

// An unfinished draft can end with the author's words and no reply yet.
function currentTurn(el: HTMLElement) {
  return el.querySelector<HTMLElement>("[data-plan-latest]") ??
    el.querySelector<HTMLElement>(".brain-turns > .brain-message:last-child")
}

/** Land at the new question, including the preceding answer when it fits.
 * A review acknowledgement, typing, or an update while reading earlier turns
 * must not pull the reader away. Only the timeline moves, never the sheet. */
export function usePlanScroll(round: string, waiting: boolean) {
  const stream = useRef<HTMLDivElement>(null)
  const [away, setAway] = useState(false)
  const wasWaiting = useRef(waiting)
  const followRef = useRef(true)
  function latest() {
    const el = stream.current
    if (!el || !el.clientHeight) return
    followRef.current = true
    const current = currentTurn(el)
    const compact = el.clientHeight < 210
    const question = current?.querySelector(".brain-question")
    const target = compact ? question ?? current : current
    const gap = compact ? 4 : Math.min(96, el.clientHeight * .15)
    const bounds = el.getBoundingClientRect()
    let shift = target ? target.getBoundingClientRect().top - bounds.top - gap : -el.scrollTop
    const action = el.querySelector(".gask-suggestion:not([data-choice]) button")
    if (action && question) {
      // Leave room for the action above the keyboard. On long answers keep
      // the question first until the author selects the suggested words.
      const bottom = action.getBoundingClientRect().bottom
      const field = document.activeElement
      const selected = field instanceof HTMLTextAreaElement && field.id === action.getAttribute("aria-controls")
        && field.selectionStart !== field.selectionEnd
      const fits = bottom - question.getBoundingClientRect().top <= el.clientHeight - 8
      // If only the action fits, anchor at the end so the next keyboard
      // resize still follows it. The question returns when space permits.
      if (!fits && selected) {
        el.scrollTop = el.scrollHeight
        return
      }
      if (fits) shift = Math.max(shift, bottom - bounds.bottom + 4)
    }
    el.scrollTop += shift > 0 ? Math.ceil(shift) : Math.round(shift)
  }
  useLayoutEffect(() => {
    const el = stream.current
    if (!el) return
    let alive = true
    let height = el.clientHeight
    let width = el.clientWidth
    const measure = () => {
      // The browser may dispatch its resize-induced scroll before ResizeObserver.
      // Keep the last *visible* question as the anchor while the keyboard moves.
      if (!el.clientHeight || height !== el.clientHeight) return
      const current = currentTurn(el)
      const bounds = el.getBoundingClientRect()
      const question = current?.querySelector(".brain-question")?.getBoundingClientRect()
      const action = el.querySelector(".gask-suggestion:not([data-choice]) button")?.getBoundingClientRect()
      const atEnd = el.scrollHeight - el.scrollTop - height < 2
      const inView = (r?: DOMRect) => !!r && r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1
      followRef.current = atEnd || inView(question) || inView(action)
      setAway(!atEnd && !!current && current.getBoundingClientRect().top >
        bounds.bottom - Math.min(120, height / 3))
    }
    const sync = () => {
      if (!alive || !el.clientHeight || (height === el.clientHeight && width === el.clientWidth)) return
      height = el.clientHeight
      width = el.clientWidth
      if (followRef.current) latest()
      measure()
    }
    const onResize = () => {
      sync()
      queueMicrotask(sync)
    }
    const resize = new ResizeObserver(sync)
    resize.observe(el)
    el.addEventListener("scroll", measure, { passive: true })
    window.addEventListener("resize", onResize)
    window.visualViewport?.addEventListener("resize", onResize)
    measure()
    return () => {
      alive = false
      resize.disconnect()
      el.removeEventListener("scroll", measure)
      window.removeEventListener("resize", onResize)
      window.visualViewport?.removeEventListener("resize", onResize)
    }
  }, [])
  useLayoutEffect(() => {
    const keepReading = wasWaiting.current && !waiting && away
    wasWaiting.current = waiting
    if (!keepReading) latest()
  }, [round, waiting])
  return { stream, away, latest }
}

function fitReply(input: HTMLTextAreaElement) {
  const scroll = input.scrollTop
  const atEnd = input.selectionStart === input.value.length
  input.style.height = "auto"
  input.style.height = input.scrollHeight + "px"
  input.scrollTop = atEnd ? input.scrollHeight : scroll
}

export function useReplyHeight(area: RefObject<HTMLTextAreaElement | null>, field: string, value: string, visible: boolean) {
  useLayoutEffect(() => {
    if (area.current) fitReply(area.current)
  }, [field, value, visible])
  useLayoutEffect(() => {
    const input = area.current
    if (!input) return
    let width = input.clientWidth
    const resize = new ResizeObserver(() => {
      if (width === input.clientWidth) return
      width = input.clientWidth
      fitReply(input)
    })
    resize.observe(input)
    return () => resize.disconnect()
  }, [field, visible])
}

/** Use only an explicitly marked, ordinary answer. The same protected-topic
 * checks and reversible edits apply as in a God chat question. */
export function planRecommendation(reply?: PlanReply, turns?: readonly PlanTurn[]) {
  if (!reply?.question || reply.phase === "review" || restrictedMetadata(reply)) return
  const choices = reply.choices ?? []
  if (reply.suggestion !== undefined) return writtenPlanSuggestion(reply, turns)
  const marked = choices.filter(choice => choice.recommended)
  if (marked.length !== 1 || new Set(choices.map(c => c.label)).size !== choices.length) return
  if ([reply.text, reply.tradeoff, ...choices.map(c => c.detail)].some(s => s && protectedQuestionText(s))) return
  const part = {
    text: reply.question,
    choices: choices.map(c => c.label),
    options: choices,
    recommended: marked[0]!.label,
  }
  return editableRecommendation(part, { kind: "asked", about: "other", parts: [part] })
}

export function usePlanSuggestion(
  reply: PlanReply | undefined, key: string, reader: string, area: RefObject<HTMLTextAreaElement | null>,
  value: string, write: (text: string) => void, blocked: boolean, turns?: readonly PlanTurn[],
) {
  const id = useId()
  const suggestion = useMemo(() => planRecommendation(reply, turns), [reply, turns])
  const editFor = useSuggestionEdits(key)
  const edit = suggestion && editFor(id, value, suggestion)
  const selection = useRef<{ field: HTMLTextAreaElement; text: string; start: number } | null>(null)
  const composing = useRef(false)
  useLayoutEffect(() => {
    const pending = selection.current
    selection.current = null
    if (!pending || pending.field !== area.current || value !== pending.text) return
    pending.field.focus({ preventScroll: true })
    pending.field.setSelectionRange(pending.start, pending.text.length)
  }, [value, key])

  const redundant = edit?.action === "insert" && edit.text === value
  const disabled = blocked || !edit || redundant
  function apply() {
    const field = area.current
    const live = useLiveStore.getState()
    if (disabled || !edit || !field?.isConnected || field.readOnly || field.value !== value || composing.current ||
        live.state !== "open" || live.me?.id !== reader || live.me.role !== "owner" || !edit.apply(field)) return
    selection.current = { field, text: edit.text, start: edit.start }
    write(edit.text)
  }
  return {
    id,
    composing,
    control: suggestion && !redundant && <AnswerSuggestionControl suggestion={suggestion} field={id} choice={!!reply?.choices?.length}
      disabled={disabled} onUse={apply} action={edit?.action} />,
    shortcut: (e: KeyboardEvent) => useSuggestionKey(e, apply, disabled || edit?.action === "clear" || composing.current),
  }
}
