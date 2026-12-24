'use strict'
// The map of the servers: zoom, fit, drag, find by name, and the arrow keys. The brain draws the nodes and the lines.
{
  const box = () => document.getElementById('map-window')
  let scale = 1, x = 0, y = 0
  const nodes = () => [...document.querySelectorAll('#map-window a.map-node')]
  const at = n => [parseFloat(n.style.getPropertyValue('--x')), parseFloat(n.style.getPropertyValue('--y'))]
  function place() {
    // Live patches replace the nodes. Keep the view on their stable parent.
    const win = box()
    if (!win) return
    win.style.setProperty('--zoom', scale); win.style.setProperty('--left', x + 'px'); win.style.setProperty('--top', y + 'px')
    win.style.setProperty('--handle', 1 / scale)
  }
  ichor.map = {
    zoom(by) { scale = Math.min(2.5, Math.max(.25, scale * (by > 0 ? 1.25 : .8))); place() },
    fit() {
      const w = box()?.clientWidth ?? 0, all = nodes().map(at)
      if (!w) return
      const wide = Math.max(160, ...all.map(p => Math.abs(p[0]))) * 2 + 200, tall = Math.max(120, ...all.map(p => Math.abs(p[1]))) * 2 + 110
      scale = Math.min(1.2, w / wide, box().clientHeight / tall)
      x = y = 0
      place()
    },
  }
  // The nearest node in the direction of the key.
  function next(from, key) {
    const [fx, fy] = from ? at(from) : [0, 0], way = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[key]
    let best = null, least = Infinity
    for (const n of nodes()) {
      if (n === from) continue
      const [nx, ny] = at(n), along = (nx - fx) * way[0] + (ny - fy) * way[1], beside = Math.abs((nx - fx) * way[1]) + Math.abs((ny - fy) * way[0])
      if (along > 1 && along + beside * 2 < least) { least = along + beside * 2; best = n }
    }
    return best
  }
  function startMap(root, later) {
    const win = root.querySelector('#map-window')
    if (!win) return
    ichor.map.fit()
    const size = new ResizeObserver(() => ichor.map.fit())
    size.observe(win)
    // The brain draws the map again, and it keeps its place.
    const chosen = new Set()
    // A drag only fills in the address. The shared linking page still requires a code and permission.
    const plus = win.querySelector('[data-c="map.connect"]')
    let drag, suppress = false
    const connect = n => ichor.visit('/settings/links' + (n ? '?address=' + encodeURIComponent(n.dataset.address) : ''))
    plus?.addEventListener('click', e => {
      if (suppress && e.detail) return
      const links = nodes().filter(n => n.dataset.address && chosen.has(n.dataset.id))
      connect(links.length === 1 ? links[0] : null)
    })
    plus?.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0) return
      e.stopPropagation()
      suppress = false
      drag = [e.clientX, e.clientY]
      plus.setPointerCapture(e.pointerId)
    })
    function target(e) {
      return document.elementFromPoint(e.clientX, e.clientY)?.closest('.map-links [data-address]')
    }
    const clear = () => win.querySelector('[data-target]')?.removeAttribute('data-target')
    plus?.addEventListener('pointermove', e => {
      if (!drag || !e.isPrimary) return
      if (Math.hypot(e.clientX - drag[0], e.clientY - drag[1]) > 6) suppress = true
      clear()
      target(e)?.setAttribute('data-target', '')
    })
    plus?.addEventListener('pointerup', e => {
      if (!drag || !e.isPrimary) return
      const link = target(e)
      drag = null
      clear()
      if (suppress && link) connect(link)
    })
    plus?.addEventListener('pointercancel', () => { drag = null; clear() })
    const selection = () => {
      const names = []
      for (const n of nodes()) {
        const selected = chosen.has(n.dataset.id)
        n.toggleAttribute('data-selected', selected)
        if (selected) names.push(n.querySelector('b').textContent)
      }
      root.querySelector('#map-selection').textContent = names.length ? `${names.length} selected: ${names.join(', ')}` : ''
    }
    function toggle(e) {
      const node = e.target.closest('a.map-node')
      if (!node) return
      e.preventDefault()
      const id = node.dataset.id
      if (!chosen.delete(id)) chosen.add(id)
      selection()
    }
    win.addEventListener('click', e => { if (e.shiftKey) toggle(e) })
    const drawn = new MutationObserver(() => { place(); selection(); find() })
    drawn.observe(win, { childList: true, subtree: true, attributeFilter: ['id', 'data-id'] })
    later.push(() => { size.disconnect(); drawn.disconnect() })
    win.addEventListener('keydown', e => {
      if (e.target === plus) return
      if (e.key.startsWith('Arrow')) { const n = next(e.target.closest('a.map-node'), e.key); if (n) { e.preventDefault(); n.focus() } }
      else if (e.key === '+' || e.key === '=') ichor.map.zoom(1)
      else if (e.key === '-') ichor.map.zoom(-1)
      else if (e.key === '0') ichor.map.fit()
      else if (e.key === ' ' || e.code === 'Space') toggle(e)
      else if (e.key === 'Escape') { chosen.clear(); selection() }
    })
    win.addEventListener('wheel', e => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); ichor.map.zoom(-e.deltaY) } }, { passive: false })
    let grip = null
    win.addEventListener('pointerdown', e => { if (!e.target.closest('a')) { grip = [e.clientX - x, e.clientY - y]; win.setPointerCapture(e.pointerId) } })
    win.addEventListener('pointermove', e => { if (grip) { x = e.clientX - grip[0]; y = e.clientY - grip[1]; place() } })
    for (const end of ['pointerup', 'pointercancel']) win.addEventListener(end, () => { grip = null })
    const field = root.querySelector('[data-c="map.find"]')
    function find(event) {
      const word = field.value.trim().toLowerCase()
      let first = true
      for (const n of nodes()) {
        const hit = !word || n.dataset.name.includes(word)
        n.toggleAttribute('data-off', !hit)
        document.querySelector(`#fleet-map [data-to="${n.dataset.id}"]`)?.toggleAttribute('data-off', !hit)
        if (event && hit && word && first) { first = false; const p = at(n); x = -p[0] * scale; y = -p[1] * scale }
      }
      if (event) { if (word) place(); else ichor.map.fit() }
    }
    field.addEventListener('input', find)
  }
  const initial = []
  if (box()) startMap(document.getElementById('main'), initial)
  ichor.features.main.push((root, later) => {
    for (const stop of initial.splice(0)) stop()
    startMap(root, later)
  })
}
