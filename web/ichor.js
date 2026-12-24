// What a page needs on top of Datastar.
//
// A link does not load a new document. The brain sends the page, and only `live`, `main`, `panel` and `panel-toggle` are
// put in place, so the menu, its scroll position and its live connection stay. When the address asks for a panel and the
// main part shows the same as before, only the panel changes. Code of the brain opens a page with `ichor.visit(address)`.
//
// `ichor.features` has what starts with a part of the page. Each function gets the element and a list for what has to end
// when the part leaves. Another script can add its own before the page is ready. After each change the window gets the
// event `ichor-page`.
// Two windows can show two workspaces. Each request says which one its page belongs to.
const send = window.fetch
window.fetch = (to, options = {}) => {
  // Another site gets the request as it is: it would refuse a header that it does not know.
  if (new URL(to instanceof Request ? to.url : to, location.href).origin !== location.origin) return send(to, options)
  const headers = new Headers(options.headers)
  if (document.body?.dataset.workspace && !headers.has('X-Ichor-Workspace')) headers.set('X-Ichor-Workspace', document.body.dataset.workspace)
  return send(to, { ...options, headers })
}

// The width of the list on the left counts before anything is painted. `side.js` changes it.
{
  const kept = JSON.parse(localStorage.getItem('ichor-side-width') || 'null')
  if (kept?.width) document.documentElement.style.setProperty('--side', kept.width + 'px')
  document.documentElement.toggleAttribute('data-side-hidden', !!kept?.hidden)
}

const byId = id => document.getElementById(id)
const PANEL_WORDS = ['panel', 'mode', 'path', 'mission', 'file', 'line', 'column', 'to', 'tab', 'view', 'repo', 'base', 'show', 'plain', 'agent', 'other']
const SCROLLERS = ['#main .scroll', '#panel .panel-body']
const features = { main: [terminals, settings], panel: [terminals] }
const ending = { main: [], panel: [] }
window.ichor = Object.assign(window.ichor ?? {}, { features, PANEL_WORDS, visit: to => { ahead = null; return visit(to) } })

// What asks for a size or a place, or moves the focus, goes through `ichor.laidOut`. While a page is put in place it waits until
// every script has made its changes, so that the browser lays the page out once and not again for each of them.
let looks = null
ichor.laidOut = f => { if (looks) looks.push(f); else f() }
function lookNow() {
  const all = looks ?? []
  looks = null
  for (const f of all) try { f() } catch (error) { console.warn(error); ichor.broken?.(`${error?.stack ?? error}`, () => visit(location.href)) }
}

function start(part) {
  const root = byId(part)
  if (!root) return
  // A part that breaks must not leave a page that looks well and does nothing.
  try { for (const feature of features[part]) feature(root, ending[part]) } catch (error) {
    console.warn(error)
    ichor.broken?.(`${error?.stack ?? error}`, () => visit(location.href))
  }
}
function end(part) { for (const stop of ending[part].splice(0)) stop() }

// --- Going from page to page ---

const address = url => url.pathname + url.search
// Where each entry of the history was scrolled to. A reload keeps it.
const places = JSON.parse(sessionStorage.getItem('ichor-places') || '{}')
let here = history.state?.ichor ?? `${Date.now()}`
let turn = 0, stopper, ahead
// The path that somebody has just chosen, until its page is there.
let going = null
history.scrollRestoration = 'manual'

// A thread at its end stays at its end, however long it is by then.
function scrolled() {
  return SCROLLERS.map(css => {
    const box = document.querySelector(css)
    return !box || (box.id === 'scroll' && atEnd(box)) ? null : box.scrollTop
  })
}
function scrollBack(tops, only = SCROLLERS.keys()) {
  for (const i of only) {
    const box = document.querySelector(SCROLLERS[i])
    if (box && tops?.[i] != null) box.scrollTop = tops[i]
  }
}

