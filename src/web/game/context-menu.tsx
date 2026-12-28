import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKey } from "react"
import { createPortal } from "react-dom"
import { cancelControlMotion, controlMotion } from "../effects/control-motion.ts"
import { feel } from "../effects/feel.ts"
import { Icon } from "../icons.tsx"
import { liveSnapshot } from "../live.ts"
import { onWhere } from "../where.ts"
import { actionsFor, type Context } from "./context-actions.ts"
import { Button } from "./kit.tsx"
import css from "./context-menu.css" with { type: "text" }

const holds = "[data-god],[data-nav],[data-quest]:not(main),[data-leader],.ib-item,a[data-place],button[data-place]"
const native = "input,textarea,select,[contenteditable]:not([contenteditable=false]),video,audio,iframe,[role=textbox],dialog,[role=dialog],[role=menu],a[download]"
type Popup = Context & { x: number; y: number; target: Element; user?: string; role?: string }

function eligible(target: EventTarget | null): target is Element {
  if (!(target instanceof Element) || !target.closest(".app") || target.closest(native)) return false
  if (target.closest("img") && !target.closest(holds)) return false
  return !getSelection()?.toString()
}

export function ContextMenu({ project }: { project?: string }) {
  const [popup, setPopup] = useState<Popup>()
  const dialog = useRef<HTMLDialogElement>(null)
  const exitedPopup = useRef<Popup | undefined>(undefined)
  const popupRef = useRef<Popup | undefined>(undefined)
  popupRef.current = popup

  function captureExit(targetPopup: Popup | undefined, el: HTMLDialogElement | null) {
    if (!targetPopup || !el || !el.isConnected || exitedPopup.current === targetPopup) return
    exitedPopup.current = targetPopup
    controlMotion(el, "exit", "menu")
  }

  useEffect(() => {
    let hold: PointerEvent | undefined, timer: ReturnType<typeof setTimeout> | undefined
    let swallowTap = false, lastTouch = false
    function cancel() {
      clearTimeout(timer)
      hold = undefined
    }
    function close() {
      cancel()
      const current = popupRef.current
      const el = dialog.current
      captureExit(current, el)
      if (el?.open) el.close()
      setPopup(undefined)
    }
    function show(target: Element, x: number, y: number) {
      cancel()
      const menu = actionsFor(target, project)
      if (!menu) return false
      const me = liveSnapshot().me
      setPopup({ ...menu, x, y, target, user: me?.id, role: me?.role })
      feel("open")
      return true
    }
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || !(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) return
      if (!eligible(e.target)) return
      const box = e.target.getBoundingClientRect()
      if (show(e.target, box.left, box.bottom)) e.preventDefault()
    }
    function context(e: MouseEvent) {
      if (e.defaultPrevented || e.shiftKey) return
      if (swallowTap) { e.preventDefault(); return }
      if (!eligible(e.target)) return
      // Safari can deliver a plain MouseEvent after cancelling the touch pointer.
      const touch = e instanceof PointerEvent && e.pointerType ? e.pointerType === "touch" : lastTouch
      if (touch && (!e.target.closest(holds) || e.target.closest(".gchat-item"))) return
      if (show(e.target, e.clientX, e.clientY)) {
        swallowTap = !!touch
        e.preventDefault()
      }
    }
    function down(e: PointerEvent) {
      cancel()
      swallowTap = false
      lastTouch = e.pointerType === "touch"
      if (!lastTouch || !e.isPrimary || !eligible(e.target)) return
      const target = e.target
      if (!target.closest(holds) || target.closest(".gchat-item")) return
      hold = e
      timer = setTimeout(() => {
        if (target.isConnected && eligible(target)) swallowTap = show(target, e.clientX, e.clientY)
      }, 480)
    }
    function move(e: PointerEvent) {
      if (hold && Math.hypot(hold.clientX - e.clientX, hold.clientY - e.clientY) > 10) cancel()
    }
    // A held finger lifting over the new sheet must not activate either layer.
    function click(e: MouseEvent) {
      if (!swallowTap || !e.detail) return
      swallowTap = false
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    const controller = new AbortController()
    const signal = controller.signal
    const capture = { signal, capture: true }
    window.addEventListener("contextmenu", context, { signal })
    window.addEventListener("keydown", key, { signal })
    window.addEventListener("pointerdown", down, capture)
    window.addEventListener("pointermove", move, capture)
    window.addEventListener("pointerup", cancel, capture)
    window.addEventListener("pointercancel", cancel, capture)
    window.addEventListener("click", click, capture)
    window.addEventListener("scroll", cancel, capture)
    window.addEventListener("resize", close, { signal })
    window.addEventListener("blur", close, { signal })
    const off = onWhere(close)
    return () => { cancel(); controller.abort(); off() }
  }, [project])

  useLayoutEffect(() => {
    const el = dialog.current
    if (!el || !popup) return
    cancelControlMotion(el)
    el.showModal()
    el.style.setProperty("--menu-x", Math.max(8, Math.min(popup.x, innerWidth - el.offsetWidth - 8)) + "px")
    el.style.setProperty("--menu-y", Math.max(8, Math.min(popup.y, innerHeight - el.offsetHeight - 8)) + "px")
    el.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true })
    const stop = controlMotion(el, "enter", "menu")
    return () => {
      captureExit(popup, el)
      stop()
      if (el.open) el.close()
    }
  }, [popup])

  function close() {
    captureExit(popupRef.current, dialog.current)
    if (dialog.current?.open) dialog.current.close()
    setPopup(undefined)
  }
  function keys(e: ReactKey<HTMLDialogElement>) {
    // Keep page shortcuts behind the modal from consuming Enter and other menu keys.
    e.stopPropagation()
    const buttons = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")]
    const index = buttons.indexOf(document.activeElement as HTMLElement)
    const n = buttons.length
    if (e.key === "Tab" || e.key === "Escape") close()
    else if (e.key === "ArrowDown") buttons[(index + 1) % n]?.focus()
    else if (e.key === "ArrowUp") buttons[(index + n - 1) % n]?.focus()
    else if (e.key === "Home") buttons[0]?.focus()
    else if (e.key === "End") buttons[n - 1]?.focus()
    else return
    e.preventDefault()
  }
  return <>
    <style>{css}</style>
    {popup && createPortal(<dialog ref={dialog} className="context-menu" aria-label={popup.title}
      onCancel={e => { e.preventDefault(); close() }} onKeyDown={keys}
      onClick={e => { if (e.target === e.currentTarget) close() }}>
      <header>
        <strong>{popup.title}</strong>
        <Button aria-label="Close menu" feelKind="close" onClick={close} icon={<Icon name="close" size={14} />}>{null}</Button>
      </header>
      <div role="menu" aria-label={popup.title}>
        {popup.actions.map(action => <Button key={action.icon} role="menuitem" tabIndex={-1}
          data-action={action.icon} icon={<Icon name={action.icon} size={16} />}
          onClick={() => {
            close()
            const me = liveSnapshot().me
            if (me?.id !== popup.user || me?.role !== popup.role || !popup.target.isConnected) return
            actionsFor(popup.target, project)?.actions.find(a => a.icon === action.icon)?.run()
          }}>{action.label}</Button>)}
      </div>
    </dialog>, document.body)}
  </>
}
