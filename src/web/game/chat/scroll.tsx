/**
 * Stays at the end while somebody follows it, and keeps the reading place
 * when cards move or older messages load.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { activeAnswer, subscribeAnswer } from "../../answer-session.ts"
import { Button, Glyph } from "../kit.tsx"

export const savedScroll = new Map<string, { top: number; stuck: boolean }>()

const relTop = (b: HTMLElement, el: HTMLElement) =>
  el.offsetParent === b ? el.offsetTop : el.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop

export function Scroll({
  children,
  scrollRef,
  innerRef,
  chatKey,
  divider,
  count,
  first,
  last,
  older,
  focus,
  focusSeq = 0,
  onReached,
  placeUnreadSeq = 0,
  placingUnread = false,
  onPlacedUnread,
  unreadCount = 0,
  onUserScroll,
  onToEnd,
  hasItems,
  hasNewLine,
  touchCite,
  overlay,
}: {
  children: ReactNode
  scrollRef: RefObject<HTMLDivElement | null>
  innerRef?: RefObject<HTMLDivElement | null>
  chatKey: string
  divider: string
  count: number
  first?: string
  last?: string
  older?: () => void
  focus?: string
  focusSeq?: number
  onReached?: (id: string) => void
  placeUnreadSeq?: number
  placingUnread?: boolean
  onPlacedUnread?: (seq: number, atEnd: boolean) => void
  unreadCount?: number
  onUserScroll?: (atEnd: boolean) => void
  onToEnd?: () => void
  hasItems?: boolean
  hasNewLine?: boolean
  touchCite?: boolean
  overlay?: ReactNode
}) {
  const localInner = useRef<HTMLDivElement>(null)
  const box = scrollRef
  const inner = innerRef ?? localInner
  const previousDivider = useRef(divider)
  const restored = savedScroll.get(chatKey)
  const stuck = useRef(focus ? false : restored ? restored.stuck : true)
  const height = useRef(0)
  const seen = useRef({ first, last, count })
  const needsRestore = useRef(!focus && !!restored && !restored.stuck)
  const anchor = useRef<{ el: HTMLElement; offset: number } | null>(null)
  const pendingFocus = useRef<string | undefined>(focus)
  const focusKeyRef = useRef(focus ? `${focus}:${focusSeq}` : "")
  const cancelledPending = useRef(false)
  const handledPlaceSeq = useRef(0)
  const userScrolledSincePlace = useRef(false)
  const programmaticRef = useRef(0)
  const lastProgrammaticTop = useRef(0)
  const placingUnreadRef = useRef(placingUnread)
  placingUnreadRef.current = placingUnread
  const answerDeferredRef = useRef(false)
  const chatId = chatKey.startsWith("w:") ? chatKey.slice(2) : chatKey
  const isAnswerGuarded = useCallback(() => {
    const session = activeAnswer()
    if (!session) return false
    return Boolean(box.current?.contains(session.root) || session.key.startsWith(`reply:${chatId}:`))
  }, [box, chatId])
  const [fresh, setFresh] = useState(false)
  const [away, setAway] = useState(false)

  useEffect(() => subscribeAnswer(() => {
    if (!answerDeferredRef.current || isAnswerGuarded()) return
    answerDeferredRef.current = false
    const b = box.current
    if (pendingFocus.current) pendingFocus.current = undefined
    if (b) {
      height.current = b.scrollHeight
      savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
    }
  }), [box, chatKey, isAnswerGuarded])

  const runProgrammaticScroll = useCallback((fn: () => void) => {
    programmaticRef.current++
    const b = box.current
    fn()
    if (b) lastProgrammaticTop.current = b.scrollTop
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        programmaticRef.current = Math.max(0, programmaticRef.current - 1)
      })
    })
  }, [box])

  const nextFocusKey = focus ? `${focus}:${focusSeq}` : ""
  if (nextFocusKey !== focusKeyRef.current) {
    focusKeyRef.current = nextFocusKey
    if (focus) {
      pendingFocus.current = focus
      cancelledPending.current = false
      stuck.current = false
      needsRestore.current = false
    } else {
      if (pendingFocus.current) cancelledPending.current = true
      pendingFocus.current = undefined
    }
  }

  const recordAnchor = () => {
    const b = box.current
    const inn = inner.current
    if (!b || !inn || stuck.current) {
      anchor.current = null
      return
    }
    const items = [...inn.querySelectorAll<HTMLElement>(":scope > .gchat-item:not(.gchat-item-quest), :scope > .gchat-day, :scope > .new-line")]
    const visible = items.find(el => relTop(b, el) + el.offsetHeight > b.scrollTop + 4)
      ?? [...inn.querySelectorAll<HTMLElement>(":scope > .gchat-item")].find(el => relTop(b, el) + el.offsetHeight > b.scrollTop + 4)
    anchor.current = visible ? { el: visible, offset: relTop(b, visible) - b.scrollTop } : null
  }

  const scrollToEnd = useCallback(() => {
    pendingFocus.current = undefined
    cancelledPending.current = false
    stuck.current = true
    anchor.current = null
    setFresh(false)
    setAway(false)
    const b = box.current
    if (b) {
      runProgrammaticScroll(() => { b.scrollTop = b.scrollHeight })
      savedScroll.set(chatKey, { top: b.scrollTop, stuck: true })
    }
  }, [box, chatKey, runProgrammaticScroll])

  const down = () => {
    scrollToEnd()
    onToEnd?.()
  }

  useLayoutEffect(() => {
    const b = box.current!
    if (isAnswerGuarded()) {
      answerDeferredRef.current = true
      const changedLast = last !== seen.current.last
      const grew = count > seen.current.count
      if (changedLast || (grew && seen.current.first === first)) setFresh(true)
      seen.current = { first, last, count }
      height.current = b.scrollHeight
      savedScroll.set(chatKey, { top: b.scrollTop, stuck: false })
      return
    }
    if (previousDivider.current !== divider) {
      previousDivider.current = divider
      needsRestore.current = false
      handledPlaceSeq.current = placeUnreadSeq
      scrollToEnd()
      seen.current = { first, last, count }
      height.current = b.scrollHeight
      return
    }
    if (cancelledPending.current) {
      cancelledPending.current = false
      stuck.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80
      if (stuck.current) anchor.current = null
      else recordAnchor()
      seen.current = { first, last, count }
      height.current = b.scrollHeight
      savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
      return
    }
    if (pendingFocus.current) {
      const targetId = pendingFocus.current
      const el = inner.current?.querySelector<HTMLElement>(
        `[data-item="${CSS.escape(targetId)}"], [data-msg="${CSS.escape(targetId)}"]`,
      )
      if (el) {
        pendingFocus.current = undefined
        stuck.current = false
        runProgrammaticScroll(() => { el.scrollIntoView({ block: "center" }) })
        anchor.current = { el, offset: relTop(b, el) - b.scrollTop }
        const far = b.scrollHeight - b.scrollTop - b.clientHeight >= 80
        setAway(far)
        seen.current = { first, last, count }
        height.current = b.scrollHeight
        savedScroll.set(chatKey, { top: b.scrollTop, stuck: false })
        onReached?.(targetId)
        requestAnimationFrame(() => {
          const b2 = box.current
          if (!b2 || isAnswerGuarded() || previousDivider.current !== divider || !inner.current?.contains(el) || stuck.current) return
          runProgrammaticScroll(() => { el.scrollIntoView({ block: "center" }) })
          anchor.current = { el, offset: relTop(b2, el) - b2.scrollTop }
          const far2 = b2.scrollHeight - b2.scrollTop - b2.clientHeight >= 80
          setAway(far2)
          height.current = b2.scrollHeight
          savedScroll.set(chatKey, { top: b2.scrollTop, stuck: false })
        })
        return
      }
      stuck.current = false
      seen.current = { first, last, count }
      height.current = b.scrollHeight
      return
    }
    if (placeUnreadSeq > 0 && placeUnreadSeq !== handledPlaceSeq.current) {
      handledPlaceSeq.current = placeUnreadSeq
      userScrolledSincePlace.current = false
      const hasSaved = needsRestore.current && savedScroll.has(chatKey)
      if (!hasSaved) needsRestore.current = false
      const lineEl = inner.current?.querySelector<HTMLElement>("[data-new-line]")
      if (lineEl && !hasSaved) {
        const lineTop = relTop(b, lineEl)
        const fits = b.scrollHeight - lineTop <= b.clientHeight - 16
        if (fits) {
          stuck.current = true
          anchor.current = null
          setFresh(false)
          setAway(false)
          runProgrammaticScroll(() => { b.scrollTop = b.scrollHeight })
          seen.current = { first, last, count }
          height.current = b.scrollHeight
          savedScroll.set(chatKey, { top: b.scrollTop, stuck: true })
          onPlacedUnread?.(placeUnreadSeq, true)
        } else {
          const contextAbove = Math.min(96, Math.round(b.clientHeight * 0.14))
          stuck.current = false
          setFresh(false)
          setAway(true)
          runProgrammaticScroll(() => { b.scrollTop = Math.max(0, lineTop - contextAbove) })
          anchor.current = { el: lineEl, offset: relTop(b, lineEl) - b.scrollTop }
          seen.current = { first, last, count }
          height.current = b.scrollHeight
          savedScroll.set(chatKey, { top: b.scrollTop, stuck: false })
          onPlacedUnread?.(placeUnreadSeq, false)
          const seqNow = placeUnreadSeq
          requestAnimationFrame(() => {
            const b2 = box.current
            if (!b2 || isAnswerGuarded() || !inner.current?.contains(lineEl) || userScrolledSincePlace.current || stuck.current || pendingFocus.current || handledPlaceSeq.current !== seqNow) return
            const lineTop2 = relTop(b2, lineEl)
            const fits2 = b2.scrollHeight - lineTop2 <= b2.clientHeight - 16
            if (fits2) {
              stuck.current = true
              anchor.current = null
              setFresh(false)
              setAway(false)
              runProgrammaticScroll(() => { b2.scrollTop = b2.scrollHeight })
              height.current = b2.scrollHeight
              savedScroll.set(chatKey, { top: b2.scrollTop, stuck: true })
              onPlacedUnread?.(seqNow, true)
            } else {
              const ctx2 = Math.min(96, Math.round(b2.clientHeight * 0.14))
              runProgrammaticScroll(() => { b2.scrollTop = Math.max(0, lineTop2 - ctx2) })
              anchor.current = { el: lineEl, offset: relTop(b2, lineEl) - b2.scrollTop }
              height.current = b2.scrollHeight
              savedScroll.set(chatKey, { top: b2.scrollTop, stuck: false })
            }
          })
        }
        return
      }
      onPlacedUnread?.(placeUnreadSeq, b.scrollHeight - b.scrollTop - b.clientHeight < 80)
    }
    if (needsRestore.current) {
      needsRestore.current = false
      const prev = savedScroll.get(chatKey)
      if (prev && !prev.stuck) {
        runProgrammaticScroll(() => { b.scrollTop = Math.min(prev.top, Math.max(0, b.scrollHeight - b.clientHeight)) })
        seen.current = { first, last, count }
        height.current = b.scrollHeight
        recordAnchor()
        return
      }
      stuck.current = true
    }
    const changedLast = last !== seen.current.last
    const grew = count > seen.current.count
    if (stuck.current && !placingUnreadRef.current) {
      runProgrammaticScroll(() => { b.scrollTop = b.scrollHeight })
    } else if (anchor.current && inner.current?.contains(anchor.current.el)) {
      const targetEl = anchor.current.el
      const targetOff = anchor.current.offset
      runProgrammaticScroll(() => { b.scrollTop = Math.max(0, relTop(b, targetEl) - targetOff) })
    } else if (seen.current.first !== first && b.scrollTop < 200) {
      const delta = b.scrollHeight - height.current
      runProgrammaticScroll(() => { b.scrollTop += delta })
    }
    if (!stuck.current && (changedLast || (grew && seen.current.first === first))) setFresh(true)
    seen.current = { first, last, count }
    height.current = b.scrollHeight
    recordAnchor()
    savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
  }, [count, first, last, chatKey, divider, scrollToEnd, focus, focusSeq, placeUnreadSeq, hasNewLine, runProgrammaticScroll, isAnswerGuarded])

  // Pictures that load and cards that grow must not push the end out of sight.
  useEffect(() => {
    const watch = new ResizeObserver(() => {
      const b = box.current
      if (!b || placingUnreadRef.current) return
      if (isAnswerGuarded()) {
        height.current = b.scrollHeight
        return
      }
      if (stuck.current && !pendingFocus.current) scrollToEnd()
      else if (anchor.current && inner.current?.contains(anchor.current.el)) {
        const targetEl = anchor.current.el
        const targetOff = anchor.current.offset
        runProgrammaticScroll(() => { b.scrollTop = Math.max(0, relTop(b, targetEl) - targetOff) })
      }
      height.current = b.scrollHeight
    })
    watch.observe(inner.current!)
    watch.observe(box.current!)
    return () => watch.disconnect()
  }, [scrollToEnd, runProgrammaticScroll, isAnswerGuarded])

  const showEndButton = fresh || away
  const showUnreadCount = unreadCount > 0 && showEndButton

  return (
    <div className="scroller" data-touch-cite={touchCite ? "" : undefined}>
      <div
        ref={box}
        className="chat"
        role="log"
        aria-label="Messages"
        data-placing={placingUnread || undefined}
        tabIndex={hasItems ? undefined : 0}
        onWheel={e => {
          if (Math.abs(e.deltaY) > 0) {
            const b = e.currentTarget
            userScrolledSincePlace.current = true
            onUserScroll?.(b.scrollHeight - b.scrollTop - b.clientHeight < 80)
          }
        }}
        onScroll={e => {
          const b = e.currentTarget
          if (pendingFocus.current) return
          const isProgrammatic = programmaticRef.current > 0 && Math.abs(b.scrollTop - lastProgrammaticTop.current) <= 2
          const atEnd = b.scrollHeight - b.scrollTop - b.clientHeight < 80
          stuck.current = atEnd
          if (atEnd) {
            setFresh(false)
            setAway(false)
            anchor.current = null
          } else {
            recordAnchor()
          }
          savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
          if (!isProgrammatic) {
            userScrolledSincePlace.current = true
            onUserScroll?.(atEnd)
          }
        }}
      >
        <div ref={inner} className="gchat-stream">
          {older && (
            <Button kind="quiet" size="md" className="older" onClick={older}>
              Show earlier messages
            </Button>
          )}
          {children}
        </div>
      </div>
      {showEndButton && (
        <button type="button" className="fresh" data-unread={showUnreadCount || undefined} onClick={down}>
          {showUnreadCount
            ? <><span>To the end</span><span className="fresh-count">{unreadCount} new</span></>
            : fresh ? "New messages" : "To the end"}
          <Glyph name="down" size={14} />
        </button>
      )}
      {overlay}
    </div>
  )
}
