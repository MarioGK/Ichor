/**
 * Fold-into-header quest update for workspace God chat only.
 * Renders out of normal document flow immediately below `.gchat-head` so header,
 * composer, scroll anchor, focus, draft, selection, and navigation stay put.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react"
import { feel } from "../../effects/feel.ts"
import {
  dismissGodCaption,
  expandGodCaption,
  subscribeGodCaption,
  type GodCaption,
} from "../../effects/god-caption.ts"
import { prefs, reducedMotion, subscribePrefs, watchDevice } from "../../effects/prefs.ts"
import { Icon } from "../../icons.tsx"
import { useLeader } from "../../live.ts"
import { injectStyleOnce } from "../../style-once.ts"
import { SigilFrame, type Tone } from "../kit.tsx"
import godCaptionCss from "./god-caption.css" with { type: "text" }

injectStyleOnce("chat-god-caption", godCaptionCss)

const FOLD_MS = 4000

function toneOfMoment(moment: string): Tone {
  switch (moment) {
    case "back":
    case "stuck":
    case "wound":
      return "bad"
    case "passed":
    case "delivered":
    case "live":
    case "healed":
    case "level":
    case "streak":
      return "done"
    case "asks":
      return "you"
    case "posted":
      return "calm"
    default:
      return "run"
  }
}

function beingStateOfTone(tone: Tone): "resting" | "working" | "fighting" | "won" {
  if (tone === "bad") return "fighting"
  if (tone === "done") return "won"
  if (tone === "calm") return "resting"
  return "working"
}

function useMotionSnapshot() {
  const [, setTick] = useState(0)
  useEffect(() => {
    const bump = () => setTick(t => t + 1)
    const offPrefs = subscribePrefs(bump)
    const offDevice = watchDevice(bump)
    return () => {
      offPrefs()
      offDevice()
    }
  }, [])
  return { strength: prefs().strength, still: reducedMotion() }
}

function keepComposerFocus(e: MouseEvent<HTMLButtonElement>) {
  const active = document.activeElement
  if (active instanceof HTMLElement && active.closest(".write, textarea, input, [contenteditable]")) {
    e.preventDefault()
  }
}

export function GodCaptionView({ projectId }: { projectId: string }) {
  const slotRef = useRef<HTMLDivElement>(null)
  const detailsId = useId()
  const { strength, still } = useMotionSnapshot()

  const [snap, setSnap] = useState<GodCaption | null>(null)
  useEffect(() => {
    setSnap(null)
    return subscribeGodCaption(projectId, next => setSnap(next))
  }, [projectId])

  const active = strength !== "none" && snap && snap.project === projectId ? snap : null
  const leader = useLeader(active?.leaderId)
  const hero = leader && leader.project === projectId ? leader : undefined

  // Announce each distinct caption id exactly once (ticks, fold, expand never re-announce).
  const [announced, setAnnounced] = useState<{ id: number; text: string } | null>(null)
  useEffect(() => {
    if (!active) {
      setAnnounced(prev => (prev ? null : prev))
      return
    }
    const text = active.text ? `${active.state}: ${active.text}` : active.state
    setAnnounced(prev => (prev?.id === active.id ? prev : { id: active.id, text }))
  }, [active?.id, active?.state, active?.text])

  // Keep the floating slot anchored right below `.gchat-head` inside the actual visual viewport.
  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || !active) return
    const chat = slot.closest(".gchat")
    const head = chat?.querySelector(".gchat-head") ?? null
    const vv = window.visualViewport

    const place = () => {
      const vvLeft = vv?.offsetLeft ?? 0
      const vvTop = vv?.offsetTop ?? 0
      const vvWidth = vv?.width ?? window.innerWidth
      const vvHeight = vv?.height ?? window.innerHeight
      const chatRect = chat?.getBoundingClientRect()
      const headRect = head?.getBoundingClientRect()
      const gutter = 8
      const top = Math.max(vvTop, headRect && headRect.height > 0 ? headRect.bottom + 4 : vvTop + gutter)
      const left = Math.max(vvLeft + gutter, chatRect ? chatRect.left + gutter : vvLeft + gutter)
      const right = Math.min(vvLeft + vvWidth - gutter, chatRect ? chatRect.right - gutter : vvLeft + vvWidth - gutter)
      const width = Math.max(0, right - left)

      let bottomLimit = vvTop + vvHeight
      const obstacles = document.querySelectorAll(".mn-phonebar, .tabbar, .gchat .write, .gchat .say")
      for (const el of obstacles) {
        if (slot.contains(el)) continue
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        if (r.right <= left || r.left >= right) continue
        if (r.top > top && r.top < bottomLimit) bottomLimit = r.top
      }
      const maxH = Math.max(44, bottomLimit - top - gutter)
      slot.style.setProperty("--god-cap-top", `${Math.round(top)}px`)
      slot.style.setProperty("--god-cap-left", `${Math.round(left)}px`)
      slot.style.setProperty("--god-cap-width", `${Math.round(width)}px`)
      slot.style.setProperty("--god-cap-max-h", `${Math.round(maxH)}px`)
    }

    place()
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : undefined
    if (ro) {
      if (head) ro.observe(head)
      if (chat) ro.observe(chat)
    }
    window.addEventListener("resize", place)
    window.addEventListener("scroll", place, true)
    vv?.addEventListener("resize", place)
    vv?.addEventListener("scroll", place)
    return () => {
      ro?.disconnect()
      window.removeEventListener("resize", place)
      window.removeEventListener("scroll", place, true)
      vv?.removeEventListener("resize", place)
      vv?.removeEventListener("scroll", place)
    }
  }, [active?.id, active?.folded, active?.expanded])

  const mode: "card" | "folded" | "details" = active
    ? (active.expanded ? "details" : active.folded ? "folded" : "card")
    : "card"
  const tone = active ? toneOfMoment(active.moment) : "run"
  const remaining = active ? Math.max(0, Math.min(1, 1 - active.elapsedMs / FOLD_MS)) : 0
  const questLabel = active?.questN !== undefined ? `#${active.questN}` : ""
  const toggleLabel = active
    ? `${active.state}${questLabel ? ` ${questLabel}` : ""} ${active.title}. ${active.expanded ? "Hide details" : "Show details"}`
    : ""
  const dismissLabel = active
    ? `Dismiss update${questLabel ? ` for quest ${questLabel}` : ""}`
    : ""

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!active || e.key !== "Escape") return
    e.stopPropagation()
    if (active.expanded) {
      expandGodCaption(active.id, false)
    } else {
      dismissGodCaption(active.id)
    }
  }

  return (
    <>
      <div className="god-cap-sr" role="status" aria-live="polite" aria-atomic="true">
        {announced?.text ?? ""}
      </div>
      <div ref={slotRef} className="god-cap-slot">
        {active && (
          <div
            className="god-cap"
            role="region"
            aria-label="Quest update"
            data-effect-caption=""
            data-quest={active.questId || undefined}
            data-moment={active.moment}
            data-god-caption={mode}
            data-tone={tone}
            data-paused={active.paused ? "true" : undefined}
            data-still={still ? "true" : undefined}
            onKeyDown={onKeyDown}
          >
            <button
              type="button"
              className="god-cap-toggle"
              data-god-caption-toggle=""
              aria-expanded={active.expanded}
              aria-controls={detailsId}
              aria-label={toggleLabel}
              onMouseDown={keepComposerFocus}
              onClick={e => {
                feel(active.expanded ? "close" : "open", { el: e.currentTarget })
                expandGodCaption(active.id, !active.expanded)
              }}
            >
              {mode !== "folded" && hero && (
                <span className="god-cap-portrait" aria-hidden="true">
                  <SigilFrame
                    kind="leader"
                    being={hero.avatar || hero.name}
                    beingState={beingStateOfTone(tone)}
                    level={hero.level}
                    tone={tone}
                    size={28}
                  />
                </span>
              )}
              <span className="god-cap-body" id={detailsId}>
                <span className="god-cap-meta">
                  <strong data-effect-state="">{active.state}</strong>
                  {questLabel && <span className="god-cap-num">{questLabel}</span>}
                  {mode === "card" && <span className="god-cap-title">{active.title}</span>}
                </span>
                {mode === "details" && (
                  <>
                    <span className="god-cap-title">{active.title}</span>
                    {active.text && <span className="god-cap-text" data-effect-text="">{active.text}</span>}
                  </>
                )}
              </span>
              {mode === "folded" && (
                <Icon name="down" size={14} className="god-cap-chev" />
              )}
            </button>
            <button
              type="button"
              className="god-cap-dismiss"
              data-god-caption-dismiss=""
              aria-label={dismissLabel}
              onMouseDown={keepComposerFocus}
              onClick={e => {
                feel("close", { el: e.currentTarget })
                dismissGodCaption(active.id)
              }}
            >
              <Icon name="close" size={16} />
            </button>
            {mode === "card" && (
              <div className="god-cap-countdown-track" aria-hidden="true">
                <div
                  className="god-cap-countdown"
                  data-god-caption-countdown=""
                  data-progress={remaining.toFixed(3)}
                  style={{ transform: `scaleX(${remaining})` }}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}
