/**
 * Dismissible quest update for workspace God chat only: Fold into header (A, default)
 * or Side flag (E, per-user preference). Both float below the header so the composer,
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
import { godCaptionCopy, type GodCaptionCopyInput } from "./god-caption-copy.ts"
import godCaptionCss from "./god-caption.css" with { type: "text" }

injectStyleOnce("chat-god-caption", godCaptionCss)

const FOLD_MS = 4000
const EXIT_MS = 190
const GUTTER_PX = 9
const SWIPE_INTENT_PX = 10
const SWIPE_DISMISS_MIN_PX = 56
const SWIPE_SUPPRESS_MS = 400

function toneOfMoment(moment: string, state: string): Tone {
  if (state === "Plan approval requested" || state === "Release approval requested" ||
      state === "Question requested" || state === "Permission needed") return "you"
  if (state === "Broken" || state === "Stuck" || state === "Paused" || state === "Stopped") return "bad"
  if (state === "Delivered" || state === "Passed") return "done"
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
  // The header has a different layout. Retain the untransformed flag footprint
  // while it is there so a scroll can restore it without a trial render.
  const flagWidth = useRef(0)
  const [crowdedId, setCrowdedId] = useState<number>()
  const [exitingId, setExitingId] = useState<number>()
  const exitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const countdown = useRef<HTMLDivElement>(null)
  const deadline = useRef<{ id: number; elapsed: number; paused: boolean; end: number } | null>(null)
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

  useEffect(() => () => {
    clearTimeout(suppressTimer.current)
    clearTimeout(exitTimer.current)
  }, [])

  const active = strength !== "none" && snap && snap.project === projectId ? snap : null

  // Cancel any pending exit animation if a new arrival replaces the old identity.
  useEffect(() => {
    if (exitingId !== undefined && active?.id !== exitingId) {
      clearTimeout(exitTimer.current)
      exitTimer.current = undefined
      setExitingId(undefined)
    }
  }, [active?.id, exitingId])

  const exiting = !!active && exitingId === active.id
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

  const dismissWithExit = (id: number) => {
    if (exitingId === id) return
    if (still) {
      dismissGodCaption(id)
      return
    }
    setExitingId(id)
    clearTimeout(exitTimer.current)
    exitTimer.current = setTimeout(() => {
      exitTimer.current = undefined
      setExitingId(undefined)
      dismissGodCaption(id)
    }, EXIT_MS)
  }

  // The queue publishes phase changes, not animation frames. Resume from its
  // foreground time on each change, without a second timer driving the fold.
  useLayoutEffect(() => {
    const line = countdown.current
    if (!active) return
    // WebKit can suspend animation frames while the foreground clock runs.
    // Sample the deadline on a timer so delayed ticks never accumulate drift.
    const remaining = Math.max(0, FOLD_MS - active.elapsedMs)
    let phase = deadline.current
    // Preserve remaining time across crowding/resize without restarting elapsedMs.
    if (!phase || phase.id !== active.id || phase.elapsed !== active.elapsedMs || phase.paused !== active.paused) {
      phase = { id: active.id, elapsed: active.elapsedMs, paused: active.paused, end: performance.now() + remaining }
      deadline.current = phase
    }
    if (!line || mode !== "card") return
    const { end } = phase
    let timer: ReturnType<typeof setTimeout> | undefined
    const draw = (left: number) => {
      line.style.transform = `scaleX(${Math.max(0, Math.min(1, left / FOLD_MS))})`
      if (!active.paused && !still && !exiting && left > 0) timer = setTimeout(tick, 1000 / 60)
    }
    const tick = () => draw(Math.max(0, end - performance.now()))
    if (active.paused || still || exiting) draw(remaining)
    else tick()
    return () => clearTimeout(timer)
  }, [active, still, crowded, mode, exiting])

  // Measure both ends of the fold in viewport coordinates, keep folded header
  // status compact only when text cannot fit, and keep observing available space
  // while crowded so temporary fallback recovers once space returns.
  useLayoutEffect(() => {
    const slot = slotRef.current
    const card = slot?.querySelector<HTMLElement>(".god-cap")
    if (!slot || !active || !card) {
      previous.current = null
      return
    }
    const chat = slot.closest(".gchat")
    const head = chat?.querySelector(".gchat-head") ?? null
    const stream = chat?.querySelector(".chat")
    const vv = window.visualViewport

    const measurePlacement = () => {
      const vvLeft = vv?.offsetLeft ?? 0
      const vvTop = vv?.offsetTop ?? 0
      const vvWidth = vv?.width ?? window.innerWidth
      const vvHeight = vv?.height ?? window.innerHeight
      const chatRect = chat?.getBoundingClientRect()
      const headRect = head?.getBoundingClientRect()
      const isFlag = !active.expanded && style === "flag"
      const leftGutter = GUTTER_PX
      const rightGutter = isFlag ? 0 : GUTTER_PX
      let top = Math.max(vvTop, (headRect?.bottom ?? vvTop) + (isFlag ? 12 : GUTTER_PX))
      const left = Math.max(vvLeft + leftGutter, chatRect ? chatRect.left + leftGutter : vvLeft + leftGutter)
      const right = Math.min(vvLeft + vvWidth - rightGutter, chatRect ? chatRect.right - rightGutter : vvLeft + vvWidth - rightGutter)
      const width = Math.max(0, right - left)

      // The scrollport clips rows on both ends. Never walk past the
      // composer or phone bar looking for another gap.
      const pane = stream?.getBoundingClientRect()
      top = Math.max(top, (pane?.top ?? vvTop) + (isFlag ? 12 : GUTTER_PX))
      let bottomLimit = Math.min(vvTop + vvHeight, pane?.bottom ?? Infinity)
      for (const el of document.querySelectorAll(".mn-phonebar, .tabbar, .gchat .say")) {
        const r = el.getBoundingClientRect()
        if (r.width && r.height && r.right > left && r.left < right) bottomLimit = Math.min(bottomLimit, r.top)
      }
      if (mode !== "folded" && !crowded) {
        slot.style.setProperty("--god-cap-width", `${Math.round(width)}px`)
        if (mode === "flag") flagWidth.current = card.offsetWidth
      }
      // Include the 5% slide overshoot, independent of the current animation frame.
      const footprint = isFlag
        ? Math.ceil(flagWidth.current * 1.05)
        : Math.min(width, 28 * parseFloat(getComputedStyle(document.documentElement).fontSize))
      const cardLeft = right - footprint
      const boxes = Array.from(chat?.querySelectorAll(
        ".gchat-needs-bar, .scroller :is(textarea, input, button, a[href], select, summary, [contenteditable=true])",
      ) ?? [], el => el.getBoundingClientRect())
        .filter(r => r.width && r.height && r.right > cardLeft && r.left < right && r.bottom > top && r.top < bottomLimit)
        .sort((a, b) => a.top - b.top)
      // Floating details need a 48px row plus both borders at the .94 entrance scale.
      const minimum = active.expanded ? 50 : isFlag ? 46 : 72
      const gapBelow = GUTTER_PX
      for (const r of boxes) {
        if (r.top >= Math.ceil(top) + minimum + gapBelow) {
          bottomLimit = r.top
          break
        }
        top = Math.max(top, r.bottom + 4)
      }
      const maxH = Math.floor(bottomLimit - Math.ceil(top) - gapBelow)
      return { top, left, right, width, maxH, fits: maxH >= minimum && width >= 92 }
    }

    if (mode === "folded") {
      const start = previous.current
      previous.current = null
      if (!still && style === "fold" && !crowded && start?.id === active.id) {
        const end = slot.getBoundingClientRect()
        const { rect } = start
        const scaleW = card.offsetWidth > 0 ? rect.width / card.offsetWidth : 1
        const scaleH = card.offsetHeight > 0 ? rect.height / card.offsetHeight : 1
        card.style.setProperty("--god-cap-from",
          `translate(${rect.left - end.left}px, ${rect.top - end.top}px) scale(${scaleW}, ${scaleH})`)
      }
      const stateEl = card.querySelector<HTMLElement>("[data-effect-state]")
      const meta = card.querySelector<HTMLElement>(".god-cap-meta")
      const checkFit = () => {
        if (crowded && (style === "flag" || !active.folded) && measurePlacement().fits) {
          setCrowdedId(undefined)
          return
        }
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
        if (head) ro.observe(head)
        if (crowded && chat) {
          ro.observe(chat)
          chat.querySelectorAll(".scroller, .gchat-stream, .say").forEach(el => ro.observe(el))
        }
      }
      window.addEventListener("resize", checkFit)
      if (crowded) {
        window.addEventListener("scroll", checkFit, true)
        vv?.addEventListener("resize", checkFit)
        vv?.addEventListener("scroll", checkFit)
      }
      return () => {
        ro?.disconnect()
        window.removeEventListener("resize", checkFit)
        if (crowded) {
          window.removeEventListener("scroll", checkFit, true)
          vv?.removeEventListener("resize", checkFit)
          vv?.removeEventListener("scroll", checkFit)
        }
      }
    }

    card.removeAttribute("data-compact")
    const place = () => {
      const m = measurePlacement()
      if (!m.fits) {
        previous.current = null
        setCrowdedId(active.id)
        return
      }
      setCrowdedId(undefined)
      slot.style.setProperty("--god-cap-top", `${Math.ceil(m.top)}px`)
      slot.style.setProperty("--god-cap-left", `${Math.round(m.left)}px`)
      slot.style.setProperty("--god-cap-max-h", `${Math.round(m.maxH)}px`)
      previous.current = mode === "card" ? {
        id: active.id,
        rect: new DOMRect(m.right - card.offsetWidth, m.top, card.offsetWidth, card.offsetHeight),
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

  const copyInput: GodCaptionCopyInput | null = active
    ? {
      ...(active as GodCaptionCopyInput),
      leaderName: (active as GodCaptionCopyInput).leaderName ?? hero?.name,
      level: (active as GodCaptionCopyInput).level ?? hero?.level,
    }
    : null
  const copy = copyInput ? godCaptionCopy(copyInput) : { headline: "", status: "" }
  const tone = active ? toneOfMoment(active.moment, active.state) : "run"
  const stateIcon = active ? captionIconName(active.moment, active.state) : "now"
  const isLevel = active?.moment === "level"
  const questLabel = !isLevel && active?.questN !== undefined ? `#${active.questN}` : ""
  const flagLabel = isLevel
    ? (copyInput?.level !== undefined ? `Lv ${copyInput.level}` : "Lv")
    : questLabel
  const subtitle = active
    ? (!isLevel && active.title && active.title.trim() !== copy.headline ? active.title : "")
    : ""
  const statusNote = copy.headline.toLowerCase().includes(copy.status.toLowerCase()) ? "" : ` (${copy.status})`
  const toggleLabel = active
    ? `${copy.headline}${statusNote}${subtitle ? ` — ${subtitle}` : ""}. ${active.expanded ? "Hide details" : "Show details"}`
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
    if (!active || exiting || mode === "folded" || !e.isPrimary) return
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
    if (!s || s.pointerId !== e.pointerId || s.cancelled || !active || s.id !== active.id || mode === "folded" || exiting) return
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
    if (active && s.id === active.id && !exiting && s.dx >= threshold) {
      feel("close", { el: e.currentTarget })
      dismissWithExit(s.id)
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
    if (!active || exiting || e.key !== "Escape") return
    e.preventDefault()
    e.stopPropagation()
    if (active.expanded) {
      expandGodCaption(active.id, false)
    } else {
      dismissWithExit(active.id)
    }
  }

  const renderPortrait = () => {
    if (!active || crowded) return null
    if (hero || isLevel) {
      return (
        <span className="god-cap-portrait" aria-hidden="true">
          <SigilFrame
            kind="leader"
            wearer={hero?.id}
            being={hero?.avatar || hero?.name || copyInput?.leaderName || "sable"}
            beingState={beingStateOfTone(tone)}
            level={hero?.level ?? copyInput?.level}
            tone={tone}
            size={46}
          />
        </span>
      )
    }
    // Match the God in the workspace header without naming or leveling a Leader.
    return (
      <span className="god-cap-portrait" aria-hidden="true">
        <SigilFrame
          kind="leader"
          being={workspace}
          beingState="resting"
          tone={tone}
          size={46}
        />
      </span>
    )
  }

  return (
    <>
      {/* The shared caption log announces the full text once, independently of folds. */}
      <div ref={slotRef} className="god-cap-slot">
        {active && (
          <div
            key={active.id}
            className="god-cap"
            role="region"
            aria-label="Quest update"
            data-effect-caption=""
            data-quest={!isLevel && active.questId ? active.questId : undefined}
            data-moment={active.moment}
            data-occurrence={active.occurrence}
            data-god-caption={mode}
            data-god-header={mode === "folded" || crowded ? "" : undefined}
            data-crowded={crowded ? "" : undefined}
            data-exiting={exiting ? "" : undefined}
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
                if (consumeSuppressedClick(e) || exiting) return
                feel(active.expanded ? "close" : "open", { el: e.currentTarget })
                expandGodCaption(active.id, !active.expanded)
              }}
            >
              {(mode === "card" || mode === "details") && renderPortrait()}
              <span className="god-cap-body" id={detailsId}>
                {mode === "folded" && <span className="god-cap-workspace">{workspace}</span>}
                <span className="god-cap-meta">
                  {(mode === "folded" || mode === "flag") && (
                    <span className="god-cap-state-icon" aria-hidden="true">
                      <Icon name={stateIcon} size={mode === "flag" ? 16 : 14} />
                    </span>
                  )}
                  {mode === "folded" ? (
                    <>
                      {flagLabel && <span className="god-cap-num">{flagLabel}</span>}
                      {flagLabel && <span className="god-cap-sep" aria-hidden="true">·</span>}
                      <strong data-effect-state="">{copy.status}</strong>
                    </>
                  ) : mode === "flag" ? (
                    <>
                      <strong data-effect-state="" className="sr-only">{copy.headline}</strong>
                      <span className="god-cap-num">{flagLabel || copy.status}</span>
                    </>
                  ) : (
                    <strong data-effect-state="">{copy.headline}</strong>
                  )}
                </span>
                {mode === "card" && subtitle && (
                  <span className="god-cap-title">{subtitle}</span>
                )}
                {mode === "details" && (
                  <>
                    {subtitle && <span className="god-cap-title">{subtitle}</span>}
                    {active.text && (
                      <span id={`${detailsId}-text`} className="god-cap-text" data-effect-text="">
                        {active.text}
                      </span>
                    )}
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
                if (consumeSuppressedClick(e) || exiting) return
                feel("close", { el: e.currentTarget })
                dismissWithExit(active.id)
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
