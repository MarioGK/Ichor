'use strict'
// The board beside the chat with a god. On a wide screen it is there until somebody closes it, and this browser remembers
// that. Where the panel at the side leaves no room for it, it takes the place of the panel until it is closed. On a small
// one it lies over the chat, and Escape or a click beside it closes it again.
{
  const root = document.documentElement, wide = matchMedia('(min-width: 1180px)'), roomy = matchMedia('(min-width: 1800px)')
  const beside = () => document.getElementById('guild-beside')
  const button = () => document.querySelector('[data-c="board.open"]')
  let back = null

  // What counts is what somebody sees.
  const isOpen = () => !!beside()?.getClientRects().length
  const crowded = () => wide.matches && !roomy.matches && !!document.querySelector('.app.wide')
  const tell = () => button()?.setAttribute('aria-expanded', String(isOpen()))

  function board(open = !isOpen()) {
    // Who closes it with its own button keeps a place in the page.
    const inside = !open && beside()?.contains(document.activeElement)
    if (root.dataset.board === 'instead' && !open) rest()
    else if (crowded()) root.dataset.board = 'instead'
    else if (wide.matches) {
      if (open) delete root.dataset.board; else root.dataset.board = 'closed'
      localStorage.setItem('ichor-board', open ? 'open' : 'closed')
    } else if (open) {
      root.dataset.board = 'over'
      back = document.activeElement
      beside()?.querySelector('[data-c="board.close"]')?.focus()
    } else {
      delete root.dataset.board
      back?.isConnected && back.focus()
      back = null
    }
    if (inside) button()?.focus()
    tell()
  }
  ichor.board = board

  function rest() {
    if (wide.matches && localStorage.getItem('ichor-board') === 'closed') root.dataset.board = 'closed'; else delete root.dataset.board
    tell()
  }
  rest()
  for (const width of [wide, roomy]) width.addEventListener('change', rest)
  addEventListener('ichor-page', rest)
  addEventListener('keydown', e => { if (e.key === 'Escape' && !wide.matches && root.dataset.board === 'over') { e.preventDefault(); board(false) } })
  addEventListener('click', e => {
    if (wide.matches || root.dataset.board !== 'over') return
    if (!e.target.closest('#guild-beside, [data-c="board.open"]')) board(false)
  })

  // Quests or the tavern, beside the chat.
  ichor.boardTab = name => {
    if (name === 'tavern') root.dataset.boardTab = name; else delete root.dataset.boardTab
    for (const b of document.querySelectorAll('.g-two [data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name))
    if (name === 'tavern') end(true)
  }
  addEventListener('ichor-page', () => { ichor.boardTab('quests'); end(true) })

  // Whom the next message in the tavern answers.
  ichor.tavern = (id = '', name = '') => {
    const form = document.getElementById('tavern-form')
    if (!form) return
    form.reply.value = id
    const to = form.querySelector('.g-to')
    to.hidden = !id
    to.querySelector('span').textContent = name && `Answers ${name}`
    if (id) form.text.focus()
  }
  // The words stay until the message is there, so a message that was refused can be changed.
  let sent = false
  ichor.tavernSent = () => { sent = true }
  const kept = () => {
    const form = document.getElementById('tavern-form')
    if (!sent || !form) return
    sent = false
    form.text.value = ''
    ichor.tavern()
  }

  // The newest message is at the end. Who reads further up stays there.
  const box = () => document.getElementById('tavern-scroll') ?? (root.dataset.boardTab === 'tavern' ? beside() : null)
  let near = true
  function end(always) { const b = box(); if (b && document.getElementById('tavern-feed') && (always || near)) b.scrollTop = b.scrollHeight }
  addEventListener('scroll', e => { if (e.target === box()) near = e.target.scrollHeight - e.target.scrollTop - e.target.clientHeight < 90 }, true)
  new MutationObserver(all => { if (all.some(m => m.target.closest?.('#tavern-feed') || m.target.querySelector?.('#tavern-feed'))) { kept(); end(false) } }).observe(document.body, { childList: true, subtree: true })
  end(true)

  // For effects: something of the guild changed while somebody looks at it. A page that opens with a delivered quest says
  // nothing, and neither does moving to another page. The event goes up from the card, the page of
  // the quest or the row of the team. Rows of the board say nothing, because they change their places:
  //   addEventListener('guild', e => e.detail)
  // { what: 'quest', id, look, was, seal }   look and was: given, forming, running, trial, delivered, stuck, asks, paused,
  //                                          stopped. `seal` is the element at the end of the way, where the bloom opens
  // { what: 'level', id, level, was, face }  `face` is the portrait of the leader
  const said = new Map()
  const tell_change = (el, detail) => {
    // The card, the page and the row change together, and one of them is enough.
    const key = `${detail.what}:${detail.id}:${detail.look ?? detail.level}`, now = performance.now()
    if (now - (said.get(key) ?? -9e9) < 3000) return
    said.set(key, now)
    el.dispatchEvent(new CustomEvent('guild', { bubbles: true, detail }))
  }
  new MutationObserver(all => {
    // An element that now stands for another quest did not change its state.
    const other = new Set(all.filter(m => m.attributeName === 'data-quest' || m.attributeName === 'data-leader-id').map(m => m.target))
    for (const m of all) {
      const el = m.target
      if (other.has(el)) continue
      if (m.attributeName === 'data-look' && el.dataset.quest && el.dataset.look !== m.oldValue && el.checkVisibility()) {
        tell_change(el, { what: 'quest', id: el.dataset.quest, look: el.dataset.look, was: m.oldValue, seal: el.querySelector('[data-seal]') })
      }
      if (m.attributeName === 'data-level' && el.dataset.leaderId && +el.dataset.level > +m.oldValue) {
        tell_change(el, { what: 'level', id: el.dataset.leaderId, level: +el.dataset.level, was: +m.oldValue, face: el.querySelector('.g-person') })
      }
    }
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['data-look', 'data-level', 'data-quest', 'data-leader-id'] })
}
