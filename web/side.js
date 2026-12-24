// The menu on the left and what belongs to the whole window: short messages, the menu of the open thread, the card beside a
// link, and the width of the menu. The brain draws the menu again at any time, so everything listens on the document.
//
// What a key can do is in `ichor.commands`, see `brain/commands.blood`. `ichor.post(address, fields)` sends something and does
// with the answer what Datastar would do.
(() => {
  if (!document.getElementById('side')) return
  const $ = (css, root = document) => root.querySelector(css)
  const $$ = (css, root = document) => [...root.querySelectorAll(css)]
  const store = {
    get(key, usual) { try { return JSON.parse(localStorage.getItem(key)) ?? usual } catch { return usual } },
    set(key, value) { localStorage.setItem(key, JSON.stringify(value)) },
  }

  // --- Words and requests ---

  function toast(text, label, act, control = 'toast.undo') {
    const note = document.createElement('div')
    note.className = 'toast' + (label ? ' offer' : '')
    const words = document.createElement('span')
    words.className = 'grow'
    words.textContent = text
    note.append(words)
    if (label) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'btn ghost'
      button.dataset.c = control
      button.textContent = label
      button.onclick = () => { note.remove(); act() }
      note.append(button)
    }
    $('#toasts').append(note)
  }
  ichor.say = toast
  ichor.copyText = async text => {
    try { await navigator.clipboard.writeText(text); toast('Copied.') } catch { toast('The browser did not allow to copy.') }
  }
  ichor.post = async (url, fields = {}) => {
    const answer = await fetch(url, { method: 'POST', body: fields instanceof URLSearchParams ? fields : new URLSearchParams(fields) }).catch(() => null)
    if (!answer) { toast('Ichor does not answer. Try again in a moment.'); return null }
    if (answer.status === 403) { toast(document.body.dataset.why || 'You may not do that.'); return answer }
    if (answer.status !== 200 || !answer.headers.get('content-type')?.includes('text/html')) return answer
    const page = new DOMParser().parseFromString(`<template>${await answer.text()}</template>`, 'text/html').querySelector('template').content
    if (answer.headers.get('datastar-mode') === 'append') $(answer.headers.get('datastar-selector'))?.append(document.adoptNode(page))
    else for (const el of [...page.children]) document.getElementById(el.id)?.replaceWith(document.adoptNode(el))
    return answer
  }
  // A message that has faded is gone, and its Undo with it.
  document.addEventListener('animationend', e => { if (e.animationName === 'leave' && e.target.matches?.('.toast')) e.target.remove() })
  document.addEventListener('click', e => { const note = e.target.closest?.('#toasts .offer'); if (note && e.target.closest('button')) setTimeout(() => note.remove()) })

  // --- The open thread ---

  const openThread = () => location.pathname.match(/^\/t\/([\w-]+)$/)?.[1] ?? ''
  // What a menu or a key is about, and where to go when that is the open page and goes away.
  const fieldsFor = id => new URLSearchParams(openThread() === id ? { thread: id, here: id, next: '/' } : { thread: id })
  document.addEventListener('ichor-menu', e => {
    const fields = e.detail.fields
    fields.set('zone', Intl.DateTimeFormat().resolvedOptions().timeZone)
    const id = e.target.closest('[data-menu]')?.dataset.menu.match(/^\/menu\/t\/([\w-]+)/)?.[1]
    if (id) for (const [name, value] of fieldsFor(id)) fields.append(name, value)
  })
  // A command that has nothing to act on leaves its key to the browser.
  const onThread = f => Object.assign(() => f(openThread()), { can: () => !!openThread() })

  // A dialog of a menu opens with its `data-init`, and that runs again only when it is new on the element.
  document.addEventListener('toggle', e => {
    if (e.target.id !== 'ask-dialog' || e.newState !== 'closed') return
    e.target.removeAttribute('data-init')
    // What somebody wrote stays in a field when the next dialog is drawn over it.
    for (const form of $$('form', e.target)) form.reset()
  }, true)

  // --- News of other chats ---

  // The first look only learns what is there. Whoever looks at the page of the news needs no note.
  let lastNews = null
  function news() {
    const mark = document.getElementById('activity-mark')
    if (!mark || document.getElementById('notify-state')) return
    const { last, lastText, lastUrl } = mark.dataset
    if (last === lastNews) return
    const first = lastNews === null
    lastNews = last
    if (first || !last || document.visibilityState !== 'visible' || location.pathname === lastUrl || location.pathname === '/activity') return
    if (JSON.parse(localStorage.getItem('ichor.reading') || '{}').nonotes) return
    toast(lastText, 'Open', () => ichor.visit(lastUrl), 'toast.open')
  }
  news()
  // The brain draws the menu again when something happened.
  new MutationObserver(news).observe(document.body, { subtree: true, childList: true, attributeFilter: ['data-last'] })

  // --- The card beside a link to a thread ---

  const card = document.getElementById('side-card')
  let resting = 0, cardFor = null
  function hideCard() {
    clearTimeout(resting)
    cardFor = null
    if (card.matches(':popover-open')) card.hidePopover()
  }
  addEventListener('pointerover', e => {
    if (e.pointerType !== 'mouse') return
    const el = e.target.closest?.('#main a[href^="/t/th_"], #panel a[href^="/t/th_"]')
    if (el === cardFor) return
    if (card.contains(e.target)) return
    hideCard()
    if (!el || e.buttons) return
    cardFor = el
    resting = setTimeout(async () => {
      const url = '/card' + new URL(el.href).pathname
      const answer = await fetch(url, { method: 'POST', body: new URLSearchParams() }).catch(() => null)
      // An answer that nobody reads would keep its connection.
      const html = await answer?.text()
      if (!answer?.ok || cardFor !== el || !el.isConnected || document.getElementById('context-menu')?.matches(':popover-open')) return
      card.innerHTML = html
      card.showPopover()
      const at = el.getBoundingClientRect(), size = card.getBoundingClientRect()
      const right = at.right + 8 + size.width < innerWidth
      card.style.left = (right ? at.right + 8 : Math.max(8, Math.min(at.left, innerWidth - size.width - 8))) + 'px'
      card.style.top = Math.max(8, Math.min(right ? at.top : at.bottom + 6, innerHeight - size.height - 8)) + 'px'
    }, 550)
  }, { passive: true })
  for (const type of ['pointerdown', 'wheel', 'keydown', 'ichor-page', 'ichor-menu-open', 'blur']) addEventListener(type, hideCard, { capture: true, passive: true })

  // --- Width, hiding and showing ---

  const app = $('.app')
  const width = () => store.get('ichor-side-width', { width: 268, hidden: false })
  function setWidth(value) {
    store.set('ichor-side-width', value)
    document.documentElement.style.setProperty('--side', value.width + 'px')
    document.documentElement.toggleAttribute('data-side-hidden', value.hidden)
    document.getElementById('side-edge')?.setAttribute('aria-valuenow', value.hidden ? 0 : value.width)
  }
  const toggleSide = () => {
    if (matchMedia('(max-width: 860px)').matches) return $('[data-c="side.open"]')?.click()
    app.classList.remove('side-peek')
    setWidth({ ...width(), hidden: !width().hidden })
  }
  // A page that is drawn again can bring another edge, so the document listens.
  document.addEventListener('pointerdown', e => {
    const edge = e.target.closest?.('#side-edge')
    if (!edge || e.button) return
    e.preventDefault()
    edge.setPointerCapture(e.pointerId)
    const start = width(), from = e.clientX
    let moved = false
    const move = m => {
      if (Math.abs(m.clientX - from) > 3) moved = true
      if (!moved) return
      app.classList.remove('side-peek')
      // Past the smallest width it hides.
      setWidth(m.clientX < 150 ? { ...start, hidden: true } : { width: Math.max(208, Math.min(460, m.clientX)), hidden: false })
    }
    const end = () => {
      edge.removeEventListener('pointermove', move)
      if (!moved && start.hidden) toggleSide()
    }
    edge.addEventListener('pointermove', move)
    edge.addEventListener('pointerup', end, { once: true })
    edge.addEventListener('pointercancel', end, { once: true })
  })
  document.addEventListener('dblclick', e => { if (e.target.id === 'side-edge') setWidth({ width: 268, hidden: false }) })
  document.addEventListener('keydown', e => {
    if (e.target.id !== 'side-edge') return
    const by = { ArrowLeft: -16, ArrowRight: 16 }[e.key]
    if (e.key === 'Enter') toggleSide()
    if (by) setWidth({ width: Math.max(208, Math.min(460, width().width + by)), hidden: false })
  })
  // While it is hidden, the edge of the window shows it for as long as the mouse is on it.
  document.addEventListener('pointerover', e => { if (e.target.id === 'side-edge' && width().hidden) app.classList.add('side-peek') }, { passive: true })
  addEventListener('pointermove', e => {
    if (app.classList.contains('side-peek') && e.clientX > width().width + 24 && !document.querySelector('#side :popover-open, #context-menu:popover-open')) app.classList.remove('side-peek')
  }, { passive: true })
  document.addEventListener('click', e => {
    if (!width().hidden || matchMedia('(max-width: 860px)').matches || !e.target.closest?.('[data-c="side.open"]')) return
    e.preventDefault()
    e.stopPropagation()
    toggleSide()
  }, true)

  // --- Keys ---

  function focusNext(back) {
    const parts = [$('#side'), $('#main'), $('#panel')].filter(p => p?.getClientRects().length)
    const at = parts.findIndex(p => p.contains(document.activeElement)), next = parts[(at + (back ? -1 : 1) + parts.length) % parts.length]
    const first = next.id === 'main' ? $('#composer textarea', next) ?? next : next.id === 'side' ? $('[aria-current="page"]', next) ?? $('a, button', next) : $('a, button, textarea, input', next)
    first?.focus({ preventScroll: true })
  }
  Object.assign(ichor.commands, {
    settleThread: onThread(id => ichor.post('/threads/' + ($('#head')?.dataset.part === 'settled' ? 'open' : 'settle'), fieldsFor(id))),
    archiveThread: onThread(id => ichor.post('/threads/archive', fieldsFor(id))),
    deleteThread: onThread(id => ichor.post('/threads/delete', fieldsFor(id))),
    sidebar: toggleSide,
  })
  ichor.commands.area ??= by => focusNext(by < 0)

  // --- Items that somebody puts into an order, in Settings ---

  let token = null
  // The item that the keys move. Its line is drawn again after each step, and then another button can be in its place.
  let kept = null
  addEventListener('focusin', e => { if (kept && !e.target.closest(`#${kept.box}`)) kept = null })
  addEventListener('pointerdown', () => { kept = null }, true)
  new MutationObserver(() => {
    if (!kept || document.activeElement?.dataset?.item === kept.item) return
    $(`#${kept.box} .row-token[data-item="${kept.item}"]`)?.focus()
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-item'] })
  // The lines from top to bottom, the hidden ones last.
  const savePlan = from => {
    const box = from.closest('[data-save]')
    ichor.post(box.dataset.save, { row: $$('.row-shelf', box).map(s => $$('.row-token', s).map(t => t.dataset.item).join(',')).join('|') })
  }
  addEventListener('pointerdown', e => {
    const t = e.target.closest?.('.row-token')
    if (!t || e.button) return
    e.preventDefault()
    t.focus()
    token = { t, moved: false }
  })
  addEventListener('pointermove', e => {
    if (!token) return
    const el = document.elementFromPoint(e.clientX, e.clientY), over = el?.closest('.row-token'), shelf = el?.closest('.row-shelf')
    if (!shelf || over === token.t || shelf.closest('[data-save]') !== token.t.closest('[data-save]')) return
    token.moved = true
    token.t.classList.add('dragged')
    if (over) {
      const box = over.getBoundingClientRect()
      e.clientX > box.left + box.width / 2 ? over.after(token.t) : over.before(token.t)
    } else $('.row-tokens', shelf).append(token.t)
  })
  addEventListener('pointerup', () => {
    if (!token) return
    token.t.classList.remove('dragged')
    if (token.moved) savePlan(token.t)
    token = null
  })
  addEventListener('keydown', e => {
    const t = e.target.closest?.('.row-token')
    if (!t) return
    const shelves = $$('.row-shelf', t.closest('[data-save]')), at = shelves.indexOf(t.closest('.row-shelf')), item = t.dataset.item
    if (e.key === 'ArrowLeft') t.previousElementSibling?.before(t)
    else if (e.key === 'ArrowRight') t.nextElementSibling?.after(t)
    else if (e.key === 'ArrowUp' && at > 0) $('.row-tokens', shelves[at - 1]).append(t)
    else if (e.key === 'ArrowDown' && at < shelves.length - 1) $('.row-tokens', shelves[at + 1]).append(t)
    else if (e.key === 'Delete' || e.key === 'Backspace') $('.row-tokens', shelves.at(-1)).append(t)
    else return
    e.preventDefault()
    kept = { box: t.closest('[data-save]').id, item }
    t.focus()
    savePlan(t)
  })
})()
