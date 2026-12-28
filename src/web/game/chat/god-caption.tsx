/**
 * Fold-into-header quest update for workspace God chat only.
 * The card floats below the header and folds into its identity row so the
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

export function GodCaptionView({ projectId, workspace }: { projectId: string; workspace: string }) {
  const slotRef = useRef<HTMLDivElement>(null)
  const countdown = useRef<HTMLDivElement>(null)
  const previous = useRef<{ id: number; rect: DOMRect } | null>(null)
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

  // The queue publishes phase changes, not animation frames. Resume from its
  // foreground time on each change, without a second timer driving the fold.
  useLayoutEffect(() => {
    const line = countdown.current
    if (!line || !active || active.paused || still) return
    const animation = line.animate(
      [{ transform: `scaleX(${1 - active.elapsedMs / FOLD_MS})` }, { transform: "scaleX(0)" }],
      { duration: FOLD_MS - active.elapsedMs, fill: "forwards" },
    )
    return () => animation.cancel()
  }, [active, still])

  // Measure both ends of the fold in viewport coordinates.
  useLayoutEffect(() => {
    const slot = slotRef.current
    const card = slot?.querySelector<HTMLElement>(".god-cap")
    if (!slot || !active || !card) {
      previous.current = null
      return
    }
    if (active.folded && !active.expanded) {
      const start = previous.current
      previous.current = null
      if (!still && start?.id === active.id) {
        const end = slot.getBoundingClientRect()
        const { rect } = start
        card.style.setProperty("--god-cap-from",
          `translate(${rect.left - end.left}px, ${rect.top - end.top}px) scale(${rect.width / card.offsetWidth}, ${rect.height / card.offsetHeight})`)
      }
      return
    }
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
      let top = Math.max(vvTop, (headRect?.bottom ?? vvTop) + 4)
      const left = Math.max(vvLeft + gutter, chatRect ? chatRect.left + gutter : vvLeft + gutter)
      const right = Math.min(vvLeft + vvWidth - gutter, chatRect ? chatRect.right - gutter : vvLeft + vvWidth - gutter)
      const width = Math.max(0, right - left)

      let bottomLimit = vvTop + vvHeight
      const obstacles = document.querySelectorAll(
        ".mn-phonebar, .tabbar, .gchat .say, .gchat-needs-bar, .gchat .chat :is(textarea, input, button, [contenteditable=true])",
      )
      const cardLeft = right - card.offsetWidth
      const boxes = Array.from(obstacles, el => el.getBoundingClientRect())
        .filter(r => r.width && r.height && r.right > cardLeft && r.left < right)
        .sort((a, b) => a.top - b.top)
      for (const r of boxes) {
        if (r.bottom <= top || r.top >= bottomLimit) continue
        if (r.top >= top + 48 + gutter) {
          bottomLimit = r.top
          break
        }
        top = r.bottom + 4
      }
      const maxH = Math.max(48, bottomLimit - top - gutter)
      slot.style.setProperty("--god-cap-top", `${Math.round(top)}px`)
      slot.style.setProperty("--god-cap-left", `${Math.round(left)}px`)
      slot.style.setProperty("--god-cap-width", `${Math.round(width)}px`)
      slot.style.setProperty("--god-cap-max-h", `${Math.round(maxH)}px`)
      previous.current = {
        id: active.id,
        rect: new DOMRect(right - card.offsetWidth, top, card.offsetWidth, card.offsetHeight),
      }
    }

    place()
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : undefined
    if (ro) {
      if (head) ro.observe(head)
      if (chat) ro.observe(chat)
      chat?.querySelectorAll(".scroller, .gchat-stream, .say").forEach(el => ro.observe(el))
      ro.observe(card)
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
  }, [active?.id, active?.folded, active?.expanded, still])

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
    e.preventDefault()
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
                {mode === "folded" && <span className="god-cap-workspace">{workspace}</span>}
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
                  ref={countdown}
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
