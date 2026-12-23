// What a page needs on top of Datastar.
//
// A link does not load a new document. The brain sends the page, and only `live`, `main`, `panel` and `panel-toggle` are
// put in place, so the menu, its scroll position and its live connection stay. When the address asks for a panel and the
// main part shows the same as before, only the panel changes. Code of the brain opens a page with `noe.visit(address)`.
//
// `noe.features` has what starts with a part of the page. Each function gets the element and a list for what has to end
// when the part leaves. Another script can add its own before the page is ready. After each change the window gets the
// event `noe-page`.
const byId = id => document.getElementById(id)
const PANEL_WORDS = ['panel', 'mode', 'path', 'mission']
const SCROLLERS = ['#main .scroll', '#panel .panel-body']
const features = { main: [follow, compose, terminals, settings], panel: [terminals] }
const ending = { main: [], panel: [] }
window.noe = { features, visit: to => { ahead = null; return visit(to) } }

function start(part) {
  const root = byId(part)
  if (root) for (const feature of features[part]) feature(root, ending[part])
}
function end(part) { for (const stop of ending[part].splice(0)) stop() }

// --- Going from page to page ---

const address = url => url.pathname + url.search
// Where each entry of the history was scrolled to. A reload keeps it.
const places = JSON.parse(sessionStorage.getItem('noe-places') || '{}')
let here = history.state?.noe ?? `${Date.now()}`
let turn = 0, stopper, ahead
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
  if (url.origin !== location.origin || /^\/(web|image|page|auth|agent|_noe|live)(\/|$)/.test(url.pathname)) return
  if (url.hash && address(url) === address(location)) return
  return whole(url)
}

