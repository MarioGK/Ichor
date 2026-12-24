'use strict'
// Keep only the person's unsent messages. A new sign-in can resume its own outbox.
{
  const byId = id => document.getElementById(id)
  const { el } = ichor
  const { button } = el
  const read = (key, usual) => { try { return JSON.parse(localStorage.getItem(key)) ?? usual } catch { return usual } }
  const write = (key, value) => { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); return true } catch { return false } }
  // The person of this page, as the brain names them in the topics.
  const person = () => document.body.dataset.live?.match(/on=keys:(\w+)/)?.[1] ?? ''
  const owner = () => read('ichor-letter-owner', '') === person()

  // --- Messages that wait ---

  const BOX = 'ichor-letters'
  const messagePath = /^\/t(?:\/[\w-]+\/say)?$/
  const stored = () => {
    const entries = read(BOX, [])
    return Array.isArray(entries) ? entries : []
  }
  const all = () => owner() ? stored().filter(m => m?.who === person()) : []
  const save = list => {
    if (!owner()) return false
    const entries = [...stored().filter(m => m?.who !== person()), ...list]
    return write(BOX, entries.length ? entries : null)
  }
  let sending = false, pending = '', editing = '', unlock
  const lockName = () => `${BOX}:${person()}`
  function releaseEdit() {
    editing = ''
    unlock?.()
    unlock = undefined
  }
  // Editing pauses delivery in all tabs. Never offer to delete an in-flight message.
  function change(message, action) {
    function apply() {
      if (editing || pending === message.id || !all().some(m => m.id === message.id && m.text === message.text)) return draw()
      action()
      if (editing) return new Promise(resolve => { unlock = resolve })
    }
    if (!navigator.locks) return apply()
    return navigator.locks.request(lockName(), { ifAvailable: true }, lock => {
      if (lock) return apply()
      ichor.note({ id: 'outbox-busy', text: 'Another tab is editing or sending messages. Try again when it finishes.', dismiss: true })
    })
  }

  ichor.letters = {
    count: () => all().length,
    // Returns false when it cannot be kept, and then the message stays in its field.
    take(form, fields) {
      if (!person() || !owner() || form.querySelector('#images')?.children.length) return false
      const once = fields.get('once')
      if (!once || !messagePath.test(form.dataset.post)) return false
      const message = { id: once, who: person(), url: form.dataset.post, thread: form.dataset.thread ?? '', workspace: document.body.dataset.workspace ?? '', fields: [...fields], text: fields.get('text') ?? '', at: Date.now() }
      if (!save([...all().filter(m => m.id !== once), message])) return false
      draw()
      return true
    },
    send,
  }

  async function send() {
    if (sending || editing || ichor.connection.lost || !person() || !owner()) return
    sending = true
    try {
      // One tab drains the shared box. Receipts also cover browsers without Web Locks.
      if (navigator.locks) await navigator.locks.request(lockName(), { ifAvailable: true }, lock => lock && deliver())
      else await deliver()
    } finally { sending = false; pending = ''; draw() }
  }
  async function deliver() {
    while (!ichor.connection.lost) {
      // One after the other, in the order in which they were written. One that Ichor refused waits for a person.
      const m = all().find(m => !m.wrong)
      if (!m || !owner()) break
      if (editing === m.id || !messagePath.test(m.url) || !Array.isArray(m.fields)) break
      pending = m.id
      draw()
      const body = new URLSearchParams(m.fields)
      body.set('once', m.id)
      body.set('letter_owner', m.who)
      const headers = m.workspace ? { 'X-Ichor-Workspace': m.workspace } : {}
      const answer = await fetch(m.url, { method: 'POST', body, headers, mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(20_000) }).catch(() => null)
      if (!answer || !owner() || answer.status === 401 || answer.status === 429 || answer.status >= 500) break
      const html = await answer.text().catch(() => null)
      if (html === null || !owner()) break
      if (!answer.ok || !html.includes('id="sent"')) {
        const why = new DOMParser().parseFromString(html, 'text/html').body.textContent.trim().slice(0, 300)
        if (!save(all().map(x => x.id === m.id ? { ...x, wrong: answer.status === 404 ? 'This thread is gone.' : (why || 'Ichor did not take this message.') } : x))) break
        draw()
        continue
      }
      if (!save(all().filter(x => x.id !== m.id))) break
      draw()
      const page = html.match(/ichor\.visit\(&quot;(\/t\/[\w-]+)/)?.[1]
      if (page) offer(page, m.text)
    }
  }
  function offer(page, text) {
    byId('toasts')?.append(el('div', { class: 'toast offer', 'data-stay': '' }, el('span', { class: 'grow' }, `Your thread “${text.trim().slice(0, 40)}” has started.`), el('a', { class: 'btn ghost', href: page, 'data-c': 'outbox.open' }, 'Open')))
  }

  function draw() {
    const form = byId('composer'), list = form ? all().filter(m => m.thread === (form.dataset.thread ?? '') && m.workspace === (document.body.dataset.workspace ?? '')) : []
    let box = byId('outbox')
    if (editing && !list.some(m => m.id === editing)) releaseEdit()
    if (!list.length) return box?.remove()
    if (!box) box = el('div', { id: 'outbox', class: 'outbox', 'aria-label': 'Messages that are not sent yet' })
    if (box.nextElementSibling !== form) form.before(box)
    if (editing) return
    box.replaceChildren(...list.map(m => {
      const words = el('p', { class: 'outbox-text' }, m.text)
      if (m.id === pending) return el('article', { class: 'outbox-row' }, words, el('small', { class: 'muted' }, 'Sending…'))
      const row = el('article', { class: 'outbox-row' }, el('span', { class: 'grow' }, words, el('small', { class: m.wrong ? 'wrong' : 'muted' }, m.wrong || 'Not sent yet. It goes out when Ichor answers again.')),
        button('outbox.edit', 'Edit', () => change(m, () => {
          editing = m.id
          const area = el('textarea', { 'data-c': 'outbox.text', name: 'outbox', rows: '3', 'aria-label': 'The message' })
          area.value = m.text
          const done = () => { releaseEdit(); draw(); send() }
          row.replaceChildren(area, el('span', { class: 'line' },
            button('outbox.save', 'Save', () => {
              if (!area.value.trim()) return area.focus()
              if (!save(all().map(x => x.id === m.id ? { ...x, wrong: undefined, text: area.value, fields: x.fields.map(f => f[0] === 'text' ? ['text', area.value] : f) } : x))) {
                area.setCustomValidity('Could not save your changes on this device.')
                area.reportValidity()
                return
              }
              done()
            }, 'btn'),
            button('outbox.cancel', 'Cancel', done)))
          area.focus()
        })),
        button('outbox.delete', 'Delete', () => change(m, () => { save(all().filter(x => x.id !== m.id)); draw() })))
      return row
    }))
  }

  // Remove old browser copies on upgrade, including on devices without notifications.
  for (const key of ['ichor-copies', 'ichor-copy-owner', 'ichor-keep-pulls']) write(key, null)
  if ('caches' in window) for (const key of ['ichor-copies', 'ichor-files', 'ichor-pulls']) caches.delete(key).catch(() => {})
  if (person() && !document.querySelector('main.login')) {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/web/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {})
    write('ichor-letter-owner', person())
    document.addEventListener('click', event => {
      if (event.target.closest?.('[data-c="settings.logout"]')) write('ichor-letter-owner', null)
    }, true)
    addEventListener('pagehide', releaseEdit)
    addEventListener('pageshow', draw)
    addEventListener('ichor-page', () => { releaseEdit(); draw() })
    addEventListener('ichor-back', send)
    addEventListener('storage', e => { if (e.key === BOX || e.key === 'ichor-letter-owner') draw() })
    draw()
    setInterval(() => { if (!ichor.connection.lost && all().some(m => !m.wrong)) send() }, 5000)
  }
}
