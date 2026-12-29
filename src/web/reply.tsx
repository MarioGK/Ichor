/** Reply and Copy UI, helpers, desktop hover/focus toolbar, keyboard helpers, and phone long-press hold bar. */
import { memo, useEffect, useRef, useState } from "react"
import { snippet } from "../reply.ts"
import { line, say } from "../status.ts"
import type { Media, Message, Project, Quest, ReplyRef, Task, User } from "../types.ts"
import { CiteIcon } from "./cite.tsx"
import type { DraftReply } from "./outbox.ts"
import { Icon } from "./ui.tsx"
import { injectStyleOnce } from "./style-once.ts"
import css from "./reply.css" with { type: "text" }

injectStyleOnce("reply", css)

export type { DraftReply }

export const ReplyIcon = ({ size = 14 }: { size?: number }) => <Icon name="reply" size={size} />

export const CopyIcon = ({ size = 14 }: { size?: number }) => <Icon name="copy" size={size} />

function fileNamesOf(ids: readonly string[] | undefined, media: readonly Media[]): string[] {
  if (!ids?.length) return []
  return ids.map(id => media.find(x => x.id === id)?.name || "Attached file")
}

function filePreviewOf(ids: readonly string[] | undefined, media: readonly Media[]): string {
  const names = fileNamesOf(ids, media)
  if (!names.length) return ""
  return names.length === 1 ? names[0]! : `${names[0]} (+${names.length - 1} more)`
}

/** Whether the one who looks wrote it. The owner may be signed in in two ways and is one person. */
export function isMine(m: Pick<Message, "from" | "by">, meId: string | undefined, users: readonly Pick<User, "id" | "role">[]): boolean {
  if (m.from === "god") return false
  if (m.by && m.by === meId) return true
  const owner = users.find(u => u.id === meId)?.role !== "guest"
  return owner && (!m.by || m.by === "owner" || users.find(u => u.id === m.by)?.role === "owner")
}

/** Human author name for a message. */
export function messageAuthor(
  m: Message,
  ctx: { users: readonly User[]; projects: readonly Project[]; meId?: string },
): string {
  if (m.todo) return "Ichor"
  const god = m.from === "god"
  const fromProj = m.by ? ctx.projects.find(p => p.id === m.by) : undefined
  const mine = !god && !fromProj && isMine(m, ctx.meId, ctx.users)
  if (fromProj) return `The God of ${fromProj.name}`
  if (god) return "God"
  if (mine) return "You"
  return ctx.users.find(u => u.id === m.by)?.name ?? "Somebody"
}

/** Builds a DraftReply snapshot for a message or state line. */
export function draftReplyForMessage(
  m: Message,
  ctx: { users: readonly User[]; projects: readonly Project[]; media: readonly Media[]; meId?: string },
): DraftReply {
  const who = messageAuthor(m, ctx)
  const text = m.text.trim() ? snippet(m.text) : m.media?.length ? filePreviewOf(m.media, ctx.media) : m.cites?.length ? "Cited a passage" : ""
  return { message: m.id, who, text }
}

/** Builds a DraftReply snapshot for a quest card in the chat. */
export function draftReplyForQuest(q: Quest, opts?: { guest?: boolean }): DraftReply {
  const who = !opts?.guest && q.n !== undefined ? `Quest ${q.n}` : "Quest"
  return { quest: q.id, who, text: snippet(q.title) }
}

