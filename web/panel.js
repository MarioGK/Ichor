// The right panel: its tabs, their order, its width, and what a key does. The brain draws one tab for each kind (Missions,
// Changes, Files, ...). This adds the open files as tabs of their own and keeps what a person closed, moved or named, for
// each page and only in this browser. Names of files are always set as text.
{
  const NS = 'http://www.w3.org/2000/svg'
  const DRAWINGS = {
    folder: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z',
    file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6',
    image: 'M3 3h18v18H3zM9 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM21 15l-5-5L5 21',
    table: 'M3 3h18v18H3zM3 9h18M3 15h18M9 3v18',
    gear: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
    terminal: 'm4 17 6-5-6-5M12 19h8',
    layers: 'm12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5',
    code: 'm16 18 6-6-6-6M8 6l-6 6 6 6',
    book: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5',
    play: 'm6 3 14 9-14 9z',
    x: 'M18 6 6 18M6 6l12 12',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    right: 'm9 6 6 6-6 6',
  }
  // The same signs as `file_sign` in kit/signs.blood.
  const KINDS = [
    [/\.(md|markdown|txt|pdf|log|rtf|docx|odt)$/, 'file', 'sky'], [/\.(png|jpe?g|gif|webp|svg|avif|ico|bmp|tiff?|hei[cf])$/, 'image', 'pink'],
    [/\.(json|csv|tsv|xlsx|ods|sql|db|sqlite3?|ipynb)$/, 'table', 'green'], [/\.(ya?ml|toml|ini|env|lock|conf)$/, 'gear', 'slate'],
    [/\.(sh|bash|fish|zsh)$/, 'terminal', 'slate'], [/\.(zip|gz|tar|tgz|7z|jar|dmg)$/, 'layers', 'orange'], [/\.epub$/, 'book', 'orange'],
    [/\.(mp[34]|webm|mov|wav|ogg|flac|m4a)$/, 'play', 'violet'], [/.\.[^.]+$/, 'code', 'violet'],
  ]
  const icon = (name, color) => {
    const svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    if (color) svg.setAttribute('class', 'h-' + color)
    path.setAttribute('d', DRAWINGS[name])
    svg.append(path)
    return svg
  }
  const leaf = path => path.split('/').pop()
  const fileIcon = (path, folder) => {
    if (folder) return icon('folder', 'teal')
    const kind = KINDS.find(k => k[0].test(leaf(path).toLowerCase()))
    return kind ? icon(kind[1], kind[2]) : icon('file', 'slate')
  }
  // An element with its name for the journey: el('button', {c: 'panel.more', class: 'btn'}, 'Text')
  const el = (tag, set = {}, ...inner) => {
    const e = document.createElement(tag)
    for (const [k, v] of Object.entries(set)) {
      if (v == null || v === false) continue
      if (k === 'c') e.dataset.c = v
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
      else e.setAttribute(k, v === true ? '' : v)
    }
    if (tag === 'button' && !set.type) e.type = 'button'
    e.append(...inner.filter(x => x != null))
    return e
  }
  // One menu for everything that opens at a control or at the pointer. Each item is [control, words, code, sign].
  function menu(at, items, label) {
    byId('noe-menu')?.remove()
    const box = el('div', { id: 'noe-menu', class: 'menu free', role: 'menu', popover: 'auto', 'aria-label': label })
    for (const [c, words, run, sign, off] of items) {
      if (!words) { box.append(el('hr')); continue }
      box.append(el('button', { c, class: 'item', role: 'menuitem', disabled: off, onclick: () => { box.hidePopover(); run() } }, sign ? icon(...sign) : null, el('span', {}, words)))
    }
    document.body.append(box)
    // Letting go of the right button would close a menu that opened when it went down.
    if (held && !at.getBoundingClientRect) { addEventListener('pointerup', () => setTimeout(() => { if (box.isConnected) place(box, at) }), { once: true }); return box }
    return place(box, at)
  }
  let held = false
  addEventListener('pointerdown', () => { held = true }, true)
  for (const over of ['pointerup', 'pointercancel']) addEventListener(over, () => { held = false }, true)
  function place(box, at) {
    box.showPopover()
    const r = at.getBoundingClientRect ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y }
    const w = box.offsetWidth, h = box.offsetHeight
    box.style.left = Math.max(6, Math.min(r.left, innerWidth - w - 6)) + 'px'
    box.style.top = Math.max(6, r.bottom + 4 + h > innerHeight ? Math.max(6, r.top - h - 4) : r.bottom + 4) + 'px'
    box.addEventListener('toggle', e => { if (e.newState === 'closed') setTimeout(() => box.remove()) })
    box.addEventListener('keydown', e => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key]
      if (!step) return
      e.preventDefault()
      const all = [...box.querySelectorAll('button:not(:disabled), select')]
      all[(all.indexOf(document.activeElement) + step + all.length) % all.length]?.focus()
    })
    box.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
    return box
  }
  const say = (text, bad) => {
    const note = el('div', { class: bad ? 'toast bad' : 'toast' }, text)
    byId('toasts')?.append(note)
  }

  // --- Tabs ---

  const page = () => location.pathname
  const read = (key, usual) => { try { return JSON.parse(localStorage.getItem(key)) ?? usual } catch { return usual } }
  const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* The browser is full. */ } }
  // Tabs of this page: `list` in their order, `gone` for kinds that somebody closed, `last` for closed ones to bring back.
  const load = () => ({ list: [], gone: [], last: [], ...read('noe-tabs:' + page(), {}) })
  function save(state) {
    write('noe-tabs:' + page(), { ...state, last: state.last.slice(-20) })
    // Only the newest pages are remembered.
    const all = [...new Set([page(), ...read('noe-tabs', [])])]
    for (const old of all.splice(200)) localStorage.removeItem('noe-tabs:' + old)
    write('noe-tabs', all)
  }
  const words = () => new URLSearchParams(location.search)
  const FILE_VIEWS = ['view', 'read', 'edit', 'manage']
  // Which tab an address belongs to.
  function keyOf(q) {
    const kind = q.get('panel')
    if (kind === 'files' && q.get('file')) return 'sent:' + q.get('file')
    if (kind === 'files' && q.get('path') && FILE_VIEWS.includes(q.get('mode'))) return 'file:' + q.get('path')
    return q.get('tab') ? `${kind}#${q.get('tab')}` : kind
  }
  let strip = null, kinds = new Map(), current = ''

  // Puts the tab of the address into the list. A file that was only looked at makes room for the next one.
  function settle(state) {
    for (const [i, kind] of [...kinds.keys()].entries()) {
      if (!state.list.some(t => t.k === kind) && !state.gone.includes(kind)) state.list.splice(Math.min(i, state.list.length), 0, { k: kind })
    }
    const q = words()
    const active = strip.querySelector('[aria-current="page"]')
    current = q.has('panel') ? keyOf(q) : active ? new URL(active.href).searchParams.get('panel') : ''
    if (!current || current === 'off') return
    state.gone = state.gone.filter(k => k !== current)
    let tab = state.list.find(t => t.k === current)
    const back = state.last.findIndex(t => t.k === current)
    if (!tab && back >= 0) {
      // It was closed and comes back to its old place.
      const [{ at, ...old }] = state.last.splice(back, 1)
      delete old.passing
      tab = old
      state.list.splice(Math.min(at, state.list.length), 0, tab)
    }
    if (!tab) {
      tab = { k: current }
      const was = state.list.findIndex(t => t.passing)
      if (current.startsWith('file:') || current.startsWith('sent:')) tab.passing = true
      if (tab.passing && was >= 0) state.list.splice(was, 1, tab)
      else state.list.push(tab)
    }
    if (current.includes(':') || current.includes('#') || (q.has('panel') && current !== 'files')) {
      const own = new URLSearchParams()
      for (const name of noe.PANEL_WORDS) if (q.get(name)) own.set(name, q.get(name))
      // Settings of a file are a visit and not a place to come back to.
      if (own.get('mode') !== 'manage') tab.a = '?' + own
      if (q.get('mode') === 'edit') delete tab.passing
    }
  }

  const draftOf = path => localStorage.getItem(`noe-draft:t:${page().split('/')[2]}:${path}`) !== null
  const nameOf = tab => tab.n || (tab.k.startsWith('file:') ? leaf(tab.k.slice(5)) : tab.k.startsWith('sent:') ? (tab.t || 'Attachment') : (kinds.get(tab.k.split('#')[0])?.getAttribute('aria-label') ?? tab.k) + (tab.k.includes('#') ? ' ' + tab.k.split('#')[1] : ''))

  function draw(state) {
    const twice = new Map()
    for (const t of state.list) twice.set(nameOf(t), (twice.get(nameOf(t)) ?? 0) + 1)
    strip.replaceChildren(...state.list.filter(t => t.k.includes(':') || t.k.includes('#') || kinds.has(t.k)).map(tab => {
      const on = tab.k === current ? 'page' : 'false'
      const base = kinds.get(tab.k)
      if (base) {
        if (tab.a) base.setAttribute('href', tab.a)
        base.setAttribute('aria-current', on)
        base.dataset.key = tab.k
        base.draggable = false
        base.querySelector('span').textContent = nameOf(tab)
        return base
      }
      const path = tab.k.startsWith('file:') ? tab.k.slice(5) : ''
      const kind = kinds.get(tab.k.split('#')[0])
      const sign = path || tab.k.startsWith('sent:') ? fileIcon(path || nameOf(tab)) : kind?.querySelector('svg')?.cloneNode(true)
      const folder = path && twice.get(nameOf(tab)) > 1 ? path.split('/').slice(0, -1).pop() : ''
      const unsaved = path && draftOf(path)
      const box = el('span', { class: 'ptab' + (tab.passing ? ' passing' : '') + (unsaved ? ' unsaved' : ''), 'data-key': tab.k, 'data-shown': on === 'page' },
        el('a', { c: 'panel.tab', href: tab.a ?? '?panel=files', 'aria-current': on, title: (path || nameOf(tab)) + (unsaved ? ', not saved' : ''), draggable: 'false' }, sign, el('span', {}, nameOf(tab)), folder ? el('small', {}, folder) : null),
        el('button', { c: 'panel.close', class: 'close', 'aria-label': 'Close ' + nameOf(tab), title: 'Close', onclick: () => close([tab.k]) }, icon('x')))
      return box
    }))
    const shown = strip.querySelector('[aria-current="page"]')
    if (shown) {
      const own = (shown.closest('.ptab') ?? shown), left = own.offsetLeft - strip.offsetLeft
      if (left < strip.scrollLeft || left + own.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left - 20
    }
  }
  function change(edit) {
    const state = load()
    edit(state)
    save(state)
    if (strip?.isConnected) draw(state)
    return state
  }

  function close(keys) {
    const before = load().list
    const state = change(s => {
      for (const k of keys) {
        const i = s.list.findIndex(t => t.k === k)
        if (i < 0) continue
        s.last.push({ ...s.list[i], at: i })
        noe.closed(location.pathname + addressOf(s.list[i]))
        s.list.splice(i, 1)
        if (kinds.has(k)) s.gone.push(k)
      }
    })
    if (!keys.includes(current)) return
    // The tab beside it, or no panel when nothing is left.
    const at = before.findIndex(t => t.k === current)
    const next = state.list[Math.min(Math.max(0, at - before.slice(0, at).filter(t => keys.includes(t.k)).length), state.list.length - 1)]
    noe.visit(next ? addressOf(next) : '?panel=off')
  }
  const addressOf = tab => tab.a ?? `?panel=${tab.k}`
  const reopen = () => { noe.commands.reopen() }
  const keep = key => change(s => { const t = s.list.find(t => t.k === key); if (t) delete t.passing })
  function rename(key) {
    const own = strip.querySelector(`[data-key="${CSS.escape(key)}"]`), label = own?.querySelector('span')
    if (!label) return
    const field = el('input', { c: 'panel.name', name: 'tab-name', class: 'tab-name', value: label.textContent, 'aria-label': 'Name of the tab' })
    const done = good => {
      if (!field.isConnected) return
      const name = field.value.trim().slice(0, 60)
      change(s => { const t = s.list.find(t => t.k === key); if (t && good) { if (name) t.n = name; else delete t.n; delete t.passing } })
    }
    field.addEventListener('keydown', e => {
      e.stopPropagation()
      if (e.key === 'Enter') { e.preventDefault(); done(true); strip.querySelector('[aria-current="page"]')?.focus() }
      if (e.key === 'Escape') { field.value = label.textContent; done(false) }
    })
    field.addEventListener('blur', () => done(true))
    field.addEventListener('click', e => e.preventDefault())
    label.replaceWith(field)
    field.focus()
    field.select()
  }

  // Another tab of the same kind, with the same view for now. A file is opened twice by nobody: its editor would have two texts.
  function again(key) {
    const kind = key.split('#')[0], from = load().list.find(t => t.k === key), q = new URLSearchParams((from?.a ?? '?panel=' + kind).slice(1))
    let n = 2
    while (load().list.some(t => t.k === `${kind}#${n}`)) n++
    q.set('tab', n)
    change(s => { s.list.splice(s.list.findIndex(t => t.k === key) + 1, 0, { k: `${kind}#${n}`, a: '?' + q }) })
    noe.visit('?' + q)
  }

  // Everything about one tab, and about the panel. `at` is a button or the place of the pointer.
  function tabMenu(at, key) {
    const state = load(), tab = state.list.find(t => t.k === key), i = state.list.indexOf(tab)
    const all = state.list.map(t => t.k)
    const items = []
    if (page().startsWith('/t/')) {
      for (const [kind, title] of [['thread', 'Beside'], ['linked-items', 'Linked items']]) {
        if (!kinds.has(kind)) items.push(['panel.open', 'Open ' + title, () => noe.visit('?panel=' + kind)])
      }
    }
    for (const [kind, link] of kinds) if (state.gone.includes(kind)) items.push(['panel.open', 'Open ' + link.title, () => noe.visit(`?panel=${kind}`), null])
    if (items.length) items.push([])
    if (tab) {
      if (!key.includes(':')) items.push(['panel.again', 'Open another one', () => again(key)])
      if (tab.passing) items.push(['panel.keep', 'Keep open', () => keep(key)])
      items.push(['panel.rename', 'Rename the tab', () => rename(key)])
      if (key.startsWith('file:')) items.push(['panel.copy-path', 'Copy path', () => copy(key.slice(5), 'The path is copied.')])
      items.push(['panel.close-this', 'Close', () => close([key])],
        ['panel.close-others', 'Close others', () => close(all.filter(k => k !== key)), null, all.length < 2],
        ['panel.close-right', 'Close to the right', () => close(all.slice(i + 1)), null, i === all.length - 1],
        ['panel.close-all', 'Close all', () => close(all)], [])
    }
    items.push(['panel.reopen', 'Open the last closed tab', reopen, null, !noe.can('view.reopenClosed')],
      ['panel.wide', app().classList.contains('panel-wide') ? 'Back to its size' : 'Wide panel', () => noe.commands.panelWide()],
      ['panel.full', app().classList.contains('panel-over') ? 'Back beside the page' : 'Fill the window', () => noe.commands.panelFull()])
    menu(at, items, 'Tabs of the panel')
  }
  async function copy(text, note) {
    try { await navigator.clipboard.writeText(text); say(note) } catch { say('The browser does not allow to copy here.', true) }
  }

  // A keyboard can move a tab without opening it. Restore focus after rebuilding the strip.
  function tabKey(e) {
    const own = e.target.closest('a')?.closest('[data-key]')
    if (!own || e.ctrlKey || e.metaKey || !e.shiftKey || !e.altKey) return
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
    if (!step) return
    e.preventDefault()
    e.stopPropagation()
    const key = own.dataset.key
    change(s => {
      const i = s.list.findIndex(t => t.k === key)
      if (i >= 0 && s.list[i + step]) s.list.splice(i + step, 0, s.list.splice(i, 1)[0])
    })
    const moved = strip.querySelector(`[data-key="${CSS.escape(key)}"]`)
    const link = moved.matches('a') ? moved : moved.querySelector('a')
    link.focus()
    link.scrollIntoView({block: 'nearest', inline: 'nearest'})
  }

  // Tabs move under the pointer, also with a finger.
  function drags(e) {
    const own = e.target.closest?.('[data-key]')
    if (!own || e.button || e.target.closest('.close, input') || !strip.contains(own)) return
    const from = e.clientX
    let moved = false
    const move = m => {
      if (!moved && Math.abs(m.clientX - from) < 6) return
      if (!moved) { moved = true; own.classList.add('dragged') }
      const over = [...strip.children].find(t => { const r = t.getBoundingClientRect(); return t !== own && m.clientX > r.left && m.clientX < r.right })
      if (!over) return
      const r = over.getBoundingClientRect()
      if (m.clientX > r.left + r.width / 2) over.after(own)
      else over.before(own)
    }
    const up = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      removeEventListener('pointercancel', up)
      own.classList.remove('dragged')
      if (!moved) return
      // The click after a drag opens nothing.
      const quiet = c => { c.preventDefault(); c.stopPropagation() }
      addEventListener('click', quiet, { capture: true, once: true })
      setTimeout(() => removeEventListener('click', quiet, true))
      const order = [...strip.children].map(t => t.dataset.key)
      change(s => { s.list.sort((a, b) => order.indexOf(a.k) - order.indexOf(b.k)) })
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', up)
  }

  function tabs(root) {
    strip = root.querySelector('#panel-strip > .tabs')
    if (!strip) return
    kinds = new Map([...strip.querySelectorAll('a')].map(a => [new URL(a.href).searchParams.get('panel'), a]))
    const state = load()
    // Keep optional tabs visible after leaving a side chat or the list of linked items.
    for (const [kind, title] of [['thread', 'Beside'], ['linked-items', 'Linked items']]) {
      if (!kinds.has(kind) && state.list.some(t => t.k === kind || t.k.startsWith(kind + '#'))) {
        kinds.set(kind, el('a', { href: '?panel=' + kind, c: 'panel.' + title.toLowerCase().replace(' ', '-'), 'aria-label': title, title }, icon('layers'), el('span', {}, title)))
      }
    }
    settle(state)
    save(state)
    draw(state)
    strip.setAttribute('aria-label', 'Panel tabs. Move a tab with Alt+Shift+Left or Right.')
    strip.addEventListener('keydown', tabKey)
    strip.addEventListener('pointerdown', drags)
    strip.addEventListener('dragstart', e => e.preventDefault())
    strip.addEventListener('auxclick', e => { const own = e.target.closest('[data-key]'); if (own && e.button === 1) { e.preventDefault(); close([own.dataset.key]) } })
    strip.addEventListener('dblclick', e => { const own = e.target.closest('[data-key]'); if (own) keep(own.dataset.key) })
    strip.addEventListener('contextmenu', e => { const own = e.target.closest('[data-key]'); if (own) { e.preventDefault(); tabMenu({ x: e.clientX, y: e.clientY }, own.dataset.key) } })
    strip.addEventListener('wheel', e => { if (!e.shiftKey && strip.scrollWidth > strip.clientWidth) strip.scrollLeft += e.deltaY }, { passive: true })
    root.querySelector('#panel-more')?.addEventListener('click', e => tabMenu(e.currentTarget, current))
  }

  // --- Width ---

  const app = () => document.querySelector('.app')
  // A line between two parts that a pointer or the arrow keys move. `size` tells the width now, `set` takes a new one.
  function sash(bar, { size, set, back, sign }) {
    bar.addEventListener('pointerdown', e => {
      if (e.button) return
      e.preventDefault()
      bar.focus()
      const from = e.clientX, was = size()
      bar.setPointerCapture(e.pointerId)
      document.documentElement.classList.add('sizing')
      const move = m => set(was + (m.clientX - from) * sign)
      const up = () => {
        bar.removeEventListener('pointermove', move)
        document.documentElement.classList.remove('sizing')
        set(size(), true)
      }
      bar.addEventListener('pointermove', move)
      bar.addEventListener('lostpointercapture', up, { once: true })
    })
    bar.addEventListener('keydown', e => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
      if (!step) return
      e.preventDefault()
      set(size() + step * sign * (e.shiftKey ? 80 : 20), true)
    })
    bar.addEventListener('dblclick', back)
  }
  // What the list of commands calls, see `brain/commands.blood`.
  const command = (name, can, run) => { noe.commands[name] = run; run.can = can }
  // A tab that belongs to the panel itself, such as Changes, closes the panel. A file closes only its own tab.
  command('closePanel', () => !!byId('panel')?.getClientRects().length, () => { if (strip?.isConnected && /[:#]/.test(current)) close([current]); else noe.visit('?panel=off') })

  noe.parts = { el, icon, fileIcon, leaf, menu, say, copy, sash, read, write, command, isMac: noe.keys.mac }
  // A file has another name now, or none.
  const moved = (from, to) => change(s => { for (const t of s.list) if (t.k === 'file:' + from) { t.k = 'file:' + to; t.a = `?panel=files&mode=view&path=${encodeURIComponent(to)}`; delete t.passing } })
  const gone = path => change(s => { s.list = s.list.filter(t => t.k !== 'file:' + path) })
  // Whether a view of the panel still has its tab, for the list of closed ones in `moving.js`.
  const has = to => load().list.some(t => /[:#]/.test(t.k) && t.k === keyOf(new URLSearchParams(to.split('?')[1])))
  noe.tabs = { keep, moved, gone, has, draw: () => { if (strip?.isConnected) draw(load()) }, named: (key, name) => change(s => { const t = s.list.find(t => t.k === key); if (t) t.t = name }) }
  const start = root => { if (root) tabs(root) }
  noe.features.panel.push(start)
  start(byId('panel'))
}
