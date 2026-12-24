'use strict'
// One message to several models, and actions on threads that can be undone.
{
  const byId = id => document.getElementById(id)
  function toast(text, action, does, seconds = 7) {
    const box = document.createElement('div'), words = document.createElement('span')
    box.className = 'toast'
    words.textContent = text
    box.append(words)
    if (action) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn'
      b.dataset.c = action.name
      b.textContent = action.label
      b.onclick = () => { box.remove(); does() }
      box.classList.add('line')
      box.append(b)
    }
    byId('toasts').append(box)
    setTimeout(() => box.remove(), seconds * 1000)
    return box
  }

  // --- Several models ---

  function count() {
    const place = document.querySelector('#composer .several')
    if (!place) return
    const n = document.querySelectorAll('#several input:checked').length
    if (n) place.dataset.count = n
    else delete place.dataset.count
  }
  document.addEventListener('change', e => { if (e.target.matches?.('#several input')) count() })
  // The threads run in the background. The page stays, and what could not start comes back with its message.
  noe.several = ({ started, failed, why }, el) => {
    const form = el.closest('form'), text = form.elements.text.value, at = location.pathname + location.search, key = form.dataset.draft
    const words = started === 1 ? '1 thread started.' : `${started} threads started.`
    for (const box of form.querySelectorAll('#several input')) box.checked = failed.includes(box.value)
    count()
    if (!failed.length) {
      form.dispatchEvent(new Event('sent'))
      toast(words)
      return
    }
    toast(`${started ? words + ' ' : ''}${failed.length === 1 ? 'One model' : failed.length + ' models'} could not start. ${why}`, null, null, 12)
    // Somebody who went on meanwhile gets the message back with a click.
    if (!form.isConnected) toast('The message was not sent to every model.', { name: 'toast.restore', label: 'Restore prompt' }, () => {
      localStorage.setItem(key, JSON.stringify(text))
      noe.visit(at)
    }, 12)
  }

  // --- Settling and snoozing without a connection ---

  // Each entry is one request that Noe did not get: its address, its fields, and the threads with the mark that they had.
  const KEY = 'noe-outbox'
  const person = () => document.body.dataset.live?.match(/on=keys:(\w+)/)?.[1] ?? ''
  const stored = () => { try { const entries = JSON.parse(localStorage.getItem(KEY)); return Array.isArray(entries) ? entries : [] } catch { return [] } }
  const here = x => x.who === person() && x.workspace === document.body.dataset.workspace
  const box = () => stored().filter(here)
  const put = entries => {
    const list = [...stored().filter(x => !here(x)), ...entries]
    list.length ? localStorage.setItem(KEY, JSON.stringify(list)) : localStorage.removeItem(KEY)
    paint()
  }
  const rowOf = id => document.getElementById('side-' + id)
  const markOf = id => rowOf(id)?.dataset.mark ?? ''
  const WORDS = { settle: 'Settled', snooze: 'Snoozed', open: 'Open again' }

  // Which of these a request is, or nothing. The button of the open thread has an address of its own.
  function waiting(to, options) {
    if ((options?.method ?? '').toUpperCase() !== 'POST') return null
    const url = new URL(to, location.href), fields = new URLSearchParams(options.body?.toString() ?? '')
    const verb = url.pathname.match(/^\/threads\/(settle|snooze)$/)?.[1], one = url.pathname.match(/^\/t\/([\w-]+)\/settle$/)?.[1]
    if (one) return rowOf(one)?.dataset.part === 'settled' ? null : { url: '/threads/settle', verb: 'settle', ids: [one], fields: [['thread', one]] }
    const ids = fields.getAll('thread')
    if (!verb || !ids.length) return null
    // "In an hour" was meant from now on, and not from the moment when Noe is back.
    const minutes = +url.searchParams.get('minutes')
    if (minutes) { url.searchParams.delete('minutes'); url.searchParams.set('until', Date.now() + minutes * 60000) }
    return { url: url.pathname + url.search, verb, ids, fields: [...fields].filter(f => f[0] !== 'here' && f[0] !== 'next') }
  }
  const ask = window.fetch
  window.fetch = async (to, options) => {
    const entry = waiting(to, options)
    if (!entry) return ask(to, options)
    entry.who = person()
    entry.workspace = document.body.dataset.workspace
    let answer = null
    try { answer = await ask(to, options) } catch (e) { if (!(e instanceof TypeError)) throw e }
    // The way to Noe can answer for it while it is gone.
    if (answer && ![502, 503, 504].includes(answer.status)) return answer
    if (!entry.who || !here(entry)) return answer ?? Response.error()
    entry.id = `w${Date.now()}`
    entry.marks = Object.fromEntries(entry.ids.map(id => [id, markOf(id)]))
    put([...box().map(x => ({ ...x, ids: x.ids.filter(id => !entry.ids.includes(id)) })).filter(x => x.ids.length), entry])
    const note = document.createElement('div')
    note.innerHTML = '<div class="toast offer"><span class="grow"></span><button type="button" class="btn ghost" data-c="toast.undo">Undo</button></div>'
    note.querySelector('span').textContent = `${WORDS[entry.verb]}. Waiting to sync with Noe.`
    note.querySelector('button').setAttribute('data-on:click', `noe.outbox.drop('${entry.id}')`)
    return new Response(note.innerHTML, { headers: { 'content-type': 'text/html', 'datastar-selector': '#toasts', 'datastar-mode': 'append' } })
  }

  // Shows on the rows and in the open thread what still waits.
  function paint() {
    const all = new Map(box().flatMap(x => x.ids.map(id => [id, x.verb])))
    for (const row of document.querySelectorAll('#side-list .side-line[data-pending]')) if (!all.has(row.dataset.thread)) delete row.dataset.pending
    for (const [id, verb] of all) { const row = rowOf(id); if (row && row.dataset.pending !== verb) row.dataset.pending = verb }
    const open = location.pathname.match(/^\/t\/([\w-]+)$/)?.[1], verb = all.get(open)
    if (verb) noe.note?.({ id: 'outbox', text: `${WORDS[verb]}, and waiting to sync with Noe.`, dismiss: false })
    else noe.unnote?.('outbox')
  }

  let sending = false
  async function flush() {
    if (sending || !box().length) return
    sending = true
    try {
      for (;;) {
        const entry = box()[0]
        if (!entry) break
        const fields = new URLSearchParams(entry.fields.filter(f => f[0] !== 'thread'))
        for (const id of entry.ids) { fields.append('thread', id); fields.set('mark:' + id, entry.marks[id]) }
        fields.set('waited', '1')
        const answer = await ask(entry.url, { method: 'POST', body: fields, headers: { 'X-Noe-Workspace': entry.workspace }, signal: AbortSignal.timeout(20_000) })
        if (!here(entry) || answer.status === 401 || answer.status === 429 || answer.status >= 500) break
        put(box().filter(x => x.id !== entry.id))
        await noe.apply(answer)
      }
    } catch { /* It is still away. */ }
    sending = false
  }
  noe.outbox = { drop: id => put(box().filter(x => x.id !== id)) }
  function send() {
    if (sending || !box().length) return
    if (!navigator.locks) return flush()
    navigator.locks.request(KEY, { ifAvailable: true }, lock => lock && flush())
  }
  addEventListener('storage', e => { if (e.key === KEY) paint() })
  addEventListener('online', send)
  setInterval(send, 3000)
  const side = byId('side')
  if (side) new MutationObserver(() => { if (box().length) paint() }).observe(side, { childList: true, subtree: true })
  addEventListener('noe-page', paint)
  if (box().length) setTimeout(paint)
}
