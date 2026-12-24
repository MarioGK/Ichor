// Runs in every page before its own scripts. It tells the test which controls were visible, whether using a control
// changed anything, and what looks wrong. The test calls it through `__journey`; `__seen` is a DevTools binding.
(() => {
  if (window.top !== window || window.__journey) return
  // Links inside written text (Markdown) belong to the text and not to Noe.
  const CONTROL = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [data-c]'
  const CONTENT = '.md'

  // --- What is visible ---

  const style = el => getComputedStyle(el)
  const clips = v => v !== 'visible'
  const box = r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })
  const area = r => Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top)
  const cross = (a, b) => ({
    left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom),
  })
  const topLayer = el => el.matches(':popover-open, :modal')

  // The ancestors that can cut an element off. An element with a fixed position or in the top layer has none.
  function* frames(el) {
    for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      if (e !== el) {
        const s = style(e)
        if (clips(s.overflowX) || clips(s.overflowY)) yield [e, s]
      }
      if (topLayer(e) || style(e).position === 'fixed') return
    }
  }
  // The part of an element that its scrolling ancestors show.
  function shown(el) {
    let r = box(el.getBoundingClientRect())
    for (const [f] of frames(el)) r = cross(r, f.getBoundingClientRect())
    return r
  }
  const drawn = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  // Visible means that a person can get to it, also by scrolling, but not that it waits beside the page.
  function visible(el) {
    if (!drawn(el)) return false
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) return false
    // What has scrolled out of view inside a list is still there.
    let [dx, dy] = [scrollX, scrollY]
    for (let e = el; e; e = e.parentElement) {
      if (e !== el && e !== document.body && e !== document.documentElement) { dx += e.scrollLeft; dy += e.scrollTop }
      if (topLayer(e) || style(e).position === 'fixed') {
        const f = e.getBoundingClientRect()
        return f.right > 0 && f.left < innerWidth && f.bottom > 0 && f.top < innerHeight
      }
    }
    return r.right + dx > 0 && r.bottom + dy > 0
  }
  const short = t => { t = (t || '').replace(/\s+/g, ' ').trim(); return t.length > 60 ? t.slice(0, 57) + '...' : t }
  function name(el) {
    const own = el.closest('[data-c]')
    if (own) return own.dataset.c
    return `<${el.localName}> without data-c: ${short(el.innerText || el.getAttribute('aria-label') || el.name || el.id)}`
  }
  const controls = () => [...document.querySelectorAll(CONTROL)].filter(el => !el.closest(CONTENT) && visible(el))
  const all = c => [...document.querySelectorAll(`[data-c="${CSS.escape(c)}"]`)].filter(visible)

  // --- The ledger ---

  const told = new Set()
  function tell() {
    for (const el of controls()) {
      const n = name(el)
      if (!told.has(n)) { told.add(n); window.__seen(n) }
    }
  }
  let planned = false
  function plan() {
    if (planned) return
    planned = true
    setTimeout(() => { planned = false; tell() }, 30)
  }

  // --- Effects ---

  let lastChange = performance.now()
  // Parts of the page that change by themselves, such as a clock or text that is being written. They prove nothing about
  // a click. One change is no pattern: it can be the answer to the step before. So this keeps the last two times.
  const restless = new Map()
  let armed = null

  function changed(node, what) {
    const now = performance.now()
    lastChange = now
    const el = node.nodeType === 1 ? node : node.parentElement
    if (!el) return
    if (!armed) {
      if (document.readyState !== 'complete') return
      const at = restless.get(el)?.[1] ?? 0
      if (now - at > 50) restless.set(el, [at, now])
      return
    }
    if (armed.el.contains(el)) return
    // A new class or attribute on what holds the control, such as a patch that is now side by side.
    if (what.startsWith('attributes') && el.contains(armed.el)) { armed.effects.push(what); return }
    for (const r of armed.restless) if (r === el || r.contains(el)) return
    armed.effects.push(what)
  }
  new MutationObserver(list => {
    for (const m of list) changed(m.target, `${m.type} in ${where(m.target)}`)
    plan()
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
  function where(node) {
    const el = node.nodeType === 1 ? node : node.parentElement
    if (!el) return 'the page'
    return el.id ? '#' + el.id : el.dataset?.c || el.localName + (el.classList[0] ? '.' + el.classList[0] : '')
  }
  // Opening a popover or dialog changes no attribute, but it sends this event.
  document.addEventListener('toggle', e => { changed(e.target, `${e.newState} ${where(e.target)}`); plan() }, true)
  for (const e of ['load', 'resize', 'transitionend', 'animationend', 'scroll']) addEventListener(e, plan, true)
  document.addEventListener('DOMContentLoaded', plan)

  // --- Acting ---

  let last = null
  // Where to click on a control, or why that is not possible yet.
  function aim(c, text) {
    const candidates = all(c)
    let list = candidates.filter(el => !text || short(el.innerText).includes(text) || el.value === text || el.getAttribute('aria-label') === text)
    // An icon button can be identified by its row, for example the server being removed.
    if (!list.length && text) list = candidates.filter(el => (el.closest('.line, .tree-row') ?? el.closest('article'))?.innerText.includes(text))
    const no = why => { last = null; return { ok: false, why } }
    if (!list.length) {
      const hidden = document.querySelector(`[data-c="${CSS.escape(c)}"]`)
      return no(hidden && !text ? 'it is not visible' : 'it is not on the page')
    }
    const el = list[0]
    if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return no('it is disabled')
    // A link can take several lines; its first box is certainly on it.
    let r = el.getClientRects()[0]
    let x = r.left + r.width / 2, y = r.top + r.height / 2
    const seen = shown(el)
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || x < seen.left + 4 || x > seen.right - 4 || y < seen.top + 4 || y > seen.bottom - 4) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      r = el.getClientRects()[0]
      x = r.left + r.width / 2; y = r.top + r.height / 2
    }
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return no('it is outside the window and cannot be scrolled into it')
    if (!last || last.el !== el || last.x !== x || last.y !== y) { last = { el, x, y }; return { ok: false, why: 'it is still moving' } }
    const hit = document.elementFromPoint(x, y)
    if (!hit || !(el.contains(hit) || hit.closest('label')?.control === el)) {
      return { ok: false, why: `it is covered by ${hit ? `<${hit.localName}> ${where(hit)}` : 'something that takes no clicks'}` }
    }
    return { ok: true, x, y, kind: el.localName === 'input' ? el.type : el.localName }
  }

  // Remembers the state before a control is used. Changes inside the control itself do not count.
  function arm(c, text) {
    const el = last?.el?.dataset.c === c ? last.el : all(c)[0]
    if (!el) return false
    const now = performance.now()
    armed = { el, effects: [], restless: [...restless].filter(([, [before]]) => before && now - before < 1500).map(([e]) => e) }
    restless.clear()
    return true
  }
  function disarm() { const e = armed?.effects ?? []; armed = null; return e.slice(0, 5) }

  // The name under which a field is sent: its own name, or the signal that Datastar binds to it.
  function field(c) {
    const el = armed?.el?.dataset.c === c ? armed.el : all(c)[0]
    if (!el) return null
    let sent = el.name || ''
    for (const a of el.attributes) {
      if (!sent && a.name.startsWith('data-bind')) {
        const key = a.name.slice('data-bind'.length + 1).split('__')[0]
        sent = key ? key.replace(/-([a-z])/g, (_, l) => l.toUpperCase()) : a.value.replace(/^\$/, '')
      }
    }
    return { sent, value: el.type === 'checkbox' || el.type === 'radio' ? (el.checked ? 'on' : '') : el.value }
  }
  function focus(c, select) {
    const el = all(c)[0]
    if (!el) return false
    el.focus()
    if (select && el.select) el.select()
    return document.activeElement === el
  }
  // How many options lie between the chosen one and the wanted one. Null if there is no such option.
  function distance(c, wanted) {
    const el = all(c)[0]
    if (!el || el.localName !== 'select') return null
    const open = [...el.options].filter(o => !o.disabled)
    const at = open.findIndex(o => o.value === wanted || short(o.text) === wanted)
    return at < 0 ? null : at - open.indexOf(el.selectedOptions[0])
  }

  // The controls that a button opens to choose from, when it stands for a field: it names them in `data-rows`.
  const rowsOf = c => all(c)[0]?.dataset.rows ?? ''
  // Which of them has this value or text.
  const rowWith = (names, wanted) => names.split(' ').find(n => all(n).some(el => el.value === wanted || short(el.dataset.name || el.innerText) === wanted)) ?? ''

  function text(within) {
    if (!within) return words(document.body)
    const css = /^[#.\[]/.test(within) ? within : `[data-c="${CSS.escape(within)}"]`
    return [...document.querySelectorAll(css)].filter(drawn).map(words).join('\n')
  }
  const words = el => (el ? el.innerText ?? '' : '').replace(/\s+/g, ' ')

  // Whether the page is ready to be looked at: loaded, with its fonts, and with nothing moving that will stop.
  function calm() {
    if (document.readyState !== 'complete' || document.fonts.status !== 'loaded') return false
    return !document.getAnimations().some(a => {
      const t = a.effect?.getComputedTiming()
      return t && a.playState === 'running' && t.progress !== null && Number.isFinite(t.endTime)
    })
  }

  // --- Looks ---

  const canvas = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
  const known = new Map()
  // Any CSS color as [red, green, blue, alpha], the last from 0 to 1.
  function color(css) {
    if (!known.has(css)) {
      canvas.clearRect(0, 0, 1, 1)
      canvas.fillStyle = css
      canvas.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data
      known.set(css, [r, g, b, a / 255])
    }
    return known.get(css)
  }
  const over = (f, b, a = f[3]) => [0, 1, 2].map(i => f[i] * a + b[i] * (1 - a)).concat(1)
  // The color behind the content of an element, or null when a picture is behind it.
  function behind(el) {
    const layers = []
    for (let e = el; e; e = e.parentElement) {
      const s = style(e)
      if (s.backgroundImage !== 'none') return null
      const c = color(s.backgroundColor)
      if (c[3] > 0) layers.push(c)
      if (c[3] === 1) break
    }
    const page = style(document.documentElement).colorScheme.includes('dark') && !style(document.documentElement).colorScheme.includes('light')
    let out = page ? [18, 18, 18, 1] : [255, 255, 255, 1]
    for (const c of layers.reverse()) out = over(c, out)
    return out
  }
  function light([r, g, b]) {
    const f = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
  }
  function contrast(el, css) {
    const back = behind(el)
    if (!back) return null
    let alpha = color(css)[3]
    for (let e = el; e; e = e.parentElement) alpha *= Number(style(e).opacity)
    const a = light(over(color(css), back, alpha)), b = light(back)
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  }
  const isOff = el => !!el.closest(':disabled, [aria-disabled=true]')

  function looks() {
    const out = new Set()
    const root = document.documentElement
    if (root.scrollWidth > root.clientWidth + 1) {
      const wide = [...document.body.querySelectorAll('*')].filter(el => drawn(el) && shown(el).right > root.clientWidth + 1)
      const inner = wide.filter(el => !wide.some(other => other !== el && el.contains(other))).slice(0, 4).map(where)
      out.add(`the page is ${root.scrollWidth - root.clientWidth} pixels wider than the window, because of ${inner.join(', ') || 'its body'}`)
    }

    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    while (walk.nextNode()) {
      const el = walk.currentNode.parentElement
      if (!walk.currentNode.data.trim() || !el || el.closest('script, style, noscript, option') || !visible(el)) continue
      const label = `"${short(walk.currentNode.data)}"`
      range.selectNodeContents(walk.currentNode)
      cut(el, [...range.getClientRects()].filter(r => r.width > 0), label, out)
      pale(el, style(el).color, label, out)
    }
    for (const el of document.querySelectorAll('input, textarea, select')) {
      if (!visible(el) || ['checkbox', 'radio', 'range', 'color', 'file'].includes(el.type)) continue
      pale(el, el.value || !el.placeholder ? style(el).color : getComputedStyle(el, '::placeholder').color, name(el), out)
    }

    const list = controls().filter(el => el.dataset.c !== undefined || !el.closest('[data-c]'))
    for (const el of list) {
      if (!el.dataset.c) out.add(name(el))
      // The label around a switch or a field can be clicked too.
      const r = (el.closest('label') ?? el).getBoundingClientRect()
      if (r.width < 23.5 || r.height < 23.5) out.add(`${name(el)} is ${Math.round(r.width)} by ${Math.round(r.height)} pixels, less than 24`)
      if (/^(a|button)$/.test(el.localName) && style(el).display !== 'inline' && (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2)) {
        if (style(el).textOverflow !== 'ellipsis') out.add(`the content of ${name(el)} is bigger than the control`)
      }
    }
    const layer = el => { for (let e = el; e; e = e.parentElement) if (topLayer(e) || style(e).position === 'fixed') return e; return null }
    const spots = list.map(el => ({ el, r: shown(el), layer: layer(el) })).filter(s => area(s.r) > 0)
    for (let i = 0; i < spots.length; i++) {
      for (let j = i + 1; j < spots.length; j++) {
        const a = spots[i], b = spots[j]
        if (a.layer !== b.layer || a.el.contains(b.el) || b.el.contains(a.el)) continue
        const c = cross(a.r, b.r)
        if (c.right - c.left > 2 && c.bottom - c.top > 2) out.add(`${name(a.el)} and ${name(b.el)} overlap`)
      }
    }
    return [...out]
  }

  // Text that a box cuts off, unless the box shows an ellipsis or can be scrolled.
  function cut(el, rects, label, out) {
    if (!rects.length) return
    let x = true, y = true
    const boxes = [[el, style(el)], ...frames(el)]
    for (const [f, s] of boxes) {
      const b = f.getBoundingClientRect()
      if (b.width <= 1 || b.height <= 1) return // only for screen readers
      if (/auto|scroll/.test(s.overflowX)) x = false
      if (/auto|scroll/.test(s.overflowY)) y = false
      const hides = v => v === 'hidden' || v === 'clip'
      if (x && hides(s.overflowX) && s.textOverflow !== 'ellipsis' && rects.some(r => r.left < b.right && r.right > b.left && (r.right > b.right + 1 || r.left < b.left - 1))) {
        out.add(`${label} is cut at the side without an ellipsis`)
        return
      }
      if (y && hides(s.overflowY) && s.webkitLineClamp === 'none' && rects.some(r => r.top < b.bottom && r.bottom > b.top && Math.max(r.bottom - b.bottom, b.top - r.top) > r.height / 4)) {
        out.add(`${label} is cut at the top or bottom`)
        return
      }
      if (s.textOverflow === 'ellipsis') x = false
    }
  }

  function pale(el, css, label, out) {
    // The words over a page of a PDF have no color: they are there to be marked and copied.
    if (isOff(el) || el.closest('.textLayer')) return
    const s = style(el)
    const size = parseFloat(s.fontSize)
    const need = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5
    const have = contrast(el, css)
    if (have !== null && have < need - 0.005) out.add(`${label} has a contrast of ${have.toFixed(1)}, less than ${need}`)
  }

  // Every text of Noe itself on the page: whole texts and the labels of controls, but nothing that people or models wrote.
  // `Words.html` in the brain leaves out the same things.
  function texts() {
    // What a German page says is already a translation.
    if (document.documentElement.lang !== 'en') return []
    const OWN = 'time, script, style, pre, code, textarea, svg, kbd, noe-editor, .md, [translate=no], [data-ignore], iframe, [data-c="project.open"], [data-c="files.open"], [data-c="workspace.open"], [data-c="palette.thread"], [data-c="palette.room"], [data-c="palette.project"], [data-c="palette.bot"], [data-c="palette.mission"], [data-c="browser.app"]'
    const out = new Set(), add = t => { const text = t?.trim(); if (text && /[a-z]{2}/i.test(text) && !/^#[\da-f]{3,8}$/i.test(text)) out.add(text) }
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walk.nextNode()) if (!walk.currentNode.parentElement?.closest(OWN)) add(walk.currentNode.data)
    for (const el of document.querySelectorAll('[title], [aria-label], [placeholder]')) {
      if (el.closest('time, [translate=no], .md')) continue
      for (const name of ['title', 'aria-label', 'placeholder']) add(el.getAttribute(name))
    }
    for (const el of document.querySelectorAll('[data-on\\:click^="confirm("]')) add(JSON.parse(el.getAttribute('data-on:click').match(/^confirm\(("(?:[^"\\]|\\.)*")/)?.[1] ?? '""'))
    return [...out]
  }

  window.__journey = {
    texts,
    aim, arm, disarm, field, focus, distance, rowsOf, rowWith, text, calm, looks,
    effects: () => armed?.effects.length ?? 0,
    quiet: () => performance.now() - lastChange,
    controls: () => { tell(); return [...new Set(controls().map(name))] },
  }
})()
