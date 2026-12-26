/**
 * Viewport-aware NeedsBar, DayMark calendar boundary, and Attachment wrapper.
 */
import { memo, useEffect, useMemo, useState, type RefObject } from "react"
import type { Media } from "../../../types.ts"
import { needsLabel } from "../../counts.ts"
import { feel } from "../../effects/feel.ts"
import { FileAttachment } from "../../filecard.tsx"
import { day } from "../../ui.tsx"
import type { QuestRunEntry } from "../../voice-message.tsx"
import { Glyph } from "../kit.tsx"
import type { GoldItem } from "./stream.tsx"

/**
 * Tracks which gold items are currently NOT visible on screen inside `scrollRef` using native IntersectionObserver
 * (zero forced getBoundingClientRect reflows during scroll).
 * NeedsBar receives only off-screen items so it disappears whenever the gold question/quest itself is in view.
 */
export function useOffscreenGold(
  scrollRef: RefObject<HTMLDivElement | null>,
  items: readonly GoldItem[],
): GoldItem[] {
  const [visibleIds, setVisibleIds] = useState<ReadonlySet<string>>(() => new Set())
  const itemsKey = items.map(i => i.id).join("|")

  useEffect(() => {
    const root = scrollRef.current
    if (!root || !items.length || typeof IntersectionObserver === "undefined") {
      setVisibleIds(new Set())
      return
    }

    const byEl = new Map<Element, string>()
    const visible = new Set<string>()
    let dirty = false

    const flush = () => {
      if (!dirty) return
      dirty = false
      setVisibleIds(prev => {
        if (prev.size === visible.size && [...prev].every(x => visible.has(x))) return prev
        return new Set(visible)
      })
    }

    const io = new IntersectionObserver(
      entries => {
        for (const e of entries) {
          const id = byEl.get(e.target)
          if (!id) continue
          const isIn = e.isIntersecting && e.intersectionRatio >= 0.2
          if (isIn && !visible.has(id)) {
            visible.add(id)
            dirty = true
          } else if (!isIn && visible.has(id)) {
            visible.delete(id)
            dirty = true
          }
        }
        flush()
      },
      { root, threshold: [0, 0.2, 0.5] },
    )

    const attach = () => {
      // Remove disconnected targets first so unmounted windowed items count as offscreen.
      for (const [el, id] of byEl) {
        if (!el.isConnected) {
          io.unobserve(el)
          byEl.delete(el)
          if (visible.delete(id)) dirty = true
        }
      }
      for (const it of items) {
        const sel = it.targetType === "quest"
          ? `[data-quest="${CSS.escape(it.targetId)}"]`
          : `[data-msg="${CSS.escape(it.targetId)}"]`
        const el = root.querySelector(sel)
        if (el && !byEl.has(el)) {
          byEl.set(el, it.id)
          io.observe(el)
        }
      }
      flush()
    }

    let reattachTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleAttach = () => {
      if (reattachTimer !== undefined) clearTimeout(reattachTimer)
      reattachTimer = setTimeout(() => {
        reattachTimer = undefined
        attach()
      }, 120)
    }

    attach()
    root.addEventListener("scroll", scheduleAttach, { passive: true })

    return () => {
      if (reattachTimer !== undefined) clearTimeout(reattachTimer)
      root.removeEventListener("scroll", scheduleAttach)
      io.disconnect()
    }
  }, [scrollRef, itemsKey])

  return useMemo(() => items.filter(it => !visibleIds.has(it.id)), [items, visibleIds])
}

/** Self-contained viewport-aware NeedsBar: isolates IntersectionObserver state so scrolling never re-renders the chat stream. */
export const OffscreenNeedsBar = memo(function OffscreenNeedsBar({
  scrollRef,
  items,
  total,
  onJump,
  className,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  items: readonly GoldItem[]
  /** Total needs-you count for this chat from src/web/counts.ts (scope.needsYou). */
  total?: number
  onJump: (item: GoldItem) => void
  className?: string
}) {
  const offscreen = useOffscreenGold(scrollRef, items)
  return <NeedsBar items={offscreen} total={total ?? items.length} onJump={onJump} className={className} />
})

export type NeedsBarProps = {
  items: readonly GoldItem[]
  /** Shared total from src/web/counts.ts (scope.needsYou) so the gold badge always matches every other page even when some items are on screen. */
  total?: number
  onJump: (item: GoldItem) => void
  className?: string
}

export const NeedsBar = memo(function NeedsBar({ items, total, onJump, className }: NeedsBarProps) {
  const [idx, setIdx] = useState(0)
  const safeIdx = items.length ? idx % items.length : 0
  const current = items[safeIdx]

  if (!current || (total !== undefined && total <= 0)) return null

  const badgeFull = total !== undefined ? needsLabel(total) : "Needs you"
  const position = `${safeIdx + 1} of ${items.length} off screen`
  const action = current.kind === "ask" ? "Answer" : current.kind === "unread" ? "Open" : "Jump"

  return (
    <div className={`gchat-needs-bar${className ? ` ${className}` : ""}`} role="region" aria-label="Waiting for you">
      <span className="gchat-needs-badge" aria-label={badgeFull}>
        <Glyph name="you" size={12} />
        <span className="gchat-needs-badge-full">{badgeFull}</span>
        {total !== undefined && (
          <span className="gchat-needs-badge-short" aria-hidden="true">{total}</span>
        )}
      </span>
      <div className="gchat-needs-copy">
        <span className="gchat-needs-label">{current.label}</span>
      </div>
      <div className="gchat-needs-controls">
        {items.length > 1 && (
          <button
            type="button"
            className="gchat-needs-step"
            aria-label={`Next item (currently ${position})`}
            onClick={e => {
              feel("switch", { el: e.currentTarget })
              const next = (safeIdx + 1) % items.length
              setIdx(next)
              onJump(items[next]!)
            }}
          >
            <Glyph name="down" size={16} />
          </button>
        )}
        <button
          type="button"
          className="gchat-needs-btn"
          aria-label={`${action}: ${current.label} (${position})`}
          onClick={e => {
            feel("open", { el: e.currentTarget })
            onJump(current)
          }}
        >
          <span>{action}</span>
          <Glyph name="next" size={13} />
        </button>
      </div>
    </div>
  )
})

export type DayMarkProps = {
  at: number
  count?: number
  className?: string
}

export const DayMark = memo(function DayMark({ at, count, className }: DayMarkProps) {
  return (
    <div className={`gchat-day${className ? ` ${className}` : ""}`} role="separator" aria-label={day(at)}>
      <span className="gchat-day-pill">
        <span className="gchat-day-diamond" aria-hidden="true" />
        <span>{day(at)}</span>
        {count !== undefined && count > 0 && <span>· {count}</span>}
      </span>
    </div>
  )
})

export function Attachment({
  id,
  media,
  messageText,
  wentLine,
  onMark,
  questRuns,
}: {
  id: string
  media?: Media
  messageText?: string
  wentLine?: string
  onMark?: (file: File) => true | string | Promise<true | string>
  questRuns?: readonly QuestRunEntry[]
}) {
  return <FileAttachment id={id} media={media} messageText={messageText} wentLine={wentLine} questRuns={questRuns} onMark={onMark} />
}
