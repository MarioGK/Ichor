'use strict'
// Going around with keys: recent threads, numbers in the menu, messages of a thread, areas of the page, lists, and sending
// in different ways. All of it is called from `brain/commands.blood`.
{
  const byId = id => document.getElementById(id)
  const seen = el => !!el?.isConnected && el.checkVisibility({ visibilityProperty: true }) && !!el.getClientRects().length
  const box = () => document.querySelector('#main #composer [name=text]')
  const run = noe.commands
  const element = (name, attrs = {}, ...inside) => {
    const el = document.createElement(name)
    for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v)
    el.append(...inside)
    return el
  }

  // --- Threads that this window had open, the last one first ---

  const MOST = 10
  const kept = name => JSON.parse(sessionStorage.getItem(name) || '[]')
  function remember() {
    const path = location.pathname
    if (/^\/[tpbm]\/[^/]+$/.test(path)) {
      const places = kept('noe-places-before').filter(p => p !== path)
      sessionStorage.setItem('noe-places-before', JSON.stringify([path, ...places].slice(0, 20)))
    }
    if (!/^\/t\/[^/]+$/.test(path)) return
    const title = document.querySelector('#head .title')?.textContent || document.title
    sessionStorage.setItem('noe-recent', JSON.stringify([{ url: path, title }, ...kept('noe-recent').filter(t => t.url !== path)].slice(0, 30)))
  }
  remember()
  addEventListener('noe-page', remember)

  // Threads of the menu fill the list when this window did not have ten yet.
  function recent() {
    const list = kept('noe-recent')
    for (const a of document.querySelectorAll('#side a[href^="/t/"]')) {
      const url = a.getAttribute('href')
      if (!list.some(t => t.url === url)) list.push({ url, title: a.querySelector('.name')?.textContent ?? a.textContent.trim() })
    }
    return list.slice(0, MOST)
  }
  let switcher = null
  function closeSwitcher() {
    switcher?.el.remove()
    switcher = null
  }
  function markSwitcher(at) {
    const all = [...switcher.el.children]
    switcher.at = (at + all.length) % all.length
    all.forEach((el, i) => el.setAttribute('aria-selected', i === switcher.at))
    switcher.el.setAttribute('aria-activedescendant', all[switcher.at].id)
    all[switcher.at].scrollIntoView({ block: 'nearest' })
    noe.announce?.(all[switcher.at].textContent)
  }
  function openSwitched() {
    const to = switcher?.list[switcher.at]
    closeSwitcher()
    if (to && to.url !== location.pathname) noe.visit(to.url)
  }
  run.recent = (by, event) => {
    by = +by
    if (switcher) { markSwitcher(switcher.at + by); return }
    const list = recent()
    if (!list.length) return false
    // The open thread is the first one, so that one step leads to the thread before it.
    const from = list[0].url === location.pathname ? 0 : -1
    const held = event && ['Control', 'Alt', 'Meta'].filter(k => event.getModifierState(k))
    const el = element('div', { id: 'recent', role: 'listbox', 'aria-label': 'Recent threads' }, ...list.map((t, i) => element('div', { class: 'item', role: 'option', id: 'recent-' + i, 'data-url': t.url }, t.title)))
    switcher = { list, el, at: 0, held }
    document.body.append(el)
    el.addEventListener('pointerdown', e => {
      const i = [...el.children].indexOf(e.target.closest('.item'))
      if (i >= 0) { e.preventDefault(); switcher.at = i; openSwitched() }
    })
    markSwitcher(from + by)
    // Without a key that is held, as from the palette, nothing will be released.
    if (!held?.length) openSwitched()
  }
  addEventListener('keyup', e => { if (switcher?.held.includes(e.key)) openSwitched() }, true)
  addEventListener('blur', closeSwitcher)
  noe.early.push(e => {
    if (!switcher) return false
    const by = { Tab: e.shiftKey ? -1 : 1, ArrowDown: 1, ArrowUp: -1 }[e.key]
    if (e.key === 'Escape') closeSwitcher()
    else if (by) markSwitcher(switcher.at + by)
    else if (e.key === 'Enter') openSwitched()
    else return false
    return true
  })
  run.lastThread = () => {
    const to = kept('noe-recent').find(t => t.url !== location.pathname)
    if (!to) return false
    noe.visit(to.url)
  }
  run.lastThread.can = () => kept('noe-recent').some(t => t.url !== location.pathname)
  run.last = () => {
    const to = kept('noe-places-before').find(p => p !== location.pathname)
    if (!to) return false
    noe.visit(to)
  }
  run.last.can = () => kept('noe-places-before').some(p => p !== location.pathname)

  // --- Numbers on the first nine threads while their key is held ---

  let holding = 0, numbered = null
  const nine = () => [...new Set([...document.querySelectorAll('#side a[href^="/t/"]')].filter(seen).map(a => a.getAttribute('href')))].slice(0, 9)
  function number() {
    const done = new Set()
    for (const a of document.querySelectorAll('#side a[href^="/t/"]')) {
      const to = a.getAttribute('href'), n = numbered && !done.has(to) ? numbered.indexOf(to) + 1 : 0
      done.add(to)
      if (n) { if (a.dataset.jump !== '' + n) a.dataset.jump = n } else if (a.dataset.jump) delete a.dataset.jump
    }
  }
  // A thread keeps its number until the key is released, whatever happens to the order meanwhile.
  const redraw = new MutationObserver(number)
  function drop() {
    clearTimeout(holding)
    if (!numbered) return
    redraw.disconnect()
    numbered = null
    number()
  }
  addEventListener('keydown', e => {
    if (!['Control', 'Alt', 'Meta', 'Shift'].includes(e.key)) return clearTimeout(holding)
    if (e.repeat || numbered) return
    clearTimeout(holding)
    const step = noe.keys.first('thread.jump.1').find(s => s.ctrl === e.ctrlKey && s.meta === e.metaKey && s.alt === e.altKey && s.shift === e.shiftKey)
    if (step) holding = setTimeout(() => {
      numbered = nine()
      number()
      const side = byId('side')
      if (side) redraw.observe(side, { childList: true, subtree: true })
    }, 250)
  }, true)
  addEventListener('keyup', e => { if (['Control', 'Alt', 'Meta', 'Shift'].includes(e.key)) drop() }, true)
  addEventListener('blur', drop)
  run.jump = n => {
    const to = (numbered ?? nine())[n - 1]
    if (!to) return false
    noe.visit(to)
  }

  // --- From message to message ---

  const scroller = () => byId('scroll')
  const prompts = () => [...document.querySelectorAll('#scroll .turn .mine:not(.bot)')]
  function goTo(el) {
    const list = scroller()
    list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - 14
    for (const old of document.querySelectorAll('.arrived')) old.classList.remove('arrived')
    el.classList.add('arrived')
    el.tabIndex = -1
    noe.announce?.(el.innerText.slice(0, 200))
  }
  run.turn = by => {
    const list = scroller(), all = prompts()
    if (!list || !all.length) return false
    const top = list.getBoundingClientRect().top + 14
    // What was reached last counts, because the last messages cannot get to the top.
    const arrived = all.findIndex(el => el.classList.contains('arrived') && seen(el))
    const near = el => Math.abs(el.getBoundingClientRect().top - top) < 4
    let to
    if (arrived >= 0 && (near(all[arrived]) || list.scrollTop + list.clientHeight >= list.scrollHeight - 2)) to = all[arrived + +by]
    else to = +by > 0 ? all.find(el => el.getBoundingClientRect().top > top + 4) : all.findLast(el => el.getBoundingClientRect().top < top - 4)
    if (to) goTo(to)
  }
  run.turn.can = () => prompts().length > 0
  addEventListener('wheel', () => document.querySelector('.arrived')?.classList.remove('arrived'), { passive: true })

  // The rail at the side: a strip for each message of a person.
  noe.onMain((root, later) => {
    const list = root.querySelector('#scroll')
    if (!list) return
    const rail = element('nav', { id: 'turn-rail', 'aria-label': 'Messages of this thread' }), card = element('div', { id: 'turn-card', hidden: '' })
    list.after(rail, card)
    let drawn = ''
    function draw() {
      const all = prompts(), room = Math.max(1, Math.floor((list.clientHeight - 80) / 24)), some = all.slice(-room)
      const now = some.map(el => el.id).join()
      if (now === drawn) return
      drawn = now
      rail.hidden = all.length < 2
      rail.replaceChildren(...some.map(el => {
        const b = element('button', { type: 'button', 'data-c': 'turn.rail', 'data-for': el.id, 'aria-label': 'Go to: ' + el.innerText.slice(0, 80) })
        b.addEventListener('click', () => { const to = byId(el.id); if (to) goTo(to) })
        return b
      }))
    }
    function show(e) {
      const b = e.target.closest?.('#turn-rail button'), mine = b && byId(b.dataset.for)
      if (!mine) return
      const answer = mine.closest('.turn').querySelectorAll('.it > .md')
      card.replaceChildren(element('b', {}, mine.innerText.trim().slice(0, 160)), element('p', {}, answer.length ? answer[answer.length - 1].innerText.trim().slice(0, 260) : 'No answer yet'))
      card.hidden = false
      const at = b.getBoundingClientRect(), all = root.getBoundingClientRect()
      card.style.top = Math.min(at.top - all.top, all.height - card.offsetHeight - 12) + 'px'
    }
    const hide = () => { card.hidden = true }
    rail.addEventListener('pointerover', show)
    rail.addEventListener('focusin', show)
    rail.addEventListener('pointerleave', hide)
    rail.addEventListener('focusout', hide)
    const changes = new MutationObserver(draw), size = new ResizeObserver(() => { drawn = ''; draw() })
    changes.observe(list, { childList: true, subtree: true })
    size.observe(list)
    later.push(() => { changes.disconnect(); size.disconnect() })
    draw()
  })

  // --- Areas ---

  const areas = () => [
    ['menu', byId('side')], ['settings', document.querySelector('#main .settings-nav')],
    ['conversation', scroller() ?? byId('main')], ['composer', byId('main')?.querySelector('#composer')], ['panel', byId('panel')],
  ].filter(([, el]) => seen(el) && el.getBoundingClientRect().right > 0 && el.getBoundingClientRect().left < innerWidth)
  // The innermost one: the pages of Settings are inside of the main part.
  const areaOf = el => areas().filter(([, a]) => a.contains(el)).reduce((a, b) => (!a || a[1].contains(b[1]) ? b : a), null)
  const FOCUS = 'a[href], button:not(:disabled), input:not(:disabled, [type=hidden]), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]'
  const lastIn = new Map()
  addEventListener('focusin', e => {
    const at = areaOf(e.target)
    if (at) lastIn.set(at[0], { el: e.target, name: e.target.dataset?.c, href: e.target.getAttribute('href') })
  })
  run.area = by => {
    const all = areas(), now = areaOf(document.activeElement)
    const at = now ? all.findIndex(a => a[0] === now[0]) : +by > 0 ? -1 : 0
    const [name, area] = all[(at + +by + all.length) % all.length]
    // What had the focus there last, also when it was drawn again since.
    const was = lastIn.get(name), mine = el => seen(el) && area.contains(el) && areaOf(el)?.[0] === name
    let to = was && mine(was.el) ? was.el : was?.name && [...area.querySelectorAll(`[data-c="${CSS.escape(was.name)}"]`)].find(el => mine(el) && el.getAttribute('href') === was.href)
    if (!to && name === 'composer') to = area.querySelector('[name=text]')
    if (!to && (name === 'menu' || name === 'settings')) to = [...area.querySelectorAll('[aria-current=page]')].find(seen)
    if (!to && name === 'conversation' && area.id === 'scroll') to = area
    to ||= [...area.querySelectorAll(FOCUS)].find(el => mine(el) && el.tabIndex >= 0) ?? area
    if (to === area) area.tabIndex = -1
    to.focus({ preventScroll: to === area, focusVisible: true })
  }

  // --- Lists: the menu, and the pages of Settings ---

  const LISTS = '#side, #main .settings-nav'
  const rowsOf = list => [...list.querySelectorAll('.side-list :is(a.row, button.row, .side-title a, .side-fold, summary), .side-top .item, .side-foot .item, .tabs a')].filter(seen)
  // This comes before `side.js`, which knows only the threads.
  addEventListener('keydown', e => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
    const list = e.target.closest?.(LISTS)
    if (!list || e.target.closest(':popover-open') || e.target.matches('input, select, textarea')) return
    const rows = rowsOf(list), row = rows.includes(e.target) ? e.target : rows.find(r => r.parentElement.contains(e.target)), at = rows.indexOf(row)
    const by = { ArrowDown: 1, ArrowUp: -1 }[e.key]
    let done = true
    if (by && at >= 0) rows[at + by]?.focus()
    else if (e.key === 'Home') rows[0]?.focus()
    else if (e.key === 'End') rows.at(-1)?.focus()
    else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && row) done = group(row, e.key === 'ArrowRight')
    else done = false
    if (done) { e.preventDefault(); e.stopImmediatePropagation() }
  })
  // Opens or closes the group that a row begins. In a group, Left goes to its beginning.
  function group(row, open) {
    const toggle = row.matches('[aria-expanded], summary') ? row : row.parentElement.querySelector(':scope > [aria-expanded]')
    const is = toggle && (toggle.localName === 'summary' ? toggle.parentElement.open : toggle.getAttribute('aria-expanded') === 'true')
    if (toggle && is !== open) {
      const again = `[data-c="${CSS.escape(row.dataset.c)}"]` + (row.getAttribute('href') ? `[href="${CSS.escape(row.getAttribute('href'))}"]` : '')
      const at = [...document.querySelectorAll(again)].indexOf(row)
      toggle.click()
      // The brain draws the list again, and the focus stays on the row.
      if (document.activeElement !== row) row.focus()
      setTimeout(() => { if (document.activeElement === document.body) document.querySelectorAll(again)[at]?.focus() }, 200)
      return true
    }
    if (open) return false
    const head = row.closest('.side-group, .side-folder')?.querySelector('.side-heading > .row, .side-place > .row')
    if (!head || head === row) return false
    head.focus()
    return true
  }

  // --- Sending ---

  // What happens once the brain has taken the message.
  function sent(then) {
    const form = byId('composer')
    if (!form || !box()?.value.trim() && !document.querySelector('#images > *')) return false
    const done = () => { clearTimeout(late); form.removeEventListener('sent', done); setTimeout(then) }
    const late = setTimeout(() => form.removeEventListener('sent', done), 60_000)
    form.addEventListener('sent', done)
    form.requestSubmit()
  }
  const way = value => { const field = document.querySelector('#composer [name=way]'); if (field) field.value = value }
  run.sendOther = () => { way('other'); return sent(() => way('')) }
  run.sendBackground = () => {
    way('background')
    return sent(() => { way(''); noe.say('Started in the background.') })
  }
  run.sendNew = () => sent(() => run.new())
  run.sendNext = () => {
    // The thread stays when messages wait, because then somebody is not done here.
    const stay = !!document.querySelector('#queue .queued')
    return sent(() => { if (!stay) run.thread(1) })
  }
  run.editWaiting = () => {
    const all = document.querySelectorAll('#queue [data-c="queue.edit"]')
    if (!all.length) return false
    all[all.length - 1].click()
  }
  run.editWaiting.can = () => !!document.querySelector('#queue [data-c="queue.edit"]')
  run.effort = by => {
    const menu = document.querySelector('#composer select[name=effort]')
    const to = menu && menu.selectedIndex + +by
    if (!menu?.options[to]) return false
    menu.selectedIndex = to
    for (const e of ['input', 'change']) menu.dispatchEvent(new Event(e, { bubbles: true }))
    noe.say('Effort: ' + menu.selectedOptions[0].text)
  }
  run.effort.can = by => !!document.querySelector('#composer select[name=effort]')

  // --- Citing ---

  let marked = ''
  document.addEventListener('selectionchange', () => {
    const s = getSelection(), inside = s.anchorNode && byId('scroll')?.contains(s.anchorNode)
    if (inside && !s.isCollapsed) marked = s.toString()
    // The palette takes the selection away, and its commands still need it.
    else if (!byId('palette')?.matches(':popover-open')) marked = ''
  })
  run.cite = () => {
    const area = box(), text = marked.trim()
    if (!area || !text) return false
    const quote = text.split('\n').map(l => '> ' + l).join('\n') + '\n\n'
    const before = area.value.slice(0, area.selectionStart)
    area.focus()
    area.setRangeText((before && !before.endsWith('\n') ? '\n\n' : '') + quote, area.selectionStart, area.selectionEnd, 'end')
    area.dispatchEvent(new Event('input', { bubbles: true }))
  }
  run.cite.can = () => !!box() && !!marked.trim()

  // --- The panel ---

  // Views of the panel that were closed or left, the last one at the end. Other tabs can add their address too.
  const CLOSED = 'noe-closed'
  noe.closed = to => sessionStorage.setItem(CLOSED, JSON.stringify([...kept(CLOSED).filter(x => x !== to), to].slice(-30)))
  const view = () => {
    const words = new URLSearchParams(location.search), panel = words.get('panel')
    if (panel === 'off' || !seen(byId('panel'))) return ''
    const rawTab = panel ?? document.querySelector('#panel .panel-head [aria-current=page]')?.dataset.c.replace('panel.', '')
    const tab = rawTab === 'beside' ? 'thread' : rawTab
    if (!tab) return ''
    const out = new URLSearchParams({ panel: tab })
    for (const w of ['mode', 'path', 'mission', 'file', 'line', 'other']) if (words.has(w)) out.set(w, words.get(w))
    return `${location.pathname}?${out}`
  }
  let shown = view()
  addEventListener('noe-page', () => {
    const now = view(), here = shown.split('?')[0] === location.pathname
    // A closed panel, or a file or side thread that gave its place to another view.
    if (shown && here && now !== shown && (!now || /[?&](file|path|mission|other)=/.test(shown))) noe.closed(shown)
    shown = now
  })
  run.reopen = () => {
    const all = kept(CLOSED), to = all.pop()
    if (!to) return false
    sessionStorage.setItem(CLOSED, JSON.stringify(all))
    shown = ''
    noe.visit(to)
  }
  run.reopen.can = () => kept(CLOSED).length > 0
  run.closePanel = () => {
    if (!seen(byId('panel'))) return false
    noe.visit('?panel=off')
  }
  run.closePanel.can = () => seen(byId('panel'))
  // Its width: dragging the edge, or the arrow keys on it. 360 to 1600 pixels, and the page beside it keeps some room.
  const root = document.documentElement
  function widen(px, keep = true) {
    const width = Math.round(Math.max(360, Math.min(1600, px)))
    root.style.setProperty('--panel', width + 'px')
    if (keep) localStorage.setItem('noe-panel', width)
    byId('panel-edge')?.setAttribute('aria-valuenow', width)
  }
  document.addEventListener('pointerdown', e => {
    if (e.target.id !== 'panel-edge' || e.button) return
    e.preventDefault()
    const move = m => widen(innerWidth - m.clientX, false)
    const end = m => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', end)
      removeEventListener('pointercancel', end)
      root.classList.remove('resizing')
      widen(innerWidth - m.clientX)
    }
    root.classList.add('resizing')
    addEventListener('pointermove', move)
    addEventListener('pointerup', end)
    addEventListener('pointercancel', end)
  })
  document.addEventListener('keydown', e => {
    if (e.target.id !== 'panel-edge') return
    const by = { ArrowLeft: 24, ArrowRight: -24, Home: -2000, End: 2000 }[e.key]
    if (!by) return
    e.preventDefault()
    widen(byId('panel').getBoundingClientRect().width + by)
  })
  const size = name => () => {
    if (!seen(byId('panel'))) return false
    const app = document.querySelector('.app'), on = app.classList.toggle(name)
    app.classList.remove(name === 'panel-wide' ? 'panel-over' : 'panel-wide')
    noe.announce?.(on ? (name === 'panel-wide' ? 'Panel is wide' : 'Panel covers the window') : 'Panel has its usual size')
  }
  run.panelWide = size('panel-wide')
  run.panelFull = size('panel-over')
  run.searchFiles = async () => {
    if (!byId('panel-toggle')?.matches('a')) return false
    if (!seen(document.querySelector('[data-c="files.search"]'))) await noe.visit('?panel=files')
    document.querySelector('[data-c="files.search"]')?.focus()
  }
  run.searchFiles.can = () => !!byId('panel-toggle')?.matches('a')
  run.linkPull = () => noe.palette('', 'link-pull')
  run.linkPull.can = () => location.pathname.startsWith('/t/')
  run.goToFile = () => noe.palette('', 'files')
  run.goToFile.can = () => location.pathname.startsWith('/t/')
  run.workspace = async n => {
    const answer = await fetch('/settings/workspaces/menu', { method: 'POST' })
    if (!answer.ok) return
    const page = new DOMParser().parseFromString(await answer.text(), 'text/html')
    const to = page.querySelectorAll('[data-c="workspace.open"]')[n - 1]?.getAttribute('data-on:click')?.match(/@post\("([^"]+)"\)/)?.[1]
    if (to) noe.act('post:' + to)
  }

  // --- Finding in a thread ---

  let finder = null
  function paint() {
    CSS.highlights?.delete('found')
    CSS.highlights?.delete('found-now')
    const list = scroller(), text = finder?.text.toLowerCase()
    if (!list || !text) return
    const all = new Highlight(), now = new Highlight(), walk = document.createTreeWalker(list, NodeFilter.SHOW_TEXT)
    while (walk.nextNode()) {
      const node = walk.currentNode, words = node.data.toLowerCase(), here = node.parentElement.closest('article')?.id === 'i-' + finder.ids[finder.at]
      for (let at = words.indexOf(text); at >= 0; at = words.indexOf(text, at + text.length)) {
        const range = new Range()
        range.setStart(node, at)
        range.setEnd(node, at + text.length)
        ;(here ? now : all).add(range)
      }
    }
    CSS.highlights?.set('found', all)
    CSS.highlights?.set('found-now', now)
  }
  async function stepTo(at) {
    if (!finder?.ids.length) return
    finder.at = (at + finder.ids.length) % finder.ids.length
    finder.count.textContent = `${finder.at + 1} of ${finder.ids.length}`
    const id = 'i-' + finder.ids[finder.at]
    // Older messages are not on the page until somebody wants them.
    if (!byId(id)) { finder.keep = true; await noe.visit(finder.path + '?all=1'); finder.keep = false; finder.field.focus() }
    const el = byId(id)
    if (el) {
      for (const d of el.querySelectorAll('details')) d.setAttribute('open', '')
      let cur = el
      while (cur && cur !== document.body) {
        if (cur.tagName === 'DETAILS') cur.setAttribute('open', '')
        cur = cur.parentElement
      }
      el.scrollIntoView({ block: 'center' })
    }
    paint()
  }
  async function look() {
    const text = finder.field.value
    finder.text = text
    if (!text.trim()) { finder.ids = []; finder.count.textContent = ''; return paint() }
    const mine = finder, answer = await fetch(finder.path + '/find', { method: 'POST', body: new URLSearchParams({ text }) })
    if (!answer.ok || finder !== mine || finder.text !== text) return
    finder.ids = await answer.json()
    if (!finder.ids.length) { finder.count.textContent = 'Nothing found'; return paint() }
    stepTo(finder.ids.length - 1)
  }
  function closeFinder() {
    byId('main')?.classList.remove('finding')
    finder?.el.remove()
    finder = null
    paint()
    box()?.focus({ preventScroll: true })
  }
  run.find = () => {
    if (!scroller()) return false
    if (finder) { finder.field.focus(); finder.field.select(); return }
    byId('main')?.classList.add('finding')
    const icon = (name, label, path, click) => {
      const b = element('button', { type: 'button', class: 'btn ghost icon', 'data-c': name, title: label, 'aria-label': label })
      b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`
      b.addEventListener('click', click)
      return b
    }
    const field = element('input', { type: 'search', 'data-c': 'find.text', placeholder: 'Find in this thread', 'aria-label': 'Find in this thread', autocomplete: 'off' })
    const count = element('span', { class: 'muted small num', role: 'status' })
    const el = element('div', { id: 'find-bar', role: 'search' }, field, count,
      icon('find.previous', 'Match before (Shift+Enter)', 'm6 15 6-6 6 6', () => stepTo(finder.at - 1)), icon('find.next', 'Next match (Enter)', 'm6 9 6 6 6-6', () => stepTo(finder.at + 1)), icon('find.close', 'Close (Esc)', 'M18 6 6 18M6 6l12 12', closeFinder))
    finder = { el, field, count, ids: [], at: 0, text: '', path: location.pathname }
    let soon
    field.addEventListener('input', () => { clearTimeout(soon); soon = setTimeout(look, 120) })
    field.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); stepTo(finder.at + (e.shiftKey ? -1 : 1)) }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFinder() }
    })
    document.body.append(el)
    field.focus()
  }
  run.find.can = () => location.pathname.startsWith('/t/') && !!scroller()
  function openFindFromQuery() {
    const q = new URLSearchParams(location.search).get('find')
    if (!q || !run.find.can()) return
    run.find()
    if (finder) { finder.field.value = q; look() }
  }
  addEventListener('noe-page', () => { if (finder && !finder.keep) closeFinder(); openFindFromQuery() })
  setTimeout(openFindFromQuery, 0)

  // --- Swiping ---

  // A swipe from the left edge brings the menu on a phone, and a swipe to the left takes it away.
  let touch = null
  const narrow = matchMedia('(max-width: 860px)')
  addEventListener('touchstart', e => {
    const t = e.touches[0], open = document.querySelector('.app.side-open')
    // A swipe over a row does something with its thread.
    if (e.target.closest?.('.side-line')) { touch = null; return }
    touch = narrow.matches && e.touches.length === 1 && (open || t.clientX < 28) ? { x: t.clientX, y: t.clientY, open: !!open } : null
  }, { passive: true })
  addEventListener('touchend', e => {
    if (!touch) return
    const t = e.changedTouches[0], dx = t.clientX - touch.x, dy = Math.abs(t.clientY - touch.y)
    if (Math.abs(dx) > 60 && dy < Math.abs(dx) / 2) {
      if (!touch.open && dx > 0) document.querySelector('[data-c="side.open"]')?.click()
      if (touch.open && dx < 0) byId('main').click()
    }
    touch = null
  }, { passive: true })

  // Two fingers to the side on a touchpad go back and forward. An arrow follows and says when it is far enough.
  const FAR = 220
  let pulled = 0, rest = 0, arrow = null
  function letGo(go) {
    clearTimeout(rest)
    const way = pulled
    pulled = 0
    arrow?.remove()
    arrow = null
    if (go && Math.abs(way) >= FAR) way < 0 ? history.back() : history.forward()
  }
  const moves = el => { for (; el && el !== document.body; el = el.parentElement) if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true; return false }
  addEventListener('wheel', e => {
    if (e.ctrlKey || Math.abs(e.deltaX) < 2 * Math.abs(e.deltaY) || !e.deltaX || (!pulled && moves(e.target)) || e.target.closest?.('.browser-page, .screen')) return
    pulled += e.deltaX
    arrow ??= document.body.appendChild(element('div', { id: 'swipe-arrow', 'aria-hidden': 'true' }))
    arrow.className = (pulled < 0 ? 'back' : 'forward') + (Math.abs(pulled) >= FAR ? ' far' : '')
    arrow.textContent = pulled < 0 ? '←' : '→'
    arrow.style.setProperty('--pull', Math.min(1, Math.abs(pulled) / FAR))
    clearTimeout(rest)
    rest = setTimeout(letGo, 160, true)
  }, { passive: true })
}
