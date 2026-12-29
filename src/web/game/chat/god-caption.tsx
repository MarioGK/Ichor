/**
 * Dismissible quest update for workspace God chat only: Fold into header (default)
 * or Side flag (per-user preference). Both float below the header so the composer,
 * scroll anchor, focus, draft, selection, and navigation stay put.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react"
import { feel } from "../../effects/feel.ts"
import {
  dismissGodCaption,
  expandGodCaption,
  subscribeGodCaption,
  type GodCaption,
} from "../../effects/god-caption.ts"
import { prefs, reducedMotion, subscribePrefs, watchDevice } from "../../effects/prefs.ts"
import { Icon, type IconName } from "../../icons.tsx"
import { useLeader, useMe } from "../../live.ts"
import { injectStyleOnce } from "../../style-once.ts"
import { SigilFrame, type Tone } from "../kit.tsx"
import godCaptionCss from "./god-caption.css" with { type: "text" }

injectStyleOnce("chat-god-caption", godCaptionCss)

const FOLD_MS = 4000
const SWIPE_INTENT_PX = 10
const SWIPE_DISMISS_MIN_PX = 56
const SWIPE_SUPPRESS_MS = 400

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

function captionIconName(moment: string, state: string): IconName {
  switch (state) {
    case "Angel review":
      return "judge"
    case "Queued":
      return "quests"
    case "Planning":
      return "next"
    case "Working":
      return moment === "back" || moment === "wound" ? "repair" : "now"
    case "Plan approval requested":
    case "Release approval requested":
    case "Question requested":
    case "Permission needed":
      return "you"
    case "Finishing":
      return "upload"
    case "Going live":
    case "Delivered":
      return "live"
    case "Passed":
    case "Done":
      return "check"
    case "Paused":
      return "pause"
    case "Stopped":
      return "stop"
    case "Waiting":
      return "clock"
    case "Looking":
      return "search"
    case "Broken":
    case "Stuck":
      return "alert"
    case "Joined":
      return "link"
    case "Taken back":
      return "undo"
  }
  switch (moment) {
    case "posted":
      return "quests"
    case "judge":
      return "judge"
    case "back":
    case "wound":
      return "repair"
    case "asks":
      return "you"
    case "passed":
    case "healed":
    case "task":
    case "vein":
      return "check"
    case "delivered":
    case "live":
      return "live"
    case "level":
    case "streak":
      return "trophy"
    case "stuck":
      return "alert"
    default:
      return "now"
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
  const [crowdedId, setCrowdedId] = useState<number>()
  const countdown = useRef<HTMLDivElement>(null)
  const deadline = useRef<{ snap: GodCaption; end: number } | null>(null)
  const previous = useRef<{ id: number; rect: DOMRect } | null>(null)
  const swipe = useRef<{
    id: number
    pointerId: number
    startX: number
    startY: number
    dx: number
    active: boolean
    cancelled: boolean
  } | null>(null)
  const suppressClick = useRef<number | null>(null)
  const suppressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const detailsId = useId()
  const { strength, still } = useMotionSnapshot()
  const style = useMe()?.godCaptionStyle === "flag" ? "flag" : "fold"

  const [snap, setSnap] = useState<GodCaption | null>(null)
  useEffect(() => {
    setSnap(null)
    return subscribeGodCaption(projectId, next => setSnap(next))
  }, [projectId])

  useEffect(() => () => clearTimeout(suppressTimer.current), [])

  const active = strength !== "none" && snap && snap.project === projectId ? snap : null
  const crowded = !!active && crowdedId === active.id
  const leader = useLeader(active?.leaderId)
  const hero = leader && leader.project === projectId ? leader : undefined
  const mode: "card" | "folded" | "flag" | "details" = active
    ? (active.expanded
      ? "details"
      : crowded
        ? "folded"
        : style === "flag"
          ? "flag"
          : active.folded
            ? "folded"
            : "card")
    : "card"

  // The queue publishes phase changes, not animation frames. Resume from its
  // foreground time on each change, without a second timer driving the fold.
  useLayoutEffect(() => {
    const line = countdown.current
    if (!active) return
    // WebKit can suspend animation frames while the foreground clock runs.
    // Sample the deadline on a timer so delayed ticks never accumulate drift.
    const remaining = FOLD_MS - active.elapsedMs
    // A resize can move the same update into and out of the header.
    if (deadline.current?.snap !== active) deadline.current = { snap: active, end: performance.now() + remaining }
    if (!line || mode !== "card") return
    const { end } = deadline.current
    let timer: ReturnType<typeof setTimeout> | undefined
    const draw = (left: number) => {
      line.style.transform = `scaleX(${left / FOLD_MS})`
      if (!active.paused && !still && left > 0) timer = setTimeout(tick, 1000 / 60)
    }
    const tick = () => draw(Math.max(0, end - performance.now()))
    if (active.paused || still) draw(remaining)
    else tick()
    return () => clearTimeout(timer)
  }, [active, still, crowded, mode])

  // Measure both ends of the fold in viewport coordinates, and switch folded
  // status text to icon + quest number whenever full text would truncate.
  useLayoutEffect(() => {
    const slot = slotRef.current
    const card = slot?.querySelector<HTMLElement>(".god-cap")
    if (!slot || !active || !card) {
      previous.current = null
      return
    }
    if (mode === "folded") {
      const start = previous.current
      previous.current = null
      if (!still && style === "fold" && start?.id === active.id) {
        const end = slot.getBoundingClientRect()
        const { rect } = start
        card.style.setProperty("--god-cap-from",
          `translate(${rect.left - end.left}px, ${rect.top - end.top}px) scale(${rect.width / card.offsetWidth}, ${rect.height / card.offsetHeight})`)
      }
      const stateEl = card.querySelector<HTMLElement>("[data-effect-state]")
      const meta = card.querySelector<HTMLElement>(".god-cap-meta")
      const checkFit = () => {
        if (!stateEl) return
        card.removeAttribute("data-compact")
        const stateFits = stateEl.scrollWidth <= stateEl.clientWidth + 1
        const metaFits = !meta || meta.scrollWidth <= meta.clientWidth + 1
        if (!stateFits || !metaFits) card.setAttribute("data-compact", "")
      }
      checkFit()
      const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(checkFit) : undefined
      if (ro) {
        ro.observe(slot)
        const head = slot.closest(".gchat-head")
        if (head) ro.observe(head)
      }
      window.addEventListener("resize", checkFit)
      return () => {
        ro?.disconnect()
        window.removeEventListener("resize", checkFit)
      }
    }
    card.removeAttribute("data-compact")
    const chat = slot.closest(".gchat")
    const head = chat?.querySelector(".gchat-head") ?? null
    const stream = chat?.querySelector(".chat")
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

      // The scrollport clips rows on both ends. Never walk past the
      // composer or phone bar looking for another gap.
      const pane = stream?.getBoundingClientRect()
      top = Math.max(top, (pane?.top ?? vvTop) + 4)
      let bottomLimit = Math.min(vvTop + vvHeight, pane?.bottom ?? Infinity)
      for (const el of document.querySelectorAll(".mn-phonebar, .tabbar, .gchat .say")) {
        const r = el.getBoundingClientRect()
        if (r.width && r.height && r.right > left && r.left < right) bottomLimit = Math.min(bottomLimit, r.top)
      }
      const cardLeft = Math.max(left, right - 28 * parseFloat(getComputedStyle(document.documentElement).fontSize))
      const boxes = Array.from(chat?.querySelectorAll(
        ".gchat-needs-bar, .scroller :is(textarea, input, button, a[href], select, summary, [contenteditable=true])",
      ) ?? [], el => el.getBoundingClientRect())
        .filter(r => r.width && r.height && r.right > cardLeft && r.left < right && r.bottom > top && r.top < bottomLimit)
        .sort((a, b) => a.top - b.top)
      const minimum = mode === "details" ? 46 : mode === "flag" ? 48 : 64
      for (const r of boxes) {
        if (r.top >= Math.ceil(top) + minimum + gutter) {
          bottomLimit = r.top
          break
        }
        top = Math.max(top, r.bottom + 4)
      }
      const maxH = Math.floor(bottomLimit - Math.ceil(top) - gutter)
      if (maxH < minimum || width < 92) {
        previous.current = null
        setCrowdedId(active.id)
        return
      }
      setCrowdedId(undefined)
      slot.style.setProperty("--god-cap-top", `${Math.ceil(top)}px`)
      slot.style.setProperty("--god-cap-left", `${Math.round(left)}px`)
      slot.style.setProperty("--god-cap-width", `${Math.round(width)}px`)
      slot.style.setProperty("--god-cap-max-h", `${Math.round(maxH)}px`)
      previous.current = mode === "card" ? {
        id: active.id,
        rect: new DOMRect(right - card.offsetWidth, top, card.offsetWidth, card.offsetHeight),
      } : null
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
  }, [active?.id, active?.folded, active?.expanded, active?.state, active?.questN, mode, style, still, crowded])

  const tone = active ? toneOfMoment(active.moment) : "run"
  const stateIcon = active ? captionIconName(active.moment, active.state) : "now"
  const questLabel = active?.questN !== undefined ? `#${active.questN}` : ""
  const toggleLabel = active
    ? `${active.state}${questLabel ? ` ${questLabel}` : ""} ${active.title}. ${active.expanded ? "Hide details" : "Show details"}`
    : ""
  const dismissLabel = active
    ? `Dismiss update${questLabel ? ` for quest ${questLabel}` : ""}`
    : ""

  const armSuppressClick = (id: number) => {
    suppressClick.current = id
    clearTimeout(suppressTimer.current)
    suppressTimer.current = setTimeout(() => { suppressClick.current = null }, SWIPE_SUPPRESS_MS)
  }

  const resetSwipeStyle = (el: HTMLElement) => {
    el.removeAttribute("data-swiping")
    el.style.transform = ""
    el.style.opacity = ""
  }

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!active || mode !== "flag" || !e.isPrimary) return
    if (e.pointerType === "mouse" && e.button !== 0) return
    swipe.current = {
      id: active.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dx: 0,
      active: false,
      cancelled: false,
    }
  }

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const s = swipe.current
    if (!s || s.pointerId !== e.pointerId || s.cancelled || !active || s.id !== active.id || mode !== "flag") return
    const dx = e.clientX - s.startX
    const dy = e.clientY - s.startY
    if (!s.active) {
      if (Math.abs(dy) > SWIPE_INTENT_PX && Math.abs(dy) >= Math.abs(dx)) {
        s.cancelled = true
        return
      }
      if (dx > SWIPE_INTENT_PX && Math.abs(dx) > Math.abs(dy) * 1.2) {
        s.active = true
        e.currentTarget.setAttribute("data-swiping", "true")
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
        } catch {
          // Pointer capture may be unavailable for synthetic events.
        }
      } else {
        return
      }
    }
    s.dx = Math.max(0, dx)
    e.currentTarget.style.transform = `translateX(${s.dx}px)`
    e.currentTarget.style.opacity = String(Math.max(0.25, 1 - s.dx / 120))
  }

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const s = swipe.current
    if (!s || s.pointerId !== e.pointerId) return
    swipe.current = null
    resetSwipeStyle(e.currentTarget)
    if (!s.active) return
    armSuppressClick(s.id)
    const threshold = Math.min(SWIPE_DISMISS_MIN_PX, e.currentTarget.offsetWidth * 0.4)
    if (active && s.id === active.id && s.dx >= threshold) {
      feel("close", { el: e.currentTarget })
      dismissGodCaption(s.id)
    }
  }

  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    const s = swipe.current
    if (!s || s.pointerId !== e.pointerId) return
    swipe.current = null
    resetSwipeStyle(e.currentTarget)
    if (s.active) armSuppressClick(s.id)
  }

  const consumeSuppressedClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (suppressClick.current !== active?.id) return false
    suppressClick.current = null
    clearTimeout(suppressTimer.current)
    e.preventDefault()
    e.stopPropagation()
    return true
  }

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
      {/* The shared caption log announces the full text once, independently of folds. */}
      <div ref={slotRef} className="god-cap-slot">
        {active && (
          <div
            className="god-cap"
            role="region"
            aria-label="Quest update"
            data-effect-caption=""
            data-quest={active.questId || undefined}
            data-moment={active.moment}
            data-occurrence={active.occurrence}
            data-god-caption={mode}
            data-god-header={mode === "folded" || crowded ? "" : undefined}
            data-crowded={crowded ? "" : undefined}
            data-tone={tone}
            data-paused={active.paused ? "true" : undefined}
            data-still={still ? "true" : undefined}
            onKeyDown={onKeyDown}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
          >
            <button
              type="button"
              className="god-cap-toggle"
              data-god-caption-toggle=""
              aria-expanded={active.expanded}
              aria-controls={detailsId}
              aria-describedby={active.expanded && active.text ? `${detailsId}-text` : undefined}
              aria-label={toggleLabel}
              onMouseDown={keepComposerFocus}
              onClick={e => {
                if (consumeSuppressedClick(e)) return
                feel(active.expanded ? "close" : "open", { el: e.currentTarget })
                expandGodCaption(active.id, !active.expanded)
              }}
            >
              {mode === "card" || mode === "details" ? (
                hero && !crowded && (
                  <span className="god-cap-portrait" aria-hidden="true">
                    <SigilFrame
                      kind="leader"
                      being={hero.avatar || hero.name}
                      wearer={hero.id}
                      beingState={beingStateOfTone(tone)}
                      level={hero.level}
                      tone={tone}
                      size={28}
                    />
                  </span>
                )
              ) : null}
              <span className="god-cap-body" id={detailsId}>
                {mode === "folded" && <span className="god-cap-workspace">{workspace}</span>}
                <span className="god-cap-meta">
                  {(mode === "folded" || mode === "flag") && (
                    <span className="god-cap-state-icon" aria-hidden="true">
                      <Icon name={stateIcon} size={mode === "flag" ? 16 : 14} />
                    </span>
                  )}
                  <strong
                    data-effect-state=""
                    className={mode === "flag" ? "sr-only" : undefined}
                  >
                    {active.state}
                  </strong>
                  {questLabel && <span className="god-cap-num">{questLabel}</span>}
                  {mode === "card" && <span className="god-cap-title">{active.title}</span>}
                </span>
                {mode === "details" && (
                  <>
                    <span className="god-cap-title">{active.title}</span>
                    {active.text && <span id={`${detailsId}-text`} className="god-cap-text" data-effect-text="">{active.text}</span>}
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
                if (consumeSuppressedClick(e)) return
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
                />
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}
