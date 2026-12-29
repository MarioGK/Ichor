/**
 * Per-row hover/focus shell for chat stream items.
 * Isolates pointer hover and focus state to the single interacted row so moving
 * the cursor across a large conversation never re-renders ChatView or sibling rows.
 */
import { memo, useCallback, useEffect, useState, type FocusEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { ItemActions } from "../../reply.tsx"
import { messageActions } from "./message-actions.ts"
import type { ActionableEntry } from "./types.ts"

export type ChatRowShellProps = {
  entry: ActionableEntry
  itemRefs: RefObject<Map<string, HTMLDivElement>>
  className: string
  dataStream?: string
  dataMsg?: string
  dataAttached?: true
  dataFlash?: "true"
  held: boolean
  roving: boolean
  archived: boolean
  resetKey: string
  itemLabel: string
  replyLabel: string
  copyLabel: string
  onFocusItem: (key: string) => void
  onItemKeyDown: (it: ActionableEntry, e: KeyboardEvent<HTMLDivElement>) => void
  onStartReply: (it: ActionableEntry) => void
  onCopy: (it: ActionableEntry) => Promise<void>
  children: ReactNode
}

export const ChatRowShell = memo(function ChatRowShell({
  entry,
  itemRefs,
  className,
  dataStream,
  dataMsg,
  dataAttached,
  dataFlash,
  held,
  roving,
  archived,
  resetKey,
  itemLabel,
  replyLabel,
  copyLabel,
  onFocusItem,
  onItemKeyDown,
  onStartReply,
  onCopy,
  children,
}: ChatRowShellProps) {
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    setHovered(false)
    setFocused(false)
  }, [resetKey])

  const bindRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) {
      itemRefs.current.delete(entry.key)
      return
    }
    itemRefs.current.set(entry.key, el)
    if (entry.kind !== "quest") {
      messageActions.set(el, {
        reply: archived ? undefined : () => onStartReply(entry),
        copy: () => void onCopy(entry),
      })
    }
  }, [itemRefs, entry, archived, onStartReply, onCopy])

  const handleMouseEnter = useCallback(() => setHovered(true), [])
  const handleMouseLeave = useCallback(() => setHovered(false), [])
  const handleFocus = useCallback(() => {
    onFocusItem(entry.key)
    setFocused(true)
  }, [onFocusItem, entry.key])
  const handleBlur = useCallback((e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false)
  }, [])
  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    onItemKeyDown(entry, e)
  }, [onItemKeyDown, entry])
  const handleReply = useCallback(() => onStartReply(entry), [onStartReply, entry])
  const handleCopy = useCallback(() => void onCopy(entry), [onCopy, entry])

  const showTools = hovered || focused

  return (
    <div
      ref={bindRef}
      className={className}
      data-item={entry.key}
      data-stream={dataStream}
      data-msg={dataMsg}
      data-attached={dataAttached}
      data-held={held || undefined}
      data-flash={dataFlash}
      tabIndex={roving ? 0 : -1}
      aria-label={itemLabel}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      {showTools && (
        <ItemActions
          canReply={!archived}
          replyLabel={replyLabel}
          copyLabel={copyLabel}
          onReply={handleReply}
          onCopy={handleCopy}
        />
      )}
      {children}
    </div>
  )
})
