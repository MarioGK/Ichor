'use strict'
// Settling a thread without a connection.
{
  const byId = id => document.getElementById(id)
  // Each entry is one request that Ichor did not get: its address, its fields, and the threads with the mark that they had.
  const KEY = 'ichor-outbox'
  const person = () => document.body.dataset.live?.match(/on=keys:(\w+)/)?.[1] ?? ''
  const stored = () => { try { const entries = JSON.parse(localStorage.getItem(KEY)); return Array.isArray(entries) ? entries : [] } catch { return [] } }
  const here = x => x.who === person() && x.workspace === document.body.dataset.workspace
  const box = () => stored().filter(here)
  const put = entries => {
    const list = [...stored().filter(x => !here(x)), ...entries]
    list.length ? localStorage.setItem(KEY, JSON.stringify(list)) : localStorage.removeItem(KEY)
    paint()
  }
  // Only the open thread can be put away, and its head has the mark.
  const headOf = id => location.pathname === '/t/' + id ? byId('head') : null
  const markOf = id => headOf(id)?.dataset.mark ?? ''
  const WORDS = { settle: 'Settled', open: 'Open again' }

  // Which of these a request is, or nothing. The button of the open thread has an address of its own.
  function waiting(to, options) {
    if ((options?.method ?? '').toUpperCase() !== 'POST') return null
    const url = new URL(to, location.href), fields = new URLSearchParams(options.body?.toString() ?? '')
    const verb = url.pathname.match(/^\/threads\/(settle)$/)?.[1], one = url.pathname.match(/^\/t\/([\w-]+)\/settle$/)?.[1]
    if (one) return headOf(one)?.dataset.part === 'settled' ? null : { url: '/threads/settle', verb: 'settle', ids: [one], fields: [['thread', one]] }
    const ids = fields.getAll('thread')
    if (!verb || !ids.length) return null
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
    // The way to Ichor can answer for it while it is gone.
    if (answer && ![502, 503, 504].includes(answer.status)) return answer
    if (!entry.who || !here(entry)) return answer ?? Response.error()
    entry.id = `w${Date.now()}`
    entry.marks = Object.fromEntries(entry.ids.map(id => [id, markOf(id)]))
    put([...box().map(x => ({ ...x, ids: x.ids.filter(id => !entry.ids.includes(id)) })).filter(x => x.ids.length), entry])
    const note = document.createElement('div')
    note.innerHTML = '<div class="toast offer"><span class="grow"></span><button type="button" class="btn ghost" data-c="toast.undo">Undo</button></div>'
    note.querySelector('span').textContent = `${WORDS[entry.verb]}. Waiting to sync with Ichor.`
    note.querySelector('button').setAttribute('data-on:click', `ichor.outbox.drop('${entry.id}')`)
    return new Response(note.innerHTML, { headers: { 'content-type': 'text/html', 'datastar-selector': '#toasts', 'datastar-mode': 'append' } })
  }

  // Shows in the open thread what still waits.
  function paint() {
    const all = new Map(box().flatMap(x => x.ids.map(id => [id, x.verb])))
    const open = location.pathname.match(/^\/t\/([\w-]+)$/)?.[1], verb = all.get(open)
    if (verb) ichor.note?.({ id: 'outbox', text: `${WORDS[verb]}, and waiting to sync with Ichor.`, dismiss: false })
    else ichor.unnote?.('outbox')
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
        const answer = await ask(entry.url, { method: 'POST', body: fields, headers: { 'X-Ichor-Workspace': entry.workspace }, signal: AbortSignal.timeout(20_000) })
        if (!here(entry) || answer.status === 401 || answer.status === 429 || answer.status >= 500) break
        put(box().filter(x => x.id !== entry.id))
        await ichor.apply(answer)
      }
    } catch { /* It is still away. */ }
    sending = false
  }
  ichor.outbox = { drop: id => put(box().filter(x => x.id !== id)) }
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
  addEventListener('ichor-page', paint)
  if (box().length) setTimeout(paint)
}