// Links and forms of the panel only name their own words. The others in the address stay.
function whole(url) {
  if (url.pathname === location.pathname && url.searchParams.has('panel')) {
    for (const [name, value] of new URLSearchParams(location.search)) {
      if (!PANEL_WORDS.includes(name) && !url.searchParams.has(name)) url.searchParams.append(name, value)
    }
  }
  return url
}

// The page behind a link, or nothing when the browser itself should follow it.
function pageOf(link) {
  if (!link || link.target || link.hasAttribute('download')) return
  let to = link.getAttribute('href')
  // The panel may be open on a wide screen and not fit on this one.
  if (link.id === 'panel-toggle' && !byId('panel').getClientRects().length) to = link.dataset.open
  const url = new URL(to, location.href)
  if (url.origin !== location.origin || /^\/(web|w|image|page|raw|export|put|shelf|auth|pair|agent|_ichor|live)(\/|$)/.test(url.pathname)) return
  if (url.hash && address(url) === address(location)) return
  return whole(sameTab(url, link))
}

// The panel can have several tabs of one kind (`panel.js`). What is used in the second one stays in the second one.
function sameTab(url, from) {
  const now = new URLSearchParams(location.search)
  if (now.has('tab') && from.closest('.panel-body') && url.searchParams.get('panel') === now.get('panel') && !url.searchParams.has('tab')) url.searchParams.set('tab', now.get('tab'))
  return url
}

async function load(url, signal, early) {
  const headers = { 'Ichor-Part': '1' }
  if (early) headers['Ichor-Early'] = '1'
  const answer = await fetch(url, { headers, signal })
  return { ok: answer.ok, url: answer.url, html: await answer.text() }
}

// Asks for a page while the pointer is on its link. What changed until the click comes with the live connection.
function prepare(link) {
  const url = pageOf(link)
  if (!url || url.searchParams.has('panel')) return
  const key = address(url)
  if (ahead?.key === key && performance.now() - ahead.at < 3000) return
  ahead = { key, at: performance.now(), page: load(url, undefined, true).catch(() => null) }
}

async function visit(to, entry) {
  const url = whole(new URL(to, location.href))
  if (url.origin !== location.origin) return location.assign(url)
  const mine = ++turn
  stopper?.abort()
  stopper = new AbortController()
  const ready = ahead?.key === address(url) && performance.now() - ahead.at < 5000 ? ahead.page : null
  ahead = null
  document.documentElement.dataset.visiting = ''
  // The menu shows at once where it goes.
  going = url.pathname
  mark()
  // The mark is on the screen before the page is built. A window that nobody sees gets no pictures.
  const seen = document.hidden ? null : new Promise(ok => { requestAnimationFrame(() => setTimeout(ok)); setTimeout(ok, 100) })
  try {
    const page = await ready || await load(url, stopper.signal)
    await seen
    if (mine !== turn) return
    const doc = new DOMParser().parseFromString(page.html, 'text/html')
    // Another version of Ichor, other rights in another workspace, a page for people who are not signed in, or no page: the
    // browser opens it as a whole.
    const moves = doc.body.dataset.workspace !== document.body.dataset.workspace
    if (!page.ok || !doc.getElementById('main') || ['files', 'rights', 'rules', 'why'].some(name => doc.body.dataset[name] !== document.body.dataset[name]) || (moves && !(doc.getElementById('side') && ichor.patch))) {
      if (entry) location.reload()
      else location.assign(url)
      return
    }
    const shown = new URL(page.url)
    shown.hash = url.hash
    show(doc, shown, entry)
  } catch (error) {
    if (mine !== turn) return
    console.warn(error)
    if (entry) return location.reload()
    const note = document.createElement('div')
    note.className = 'toast'
    note.textContent = 'Ichor does not answer. Try again in a moment.'
    window.ichorOfferRecovery?.()
    byId('toasts').append(note)
  } finally {
    if (mine === turn) {
      delete document.documentElement.dataset.visiting
      going = null
      mark()
    }
  }
}

