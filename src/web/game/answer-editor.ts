import { useEffect, useRef, useSyncExternalStore, type SyntheticEvent } from "react"
import { activeAnswer, beginAnswer, endAnswer, subscribeAnswer } from "../answer-session.ts"
import { liveSnapshot, onLive, type State } from "../live.ts"

const inactive = () => false
const idle = () => () => {}

/** Keep the request the person actually saw. A blur (including the keyboard
 * closing or dictation starting) says nothing about their intent to leave. */
export function useAnswerEditor<T>(key: string, props: T) {
  const held = useRef<{ key: string; root: HTMLElement; props: T } | undefined>(undefined)
  const owns = () => !!held.current && activeAnswer()?.root === held.current.root
  const active = useSyncExternalStore(subscribeAnswer, owns, inactive)
  const finish = () => {
    if (owns()) endAnswer(held.current!.key)
  }
  useEffect(() => finish, [])
  useEffect(() => {
    if (!active) return
    const root = held.current!.root
    function sameImpactToggle(target: EventTarget | null) {
      if (!(target instanceof Element)) return false
      const toggle = target.closest("[data-inbox-impact-toggle]")
      if (!toggle) return false
      const item = root.closest(".ib-item")
      return !!item && item.contains(toggle)
    }
    function leave(e: Event) {
      if (e.target instanceof Element && !root.contains(e.target) && !sameImpactToggle(e.target) &&
        e.target.closest("button,a,input,textarea,select,summary,[role=tab],[contenteditable=true]")) finish()
    }
    // Wait for the tap to land before releasing queued layout changes.
    function tab(e: KeyboardEvent) {
      if (e.key !== "Tab") return
      setTimeout(() => {
        if (document.activeElement !== document.body && !root.contains(document.activeElement) &&
          !sameImpactToggle(document.activeElement)) finish()
      }, 0)
    }
    document.addEventListener("click", leave, true)
    document.addEventListener("keydown", tab, true)
    return () => {
      document.removeEventListener("click", leave, true)
      document.removeEventListener("keydown", tab, true)
    }
  }, [active])
  function start(e: SyntheticEvent<HTMLElement>) {
    if (!(e.target instanceof Element) || !e.target.closest("input,textarea,button,summary")) return
    if (e.target.closest("[data-reject-quest],.help-answer-reason,.ib-message")) return
    const details = e.target.closest("summary")?.closest("details")
    if (e.type === "click" && details?.open) {
      queueMicrotask(() => { if (!details.open) finish() })
      return
    }
    if (owns()) return
    held.current = { key, root: e.currentTarget, props }
    beginAnswer(key, e.currentTarget)
  }
  return {
    active, finish,
    original: active ? held.current!.props : props,
    events: {
      "data-answering": active || undefined,
      onFocusCapture: start, onPointerDownCapture: start, onClickCapture: start,
      onInputCapture: start, onCompositionStartCapture: start,
    },
  }
}

export type AnswerState = "open" | "offline" | "stale" | "sent"
export function useAnswerState(active: boolean, connected: boolean, inspect: (live: State) => AnswerState) {
  const fallback = (): AnswerState => connected ? "open" : "offline"
  const read = () => active ? inspect(liveSnapshot()) : fallback()
  return useSyncExternalStore(active ? onLive : idle, read, fallback)
}
