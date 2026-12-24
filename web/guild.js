'use strict'
// The board beside the chat with a god. On a wide screen it is there until somebody closes it, and this browser remembers
// that. On a small one it lies over the chat, and Escape or a click beside it closes it again.
{
  const root = document.documentElement, wide = matchMedia('(min-width: 1180px)')
  const beside = () => document.getElementById('guild-beside')
  const button = () => document.querySelector('[data-c="board.open"]')
  let back = null

  const isOpen = () => wide.matches ? root.dataset.board !== 'closed' : root.dataset.board === 'over'
  const tell = () => button()?.setAttribute('aria-expanded', String(!!beside() && isOpen()))

  function board(open = !isOpen()) {
    if (wide.matches) {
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
    tell()
  }
  ichor.board = board

  const rest = () => {
    if (wide.matches && localStorage.getItem('ichor-board') === 'closed') root.dataset.board = 'closed'; else delete root.dataset.board
    tell()
  }
  rest()
  wide.addEventListener('change', rest)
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
}