/** Formats a stored ReplyRef for display to anyone in the chat. */
export function formatReplyRef(
  re: ReplyRef,
  ctx: {
    users: readonly User[]
    projects: readonly Project[]
    quests: readonly Quest[]
    media?: readonly Media[]
    messages?: readonly Message[]
    meId?: string
    guest?: boolean
  },
): { who: string; text: string; isQuest: boolean } {
  if (re.from === "quest") {
    const q = re.quest ? ctx.quests.find(x => x.id === re.quest) : undefined
    const who = !ctx.guest && q?.n !== undefined ? `Quest ${q.n}` : "Quest"
    const text = re.text || (q ? snippet(q.title) : "")
    return { who, text, isQuest: true }
  }
  let who: string
  if (re.from === "god") {
    who = "God"
  } else {
    const byProj = re.by ? ctx.projects.find(p => p.id === re.by) : undefined
    if (byProj) who = `The God of ${byProj.name}`
    else if (isMine({ from: "you", by: re.by }, ctx.meId, ctx.users)) who = "You"
    else who = ctx.users.find(u => u.id === re.by)?.name ?? "Somebody"
  }
  let text = re.text
  if (!text && re.files) {
    const orig = re.message && ctx.messages ? ctx.messages.find(x => x.id === re.message) : undefined
    const preview = orig?.media?.length && ctx.media ? filePreviewOf(orig.media, ctx.media) : ""
    text = preview || (re.files === 1 ? "1 attached file" : `${re.files} attached files`)
  }
  return { who, text, isQuest: false }
}

/** Exact plain text to copy for a message or state line. */
export function copyTextForMessage(m: Message, media: readonly Media[], fallback = ""): string {
  if (m.text.length > 0) return m.text
  const names = fileNamesOf(m.media, media)
  if (names.length) return names.join("\n")
  return fallback
}

/** Plain text to copy for a quest card in the chat. */
export function copyTextForQuest(
  q: Quest,
  ctx: {
    tasks: Task[]
    project?: Project
    titleOf?: (n: number) => string | undefined
    guest?: boolean
    hideBuilt?: boolean
    now?: number
  },
): string {
  const head = !ctx.guest && q.n !== undefined ? `Quest ${q.n}: ${q.title}` : q.title
  const statusSentence = line(say(q, ctx.tasks, {
    guest: ctx.guest,
    ask: ctx.project ? ctx.project.push === "ask" : undefined,
    live: ctx.project?.live,
    archived: !!ctx.project?.archived,
    title: ctx.titleOf,
    now: ctx.now,
  }))
  const summary = q.state === "asking" && q.plan?.summary?.trim()
    ? q.plan.summary.trim()
    : q.state === "delivered" && !ctx.hideBuilt && q.built?.trim()
      ? q.built.trim()
      : ""
  return [head, statusSentence, summary].filter(Boolean).join("\n")
}

/** Copies text with navigator.clipboard and an execCommand fallback for non-HTTPS origins. */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {}
  }
  if (typeof document === "undefined") return false
  const active = document.activeElement as HTMLElement | null
  const sel = window.getSelection?.()
  const savedRanges: Range[] = []
  if (sel) {
    for (let i = 0; i < sel.rangeCount; i++) savedRanges.push(sel.getRangeAt(i).cloneRange())
  }
  const ta = document.createElement("textarea")
  ta.value = text
  ta.setAttribute("readonly", "")
  ta.style.position = "fixed"
  ta.style.left = "-9999px"
  ta.style.top = "0"
  ta.style.opacity = "0"
  ta.style.pointerEvents = "none"
  document.body.appendChild(ta)
  let ok = false
  try {
    ta.focus({ preventScroll: true })
    ta.select()
    ta.setSelectionRange(0, text.length)
    ok = document.execCommand("copy")
  } catch {
    ok = false
  } finally {
    ta.remove()
    try {
      if (sel) {
        sel.removeAllRanges()
        for (const r of savedRanges) sel.addRange(r)
      }
      if (active && document.contains(active)) active.focus({ preventScroll: true })
    } catch {}
  }
  return ok
}