// Everything here happens between two pictures of the screen, so nothing in between can be seen.
function show(doc, url, entry) {
  const main = byId('main')
  const same = doc.getElementById('main').dataset.view === main.dataset.view
  const onlyPanel = same && url.searchParams.has('panel')
  const tops = scrolled(), list = byId('scroll'), below = list ? list.scrollHeight - list.scrollTop : 0
  const used = document.activeElement?.closest('#main [data-c], #panel [data-c], #panel-toggle')?.dataset.c
  places[here] = tops
  for (const open of document.querySelectorAll(':popover-open')) open.hidePopover()

  if (entry) here = entry
  else if (url.href !== location.href) {
    here = `${Date.now()}`
    history.pushState({ ichor: here }, '', url)
  }

  const parts = onlyPanel ? ['panel', 'panel-toggle'] : ['live', 'main', 'panel', 'panel-toggle']
  for (const part of parts) if (ending[part]) end(part)
  if (doc.body.dataset.workspace !== document.body.dataset.workspace) enter(doc)
  looks = []
  // Going back to a place in the middle needs everything above it.
  if (!same && !(entry && places[entry]?.[0] != null)) ichor.trim?.(doc, url)
  for (const part of parts) byId(part).replaceWith(doc.getElementById(part))
  const app = document.querySelector('.app'), next = doc.querySelector('.app')
  for (const name of ['wide', 'panel-open', 'can-panel']) app.classList.toggle(name, next.classList.contains(name))
  document.title = doc.title
  if (!onlyPanel) {
    for (const note of [...byId('toasts').children]) if (!note.hasAttribute('data-stay')) note.remove()
    start('main')
  }
  start('panel')
  mark()
  lookNow()

  if (entry) scrollBack(places[here], onlyPanel ? [1] : undefined)
  // Older messages come in above. What somebody reads stays where it is.
  else if (list && url.searchParams.has('older') && byId('scroll')) byId('scroll').scrollTop = byId('scroll').scrollHeight - below
  else if (same && !onlyPanel) scrollBack(tops)
  if (url.hash) byId(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView()
  focusAfter(onlyPanel, same && used)
  dispatchEvent(new CustomEvent('ichor-page'))
}

// Another workspace: what the frame of the page has of it changes, and the menu gets its marks. Everything else stays.
const OF_WORKSPACE = ['data-workspace', 'data-live', 'data-rank', 'data-can-report', 'data-keep-original', 'data-render-width', 'data-capture-flash']
function enter(doc) {
  for (const name of OF_WORKSPACE) {
    const value = doc.body.getAttribute(name)
    if (value === null) document.body.removeAttribute(name)
    else document.body.setAttribute(name, value)
  }
  ichor.patch(doc.getElementById('side').outerHTML)
}

// The focus stays on the control that somebody used, or goes to the field that waits for them, or to the new page.
function focusAfter(onlyPanel, used) {
  const now = document.activeElement
  if (byId('panel').contains(now) || byId('main').contains(now)) return
  const again = used && document.querySelector(`:is(#main, #panel) [data-c="${CSS.escape(used)}"], #panel-toggle[data-c="${CSS.escape(used)}"]`)
  const field = !onlyPanel && matchMedia('(pointer: fine)').matches && byId('main').querySelector('[autofocus]')
  const target = again || field || (onlyPanel ? null : byId('main'))
  target?.focus({ preventScroll: true })
}

addEventListener('click', e => {
  if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const url = pageOf(e.target.closest?.('a[href]'))
  if (!url) return
  e.preventDefault()
  visit(url)
})
addEventListener('submit', e => {
  const form = e.target
  // Datastar sends these. Before it is there, the browser would put the fields into the address.
  if (form.hasAttribute('data-on:submit__prevent')) e.preventDefault()
  if (e.defaultPrevented || (form.getAttribute('method') ?? 'get') !== 'get') return
  e.preventDefault()
  const url = new URL(form.getAttribute('action') ?? location.pathname, location.href)
  url.search = new URLSearchParams(new FormData(form, e.submitter))
  visit(sameTab(url, form))
})
let pointed
addEventListener('pointerover', e => {
  clearTimeout(pointed)
  const link = e.target.closest?.('a[href]')
  if (link && e.pointerType === 'mouse') pointed = setTimeout(prepare, 60, link)
}, { passive: true })
addEventListener('pointerdown', e => {
  if (!e.button) prepare(e.target.closest?.('a[href]'))
}, { passive: true })
// A change can make a page that is on its way old.
document.addEventListener('datastar-fetch', e => { if (e.detail.type === 'started') ahead = null })
let shownAddress = address(location)
addEventListener('ichor-page', () => { shownAddress = address(location) })
addEventListener('popstate', e => {
  // Only the place in the page is another one.
  if (address(location) === shownAddress) return
  visit(location.href, e.state?.ichor ?? 'first')
})
addEventListener('pagehide', () => {
  places[here] = scrolled()
  sessionStorage.setItem('ichor-places', JSON.stringify(Object.fromEntries(Object.entries(places).slice(-100))))
})

// --- The menu ---

// The brain draws one menu for everybody, so the browser marks where this window is.
function mark() {
  const area = going === null ? byId('main')?.dataset.area : '', path = going ?? location.pathname
  for (const link of document.querySelectorAll('#side a[href]')) {
    const to = link.getAttribute('href')
    const inside = to.split('/').length > 2 && path.startsWith(to + '/')
    const on = to === '/' ? false : to === path || to === area || inside
    if (on !== (link.getAttribute('aria-current') === 'page')) {
      if (on) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    }
  }
}
if (byId('side')) new MutationObserver(mark).observe(byId('side'), { childList: true, subtree: true, attributeFilter: ['href', 'aria-current'] })

// On a phone the pages of Settings are one row that scrolls.
function settings(root) {
  const row = root.querySelector('.settings-nav .tabs'), on = row?.querySelector('[aria-current="page"]')
  if (on) row.scrollLeft = on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2
}

// Sizes the frames of agent pages up to 20,000 px with an oscillation guard so height:100% loops cannot shake the page.
const frameFollowers = new WeakMap()
addEventListener('message', (event) => {
  // A sandboxed frame has no origin. Anything else is not one of ours.
  if (event.origin !== 'null' || !event.data) return
  if (event.data.ichor === 'height') {
    const raw = Number(event.data.height)
    if (!Number.isFinite(raw) || raw <= 0) return
    const height = Math.min(Math.max(Math.ceil(raw), 40), 20000)
    for (const frame of document.querySelectorAll('iframe[data-ichor-frame]')) {
      if (frame.contentWindow !== event.source) continue
      let f = frameFollowers.get(frame)
      if (!f) { f = { prev: null, dir: 0, flips: [], held: null }; frameFollowers.set(frame, f) }
      if (f.held != null) { frame.style.height = f.held + 'px'; continue }
      const nextDir = f.prev == null ? 0 : Math.sign(height - f.prev)
      const now = performance.now()
      if (nextDir !== 0 && nextDir === -f.dir) {
        f.flips = f.flips.filter(t => now - t < 1000)
        f.flips.push(now)
        if (f.flips.length >= 4) f.held = Math.max(height, f.prev ?? height)
      }
      if (nextDir !== 0) f.dir = nextDir
      f.prev = height
      frame.style.height = (f.held ?? height) + 'px'
    }
  }
})

// --- Threads ---

function atEnd(box) { return box.scrollHeight - box.scrollTop - box.clientHeight < 80 }

// The menu of efforts shows only what the chosen model takes.
addEventListener('change', e => {
  const efforts = e.target.name === 'model' ? e.target.selectedOptions?.[0]?.dataset.efforts : null
  const menu = e.target.form?.elements.effort
  if (efforts == null || !menu) return
  const words = {low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max'}, was = menu.value
  menu.length = 1
  for (const level of efforts.split(' ')) if (level) menu.add(new Option(words[level] || level, level, false, level === was))
})

// Serialize keyboard writes per terminal, coalescing input while a POST is in flight.
function terminals(root, later) {
  for (const terminal of root.querySelectorAll('[data-terminal]')) {
    const screen = terminal.querySelector('.screen')
    const post = (action, fields) => fetch(terminal.dataset.terminal + '/' + action, {method:'POST', body:new URLSearchParams(fields)})
    let pending = '', busy = false
    async function write(text) {
      pending += text
      if (busy) return
      busy = true
      try {
        while (pending) {
          const text = pending
          pending = ''
          if (!(await post('write', {text})).ok) throw Error()
        }
      } catch { screen.textContent = 'Connection lost. Reopen the terminal.' }
      finally { busy = false }
    }
    const keys = {Enter:'\r', Tab:'\t', Backspace:'\x7f', Escape:'\x1b', ArrowUp:'\x1b[A', ArrowDown:'\x1b[B', ArrowRight:'\x1b[C', ArrowLeft:'\x1b[D', Delete:'\x1b[3~', Home:'\x1b[H', End:'\x1b[F'}
    screen.onkeydown = e => {
      if (e.metaKey || e.isComposing || (e.ctrlKey && e.key.toLowerCase() === 'v')) return
      const key = keys[e.key] || (e.key.length === 1 && (e.ctrlKey ? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) & 31) : e.key))
      if (key) { e.preventDefault(); write(key) }
    }
    screen.onpaste = e => { e.preventDefault(); write(e.clipboardData.getData('text')) }
    const size = new ResizeObserver(() => { if (screen.isConnected) measure() })
    // The font and its size are a choice of the person, so a letter is measured.
    const measure = () => {
      const probe = screen.appendChild(Object.assign(document.createElement('span'), {textContent:'0'.repeat(100), style:'position:absolute;visibility:hidden;white-space:pre'}))
      const wide = probe.getBoundingClientRect().width / 100, high = parseFloat(getComputedStyle(screen).lineHeight) * screen.getBoundingClientRect().height / screen.offsetHeight
      probe.remove()
      const box = screen.getBoundingClientRect(), part = box.width / screen.offsetWidth
      post('resize', {cols:Math.max(1, Math.floor(screen.clientWidth * part / wide)), rows:Math.max(1, Math.floor(screen.clientHeight * part / high))})
    }
    addEventListener('ichor-look', measure)
    size.observe(screen)
    const output = new MutationObserver(() => { screen.scrollTop = screen.scrollHeight })
    output.observe(screen, {subtree:true, childList:true})
    later.push(() => { size.disconnect(); output.disconnect(); removeEventListener('ichor-look', measure) })
    // A panel that is only still open from the page before does not take the keys away from the composer.
    if (root.id === 'main' || new URLSearchParams(location.search).get('panel') === 'terminal') screen.focus()
  }
}


// --- The first page ---

// The width of the panel in this browser: one for each page, or one for all when the
// person wants that (Appearance). A page without its own takes the last one.
ichor.panelWidth = {
  all() { try { const kept = JSON.parse(localStorage.getItem('ichor-panel') ?? '{}'); return typeof kept === 'number' ? { all: kept, last: kept } : kept } catch { return {} } },
  place: () => document.documentElement.dataset.panelShared === 'on' ? 'all' : location.pathname,
  show() {
    const kept = this.all(), width = kept[this.place()] ?? kept.last, style = document.documentElement.style
    if (width) style.setProperty('--panel', width + 'px')
    else style.removeProperty('--panel')
  },
  keep(width) {
    const kept = this.all(), names = Object.keys(kept)
    if (names.length > 200) delete kept[names[0]]
    localStorage.setItem('ichor-panel', JSON.stringify({ ...kept, [this.place()]: width, last: width }))
  },
}
ichor.panelWidth.show()
for (const name of ['ichor-page', 'ichor-look']) addEventListener(name, () => ichor.panelWidth.show())
start('main')
start('panel')
mark()
history.replaceState({ ichor: here }, '')
if (performance.getEntriesByType('navigation')[0]?.type !== 'navigate') scrollBack(places[here])
