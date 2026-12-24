// The context menu, see `kit/menu.blood`. Anything with `data-menu="<address>"` has one: a right click, a long press on a
// touch screen, and the menu key or Shift+F10 open it. A button with `data-menu-open` opens one below itself, and inside of a
// menu it shows the next one in the same place.
//
// Before it asks, the element gets the event `ichor-menu` with `detail.fields` (URLSearchParams), so a script can send more
// along, for example the selected rows. `ichor.menu(address, {x, y} or element, fields)` opens one from code.
(() => {
  const box = document.getElementById('context-menu')
  if (!box) return
  const LONG = 480
  let asked = 0, before = null, fields = new URLSearchParams()

  const lines = () => [...box.querySelectorAll('[role^=menuitem]')].filter(e => e.getClientRects().length)
  const isOpen = () => box.matches(':popover-open')

  function close(back) {
    asked++
    if (!isOpen()) return
    box.hidePopover()
    if (back) before?.focus?.({ preventScroll: true })
    before = null
  }

  // On a phone the style puts it at the bottom of the window, and these numbers do nothing.
  function place(at) {
    const size = box.getBoundingClientRect(), edge = 8
    let x = at.x, y = at.y
    if (at.box) {
      x = at.box.left
      y = at.box.bottom + 4
      if (y + size.height > innerHeight - edge) y = Math.max(edge, at.box.top - size.height - 4)
    }
    box.style.setProperty('--x', Math.max(edge, Math.min(x, innerWidth - size.width - edge)) + 'px')
    box.style.setProperty('--y', Math.max(edge, Math.min(y, innerHeight - size.height - edge)) + 'px')
  }

  let spot = { x: 0, y: 0 }, shown = '', source = null
  async function open(url, at, sent, byKey) {
    const mine = ++asked
    if (sent) fields = sent
    if (at) spot = at
    const inside = isOpen()
    const answer = await fetch(url, { method: 'POST', body: new URLSearchParams(fields) }).catch(() => null)
    if (mine !== asked) return
    if (!answer?.ok) return close()
    const html = await answer.text()
    if (mine !== asked || !html) return
    if (!inside) before = document.activeElement
    shown = url
    box.innerHTML = html
    if (!isOpen()) box.showPopover()
    box.scrollTop = 0
    place(spot)
    if (byKey) lines()[0]?.focus({ preventScroll: true })
    else box.focus({ preventScroll: true })
    dispatchEvent(new CustomEvent('ichor-menu-open'))
  }

  function openOn(el, at, byKey) {
    source = el
    const sent = new URLSearchParams()
    el.dispatchEvent(new CustomEvent('ichor-menu', { bubbles: true, detail: { fields: sent } }))
    open(el.dataset.menu, at, sent, byKey)
  }
  window.ichor.menu = (url, at, sent) => open(url, at instanceof Element ? { box: at.getBoundingClientRect() } : at, sent ?? new URLSearchParams())
  window.ichor.closeMenu = close

  // --- Opening ---

  let pressed = null, swallow = false, touchedAt = -1e9
  addEventListener('contextmenu', e => {
    if (box.contains(e.target)) return e.preventDefault()
    const el = e.target.closest?.('[data-menu]')
    // With Shift the browser shows its own menu. The menu key with Shift has no button.
    if (!el || (e.shiftKey && e.button === 2)) return
    e.preventDefault()
    // A long press on Android sends this too.
    if (e.pointerType !== 'mouse' && performance.now() - touchedAt < 900) return
    clearTimeout(pressed?.timer)
    const key = e.button !== 2 && e.pointerType !== 'touch'
    const area = el.getBoundingClientRect()
    if (e.pointerType === 'touch') swallow = true
    openOn(el, key ? { box: area } : { x: e.clientX, y: e.clientY }, key)
  })
  addEventListener('pointerdown', e => {
    if (isOpen() && !box.contains(e.target)) {
      close()
      // The finger that closes the menu does not press what is behind it.
      if (e.pointerType === 'touch') { swallow = true; return }
    }
    swallow = false
    if (e.pointerType !== 'touch') return
    if (e.target.closest?.('.md a[href]')) return
    const el = e.target.closest?.('[data-menu]')
    if (!el) return
    pressed = { x: e.clientX, y: e.clientY, timer: setTimeout(() => {
      swallow = true
      touchedAt = performance.now()
      if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(8)
      openOn(el, { x: e.clientX, y: e.clientY })
      pressed = null
    }, LONG) }
  }, true)
  const letGo = e => {
    if (!pressed || (e.type === 'pointermove' && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) < 10)) return
    clearTimeout(pressed.timer)
    pressed = null
  }
  for (const type of ['pointermove', 'pointerup', 'pointercancel']) addEventListener(type, letGo, { capture: true, passive: true })
  // Suppress the synthetic tap after a long press, including when the phone's
  // menu now covers the spot where the finger landed.
  addEventListener('touchend', e => {
    if (swallow && e.cancelable) e.preventDefault()
  }, { capture: true, passive: false })
  addEventListener('click', e => {
    // The finger that opened the menu lets go above one of its lines. That is no choice.
    if (swallow) {
      swallow = false
      if (e.detail || !box.contains(e.target)) { e.preventDefault(); e.stopImmediatePropagation(); return }
    }
    const next = e.target.closest?.('[data-menu-open]')
    if (next) {
      e.preventDefault()
      e.stopPropagation()
      if (box.contains(next)) open(next.dataset.menuOpen, null, null, e.detail === 0)
      else {
        const sent = new URLSearchParams()
        source = next
        next.dispatchEvent(new CustomEvent('ichor-menu', { bubbles: true, detail: { fields: sent } }))
        open(next.dataset.menuOpen, { box: next.getBoundingClientRect() }, sent, e.detail === 0)
      }
      return
    }
    const line = box.contains(e.target) && e.target.closest('[role^=menuitem]')
    if (!line) return
    if (line.getAttribute('aria-disabled') === 'true') { e.preventDefault(); e.stopPropagation(); return }
    // A line that switches something stays, with its new state.
    if (line.hasAttribute('data-stay')) {
      const again = () => {
        if (source?.isConnected) { const sent = new URLSearchParams(); source.dispatchEvent(new CustomEvent('ichor-menu', { bubbles: true, detail: { fields: sent } })); fields = sent }
        open(shown, null, null, e.detail === 0)
      }
      let done = false
      const finished = f => { if (f.detail.type === 'finished' && f.detail.el === line && !done) { done = true; document.removeEventListener('datastar-fetch', finished); again() } }
      if (/@post/.test(line.getAttribute('data-on:click') ?? '')) document.addEventListener('datastar-fetch', finished)
      else setTimeout(again)
      return
    }
    // The line does its work first. A line that opens a dialog gives it the focus.
    setTimeout(() => close(!line.hasAttribute('popovertarget')))
  }, true)

  // --- Closing and keys ---

  addEventListener('wheel', e => { if (isOpen() && !box.contains(e.target)) close() }, { capture: true, passive: true })
  addEventListener('resize', () => { if (isOpen()) place(spot) })
  addEventListener('blur', () => close())
  addEventListener('ichor-page', () => close())
  addEventListener('input', e => {
    if (!e.target.matches?.('.context-find')) return
    const words = e.target.value.trim().toLowerCase()
    for (const line of box.querySelectorAll('[role^=menuitem]:not(.context-back)')) line.hidden = !!words && !line.innerText.toLowerCase().includes(words)
  })
  addEventListener('keydown', e => {
    if (!isOpen()) return
    if (e.target.matches?.('.context-find') && !['Escape', 'Tab', 'ArrowDown', 'ArrowUp'].includes(e.key)) return
    const list = lines(), at = list.indexOf(document.activeElement)
    const go = i => list[(i + list.length) % list.length]?.focus()
    const back = box.querySelector('.context-back')
    if (e.key === 'Escape' || e.key === 'Tab') close(true)
    else if (e.key === 'ArrowDown') go(at + 1)
    else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(-1)
    else if (e.key === 'ArrowRight' && document.activeElement?.dataset.menuOpen && document.activeElement !== back) document.activeElement.click()
    else if (e.key === 'ArrowLeft' && back) back.click()
    else if (e.key === 'Enter' || e.key === ' ') { if (at < 0) return; list[at].click() }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const rest = [...list.slice(at + 1), ...list.slice(0, at + 1)]
      rest.find(l => l.innerText.trim().toLowerCase().startsWith(e.key.toLowerCase()))?.focus()
    } else return
    e.preventDefault()
    e.stopPropagation()
  }, true)
})()
