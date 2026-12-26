/** Cited passages in drafts, outbox entries, sent messages and missing places. */
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { MAX_CITE_NOTE } from "../../cite.ts"
import { snippet } from "../../reply.ts"
import type { Cite } from "../../types.ts"
import type { DraftCite } from "../outbox.ts"
import { citeLabel, messageSourceAt, type CiteMessages } from "../cite-label.ts"
import { Icon } from "../ui.tsx"
import { citePointerKey, useDraftCites, useEditingCiteKey, setEditingCiteKey, updateCiteNote, removeCite, CiteIcon, type CiteTarget, GONE_OR_CHANGED_LINE } from "../cite.tsx"
import { Button } from "./kit.tsx"
import { openCite } from "./cite-jump.ts"

// ==========================================================================
// 7. COMPOSER CHIPS, OUTBOX CITES & SENT MESSAGE CITES
// ==========================================================================

const GONE_LINE = "This place is gone. This is what was cited."

/** Banner shown at the nearest surviving place (e.g. quest page) when a cited task, finding or passage is gone or has changed. */
export function CiteGoneBanner({
  cite,
  onClose,
}: {
  cite: CiteTarget
  onClose?: () => void
}) {
  return (
    <aside className="cite-gone-banner" role="status" aria-label="Cited passage is gone or has changed">
      <div className="cite-gone-banner-head">
        <CiteIcon size={14} />
        <span className="cite-gone-banner-line">{GONE_OR_CHANGED_LINE}</span>
        <button
          type="button"
          className="icon-button cite-gone-banner-close"
          aria-label="Close cited passage notice"
          onClick={onClose}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
      {cite.where && <p className="cite-gone-banner-where">{citeLabel(cite)}</p>}
      <blockquote className="cite-gone-banner-text">{cite.text}</blockquote>
      {cite.note && <p className="cite-gone-banner-note">{cite.note}</p>}
    </aside>
  )
}