async function load(url, signal, early) {
  const headers = { 'Noe-Part': '1' }
  if (early) headers['Noe-Early'] = '1'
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
  try {
    const page = await ready || await load(url, stopper.signal)
    if (mine !== turn) return
    const doc = new DOMParser().parseFromString(page.html, 'text/html')
    // Another version of Noe, a page for people who are not signed in, or no page: the browser opens it as a whole.
    if (!page.ok || !doc.getElementById('main') || doc.body.dataset.files !== document.body.dataset.files) {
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
    note.textContent = 'Noe does not answer. Try again in a moment.'
    byId('toasts').append(note)
  } finally {
    if (mine === turn) delete document.documentElement.dataset.visiting
  }
}

// Everything here happens between two pictures of the screen, so nothing in between can be seen.
function show(doc, url, entry) {
  const main = byId('main')
  const same = doc.getElementById('main').dataset.view === main.dataset.view
  const onlyPanel = same && url.searchParams.has('panel')
  const tops = scrolled()
  const used = document.activeElement?.closest('#main [data-c], #panel [data-c], #panel-toggle')?.dataset.c
  places[here] = tops
  for (const open of document.querySelectorAll(':popover-open')) open.hidePopover()

  if (entry) here = entry
  else if (url.href !== location.href) {
    here = `${Date.now()}`
    history.pushState({ noe: here }, '', url)
  }

  const parts = onlyPanel ? ['panel', 'panel-toggle'] : ['live', 'main', 'panel', 'panel-toggle']
  for (const part of parts) {
    if (ending[part]) end(part)
    byId(part).replaceWith(doc.getElementById(part))
  }
  const app = document.querySelector('.app'), next = doc.querySelector('.app')
  for (const name of ['wide', 'panel-open', 'can-panel']) app.classList.toggle(name, next.classList.contains(name))
  document.title = doc.title
  if (!onlyPanel) {
    byId('toasts').replaceChildren()
    start('main')
  }
  start('panel')
  mark()

  if (entry) scrollBack(places[here], onlyPanel ? [1] : undefined)
  else if (same && !onlyPanel) scrollBack(tops)
  if (url.hash) byId(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView()
  focusAfter(onlyPanel, same && used)
  dispatchEvent(new CustomEvent('noe-page'))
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
  visit(url)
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
addEventListener('noe-page', () => { shownAddress = address(location) })
addEventListener('popstate', e => {
  // Only the place in the page is another one.
  if (address(location) === shownAddress) return
  visit(location.href, e.state?.noe ?? 'first')
})
addEventListener('pagehide', () => {
  places[here] = scrolled()
  sessionStorage.setItem('noe-places', JSON.stringify(Object.fromEntries(Object.entries(places).slice(-100))))
})

// --- The menu ---

// The brain draws one menu for everybody, so the browser marks where this window is.
function mark() {
  const area = byId('main')?.dataset.area
  for (const link of document.querySelectorAll('#side a[href]')) {
    const to = link.getAttribute('href')
    const inside = to.split('/').length > 2 && location.pathname.startsWith(to + '/')
    const on = to === '/' ? false : to === location.pathname || to === area || inside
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

// Sizes the frames of agent pages. A frame only says how tall its page is, and only its own height changes.
addEventListener('message', (event) => {
  // A sandboxed frame has no origin. Anything else is not one of ours.
  if (event.origin !== 'null' || !event.data || event.data.noe !== 'height') return
  const height = Number(event.data.height)
  if (!Number.isFinite(height)) return
  for (const frame of document.querySelectorAll('iframe[data-noe-frame]')) {
    if (frame.contentWindow !== event.source) continue
    frame.style.height = Math.min(Math.max(height, 40), 1200) + 'px'
  }
})

// --- Threads ---

function atEnd(box) { return box.scrollHeight - box.scrollTop - box.clientHeight < 80 }

// Keeps the newest line of a thread in view, until the person scrolls up to read.
function follow(root, later) {
  const box = root.querySelector('#scroll')
  if (!box) return
  // An address can name a message, for example from a search. Then that one comes into view, with its details open.
  const found = location.hash.startsWith('#i-') && byId(location.hash.slice(1))
  let stay = !found
  const down = () => { if (stay) box.scrollTop = box.scrollHeight }
  box.addEventListener('scroll', () => { stay = atEnd(box) }, { passive: true })
  const changes = new MutationObserver(down), size = new ResizeObserver(down)
  changes.observe(box, { childList: true, subtree: true, characterData: true })
  size.observe(box)
  later.push(() => { changes.disconnect(); size.disconnect() })
  down()
  if (found) {
    found.querySelector('details')?.setAttribute('open', '')
    found.scrollIntoView({ block: 'center' })
  }
}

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
    const size = new ResizeObserver(() => { if (screen.isConnected) post('resize', {cols:Math.floor(screen.clientWidth/7.83), rows:Math.floor(screen.clientHeight/18)}) })
    size.observe(screen)
    const output = new MutationObserver(() => { screen.scrollTop = screen.scrollHeight })
    output.observe(screen, {subtree:true, childList:true})
    later.push(() => { size.disconnect(); output.disconnect() })
    // A panel that is only still open from the page before does not take the keys away from the composer.
    if (root.id === 'main' || new URLSearchParams(location.search).get('panel') === 'terminal') screen.focus()
  }
}

// Keep only the text draft on this device. Images live in the form until accepted.
function compose(root, later) {
  const composer = root.querySelector('#composer')
  if (!composer) return
  const area = composer.querySelector('textarea'), images = composer.querySelector('#images')
  const key = composer.dataset.draft
  area.value = localStorage.getItem(key) || area.value
  let folder
  const mention = () => area.value.slice(0, area.selectionStart).match(/(?:^|\s)@([^\s]*)$/)?.[1]
  function filterFiles() {
    const prefix = mention()
    for (const b of composer.querySelectorAll('[data-path]')) b.hidden = prefix == null || !b.dataset.path.startsWith(prefix)
  }
  area.oninput = () => {
    localStorage.setItem(key, area.value)
    const prefix = mention()
    const path = prefix?.slice(0, prefix.lastIndexOf('/') + 1)
    if (path != null && folder !== path) composer.querySelector('#mention')?.dispatchEvent(new CustomEvent('mention', {detail:path}))
    folder = path
    filterFiles()
  }
  const names = new MutationObserver(filterFiles)
  names.observe(composer.querySelector('#mentions'), {childList:true})
  later.push(() => names.disconnect())
  composer.onclick = e => {
    const path = e.target.closest('[data-path]')?.dataset.path
    const prefix = mention()
    if (!path || prefix == null) return
    area.setRangeText(path + (path.endsWith('/') ? '' : ' '), area.selectionStart - prefix.length, area.selectionStart, 'end')
    area.focus()
    area.oninput()
  }
  let reading = 0
  function attach(files) {
    for (const file of files) {
      if (images.childElementCount + reading >= 5 || file.size > 10485760 || !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
        alert('Use up to five PNG, JPEG, GIF or WebP images of 10 MB each.')
        break
      }
      const reader = new FileReader()
      reading++
      reader.onloadend = () => {
        reading--
        if (!reader.result) return
        const remove = document.createElement('button'), field = document.createElement('input'), preview = new Image()
        remove.type = 'button'
        remove.dataset.c = 'composer.remove'
        remove.onclick = () => remove.remove()
        preview.alt = 'Remove ' + file.name
        preview.src = reader.result
        field.type = 'hidden'
        field.name = file.type
        field.value = reader.result.split(',')[1].replaceAll('+','-').replaceAll('/','_')
        remove.append(preview, field)
        images.append(remove)
      }
      reader.readAsDataURL(file)
    }
  }
  composer.querySelector('#attach').onchange = e => { attach(e.target.files); e.target.value = '' }
  composer.ondragover = e => e.preventDefault()
  composer.ondrop = e => { e.preventDefault(); attach(e.dataTransfer.files) }
  composer.onpaste = e => { if (e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files) } }
  composer.addEventListener('submit', e => {
    if (reading) { e.preventDefault(); e.stopImmediatePropagation() }
  }, true)
  composer.addEventListener('sent', () => {
    localStorage.removeItem(key)
    area.value = ''
    images.replaceChildren()
    filterFiles()
  })
}

// The palette's results are regular links. Keep typing in the search field.
const palette = document.querySelector('#palette')
let searching
function search() {
  const term = palette.querySelector('input').value
  const request = fetch('/palette', {method:'POST', body:new URLSearchParams({term})})
    .then(r => { if (!r.ok) throw Error(); return r.text() })
    .then(html => {
      if (searching === request) palette.querySelector('#matches').outerHTML = html
    }).catch(() => {
      if (searching === request) palette.querySelector('#matches').textContent = 'Search failed. Try again.'
    })
  searching = request
}
palette?.querySelector('input').addEventListener('input', search)
// It stays while pages change, so it asks again whenever it opens.
// This event comes before the change, so the field is empty before anybody types.
palette?.addEventListener('beforetoggle', e => { if (e.newState === 'open') palette.querySelector('input').value = '' })
palette?.addEventListener('toggle', e => {
  if (e.newState === 'open') { palette.querySelector('input').focus(); search() }
})
addEventListener('keydown', async e => {
  if (!palette) return
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    palette.togglePopover()
  }
  if (!palette.matches(':popover-open')) return
  const enter = e.key === 'Enter' && e.target.matches('input')
  if (!enter && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  const pending = searching
  await pending
  if (searching !== pending || !palette.matches(':popover-open')) return
  const links = [...palette.querySelectorAll('#matches a')]
  if (enter) links[0]?.click()
  else {
    const i = links.indexOf(e.target)
    links[e.key === 'ArrowDown' ? (i + 1) % links.length : i <= 0 ? links.length - 1 : i - 1]?.focus()
  }
})

// The patch can refresh while review notes are being written.
document.addEventListener('click', e => {
  const line = e.target.closest?.('#diff .dl[id]')
  if (!line) return
  const label = document.createElement('label'), note = document.createElement('textarea')
  label.textContent = line.id.replaceAll('%20', ' ')
  note.name = 'line:' + label.textContent
  note.dataset.c = 'changes.comment'
  note.rows = 2
  label.append(note)
  document.querySelector('#comments').append(label)
  note.focus()
})

// --- The first page ---

start('main')
start('panel')
mark()
history.replaceState({ noe: here }, '')
if (performance.getEntriesByType('navigation')[0]?.type !== 'navigate') scrollBack(places[here])
