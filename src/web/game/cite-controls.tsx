/** Floating Cite button, standalone touch bar and comment bar outside the chat. */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { MAX_CITE_NOTE } from "../../cite.ts"
import { snippet } from "../../reply.ts"
import { citeLabel } from "../cite-label.ts"
import { go, Icon } from "../ui.tsx"
import { dismissAwayBar, useAwayBar, requestComposerFocus, useDraftCites, setEditingCiteKey, updateCiteNote, activeChatScope, subscribeScope, isFinePointer, useCiteSelection, pinCiteSelection, citeCurrentSelection, CiteIcon } from "../cite.tsx"
import { placeFloatButton } from "./cite-position.ts"

export function CiteControls({ floatRef }: { floatRef: React.RefObject<HTMLButtonElement | null> }) {
  const sel = useCiteSelection()
  const scope = useSyncExternalStore(subscribeScope, () => activeChatScope, () => undefined)
  const away = useAwayBar()
  const awayCites = useDraftCites(away?.chat ?? "")
  const touchBarRef = useRef<HTMLDivElement>(null)
  const awayInputRef = useRef<HTMLInputElement>(null)
  const [floatPos, setFloatPos] = useState<{ left: number; top: number } | undefined>()

  const showFloat = !!sel && sel.mode === "mouse" && !(scope?.archived && scope.chat === sel.chat)
  const showStandaloneTouch = !!sel && sel.mode === "touch" && !scope?.ownsTouchBar && !(scope?.archived && scope.chat === sel.chat)
  const awayCite = away && awayCites.length > 0
    ? (awayCites.find(c => c.key === away.key) ?? awayCites[awayCites.length - 1])
    : undefined
  const showAwayBar = !!away && !!awayCite && !scope && !showStandaloneTouch

  // Scroll the selected text clear of the standalone touch bar when it would otherwise overlap.
  useLayoutEffect(() => {
    if (!showStandaloneTouch || !sel) return
    const bar = touchBarRef.current
    if (!bar) return
    const barRect = bar.getBoundingClientRect()
    if (sel.rect.bottom <= barRect.top - 4) return
    const scroller = sel.sourceEl.closest<HTMLElement>(".gq-scroll, .ag-scroll, .scroller, main")
    if (scroller) scroller.scrollTop += Math.ceil(sel.rect.bottom - barRect.top + 16)
  }, [showStandaloneTouch, sel?.sourceEl, sel?.rect.bottom])

  // Focus the away bar comment input ONLY on fine-pointer desktop (never auto-focus on touch).
  useEffect(() => {
    if (!showAwayBar || !away?.focusComment || !isFinePointer()) return
    const input = awayInputRef.current
    if (!input) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }, [showAwayBar, away?.seq, away?.focusComment])

  useLayoutEffect(() => {
    if (!showFloat || !sel) {
      setFloatPos(undefined)
      return
    }
    const btn = floatRef.current
    const w = btn?.offsetWidth || 72
    const h = btn?.offsetHeight || 32
    const vw = window.visualViewport?.width ?? window.innerWidth
    const vh = window.visualViewport?.height ?? window.innerHeight
    setFloatPos(placeFloatButton(sel.rect, sel.endRect, sel.clientRects, w, h, vw, vh))
  }, [showFloat, sel])

  const selectionLabel = sel && citeLabel(sel.source)
  const citeAriaLabel = selectionLabel ? `Cite selected passage from ${selectionLabel}` : "Cite selected passage"

  return (
    <>
      {showFloat && sel && (
        <button
          ref={floatRef}
          type="button"
          className="cite-float"
          aria-label={citeAriaLabel}
          style={floatPos ? { left: floatPos.left, top: floatPos.top } : { left: Math.max(8, Math.round(sel.endRect.right - 72)), top: Math.round(sel.endRect.bottom + 8) }}
          onMouseDown={e => {
            e.preventDefault()
            pinCiteSelection()
          }}
          onPointerDown={() => pinCiteSelection()}
          onClick={() => citeCurrentSelection({ openComment: true, mode: "mouse" })}
        >
          <CiteIcon size={13} />
          <span>Cite</span>
        </button>
      )}

      {showStandaloneTouch && sel && (
        <div ref={touchBarRef} className="cite-touch-bar" role="region" aria-label="Cite selected passage">
          <div className="cite-touch-head">
            <span className="cite-touch-who">{selectionLabel || "Selected passage"}</span>
            <span className="cite-touch-preview">{snippet(sel.text, 70)}</span>
          </div>
          <button
            type="button"
            className="cite-touch-btn"
            aria-label={citeAriaLabel}
            onTouchStart={() => pinCiteSelection()}
            onPointerDown={() => pinCiteSelection()}
            onClick={() => citeCurrentSelection({ openComment: false, mode: "touch" })}
          >
            <CiteIcon size={16} />
            <span>Cite</span>
          </button>
        </div>
      )}

      {showAwayBar && away && awayCite && (() => {
        const isCut = awayCite.of !== undefined && awayCite.of > awayCite.text.length
        const goLabel = "Write to the God"
        return (
          <aside className="cite-away-bar" role="region" aria-label="Cited passage">
            <div className="cite-away-head">
              <CiteIcon size={13} />
              <span className="cite-away-passage" title={citeLabel(awayCite) || undefined}>
                {snippet(awayCite.text, 120)}
              </span>
              {isCut && <span className="cite-cut-tag">cut</span>}
              <button
                type="button"
                className="icon-button cite-away-close"
                aria-label="Close citation bar"
                title="Close"
                onClick={dismissAwayBar}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="cite-away-controls">
              <input
                ref={awayInputRef}
                type="text"
                className="cite-away-note"
                maxLength={MAX_CITE_NOTE}
                value={awayCite.note ?? ""}
                placeholder="Add a short comment…"
                aria-label="Comment on cited passage"
                enterKeyHint="done"
                onChange={e => updateCiteNote(away.chat, awayCite.key, e.target.value)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === "Enter" || e.key === "Escape") {
                    e.preventDefault()
                    e.stopPropagation()
                    e.currentTarget.blur()
                  }
                }}
              />
              <button
                type="button"
                className="cite-away-go"
                aria-label={`${goLabel} (${awayCites.length})`}
                onClick={() => {
                  const targetChat = away.chat
                  setEditingCiteKey(targetChat, undefined)
                  dismissAwayBar()
                  requestComposerFocus(targetChat)
                  go(`w/${targetChat}/chat`)
                }}
              >
                <span>{goLabel}</span>
                <span className="cite-away-count">{awayCites.length}</span>
              </button>
            </div>
          </aside>
        )
      })()}
    </>
  )
}
