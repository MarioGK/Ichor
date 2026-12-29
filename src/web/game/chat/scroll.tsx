/**
 * Stays at the end while somebody follows it, and keeps the reading place
 * when cards move or older messages load.
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react"
import type { Message } from "../../../types.ts"
import { activeAnswer, subscribeAnswer } from "../../answer-session.ts"
import { useStreamKeys } from "../../saying.ts"
import { Button, Glyph } from "../kit.tsx"
import { onLocalChatSend } from "./arrivals.ts"
import { useChatViewport } from "./use-chat-viewport.ts"
import { useReplyPosition } from "./use-reply-position.ts"

const EMPTY: Message[] = []

const relTop = (b: HTMLElement, el: HTMLElement) =>
  el.offsetParent === b ? el.offsetTop : el.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop

export function FreshControls({
  away,
  unreadCount = 0,
  onJumpUnread,
  unreadFailed = false,
  onRetryUnread,
  onToEnd,
}: {
  away: boolean
  unreadCount?: number
  onJumpUnread?: (viaKeyboard: boolean) => void
  unreadFailed?: boolean
  onRetryUnread?: () => void
  onToEnd: () => void
}) {
  const hasUnread = unreadCount > 0 && !unreadFailed
  const showUnreadCount = hasUnread && Boolean(onJumpUnread)
  const showRetry = unreadFailed && Boolean(onRetryUnread)
  if (!showUnreadCount && !showRetry && !away) return null
  const unreadLabel = unreadCount === 1
    ? "1 new entry, jump to first unread"
    : `${unreadCount} new entries, jump to first unread`
  return (
    <div className="fresh-controls" onMouseDown={e => {
      // Blurring the composer restores the phone bar and moves the buttons before click.
      if (document.activeElement?.matches(".say textarea")) e.preventDefault()
    }}>
      {showUnreadCount && (
        <button
          type="button"
          className="fresh-count"
          aria-label={unreadLabel}
          onClick={e => {
            onJumpUnread!(e.detail === 0)
          }}
        >
          {unreadCount} new
        </button>
      )}
      {showRetry && (
        <Button
          className="fresh-retry"
          aria-label="Retry loading earlier unread messages"
          onClick={() => {
            onRetryUnread!()
          }}
        >
          Retry unread
        </Button>
      )}
      {away && (
        <button
          type="button"
          className="fresh"
          data-unread={hasUnread || undefined}
          onClick={onToEnd}
        >
          <span>To the end</span>
          <Glyph name="down" size={14} />
        </button>
      )}
    </div>
  )
}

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
  messages = EMPTY,
  recoverMessage,
  visible = true,
  visibilitySeq = 0,
  hellos = 0,
  onResume,
  placingUnread = false,
  unreadCount = 0,
  onJumpUnread,
  unreadFailed = false,
  onRetryUnread,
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
  onReached?: (id: string, canPlace: () => boolean, placed: () => void) => void
  messages?: Message[]
  recoverMessage?: (id: string) => void
  visible?: boolean
  visibilitySeq?: number
  hellos?: number
  onResume?: () => void
  placingUnread?: boolean
  unreadCount?: number
  onJumpUnread?: (viaKeyboard: boolean) => void
  unreadFailed?: boolean
  onRetryUnread?: () => void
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
  const chatId = chatKey.startsWith("w:") ? chatKey.slice(2) : chatKey
  const streamKeys = useStreamKeys(chatId)
  const previous = useRef({ first, divider, hellos, visible, visibilitySeq, focusSeq: 0 })
  const shown = useRef(false)
  const following = useRef(true)
  const pending = useRef(false)
  const height = useRef(0)
  const anchor = useRef<{ el: HTMLElement; offset: number; selector?: string } | null>(null)
  const anchorDirty = useRef(false)
  const placedTop = useRef<number | undefined>(undefined)
  const placedHeight = useRef(0)
  const gestureUntil = useRef(0)
  const placement = useRef(0)
  const nextGesture = useRef(false)
  const markGesture = () => {
    nextGesture.current = true
    gestureUntil.current = performance.now() + 1000
  }
  const [away, setAway] = useState(false)

  const editing = useCallback(() => {
    const session = activeAnswer()
    return !!session && (box.current?.contains(session.root) || session.key.startsWith(`reply:${chatId}:`))
  }, [box, chatId])

  const guarded = useSyncExternalStore(subscribeAnswer, editing, () => false)

  const remember = useCallback((b: HTMLElement, el?: HTMLElement, top = b.scrollTop) => {
    if (!el) {
      const rows = inner.current?.querySelectorAll<HTMLElement>(":scope > .gchat-item")
      if (rows && rows.length) {
        const targetTop = top + 4
        let lo = 0, hi = rows.length - 1, found = -1
        while (lo <= hi) {
          const mid = (lo + hi) >> 1
          const row = rows[mid]!
          if (relTop(b, row) + row.offsetHeight > targetTop) {
            found = mid
            hi = mid - 1
          } else {
            lo = mid + 1
          }
        }
        if (found >= 0) el = rows[found]
      }
    }
    const attr = el?.dataset.msg ? "data-msg" : el?.dataset.item ? "data-item" : "data-stream"
    const key = el?.getAttribute(attr)
    const selector = key ? `[${attr}="${CSS.escape(key)}"]` : undefined
    anchor.current = el ? { el, offset: relTop(b, el) - top, selector } : null
    anchorDirty.current = false
  }, [inner])

  const rememberRaf = useRef<number | undefined>(undefined)
  useLayoutEffect(() => () => {
    if (rememberRaf.current !== undefined) cancelAnimationFrame(rememberRaf.current)
  }, [])
  const scheduleRemember = useCallback((b: HTMLElement) => {
    anchorDirty.current = true
    if (rememberRaf.current !== undefined) return
    rememberRaf.current = requestAnimationFrame(() => {
      rememberRaf.current = undefined
      // WebKit can temporarily report zero when the answer or Needs bar
      // resizes between the scroll event and this frame.
      if (anchorDirty.current && !following.current && !pending.current && box.current === b)
        remember(b, undefined, placedTop.current)
    })
  }, [box, remember])
  // Match the actual clamped position instead of guessing a frame deadline.
  const placed = useCallback((b: HTMLElement) => {
    placedTop.current = b.scrollTop
    placedHeight.current = b.clientHeight
    height.current = b.scrollHeight
    setAway(b.scrollHeight - b.clientHeight - b.scrollTop > 2)
  }, [])

  const layout = useCallback((prepended = false) => {
    const b = box.current
    if (!b || !b.clientHeight || pending.current) return
    if (editing()) {
      setAway(b.scrollHeight - b.clientHeight - b.scrollTop > 2)
      return
    }
    if (!following.current && anchorDirty.current) remember(b, undefined, placedTop.current)
    const a = anchor.current
    if (following.current) {
      b.scrollTop = b.scrollHeight
    } else if (a) {
      const row = inner.current?.contains(a.el) ? a.el
        : a.selector ? inner.current?.querySelector<HTMLElement>(a.selector) : undefined
      // A full replay can temporarily omit older history. Keep the original
      // offset until its replacement mounts or the reader moves elsewhere.
      if (row) {
        b.scrollTop = relTop(b, row) - a.offset
        if (row !== a.el) a.el = row
      } else if (!a.selector) {
        remember(b)
      }
    } else {
      if (prepended && height.current) b.scrollTop += b.scrollHeight - height.current
      remember(b)
    }
    placed(b)
  }, [box, inner, editing, placed, remember])

  useReplyPosition(box, chatId)
  useChatViewport(box, inner, layout)

  const resume = useCallback(() => {
    pending.current = false
    following.current = true
    anchor.current = null
    gestureUntil.current = 0
    placement.current++
    if (!editing()) onResume?.()
    layout()
  }, [editing, layout, onResume])

  useLayoutEffect(() => onLocalChatSend(chatId, resume), [chatId, resume])

  useLayoutEffect(() => {
    const prev = previous.current
    previous.current = { first, divider, hellos, visible, visibilitySeq, focusSeq }
    // The first visibility observation belongs to the opening jump itself.
    const returned = visible && shown.current && (!prev.visible || visibilitySeq !== prev.visibilitySeq)
    if (visible) shown.current = true
    const reopen = divider !== prev.divider || returned
    const newJump = focusSeq !== 0 && focusSeq !== prev.focusSeq
    if (newJump) {
      pending.current = true
      following.current = false
      gestureUntil.current = 0
      placement.current++
    } else if (reopen && !pending.current) {
      resume()
      return
    } else if (!focusSeq && pending.current) {
      pending.current = false
      following.current = !anchor.current
    }

    if (pending.current && focus) {
      const el = inner.current?.querySelector<HTMLElement>(
        `[data-item="${CSS.escape(focus)}"], [data-msg="${CSS.escape(focus)}"]`,
      )
      const b = box.current
      if (el && b?.clientHeight && !editing()) {
        pending.current = false
        el.scrollIntoView({ block: "center" })
        remember(b, el)
        placed(b)
        const id = placement.current
        const canPlace = () => id === placement.current && box.current === b && !editing()
        onReached?.(focus, canPlace, () => {
          remember(b, el)
          placed(b)
        })
      }
      return
    }
    const saved = anchor.current
    if (prev.hellos !== hellos && saved?.el.dataset.msg && !inner.current?.contains(saved.el)
      && !messages.some(m => m.id === saved.el.dataset.msg)) {
      recoverMessage?.(saved.el.dataset.msg)
    }
    layout(first !== prev.first)
  }, [first, last, count, divider, hellos, visible, visibilitySeq, focus, focusSeq,
    messages, streamKeys, hasNewLine, placingUnread, guarded, layout])

  return (
    <div className="scroller" data-touch-cite={touchCite ? "" : undefined}>
      <div
        ref={box}
        className="chat"
        role="log"
        aria-label="Messages"
        data-placing={placingUnread || undefined}
        tabIndex={hasItems ? undefined : 0}
        onWheel={e => { if (e.deltaY) markGesture() }}
        onTouchMove={markGesture}
        onMouseDown={e => {
          // On a phone, blurring the composer restores the bottom bar between
          // press and release. Keep the choice under the finger until click.
          if (e.button === 0 && (e.target as Element).closest(".gask button")
            && document.activeElement?.matches(".say textarea")) e.preventDefault()
        }}
        onPointerDown={e => { if (e.target === e.currentTarget) markGesture() }}
        onKeyDown={e => { if (["ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", " "].includes(e.key)) markGesture() }}
        onScroll={e => {
          const b = e.currentTarget
          if (placedTop.current === b.scrollTop || pending.current || editing()) return
          const deliberate = performance.now() < gestureUntil.current
          // A recent wheel or touch may still be coasting as a bar resizes.
          // Preserve the last reading position through a layout clamp, while
          // respecting a new gesture (including Home) that really goes to zero.
          const clamp = !nextGesture.current && b.scrollTop === 0 && (placedTop.current ?? 0) > 0
          nextGesture.current = false
          if ((!deliberate || clamp) && (placedHeight.current !== b.clientHeight || height.current !== b.scrollHeight)) {
            layout()
            return
          }
          const atEnd = b.scrollHeight - b.clientHeight - b.scrollTop <= 2
          placement.current++
          if (deliberate) gestureUntil.current = performance.now() + 1000
          if (atEnd && deliberate) resume()
          else {
            following.current = atEnd && !focusSeq
            if (following.current) anchor.current = null
            else scheduleRemember(b)
            placed(b)
          }
          if (deliberate) onUserScroll?.(atEnd)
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
      <FreshControls
        away={away}
        unreadCount={unreadCount}
        onJumpUnread={onJumpUnread}
        unreadFailed={unreadFailed}
        onRetryUnread={onRetryUnread}
        onToEnd={() => {
          resume()
          if (!editing()) onToEnd?.()
        }}
      />
      {overlay}
    </div>
  )
}