/** Chips above the writing box: where, first words, `cut`, inline comment field (16px, <=500 chars), and >=44px cross. */
export function ComposerCites({
  chat,
  projectId,
  onReturnFocus,
}: {
  chat: string
  projectId?: string
  onReturnFocus?: () => void
}) {
  const cites = useDraftCites(chat)
  const editingKey = useEditingCiteKey(chat)
  const [goneKeys, setGoneKeys] = useState<ReadonlySet<string>>(() => new Set())
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Auto-size active comment textarea up to 3 lines.
  const activeNote = cites.find(c => c.key === editingKey)?.note ?? ""
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 84)}px`
  }, [editingKey, activeNote])

  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)

    // The keyboard can shrink the tray below the height of a single chip.
    const reveal = () => {
      if (document.activeElement === el) el.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(el)
    const tray = el.closest(".cite-tray")
    if (tray) observer.observe(tray)
    return () => observer.disconnect()
  }, [editingKey])

  if (!cites.length) return null

  const jumpChip = async (c: DraftCite, viaKeyboard: boolean) => {
    const res = await openCite(c, { viaKeyboard, projectId: c.project ?? projectId })
    if (res === "gone") {
      setGoneKeys(prev => {
        const next = new Set(prev)
        next.add(c.key)
        return next
      })
    } else {
      setGoneKeys(prev => {
        if (!prev.has(c.key)) return prev
        const next = new Set(prev)
        next.delete(c.key)
        return next
      })
    }
  }

  return (
    <ul className="cite-tray" aria-label="Cited passages">
      {cites.map(c => {
        const label = citeLabel(c)
        const isEditing = editingKey === c.key
        const isCut = c.of !== undefined && c.of > c.text.length
        const isGone = goneKeys.has(c.key)
        const preview = snippet(c.text, 96)
        return (
          <li key={c.key} className="cite-chip" data-editing={isEditing || undefined} data-gone={isGone || undefined}>
            <div className="cite-chip-top">
              <button
                type="button"
                className="cite-chip-jump"
                aria-label={`Jump to ${label || "cited passage"}`}
                onClick={e => void jumpChip(c, e.detail === 0)}
              >
                <CiteIcon size={13} />
                <span className="cite-chip-where">{label || "Cited passage"}</span>
                {isCut && <span className="cite-cut-tag">cut</span>}
              </button>
              <button
                type="button"
                className="icon-button cite-chip-remove"
                aria-label={`Remove citation from ${label || "passage"}`}
                title="Remove citation"
                onClick={() => removeCite(chat, c.key)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            {isGone ? (
              <div className="cite-gone-box" role="status">
                <p className="cite-gone-line">{GONE_LINE}</p>
                <p className="cite-gone-text">{c.text}</p>
              </div>
            ) : (
              <button
                type="button"
                className="cite-chip-body"
                aria-expanded={isEditing}
                aria-label={c.note ? `Edit comment for ${label || "citation"}` : `Add comment for ${label || "citation"}`}
                onClick={() => {
                  // One native activation (never a scroll). Mount and focus before the gesture ends.
                  flushSync(() => setEditingCiteKey(chat, isEditing ? undefined : c.key))
                }}
              >
                <span className="cite-chip-preview">{preview}</span>
                {!isEditing && c.note && <span className="cite-chip-note">{c.note}</span>}
              </button>
            )}

            {isEditing && (
              <div className="cite-note-wrap">
                <textarea
                  ref={inputRef}
                  className="cite-note-input"
                  rows={1}
                  maxLength={MAX_CITE_NOTE}
                  value={c.note ?? ""}
                  placeholder="Add a short comment…"
                  aria-label={`Comment on citation from ${label || "passage"}`}
                  enterKeyHint="done"
                  onChange={e => updateCiteNote(chat, c.key, e.target.value)}
                  onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditingCiteKey(chat, undefined)
                      onReturnFocus?.()
                    } else if (e.key === "Escape") {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditingCiteKey(chat, undefined)
                      onReturnFocus?.()
                    }
                  }}
                />
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** Compact cite lines shown inside a waiting or refused Outbox item. */
export function OutboxCites({ cites }: { cites: readonly DraftCite[] }) {
  if (!cites.length) return null
  return (
    <div className="outbox-cites" aria-label="Cited passages">
      {cites.map(c => (
        <div key={c.key} className="outbox-cite">
          <span className="outbox-cite-where">{citeLabel(c) || "Cited passage"}</span>
          <span className="outbox-cite-text">{snippet(c.text, 72)}</span>
          {c.note && <span className="outbox-cite-note">{c.note}</span>}
        </div>
      ))}
    </div>
  )
}

function SentCiteCard({
  cite,
  projectId,
}: {
  cite: Cite
  projectId?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const [gone, setGone] = useState(false)
  const passageRef = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    if (expanded || gone) return
    const el = passageRef.current
    if (!el) return
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 2)
    check()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [cite.text, expanded, gone])

  const isCut = cite.of !== undefined && cite.of > cite.text.length
  const showFull = expanded || gone
  const label = citeLabel(cite)

  const onJump = useCallback(async (viaKeyboard: boolean) => {
    const res = await openCite(cite, { viaKeyboard, projectId })
    if (res === "gone") {
      setGone(true)
      setExpanded(true)
    } else if (res === "reached") {
      setGone(false)
    }
  }, [cite, projectId])

  return (
    <div className="cite-card" data-gone={gone || undefined}>
      <button
        type="button"
        className="cite-card-main"
        aria-label={`Jump to ${label}: ${snippet(cite.text, 80)}`}
        onClick={e => void onJump(e.detail === 0)}
      >
        <span className="cite-card-head">
          <CiteIcon size={13} />
          <span className="cite-card-where">{label}</span>
          {isCut && <span className="cite-cut-tag">cut</span>}
        </span>
        <span
          ref={passageRef}
          className="cite-card-passage"
          data-full={showFull || undefined}
        >
          {cite.text}
        </span>
        {cite.note && <span className="cite-card-note">{cite.note}</span>}
      </button>

      {gone && (
        <p className="cite-gone-line" role="status">
          {GONE_LINE}
        </p>
      )}

      {!gone && (overflows || expanded) && (
        <Button feelKind={false}
          type="button"
          className="cite-more"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  )
}

/** Cited passages displayed on a sent message above its text and under the reply line. */
export const MessageCites = memo(function MessageCites({
  cites,
  messages,
  projectId,
}: {
  cites: readonly Cite[]
  messages?: CiteMessages
  projectId?: string
}) {
  if (!cites.length) return null
  return (
    <div className="cite-list" aria-label="Cited passages">
      {cites.map((c, i) => {
        const sourceAt = messageSourceAt(c, messages)
        const cite = sourceAt === undefined ? c : { ...c, sourceAt }
        return <SentCiteCard key={`${citePointerKey(c)}-${i}`} cite={cite} projectId={projectId} />
      })}
    </div>
  )
})
