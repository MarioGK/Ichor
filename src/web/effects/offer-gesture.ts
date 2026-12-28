/** Observe from page startup, even when no delivery is due yet. Never cancel,
 * redirect or synthesize input. A touch can produce mouse events and a click
 * on a freshly hit-tested element well after both pointerup and touchend. */
export function guardOffer(ready: () => void, leave: () => void) {
  const pointers = new Set<number>()
  const awaitingClick = new Set<number>()
  const keys = new Set<string>()
  let touches = 0, mouse = false
  type Timer = ReturnType<typeof setTimeout>
  let click: Timer | undefined, settle: Timer | undefined, scroll: Timer | undefined

  function busy() {
    return !!(pointers.size || keys.size || touches || mouse ||
      click !== undefined || settle !== undefined || scroll !== undefined)
  }

  // Finish dispatch (including default actions and React handlers) first.
  function afterDispatch() {
    clearTimeout(settle)
    settle = setTimeout(() => {
      settle = undefined
      if (!busy()) ready()
    }, 0)
  }

  function released() {
    // A drag, a prevented default or a disabled control may produce no click.
    clearTimeout(click)
    click = setTimeout(() => {
      awaitingClick.clear()
      click = undefined
      if (!busy()) ready()
    }, 750)
  }

  function listen<K extends keyof WindowEventMap>(type: K, handle: (e: WindowEventMap[K]) => void) {
    window.addEventListener(type, e => {
      if (e.isTrusted) handle(e)
    }, { capture: true, passive: true })
  }
  listen("pointerdown", e => pointers.add(e.pointerId))
  listen("pointerup", e => {
    pointers.delete(e.pointerId)
    awaitingClick.add(e.pointerId)
    released()
  })
  // A mouse released outside the window may return without an up event.
  listen("pointermove", e => {
    if (e.pointerType !== "mouse" || e.buttons || (!mouse && !pointers.has(e.pointerId))) return
    pointers.delete(e.pointerId)
    mouse = false
    released()
  })
  listen("pointercancel", e => {
    pointers.delete(e.pointerId)
    if (e.pointerType === "mouse") mouse = false
    afterDispatch()
  })
  listen("touchstart", e => { touches = e.touches.length })
  listen("touchend", e => {
    touches = e.touches.length
    released()
  })
  listen("touchcancel", e => {
    touches = e.touches.length
    afterDispatch()
  })
  listen("mousedown", e => { if (e.button === 0) mouse = true })
  listen("mouseup", e => {
    if (e.button !== 0) return
    mouse = false
    released()
  })
  listen("click", e => {
    // Enter may click repeatedly while another finger awaits its mouse events.
    if (e.detail > 0) {
      // Older WebKit reports a MouseEvent without a pointer ID.
      if ("pointerId" in e && typeof e.pointerId === "number") awaitingClick.delete(e.pointerId)
      else if (awaitingClick.size === 1) awaitingClick.clear()
      if (!awaitingClick.size) {
        clearTimeout(click)
        click = undefined
      }
    }
    afterDispatch()
  })
  listen("keydown", e => {
    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") keys.add(e.code || e.key)
  })
  listen("keyup", e => {
    if (keys.delete(e.code || e.key)) afterDispatch()
  })
  listen("scroll", () => {
    clearTimeout(scroll)
    scroll = setTimeout(() => {
      scroll = undefined
      if (!busy()) ready()
    }, 150)
  })

  function reset() {
    pointers.clear()
    awaitingClick.clear()
    keys.clear()
    touches = 0
    mouse = false
    clearTimeout(click)
    clearTimeout(settle)
    clearTimeout(scroll)
    click = settle = scroll = undefined
    leave()
  }
  // An in-page navigation invalidates the request, but the same physical
  // press can still be down when the next page receives a delivery.
  window.addEventListener("hashchange", leave, true)
  window.addEventListener("popstate", leave, true)
  window.addEventListener("blur", reset)
  window.addEventListener("pagehide", reset)
  document.addEventListener("visibilitychange", () => { if (document.hidden) reset() })
  return busy
}
