'use strict'
// What this browser keeps for the time without a connection: copies of pages to read, and messages that wait to be sent.
//
// Copies are whole pages as the brain drew them, in the cache `noe-copies` of this browser. `sw.js` shows them when a page
// is opened without a connection, and `noe.js` when a link is. The newest threads are kept even when nobody opened them.
// Signing out deletes everything, and Settings, Devices shows how much it is.
//
//   noe.copies.page(url)     the kept page behind a link, or nothing
//   noe.letters.take(form, fields)   keeps a message that could not be sent
{
  const COPIES = 'noe-copies', FILES = 'noe-files', MOST_PAGES = 80, MOST_THREADS = 30, AGE = 30 * 86_400_000
  const byId = id => document.getElementById(id)
  const { el } = noe
  const { button } = el
  const read = (key, usual) => { try { return JSON.parse(localStorage.getItem(key)) ?? usual } catch { return usual } }
  const write = (key, value) => { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); return true } catch { return false } }
  const can = 'caches' in window && 'serviceWorker' in navigator
  const on = () => can && !!person() && owner() && localStorage.getItem('noe-copies') !== 'off'
  // The person of this page, as the brain names them in the topics.
  const person = () => document.body.dataset.live?.match(/on=keys:(\w+)/)?.[1] ?? ''
  const owner = () => read('noe-copy-owner', '') === person()

  // --- Signing out ---

  let generation = 0
  async function forget() {
    generation++
    clearTimeout(soon)
    if (can) await Promise.all([caches.delete(COPIES), caches.delete(FILES)])
  }
  // The brain asked for a sign-in instead of showing the page.
  document.addEventListener('click', event => {
    if (!event.target.closest?.('[data-c="settings.logout"]')) return
    write('noe-copy-owner', null)
    forget()
  }, true)

  // --- Copies ---

  // Pages with secrets, people and choices are not kept.
  const KEPT = /^\/($|t($|\/)|b($|\/)|m\/|p($|\/)|rooms$|activity$|asks$)/
  const nameOf = to => {
    const url = new URL(to, location.origin)
    if (url.origin !== location.origin || !KEPT.test(url.pathname) || /\/(login|settings)(\/|$)/.test(url.pathname)) return null
    return location.origin + url.pathname
  }
  async function put(to) {
    const name = nameOf(to)
    if (!name || !on() || noe.connection.lost) return
    const epoch = generation
    // Asked early means that nobody has read it.
    const answer = await fetch(name, { headers: { 'Noe-Early': '1', 'Noe-Copy': '1' } }).catch(() => null)
    if (!answer || epoch !== generation || !on()) return
    if (answer.status === 401) return forget()
    const copies = await caches.open(COPIES)
    if (answer.status === 403 || answer.status === 404) return copies.delete(name)
    if (!answer.ok) return
    const html = await answer.text(), title = html.match(/<title[^>]*>(.*?)<\/title>/)?.[1] ?? ''
    if (epoch !== generation || !on() || !html.includes(`on=keys:${person()}`)) return
    await copies.put(name, new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Noe-Kept': `${Date.now()}`, 'Noe-Title': encodeURIComponent(title), 'Noe-Size': `${new Blob([html]).size}` } }))
  }
  // The scripts and styles that the copies need.
  async function files() {
    const cache = await caches.open(FILES), wanted = [...document.querySelectorAll('script[src*="/web/"], link[rel=stylesheet]')].map(e => new URL(e.src || e.href).href)
    wanted.push(location.origin + '/web/icon.svg?v=' + document.body.dataset.files)
    const have = new Set((await cache.keys()).map(r => r.url))
    await Promise.all(wanted.filter(u => !have.has(u)).map(u => cache.add(u).catch(() => {})))
    // Copies of an older version still name their own files, so those go last.
    if (have.size > wanted.length * 3) for (const url of [...have].slice(0, have.size - wanted.length * 2)) if (!wanted.includes(url)) await cache.delete(url)
  }
  async function list() {
    if (!can) return []
    const copies = await caches.open(COPIES), out = []
    for (const request of await copies.keys()) {
      const h = (await copies.match(request))?.headers
      if (h) out.push({ url: request.url, at: +h.get('Noe-Kept'), title: decodeURIComponent(h.get('Noe-Title') ?? ''), size: +h.get('Noe-Size') })
    }
    return out.sort((a, b) => b.at - a.at)
  }
  async function tidy() {
    const copies = await caches.open(COPIES), all = await list()
    for (const [i, c] of all.entries()) if (i >= MOST_PAGES || Date.now() - c.at > AGE) await copies.delete(c.url)
  }

  // A page that is open is kept a few seconds after its last change, and the newest threads one after the other.
  let soon, since = 0
  function later(ms = 4000) {
    if (!on() || !nameOf(location.href)) return
    clearTimeout(soon)
    since ||= Date.now()
    soon = setTimeout(() => { since = 0; put(location.href).then(() => files()).catch(() => {}) }, Date.now() - since > 30_000 ? 0 : ms)
  }
  async function newest() {
    if (!on() || noe.connection.lost || document.hidden) return
    const have = new Map((await list()).map(c => [c.url, c.at]))
    const links = [...document.querySelectorAll('#side a[href^="/t/"]')].map(a => nameOf(a.getAttribute('href'))).filter(Boolean)
    for (const url of [...new Set(links)].slice(0, MOST_THREADS)) {
      if (Date.now() - (have.get(url) ?? 0) < 600_000) continue
      await new Promise(done => setTimeout(done, 400))
      if (noe.connection.lost || document.hidden) return
      await put(url)
    }
    await tidy()
  }

  noe.copies = {
    list, forget, on,
    async page(to) {
      const name = nameOf(to)
      if (!name || !on()) return null
      const kept = await (await caches.open(COPIES)).match(name)
      return kept && { ok: true, url: new URL(to, location.origin).href, html: await kept.text(), kept: kept.headers.get('Noe-Kept') }
    },
  }

  // --- Messages that wait ---

  const BOX = 'noe-letters'
  const all = () => read(BOX, []).filter(m => m.who === person())
  const others = () => read(BOX, []).filter(m => m.who !== person())
  const save = list => write(BOX, list.length || others().length ? [...others(), ...list] : null)
  let sending = false

  noe.letters = {
    count: () => all().length,
    // Returns false when it cannot be kept, and then the message stays in its field.
    take(form, fields) {
      if (!person() || !owner() || form.querySelector('#images')?.children.length) return false
      const once = fields.get('once') || crypto.randomUUID()
      const message = { id: once, who: person(), url: form.dataset.post, thread: form.dataset.thread ?? '', workspace: document.body.dataset.workspace ?? '', fields: [...fields], text: fields.get('text') ?? '', at: Date.now() }
      if (!save([...all().filter(m => m.id !== once), message])) return false
      draw()
      return true
    },
    send,
  }

  async function send() {
    if (sending || noe.connection.lost || !person() || !owner()) return
    sending = true
    try {
      for (;;) {
        // One after the other, in the order in which they were written. One that Noe refused waits for a person.
        const m = all().find(m => !m.wrong)
        if (!m || !owner()) break
        if (editing === m.id) break
        const body = new URLSearchParams(m.fields)
        body.set('once', m.id)
        const headers = m.workspace ? { 'X-Noe-Workspace': m.workspace } : {}
        const answer = await fetch(m.url, { method: 'POST', body, headers, signal: AbortSignal.timeout(20_000) }).catch(() => null)
        if (!answer || answer.status === 401 || answer.status >= 500) break
        const html = await answer.text().catch(() => null)
        if (html === null) break
        if (!answer.ok || !html.includes('id="sent"')) {
          const why = new DOMParser().parseFromString(html, 'text/html').body.textContent.trim().slice(0, 300)
          save(all().map(x => x.id === m.id ? { ...x, wrong: answer.status === 404 ? 'This thread is gone.' : (why || 'Noe did not take this message.') } : x))
          draw()
          continue
        }
        save(all().filter(x => x.id !== m.id))
        draw()
        const page = html.match(/noe\.visit\(&quot;(\/t\/[\w-]+)/)?.[1]
        if (page) offer(page, m.text)
      }
    } finally { sending = false }
  }
  function offer(page, text) {
    byId('toasts')?.append(el('div', { class: 'toast offer', 'data-stay': '' }, el('span', { class: 'grow' }, `Your thread “${text.trim().slice(0, 40)}” has started.`), el('a', { class: 'btn ghost', href: page, 'data-c': 'outbox.open' }, 'Open')))
  }

  let editing = ''
  function draw() {
    const form = byId('composer'), list = form ? all().filter(m => m.thread === (form.dataset.thread ?? '') && m.workspace === (document.body.dataset.workspace ?? '')) : []
    let box = byId('outbox')
    if (!list.length) return box?.remove()
    if (!box) box = el('div', { id: 'outbox', class: 'outbox', 'aria-label': 'Messages that are not sent yet' })
    if (box.nextElementSibling !== form) form.before(box)
    if (editing) return
    box.replaceChildren(...list.map(m => {
      const words = el('p', { class: 'outbox-text' }, m.text)
      const row = el('article', { class: 'outbox-row' }, el('span', { class: 'grow' }, words, el('small', { class: m.wrong ? 'wrong' : 'muted' }, m.wrong || 'Not sent yet. It goes out when Noe answers again.')),
        button('outbox.edit', 'Edit', () => {
          editing = m.id
          const area = el('textarea', { 'data-c': 'outbox.text', name: 'outbox', rows: '3', 'aria-label': 'The message' })
          area.value = m.text
          const done = () => { editing = ''; draw(); send() }
          row.replaceChildren(area, el('span', { class: 'line' },
            button('outbox.save', 'Save', () => {
              if (area.value.trim()) save(all().map(x => x.id === m.id ? { ...x, wrong: undefined, text: area.value, fields: x.fields.map(f => f[0] === 'text' ? ['text', area.value] : f) } : x))
              done()
            }, 'btn'),
            button('outbox.cancel', 'Cancel', done)))
          area.focus()
        }),
        button('outbox.delete', 'Delete', () => { save(all().filter(x => x.id !== m.id)); draw() }))
      return row
    }))
  }

  // --- The page of devices ---

  // How much is kept, by the kind of page, with one button for each and one for all.
  async function manage() {
    const box = byId('copies')
    if (!box) return
    const kinds = [['Threads', /^\/t\//], ['Bots', /^\/b(\/|$)/], ['Projects', /^\/p(\/|$)/], ['Missions and lists', /./]]
    const every = await list(), size = l => l.reduce((n, c) => n + c.size, 0), words = n => n < 1_000_000 ? `${Math.ceil(n / 1000)} kB` : `${(n / 1_000_000).toFixed(1)} MB`
    const groups = kinds.map(([name]) => ({ name, list: [] }))
    for (const c of every) groups[kinds.findIndex(k => k[1].test(new URL(c.url).pathname))].list.push(c)
    const clear = async list => { const copies = await caches.open(COPIES); for (const c of list) await copies.delete(c.url); manage() }
    const lever = el('input', { type: 'checkbox', 'data-c': 'copies.on', name: 'copies' })
    lever.checked = on()
    lever.onchange = async () => { localStorage.setItem('noe-copies', lever.checked ? 'on' : 'off'); if (!lever.checked) await forget(); else { await put('/'); newest() } manage() }
    box.replaceChildren(
      el('label', { class: 'field switch' }, el('span', { class: 'label' }, 'Read without a connection'), lever, el('small', {}, 'This browser keeps copies of the pages that you open and of the newest threads. Signing out deletes them.')),
      ...groups.filter(g => g.list.length).map(g => el('div', { class: 'line copies-row', 'data-kind': g.name }, el('span', { class: 'grow' }, g.name), el('span', { class: 'muted small num' }, `${g.list.length}, ${words(size(g.list))}`), button('copies.clear', 'Clear', () => clear(g.list)))),
      el('div', { class: 'line' }, el('span', { class: 'grow muted small num', id: 'copies-sum' }, every.length ? `${words(size(every))} in all` : 'Nothing is kept here.'), every.length ? button('copies.clear-all', 'Clear all', () => clear(every), 'btn') : null))
  }

  // --- Start ---

  if (performance.getEntriesByType('navigation')[0]?.responseStatus === 401) forget()
  if (person() && !document.querySelector('main.login')) {
    if (!owner() && !document.body.dataset.kept) {
      forget()
      write('noe-copy-owner', person())
    }
    if (can) navigator.serviceWorker.register('/web/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {})
    addEventListener('noe-page', () => { editing = ''; draw(); later(1500); manage() })
    addEventListener('noe-drawn', () => later())
    addEventListener('noe-back', () => { send(); later(500) })
    // Another window may have sent or added one.
    addEventListener('storage', e => { if (e.key === BOX) draw() })
    draw()
    later(1500)
    manage()
    setTimeout(newest, 6000)
    setInterval(newest, 120_000)
    setInterval(() => { if (!noe.connection.lost && all().some(m => !m.wrong)) send() }, 5000)
  }
}
