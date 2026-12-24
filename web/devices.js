// Interactive touch, drag/swipe, wheel scroll, keyboard input and 3D rotation for phones and simulators.
// Mirrors web/browser.js: listeners live on document so panel morphs and live patches keep working seamlessly.
(() => {
  const waiting = []
  let busy = false

  async function send(base, what, fields) {
    const last = waiting.at(-1)
    if (last && last.base === base && last.what === what && what === 'type') {
      last.fields.text += fields.text
      return
    }
    waiting.push({ base, what, fields })
    if (busy) return
    busy = true
    while (waiting.length) {
      const next = waiting.shift()
      await fetch(next.base + '/' + next.what, {
        method: 'POST',
        body: new URLSearchParams(next.fields),
      }).catch(() => {})
    }
    busy = false
  }

  const screenOf = e => e.target.closest?.('[data-devices] .dev-screen')
  const stage3dOf = e => e.target.closest?.('[data-devices] .dev-stage-3d')
  const baseOf = el => el.closest('[data-devices]').dataset.devices

  function devicePoint(box, e) {
    const img = box.querySelector('img')
    const r = (img && !img.hidden ? img : box).getBoundingClientRect()
    if (!r.width || !r.height) return null
    const dw = Number(box.dataset.devW) || img?.naturalWidth || Math.round(r.width)
    const dh = Number(box.dataset.devH) || img?.naturalHeight || Math.round(r.height)
    const rx = (e.clientX - r.left) / r.width
    const ry = (e.clientY - r.top) / r.height
    if (rx < 0 || ry < 0 || rx > 1 || ry > 1) return null
    return { x: Math.round(rx * dw), y: Math.round(ry * dh), dw, dh }
  }

  // 3D rotation state (degrees)
  let rx3d = 10
  let ry3d = -16
  function apply3d(stage) {
    if (!stage) return
    stage.style.setProperty('--dev-rx', rx3d.toFixed(1) + 'deg')
    stage.style.setProperty('--dev-ry', ry3d.toFixed(1) + 'deg')
  }
  window.noeDeviceReset3d = () => {
    rx3d = 10
    ry3d = -16
    document.querySelectorAll('.dev-stage-3d').forEach(apply3d)
  }

  let press = null
  let orbit = null

  document.addEventListener('pointerdown', e => {
    if (e.button !== 0) return
    const box = screenOf(e)
    const stage3d = stage3dOf(e)
    // Alt+drag anywhere on 3D stage OR dragging outside the screen rotates the 3D device chassis.
    if (stage3d && (e.altKey || !box)) {
      orbit = { stage: stage3d, x: e.clientX, y: e.clientY, rx: rx3d, ry: ry3d }
      e.preventDefault()
      return
    }
    if (!box) return
    const at = devicePoint(box, e)
    if (!at) return
    press = { box, start: at, x: e.clientX, y: e.clientY, time: Date.now() }
  })

  document.addEventListener('pointermove', e => {
    if (orbit) {
      ry3d = Math.max(-75, Math.min(75, orbit.ry + (e.clientX - orbit.x) * 0.45))
      rx3d = Math.max(-60, Math.min(60, orbit.rx - (e.clientY - orbit.y) * 0.45))
      apply3d(orbit.stage)
    }
  })

  document.addEventListener('pointerup', e => {
    if (orbit) {
      orbit = null
      return
    }
    const p = press
    press = null
    if (!p) return
    const end = devicePoint(p.box, e) || p.start
    const dist = Math.hypot(e.clientX - p.x, e.clientY - p.y)
    const base = baseOf(p.box)
    if (dist < 10) {
      send(base, 'tap', { x: p.start.x, y: p.start.y })
    } else {
      const ms = Math.max(80, Math.min(1200, Date.now() - p.time))
      send(base, 'swipe', { x1: p.start.x, y1: p.start.y, x2: end.x, y2: end.y, ms })
    }
  })

  document.addEventListener('pointercancel', () => {
    press = null
    orbit = null
  })

  // Wheel scroll on the device screen translates to a swipe gesture.
  function wheel(e) {
    const at = devicePoint(e.currentTarget, e)
    if (!at) return
    e.preventDefault()
    const dy = Math.max(-360, Math.min(360, Math.round(e.deltaY)))
    const y2 = Math.max(10, Math.min(at.dh - 10, at.y - dy))
    send(baseOf(e.currentTarget), 'swipe', { x1: at.x, y1: at.y, x2: at.x, y2, ms: 180 })
  }
  document.addEventListener('pointerover', e => screenOf(e)?.addEventListener('wheel', wheel, { passive: false }))

  // Direct keyboard typing and special keys when the device screen is focused.
  document.addEventListener('keydown', e => {
    const box = screenOf(e)
    if (!box || e.isComposing || e.metaKey || (e.key === 'Tab' && e.shiftKey)) return
    if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'AltGraph'].includes(e.key)) return
    if (e.ctrlKey && 'cv'.includes(e.key.toLowerCase())) return
    e.preventDefault()
    const base = baseOf(box)
    if (e.key.length === 1 && !e.ctrlKey && !e.altKey) return send(base, 'type', { text: e.key })
    const keyMap = {
      Enter: 'enter', Backspace: 'backspace', Tab: 'tab', Escape: 'back',
      ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
    }
    const mapped = keyMap[e.key]
    if (mapped) send(base, 'key', { key: mapped })
  })

  document.addEventListener('paste', e => {
    const box = screenOf(e)
    const text = e.clipboardData?.getData('text')
    if (!box || !text) return
    e.preventDefault()
    send(baseOf(box), 'type', { text })
  })
})()
