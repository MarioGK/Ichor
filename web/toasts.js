'use strict'
// Short messages never lie over something that a person can use. The corner is their usual place. When a control stands
// there, they go above the writing field, then to the top, and then to the nearest gap in the column or over the chat.
{
  const GAP = 16
  const box = () => document.getElementById('toasts')
  const CONTROLS = 'a[href], button, input:not([type=hidden]), textarea, select, summary, ichor-editor, [data-c]'
  // A page, a map or a picture that fills much of the window can still be used beside a message. It is the last choice.
  const wide = r => (r.right - r.left) * (r.bottom - r.top) > innerWidth * innerHeight / 5
  const seen = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const hits = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1

  /** The controls that are really on the screen: not scrolled away, not below something else. */
  function controls(notes) {
    const out = []
    for (const el of document.querySelectorAll(CONTROLS)) {
      if (notes.contains(el) || el.closest(':popover-open') || !seen(el)) continue
      const r = el.getBoundingClientRect()
      if (r.width < 1 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue
      const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1), y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1)
      const top = document.elementsFromPoint(x, y).find(e => !notes.contains(e))
      if (top && (el.contains(top) || top.contains(el))) out.push(r)
    }
    return out
  }

  function place() {
    const notes = box()
    if (!notes) return
    if (![...notes.children].some(seen)) { notes.style.removeProperty('right'); notes.style.removeProperty('bottom'); return }
    const { width, height } = notes.getBoundingClientRect(), zoom = notes.offsetWidth ? width / notes.offsetWidth : 1
    const busy = controls(notes), covers = (left, top) => busy.reduce((sum, r) => sum + (hits({ left, top, right: left + width, bottom: top + height }, r) ? wide(r) ? 0.1 : 1 : 0), 0)
    // Where it stands is right as long as nothing came under it.
    const now = notes.getBoundingClientRect()
    if (notes.placed === `${Math.round(width)} ${Math.round(height)} ${innerWidth} ${innerHeight}` && !covers(now.left, now.top)) return
    notes.placed = `${Math.round(width)} ${Math.round(height)} ${innerWidth} ${innerHeight}`
    const right = innerWidth - GAP - width, low = innerHeight - GAP - height
    const main = document.getElementById('main')?.getBoundingClientRect(), across = main ? [main.left + (main.width - width) / 2, main.left + GAP].map(x => Math.min(right, Math.max(GAP, x))) : []
    const foot = [...document.querySelectorAll('.thread-foot, .g-foot-write, .g-write')].filter(seen).map(e => e.getBoundingClientRect()).filter(r => r.right > right && r.left < innerWidth && r.bottom > low)
    const spots = [[right, low]]
    if (foot.length) spots.push([right, Math.min(...foot.map(r => r.top)) - height - 8])
    const head = document.querySelector('#head, #main .bar')?.getBoundingClientRect()
    spots.push([right, (head?.bottom ?? 0) + 8])
    for (let top = low; top >= 8; top -= 12) for (const x of [right, ...across]) spots.push([x, top])
    let best = spots[0], least = Infinity
    for (const at of spots) {
      if (at[1] < 8) continue
      const n = covers(...at)
      if (n < least) { best = at; least = n }
      if (!n) break
    }
    // The usual corner is in the style sheet, with the safe edge of a phone.
    if (best === spots[0]) { notes.style.removeProperty('right'); notes.style.removeProperty('bottom'); return }
    notes.style.right = `${(innerWidth - best[0] - width) / zoom}px`
    notes.style.bottom = `${(innerHeight - best[1] - height) / zoom}px`
  }

  let due = 0
  const soon = () => { due ||= requestAnimationFrame(() => { due = 0; place() }) }
  const start = () => {
    const notes = box()
    if (!notes) return
    new MutationObserver(soon).observe(notes, { childList: true, subtree: true, characterData: true })
    // A message that has faded takes no place any more.
    notes.addEventListener('animationend', e => { if (e.animationName === 'leave' && e.target.parentElement === notes) e.target.remove() })
    addEventListener('resize', soon)
    addEventListener('ichor-page', soon)
    // Menus, viewers and panels open and close below a message. While one is there, it looks again a few times a second.
    setInterval(() => { if (!document.hidden && [...notes.children].some(seen)) soon() }, 200)
    soon()
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start()
}