/** Small reply line shown on top of a sent message bubble. Plain text without onOpen, button with onOpen. */
export const ReplyQuote = memo(function ReplyQuote({
  re,
  users,
  projects,
  quests,
  media,
  messages,
  meId,
  guest,
  onOpen,
}: {
  re: ReplyRef
  users: readonly User[]
  projects: readonly Project[]
  quests: readonly Quest[]
  media?: readonly Media[]
  messages?: readonly Message[]
  meId?: string
  guest?: boolean
  onOpen?: (re: ReplyRef, viaKeyboard?: boolean) => void
}) {
  const { who, text, isQuest } = formatReplyRef(re, { users, projects, quests, media, messages, meId, guest })
  const pill = (
    <span className="reply-quote-pill">
      <span className="reply-quote-who">{isQuest && text ? `${who}:` : who}</span>
      {text && <span className="reply-quote-text">{text}</span>}
    </span>
  )
  if (onOpen) {
    const label = text ? `Jump to ${who}: ${text}` : `Jump to ${who}`
    return (
      <button type="button" className="reply-quote reply-quote-btn" onClick={e => onOpen(re, e.detail === 0)} aria-label={label}>
        {pill}
      </button>
    )
  }
  return <div className="reply-quote">{pill}</div>
})

/** Compact reply line shown inside a waiting or refused Outbox item. */
export function OutboxReplyLine({ re }: { re: DraftReply }) {
  const isQuest = !!re.quest
  return (
    <div className="reply-quote outbox-reply">
      <span className="reply-quote-pill">
        <span className="reply-quote-who">{isQuest && re.text ? `${re.who}:` : re.who}</span>
        {re.text && <span className="reply-quote-text">{re.text}</span>}
      </span>
    </div>
  )
}

/** Line above the writing box showing what is being replied to, with a 44 px cancel button. */
export function ComposerReplyBar({ re, onCancel }: { re: DraftReply; onCancel: () => void }) {
  const isQuest = !!re.quest
  return (
    <div className="composer-reply" role="region" aria-label="Replying to">
      <ReplyIcon size={14} />
      <div className="composer-reply-body">
        <span className="composer-reply-who">{isQuest && re.text ? `${re.who}:` : re.who}</span>
        {re.text && <span className="composer-reply-text">{re.text}</span>}
      </div>
      <button
        type="button"
        className="icon-button reply-cancel"
        aria-label="Cancel reply"
        title="Cancel reply"
        onClick={onCancel}
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}

/** Desktop hover/focus toolbar rendered inside only the active .item. */
export function ItemActions({
  canReply,
  replyLabel,
  copyLabel,
  onReply,
  onCopy,
}: {
  canReply: boolean
  replyLabel: string
  copyLabel: string
  onReply: () => void
  onCopy: () => void
}) {
  return (
    <div className="msg-actions" role="group" aria-label="Message actions">
      {canReply && (
        <button type="button" className="msg-act" aria-label={replyLabel} title="Reply (R)" onClick={onReply}>
          <ReplyIcon size={14} />
          <span>Reply</span>
        </button>
      )}
      <button type="button" className="msg-act" aria-label={copyLabel} title="Copy (C)" onClick={onCopy}>
        <CopyIcon size={14} />
        <span>Copy</span>
      </button>
    </div>
  )
}

/** Phone long-press & selection action bar positioned over the bottom of the stream. Non-modal; steals neither focus nor selection. */
export function HoldBar({
  who,
  preview,
  canCite,
  citeLabel,
  onCite,
  onCitePointerDown,
  canReply,
  replyLabel,
  canCopy = true,
  copyLabel,
  onReply,
  onCopy,
}: {
  who: string
  preview?: string
  canCite?: boolean
  citeLabel?: string
  onCite?: () => void
  onCitePointerDown?: () => void
  canReply: boolean
  replyLabel: string
  canCopy?: boolean
  copyLabel: string
  onReply: () => void
  onCopy: () => void
}) {
  return (
    <div className="hold-bar" role="region" aria-label={`Actions for ${who}`}>
      <div className="hold-bar-head">
        <span className="hold-bar-who">{who}</span>
        {preview && <span className="hold-bar-preview">{preview}</span>}
      </div>
      <div className="hold-bar-buttons">
        {canCite && onCite && (
          <button
            type="button"
            className="hold-btn hold-btn-cite"
            aria-label={citeLabel || `Cite selected passage from ${who}`}
            onTouchStart={onCitePointerDown}
            onPointerDown={onCitePointerDown}
            onClick={onCite}
          >
            <CiteIcon size={16} />
            <span>Cite</span>
          </button>
        )}
        {canReply && (
          <button type="button" className="hold-btn hold-btn-reply" aria-label={replyLabel} onClick={onReply}>
            <ReplyIcon size={16} />
            <span>Reply</span>
          </button>
        )}
        {canCopy && (
          <button type="button" className="hold-btn hold-btn-copy" aria-label={copyLabel} onClick={onCopy}>
            <CopyIcon size={16} />
            <span>Copy</span>
          </button>
        )}
      </div>
    </div>
  )
}

export type CopyFeedback = { text: string; wrong?: boolean; seq: number }

/** Brief status toast and screen-reader announcement for Copy actions. */
export function CopyNotice({ feedback }: { feedback?: CopyFeedback }) {
  return (
    <div className="copy-live">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {feedback && !feedback.wrong ? feedback.text : ""}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
        {feedback?.wrong ? feedback.text : ""}
      </div>
      {feedback && (
        <div key={feedback.seq} className="copy-toast" data-wrong={feedback.wrong || undefined} aria-hidden="true">
          {feedback.text}
        </div>
      )}
    </div>
  )
}

export type JumpFeedback = { kind: "loading" | "gone" | "offline"; text: string; seq: number }

/** Quiet status pill and screen-reader announcement while fetching or reporting a missing reply target. */
export function JumpNotice({ feedback }: { feedback?: JumpFeedback }) {
  return (
    <div className="jump-live">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {feedback ? feedback.text : ""}
      </div>
      {feedback && (
        <div key={feedback.seq} className="jump-notice" data-kind={feedback.kind} aria-hidden="true">
          {feedback.text}
        </div>
      )}
    </div>
  )
}

const HOLD_MS = 450
const MOVE_PX = 10
const EXCLUDED_SELECTOR = "button, a, input, textarea, select, summary, audio, video, [contenteditable]"
const PICTURE_SELECTOR = ".shot img, .shots img, .md-pictures img, .msg .body img, .gchat-msg-body img"
const QUOTE_SELECTOR = ".reply-quote-btn"

function isPictureTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(PICTURE_SELECTOR)
}

function isReplyQuoteTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(QUOTE_SELECTOR)
}

function isExcludedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true
  if (isPictureTarget(target) || isReplyQuoteTarget(target)) return false
  return !!target.closest(EXCLUDED_SELECTOR)
}

/**
 * Touch long-press detection on stream items without blocking native text selection.
 * Never calls preventDefault on touchstart/touchmove/touchend; suppresses contextmenu only on pictures.
 * Survives pointercancel and contextmenu sent when mobile browsers begin text selection.
 */
export function useTouchHold({
  streamRef,
  scrollRef,
  chatKey,
}: {
  streamRef: React.RefObject<HTMLDivElement | null>
  scrollRef: React.RefObject<HTMLDivElement | null>
  chatKey: string
}) {
  const [heldKey, setHeldKey] = useState<string | undefined>()
  const openedAt = useRef(0)
  const lastTouchEndAt = useRef(0)
  const openedScrollTop = useRef(0)
  const openedItem = useRef<HTMLElement | null>(null)
  const openedItemTop = useRef(0)
  const awaitingRelease = useRef(false)
  const heldQuote = useRef(false)
  const suppressGestureClickUntil = useRef(0)

  const clearHold = () => {
    awaitingRelease.current = false
    heldQuote.current = false
    suppressGestureClickUntil.current = 0
    setHeldKey(undefined)
  }

  useEffect(() => {
    setHeldKey(undefined)
  }, [chatKey])

  useEffect(() => {
    const stream = streamRef.current
    const scroll = scrollRef.current
    if (!stream || !scroll) return

    type Pending = {
      key: string
      item: HTMLElement
      itemTop: number
      x: number
      y: number
      source: "touch" | "pointer"
      pointerId?: number
      isPicture: boolean
      timer: ReturnType<typeof setTimeout>
      triggered: boolean
    }
    let pending: Pending | undefined

    const cancelPending = () => {
      if (!pending) return
      clearTimeout(pending.timer)
      pending = undefined
    }

    const startPending = (
      target: EventTarget | null,
      x: number,
      y: number,
      source: "touch" | "pointer",
      pointerId?: number,
    ) => {
      if (isExcludedTarget(target)) return
      const item = (target as Element).closest<HTMLElement>(".gchat-item[data-item], .item[data-item]")
      const key = item?.dataset.item
      if (!item || !key) return
      cancelPending()
      const isPicture = isPictureTarget(target)
      const isQuote = isReplyQuoteTarget(target)
      const entry: Pending = {
        key,
        item,
        itemTop: item.getBoundingClientRect().top,
        x,
        y,
        source,
        pointerId,
        isPicture,
        triggered: false,
        timer: setTimeout(() => {
          entry.triggered = true
          openedAt.current = Date.now()
          openedScrollTop.current = scroll.scrollTop
          openedItem.current = entry.item
          openedItemTop.current = entry.item.getBoundingClientRect().top
          awaitingRelease.current = true
          heldQuote.current = isQuote
          setHeldKey(entry.key)
          pending = undefined
        }, HOLD_MS),
      }
      pending = entry
    }

    const onTouchStart = (e: TouchEvent) => {
      awaitingRelease.current = false
      heldQuote.current = false
      suppressGestureClickUntil.current = 0
      if (e.touches.length !== 1) {
        cancelPending()
        return
      }
      const t = e.touches[0]!
      startPending(e.target, t.clientX, t.clientY, "touch")
    }

    const onTouchMove = (e: TouchEvent) => {
      if (!pending || pending.source !== "touch") return
      if (e.touches.length !== 1) {
        cancelPending()
        return
      }
      const t = e.touches[0]!
      if (Math.hypot(t.clientX - pending.x, t.clientY - pending.y) > MOVE_PX) cancelPending()
    }

    const onTouchEnd = () => {
      lastTouchEndAt.current = Date.now()
      if (awaitingRelease.current) {
        awaitingRelease.current = false
        suppressGestureClickUntil.current = Date.now() + 450
      }
      if (pending?.source === "touch") cancelPending()
    }

    // Fallback for synthetic touch PointerEvents (when no TouchEvent fired). Never cancel on pointercancel.
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== "touch" || !e.isPrimary) return
      if (pending?.source === "touch") return
      awaitingRelease.current = false
      suppressGestureClickUntil.current = 0
      startPending(e.target, e.clientX, e.clientY, "pointer", e.pointerId)
    }

    const onPointerMove = (e: PointerEvent) => {
      if (!pending || pending.source !== "pointer" || e.pointerId !== pending.pointerId) return
      if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > MOVE_PX) cancelPending()
    }

    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === "touch" && awaitingRelease.current) {
        awaitingRelease.current = false
        suppressGestureClickUntil.current = Date.now() + 450
      }
      if (pending?.source === "pointer" && e.pointerId === pending.pointerId) cancelPending()
    }

    const onContextMenu = (e: MouseEvent) => {
      if (isPictureTarget(e.target)) e.preventDefault()
    }

    // Suppress the browser's synthetic click fired right after lifting the finger from the long-press itself
    // (critical when .hold-bar opens under the finger on the bottom-most message, or on <a class="shot"><img>).
    const onDocClickCapture = (e: MouseEvent) => {
      if (Date.now() < suppressGestureClickUntil.current) {
        const target = e.target as Element | null
        if (target?.closest(".hold-bar") || isPictureTarget(target) || (heldQuote.current && isReplyQuoteTarget(target))) {
          e.preventDefault()
          e.stopPropagation()
          suppressGestureClickUntil.current = 0
          heldQuote.current = false
        }
      }
    }

    const onMouseDown = () => {
      // A real mouse press after a touch hold is a fresh user action, not a synthetic release click.
      if (Date.now() - lastTouchEndAt.current > 80) {
        suppressGestureClickUntil.current = 0
        heldQuote.current = false
      }
    }

    const onScroll = () => {
      if (pending) {
        // Ignore anchored prepends (e.g. deferred opening rows) that keep the pressed item still on screen.
        const moved = !pending.item.isConnected || Math.abs(pending.item.getBoundingClientRect().top - pending.itemTop) > MOVE_PX
        if (moved) cancelPending()
      }
      if (awaitingRelease.current || Date.now() - openedAt.current < 250) {
        openedScrollTop.current = scroll.scrollTop
        if (openedItem.current?.isConnected) openedItemTop.current = openedItem.current.getBoundingClientRect().top
        return
      }
      setHeldKey(prev => {
        if (!prev) return prev
        const moved = openedItem.current?.isConnected
          ? Math.abs(openedItem.current.getBoundingClientRect().top - openedItemTop.current) > 2
          : Math.abs(scroll.scrollTop - openedScrollTop.current) > 2
        return moved ? undefined : prev
      })
    }

    stream.addEventListener("touchstart", onTouchStart, { passive: true })
    stream.addEventListener("touchmove", onTouchMove, { passive: true })
    stream.addEventListener("touchend", onTouchEnd, { passive: true })
    stream.addEventListener("pointerdown", onPointerDown, { passive: true })
    stream.addEventListener("pointermove", onPointerMove, { passive: true })
    stream.addEventListener("pointerup", onPointerUp, { passive: true })
    stream.addEventListener("contextmenu", onContextMenu)
    document.addEventListener("click", onDocClickCapture, true)
    document.addEventListener("mousedown", onMouseDown, true)
    scroll.addEventListener("scroll", onScroll, { passive: true })

    return () => {
      cancelPending()
      stream.removeEventListener("touchstart", onTouchStart)
      stream.removeEventListener("touchmove", onTouchMove)
      stream.removeEventListener("touchend", onTouchEnd)
      stream.removeEventListener("pointerdown", onPointerDown)
      stream.removeEventListener("pointermove", onPointerMove)
      stream.removeEventListener("pointerup", onPointerUp)
      stream.removeEventListener("contextmenu", onContextMenu)
      document.removeEventListener("click", onDocClickCapture, true)
      document.removeEventListener("mousedown", onMouseDown, true)
      scroll.removeEventListener("scroll", onScroll)
    }
  }, [streamRef, scrollRef, chatKey])

  // Dismiss hold bar on tap elsewhere or Escape.
  useEffect(() => {
    if (!heldKey) return

    const onOutsideTouch = (e: Event) => {
      const target = e.target as Element | null
      if (target?.closest(".hold-bar")) {
        // A fresh tap directly on the hold bar must always click through immediately.
        awaitingRelease.current = false
        suppressGestureClickUntil.current = 0
        return
      }
      setHeldKey(undefined)
    }

    const onOutsidePointer = (e: PointerEvent) => {
      if (e.pointerType === "touch") return
      const now = Date.now()
      if (now - openedAt.current < 150 || now - lastTouchEndAt.current < 500) return
      const target = e.target as Element | null
      if (target?.closest(".hold-bar")) return
      setHeldKey(undefined)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        awaitingRelease.current = false
        heldQuote.current = false
        suppressGestureClickUntil.current = 0
        setHeldKey(undefined)
      }
    }

    document.addEventListener("touchstart", onOutsideTouch, { capture: true, passive: true })
    document.addEventListener("pointerdown", onOutsidePointer, { capture: true, passive: true })
    window.addEventListener("keydown", onKeyDown, true)
    return () => {
      document.removeEventListener("touchstart", onOutsideTouch, true)
      document.removeEventListener("pointerdown", onOutsidePointer, true)
      window.removeEventListener("keydown", onKeyDown, true)
    }
  }, [heldKey])

  return { heldKey, setHeldKey, clearHold }
}
