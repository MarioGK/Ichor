// Mouse, touch and keys on the page of a thread's browser. Everything listens on the document, because the panel can
// come and go without a new page.
(() => {
  // One request after the other, so that a click never overtakes the letters before it. What waits is put together.
  const waiting = []
  let busy = false
  async function send(base, what, fields) {
    const last = waiting.at(-1)
    if (last && last.base === base && last.what === what) {
      if (what === 'scroll') { last.fields.dx += fields.dx; last.fields.dy += fields.dy; return }
      if (what === 'type') { last.fields.text += fields.text; return }
    }
    waiting.push({ base, what, fields })
    if (busy) return
    busy = true
    while (waiting.length) {
      const next = waiting.shift()
      await fetch(next.base + '/' + next.what, { method: 'POST', body: new URLSearchParams(next.fields) }).catch(() => {})
    }
    busy = false
  }

  const page = e => e.target.closest?.('[data-browser] .browser-page')
  const base = box => box.closest('[data-browser]').dataset.browser
  // The picture has one pixel for each pixel of the page.
  function place(box, e) {
    const img = box.querySelector('img')
    if (!img?.naturalWidth || img.hidden) return null
    const r = img.getBoundingClientRect(), scale = img.naturalWidth / r.width
    const x = (e.clientX - r.left) * scale, y = (e.clientY - r.top) * scale
    return x < 0 || y < 0 || x > img.naturalWidth || y > img.naturalHeight ? null : { x: Math.round(x), y: Math.round(y), scale }
  }

  let down = null
  document.addEventListener('pointerdown', e => {
    const box = page(e)
    down = box && e.button === 0 ? { box, x: e.clientX, y: e.clientY, moved: false } : null
  })
  document.addEventListener('pointermove', e => {
    if (!down || e.pointerType === 'mouse') return
    const dx = down.x - e.clientX, dy = down.y - e.clientY
    if (!down.moved && Math.hypot(dx, dy) < 8) return
    down.moved = true
    const at = place(down.box, e)
    if (!at) return
    down.x = e.clientX
    down.y = e.clientY
    send(base(down.box), 'scroll', { x: at.x, y: at.y, dx: dx * at.scale, dy: dy * at.scale })
  })
  document.addEventListener('pointerup', e => {
    const was = down
    down = null
    if (!was || was.moved || page(e) !== was.box) return
    const at = place(was.box, e)
    if (at) send(base(was.box), 'click', { x: at.x, y: at.y })
  })
  document.addEventListener('pointercancel', () => { down = null })

  // Only the picture stops the wheel, so that the rest of Ichor scrolls as before.
  function wheel(e) {
    const at = place(e.currentTarget, e)
    if (!at) return
    e.preventDefault()
    const unit = e.deltaMode === 1 ? 32 : 1
    send(base(e.currentTarget), 'scroll', { x: at.x, y: at.y, dx: e.deltaX * unit, dy: e.deltaY * unit })
  }
  document.addEventListener('pointerover', e => page(e)?.addEventListener('wheel', wheel, { passive: false }))

  document.addEventListener('keydown', e => {
    const box = page(e)
    // Shift and Tab leaves the page.
    if (!box || e.isComposing || e.metaKey || (e.key === 'Tab' && e.shiftKey)) return
    if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'AltGraph'].includes(e.key)) return
    if (e.ctrlKey && 'cv'.includes(e.key.toLowerCase())) return
    e.preventDefault()
    if (e.key.length === 1 && !e.ctrlKey && !e.altKey) return send(base(box), 'type', { text: e.key })
    const held = (e.altKey ? 'Alt+' : '') + (e.ctrlKey ? 'Control+' : '') + (e.shiftKey ? 'Shift+' : '')
    send(base(box), 'press', { key: held + (e.key === ' ' ? 'Space' : e.key) })
  })
  document.addEventListener('paste', e => {
    const box = page(e), text = e.clipboardData.getData('text')
    if (!box || !text) return
    e.preventDefault()
    send(base(box), 'type', { text })
  })
})()
