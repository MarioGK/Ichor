'use strict'
// Moving in a thread: staying at its end while text arrives, coming back to where somebody was, older turns while they scroll
// up, and finding words. What to do with marked words is in `views.js` and `quotes.js`. Going from message to message is in `moving.js`. `ichor.js` starts this before the first picture.
{
  const byId = id => document.getElementById(id)
  const root = document.documentElement
  const NEAR = 80
  const atEnd = box => box.scrollHeight - box.scrollTop - box.clientHeight < NEAR
  const threadOf = () => location.pathname.match(/^\/t\/([\w-]+)$/)?.[1]
  const post = (what, fields = {}) => fetch(`/t/${threadOf()}/${what}`, { method: 'POST', body: new URLSearchParams(fields) })
  const own = () => [...document.querySelectorAll('#scroll .mine:not(.bot)')]

  // Where each thread was read last: the item at the top of the window, how far above it began, and the newest item seen.
  const places = JSON.parse(localStorage.getItem('ichor-read') || '{}')
  function remember(thread, place) {
    delete places[thread]
    places[thread] = place
    for (const old of Object.keys(places).slice(0, -200)) delete places[old]
    localStorage.setItem('ichor-read', JSON.stringify(places))
  }

  let now = null

  function reading(main, later) {
    now = null
    if (!main) return
    const box = main.querySelector('#scroll'), thread = threadOf()
    if (!box) return
    const button = byId('to-end'), turns = byId('turns')
    const ids = () => [...box.querySelectorAll('article[id^="i-"]')].map(e => e.id)
    const rest = waiting?.turns === turns ? waiting : null
    waiting = null
    const known = [...(rest?.nodes ?? []).flatMap(el => [...el.querySelectorAll('article[id^="i-"]')].map(e => e.id)), ...ids()]
    const was = places[thread] ?? {}
    // An address can name a message, for example from a search. Then that one comes into view, with its details open.
    // The same with older turns that were asked for by an address: somebody reads up there.
    const named = location.hash.startsWith('#i-') || byId('found-in') || new URLSearchParams(location.search).has('older')
    const found = location.hash.startsWith('#i-') && byId(location.hash.slice(1))
    const state = now = { box, thread, stay: !named, seen: new Set(known), fresh: 0, sent: false }
    let moved = 0

    const down = () => { if (state.stay) box.scrollTop = box.scrollHeight }
    const show = () => {
      const away = !atEnd(box)
      button.hidden = !away
      if (!away) state.fresh = 0
      if (!away) return
      // What waits down there matters more than how much it is.
      const asks = document.querySelector('.thread-foot .ask, .thread-foot [data-c^="ask."]'), works = turns.querySelector('.working')
      const words = asks ? 'A question waits' : state.fresh ? `${state.fresh} new` : works ? 'Working' : 'Scroll to end'
      const label = button.querySelector('span')
      if (label.textContent !== words) label.textContent = words
      button.classList.toggle('needs', !!asks)
    }
    const keep = () => {
      if (!thread) return
      const all = [...box.querySelectorAll('article[id^="i-"]')], last = all.at(-1)?.id
      if (atEnd(box)) return remember(thread, { last })
      const edge = box.getBoundingClientRect().top, first = all.find(e => e.getBoundingClientRect().bottom > edge)
      if (first) remember(thread, { last, item: first.id, off: Math.round(first.getBoundingClientRect().top - edge) })
    }
    box.addEventListener('scroll', () => {
      if (!box.isConnected) return
      const end = atEnd(box)
      if (end !== state.stay && !state.held) state.stay = end
      if (end) box.classList.remove('anchored-free')
      show()
      clearTimeout(moved)
      moved = setTimeout(() => { if (box.isConnected) keep() }, 200)
      if (box.scrollTop >= 600) return
      // The turns above are here already, they only come into the page a little later.
      if (rest?.nodes.length) { if (!end) ichor.wholeThread() } else older()
    }, { passive: true })

    // Once for each picture, however many scripts change something.
    let soon = 0
    const news = new MutationObserver(() => { soon ||= requestAnimationFrame(arrived) })
    function arrived() {
      soon = 0
      if (!box.isConnected) return
      for (const id of ids()) if (!state.seen.has(id)) {
        state.seen.add(id)
        const el = byId(id)
        if (state.sent && el.matches('.mine')) anchor(el)
        else if (!atEnd(box) && !el.closest('.history')) state.fresh++
      }
      // The answer is read from its start: when it is longer than the window, the message stays at the top.
      if (box.classList.contains('anchored') && turns.lastElementChild?.offsetHeight > box.clientHeight - 8) {
        box.classList.remove('anchored')
        state.stay = false
      }
      down()
      show()
    }
    // Every element of the thread would get a new style for it, so only while the last turn is as tall as the window.
    const view = () => { if (box.classList.contains('anchored')) box.style.setProperty('--view', `${box.clientHeight - 28}px`) }
    const size = new ResizeObserver(() => { view(); down(); show() })
    news.observe(box, { childList: true, subtree: true, characterData: true })
    size.observe(box)

    // The turn of a new message is as tall as the window, so its message is at the top when the page is at its end.
    function anchor() {
      state.sent = false
      if (!main.querySelector('#room-here')) box.classList.add('anchored')
      view()
      state.stay = true
    }
    const sent = () => { state.sent = true }
    main.addEventListener('sent', sent, true)
    // The message can be here before the answer to its form is.
    main.addEventListener('submit', e => { if (e.target.id === 'composer') sent() }, true)
    later.push(() => { news.disconnect(); size.disconnect(); cancelAnimationFrame(soon); clearTimeout(moved); keep(); closeFind() })

    // What came since the last visit has a line above it.
    if (was.last && was.last !== known.at(-1)) {
      const all = known, first = all[all.indexOf(was.last) + 1]
      if (all.includes(was.last) && first) {
        const line = document.createElement('style')
        line.textContent = `#${CSS.escape(first)}::before{content:"New since your last visit";display:block;margin-bottom:10px;padding-top:8px;border-top:1px solid var(--accent);color:var(--accent);font-size:12px}`
        box.append(line)
      }
    }
    if (rest) later.push(fillLater(state, rest, down))
    ichor.laidOut(() => {
      if (found) {
        found.querySelector('details')?.setAttribute('open', '')
        found.scrollIntoView({ block: 'center' })
      } else if (!named) {
        const mine = root.dataset.begin === 'mine' ? own().at(-1) : null
        if (was.item && byId(was.item)) {
          state.stay = false
          box.scrollTop += byId(was.item).getBoundingClientRect().top - box.getBoundingClientRect().top - was.off
        } else if (mine) {
          state.stay = false
          mine.scrollIntoView({ block: 'start' })
        } else down()
      }
      show()
    })
  }

  // --- The first picture of a long thread ---

  // Before a page is put in place, this takes out the turns above what can be seen. They come back one after the other while
  // the browser has nothing else to do, or all at once when something needs them, and what somebody reads stays where it is.
  let waiting = null, tall = innerHeight
  addEventListener('resize', () => { tall = innerHeight })
  ichor.trim = (doc, url) => {
    waiting = null
    const turns = doc.getElementById('turns'), thread = url.pathname.match(/^\/t\/([\w-]+)$/)?.[1]
    // Here the page does not begin at its end.
    if (!turns || !thread || places[thread]?.item || root.dataset.begin === 'mine' || url.hash || doc.getElementById('found-in') || ['older', 'find', 'at'].some(name => url.searchParams.has(name))) return
    // Rather too low than too high, so that there are always enough of them: lines of 110 letters.
    const all = [...turns.children], first = all.findIndex(el => el.matches('.turn'))
    if (first < 0) return
    let i = all.length, room = tall + 200
    while (i > first && (room > 0 || i > all.length - 4)) room -= 40 + all[--i].textContent.length / 110 * 18
    if (i - first < 2) return
    waiting = { turns, nodes: all.slice(first, i), before: all[i] }
    for (const el of waiting.nodes) el.remove()
  }
  function fillLater(state, { turns, nodes, before }, down) {
    const { box } = state, idle = window.requestIdleCallback ?? (f => setTimeout(f, 30)), stop = window.cancelIdleCallback ?? clearTimeout
    let wait = 0
    const fill = (time, all) => {
      if (!nodes.length || !box.isConnected) return
      const below = box.scrollHeight - box.scrollTop
      do {
        const el = nodes.pop()
        // After a lost connection the brain sends the whole list again.
        if (el.id && byId(el.id)) continue
        const next = before.isConnected ? before : byId(before.id)
        turns.insertBefore(el, next ?? turns.querySelector(':scope > .turn'))
        before = el
      } while (nodes.length && (all || (time?.timeRemaining?.() ?? 0) > 8))
      if (state.stay) down()
      else box.scrollTop = box.scrollHeight - below
      stop(wait)
      if (nodes.length) wait = idle(fill)
    }
    state.fill = () => fill(null, true)
    requestAnimationFrame(() => requestAnimationFrame(() => { wait = idle(fill) }))
    return () => { stop(wait); nodes.length = 0 }
  }
  // Everything of the open thread that the page has got is in it from now on.
  ichor.wholeThread = () => now?.fill?.()
  addEventListener('pagehide', () => { if (now) now.box.dispatchEvent(new Event('scroll')) })

  addEventListener('click', e => {
    if (!e.target.closest?.('#to-end')) return
    const { box } = now
    now.stay = true
    box.classList.remove('anchored')
    box.scrollTop = box.scrollHeight
  })

  // --- Older turns ---

  let loading = null
  const more = () => document.querySelector('#scroll .history > .older') ?? (document.querySelector('#scroll .history') ? null : document.querySelector('#turns > .older'))
  // They come above what is read now, and that stays where it is.
  function older() {
    ichor.wholeThread()
    if (loading || !more() || !now) return loading ?? Promise.resolve(false)
    const { box } = now
    loading = (async () => {
      try {
        let history = box.querySelector('.history')
        const first = (history ?? byId('turns')).querySelector('.turn')
        const answer = await post('older', { before: first.id })
        const html = answer.ok ? await answer.text() : ''
        if (!html || !box.isConnected) return false
        const page = new DOMParser().parseFromString(html, 'text/html')
        const top = first.getBoundingClientRect().top
        if (!history) {
          history = document.createElement('div')
          history.className = 'turns history'
          byId('turns').before(history)
        }
        history.querySelector(':scope > .older')?.remove()
        for (const el of page.querySelectorAll('article')) now.seen.add(el.id)
        history.prepend(...page.body.childNodes)
        box.scrollTop += first.getBoundingClientRect().top - top
        return true
      } catch (error) { console.warn(error); return false } finally { setTimeout(() => { loading = null }, 100) }
    })()
    return loading
  }
  document.addEventListener('click', e => {
    if (!e.target.closest?.('#scroll [data-c="thread.older"]') || e.ctrlKey || e.metaKey) return
    e.preventDefault()
    e.stopPropagation()
    older()
  }, true)
  // Loads until an item is there, for the find and the map.
  async function bring(item) {
    for (let i = 0; i < 200 && !byId(item) && more(); i++) { loading = null; if (!await older()) break }
    return byId(item)
  }

  // --- Finding ---

  let hits = [], at = 0, asked = 0
  const bar = () => byId('find-bar')
  const field = () => bar().querySelector('input')
  // Marks all places in one element, and gives them back.
  function ranges(el, words) {
    const out = [], want = words.toLowerCase(), walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, n => n.parentElement.closest('.msg-acts, .code-head, button, summary .more, .alert-title, .fnref, .back, svg, math') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
    // A word can go over several pieces of text, for example when a part of it is bold.
    let text = '', parts = []
    while (walk.nextNode()) { parts.push([text.length, walk.currentNode]); text += walk.currentNode.data }
    const low = text.toLowerCase()
    if (low.length !== text.length) return out
    const place = n => { let i = parts.length - 1; while (parts[i][0] > n) i--; return [parts[i][1], n - parts[i][0]] }
    for (let i = low.indexOf(want); i >= 0; i = low.indexOf(want, i + want.length)) {
      const range = document.createRange()
      range.setStart(...place(i))
      const [node, n] = place(i + want.length - 1)
      range.setEnd(node, n + 1)
      out.push(range)
    }
    return out
  }
  const total = () => hits.reduce((n, h) => n + h.count, 0)
  function count() { bar().querySelector('[role=status]').textContent = !field().value.trim() ? '' : total() ? `${at + 1} of ${total()}` : 'Nothing found' }
  function paint(chosen) {
    if (!CSS.highlights) return
    const all = hits.flatMap(h => { const el = byId(h.item); return el && !h.page ? ranges(el, field().value.trim()) : [] })
    CSS.highlights.set('found', new Highlight(...all))
    CSS.highlights.set('found-now', chosen ? new Highlight(chosen) : new Highlight())
    for (const el of document.querySelectorAll('.find-page')) el.classList.remove('find-page')
  }
  async function go() {
    count()
    if (!total()) return paint()
    const mine = asked
    let n = at, h = hits[0]
    for (h of hits) { if (n < h.count) break; n -= h.count }
    root.dataset.finding = ''
    now.stay = false
    if (h.fold && !byId(h.item)) {
      // The fold itself can be in a turn that is not loaded yet.
      for (let i = 0; i < 200 && !byId(h.fold) && more(); i++) { loading = null; if (!await older()) break }
    } else await bring(h.item)
    if (mine !== asked) return
    const el = await ichor.chat.reveal(h.fold, h.item)
    if (mine !== asked || !el) return
    const long = el.querySelector('[data-c="message.full"]')
    if (long && !el.hasAttribute('data-whole')) ichor.thread.full(long)
    for (const d of el.querySelectorAll('details')) d.open = true
    if (h.page) {
      paint()
      el.classList.add('find-page')
      el.scrollIntoView({ block: 'center' })
      return
    }
    const list = ranges(el, field().value.trim()), chosen = list[Math.min(n, list.length - 1)]
    paint(chosen)
    if (!chosen) return
    const r = chosen.getBoundingClientRect(), view = now.box.getBoundingClientRect()
    now.box.scrollTop += r.top - view.top - view.height / 2
  }
  async function ask() {
    const mine = ++asked, text = field().value.trim()
    if (!text) { hits = []; at = 0; count(); paint(); delete root.dataset.finding; return }
    const answer = await post('find', { text })
    if (mine !== asked || !answer.ok) return
    hits = await answer.json()
    // The newest place is the one that people usually look for.
    at = Math.max(0, total() - 1)
    await go()
  }
  function step(by) {
    if (!total()) return
    asked++
    at = (at + by + total()) % total()
    go()
  }
  function openFind(words) {
    if (!now?.thread) return false
    ichor.wholeThread()
    bar().hidden = false
    if (typeof words === 'string' && words) field().value = words
    const marked = getSelection().toString().trim()
    if (marked && marked.length <= 200 && !marked.includes('\n')) field().value = marked
    field().focus()
    field().select()
    if (field().value) ask()
  }
  function closeFind() {
    asked++
    hits = []
    for (const name of ['found', 'found-now']) CSS.highlights?.delete(name)
    delete root.dataset.finding
    for (const el of document.querySelectorAll('.find-page')) el.classList.remove('find-page')
    if (!bar() || bar().hidden) return
    bar().hidden = true
    document.querySelector('#composer [name=text]')?.focus({ preventScroll: true })
  }
  let typing
  document.addEventListener('input', e => { if (e.target.dataset?.c === 'find.text') { clearTimeout(typing); typing = setTimeout(ask, 150) } })
  document.addEventListener('keydown', e => {
    if (!e.target.closest?.('#find-bar')) return
    if (e.key === 'Enter' && e.target.localName === 'input') { e.preventDefault(); clearTimeout(typing); hits.length ? step(e.shiftKey ? -1 : 1) : ask() }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind() }
  }, true)

  // --- Keys ---

  // These scroll the thread from everywhere on its page, also while somebody writes.
  document.addEventListener('keydown', e => {
    if (!now?.box.isConnected || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented || document.querySelector(':popover-open')) return
    if (e.target.closest?.('.console, #panel, #find-bar, #side')) return
    const field = e.target.closest?.('input, textarea, ichor-editor, [contenteditable]'), { box } = now
    const page = box.clientHeight * .9
    if (e.key === 'PageUp') box.scrollTop -= page
    else if (e.key === 'PageDown') box.scrollTop += page
    // In a text these two belong to the line.
    else if (e.key === 'Home' && !field?.value) box.scrollTop = 0
    else if (e.key === 'End' && !field?.value) box.scrollTop = box.scrollHeight
    else return
    e.preventDefault()
  })

  // --- A new thread ---

  document.addEventListener('click', e => {
    const idea = e.target.closest?.('[data-c="home.suggest"]')
    const area = idea && document.querySelector('#composer [name=text]')
    if (!area) return
    area.value = idea.dataset.idea
    area.dispatchEvent(new Event('input', { bubbles: true }))
    area.focus()
  })

  ichor.thread = {
    older, step, close: closeFind,
    full: button => {
      const el = button.closest('article'), whole = el.toggleAttribute('data-whole')
      button.firstElementChild.textContent = whole ? 'Show less' : 'Show full message'
    },
  }
  // A hit of the search brings its words along.
  function askedFor() {
    const words = new URLSearchParams(location.search).get('find')
    if (words && now?.thread) openFind(words.slice(0, 200))
  }
  addEventListener('ichor-page', askedFor)
  ichor.features.main.push(reading)
  // An effect shows something above the end, see `effects.js`. Until it lets go, new text does not pull the chat down.
  ichor.holdChat = on => { if (now) { now.held = on; now.stay = !on && atEnd(now.box) } }
  if (byId('main')) {
    ichor.trim(document, new URL(location.href))
    reading(byId('main'), [])
  }
  // `keys.js` makes this list, and it comes later.
  addEventListener('DOMContentLoaded', () => {
    ichor.commands.find = () => openFind()
    askedFor()
    ichor.commands.find.can = () => !!now?.thread
  })
}
