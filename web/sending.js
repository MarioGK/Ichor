'use strict'
// Around sending: the connection, the ways to send by key, commands after `/`, typing without a focus, and the composer
// that rests while somebody reads on a phone. It builds on `ichor.composer` from composer.js and on `ichor.commands` from
// keys.js.
{
  const { form: composer, field, say, post, ready, entersSend, fine } = ichor.composer
  const byId = id => document.getElementById(id)
  const changed = area => { if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true })) }

  // --- The connection ---

  // Use the same reconnection attempts as the rest of this page.
  function show() {
    ready(composer())
    const off = !navigator.onLine
    ichor.note({
      id: 'connection', tone: 'ask', dismiss: false, text: off ? 'You are offline. What you write stays here.' : 'Ichor does not answer. Connecting again…',
      actions: [
        { control: 'outbox.queue', text: 'Send when connected', run: () => ichor.composer.queue(composer()) },
        { control: 'note.retry', text: 'Retry now', run: () => ichor.retry() },
      ],
    })
  }
  addEventListener('ichor-lost', () => { ichor.away = true; show() })
  addEventListener('ichor-back', () => { ichor.away = false; ichor.unnote('connection'); ready(composer()) })
  if (ichor.connection?.lost) { ichor.away = true; show() }

  // --- Ways to send ---

  const running = () => !!document.querySelector('#head [data-c="thread.stop"]')
  // When Ctrl+Enter is the way to send, it does only that.
  if (ichor.commands.sendOther) {
    const canSendOther = ichor.commands.sendOther.can
    ichor.commands.sendOther.can = () => { const form = composer(); return !!form && entersSend(form) && canSendOther() }
  }

  // --- Commands ---

  ichor.insert = sign => {
    const form = composer(), area = field(form)
    byId('composer-menu').hidePopover()
    area.focus()
    const at = area.selectionStart, before = area.value.slice(0, at)
    area.setRangeText((before && !/\s$/.test(before) ? ' ' : '') + sign, at, area.selectionEnd, 'end')
    changed(area)
  }
  // A choice for the next message that a person sees and can take back.
  function mode(form, name, text, action, control) {
    form.elements[name].value = '1'
    const off = () => { form.elements[name].value = ''; ichor.unnote(name) }
    ichor.note({ id: name, text, dismiss: false, actions: [{ control, text: action, run: () => { off(); field(form).focus() } }] })
    field(form).focus()
  }
  ichor.slash.clear = form => mode(form, 'fresh', 'Your next message starts a new session. The model will not know what is above.', 'Keep the current session', 'composer.keep-session')
  ichor.slash.aside = (form = composer()) => {
    byId('composer-menu')?.hidePopover()
    mode(form, 'aside', 'Your next message is only for people. The model does not get it.', 'Write to the model', 'composer.no-aside')
  }
  ichor.slash.stash = () => ichor.stash()
  // The rest of the text is what the mission is about.
  ichor.slash.quest = async form => {
    const text = ichor.composer.plain(field(form).value).trim()
    await ichor.visit('?panel=missions')
    const goal = document.querySelector('#panel [data-c="panel-missions.goal"]')
    if (!goal) return
    goal.value = text
    goal.dispatchEvent(new Event('input', { bubbles: true }))
    goal.focus()
  }
  ichor.slash.soul = (form, bot) => ichor.visit(`/b/${bot}/edit/SOUL.md`)
  ichor.slash.fleet = () => ichor.visit('/settings/servers')
  addEventListener('ichor-sent', ({ detail: { form } }) => { for (const name of ['fresh', 'aside']) { form.elements[name].value = ''; ichor.unnote(name) } })

  // --- The size of the composer ---

  ichor.expand = () => {
    const form = composer(), tall = form.classList.toggle('tall')
    byId('composer-menu')?.hidePopover()
    const button = form.querySelector('[data-c="composer.expand"]')
    const label = tall ? 'Small composer' : 'Large composer'
    if (button.querySelector('span')) button.querySelector('span').textContent = label
    else button.title = label
    button.setAttribute('aria-label', label)
    field(form).focus()
  }
  // On a phone it is one line while somebody reads further up. A tap or a key opens it.
  function rests(root, later) {
    const form = root?.querySelector('#composer'), box = root?.querySelector('#scroll')
    if (!form?.dataset.thread || !box) return
    const line = document.createElement('button')
    line.type = 'button'
    line.className = 'composer-rest'
    line.dataset.c = 'composer.open'
    line.onclick = () => { wake(); field(form).focus() }
    form.prepend(line)
    const small = matchMedia('(max-width: 860px)')
    const wake = () => form.classList.remove('resting')
    let last = box.scrollTop
    const look = () => {
      const up = box.scrollTop < last - 4, end = box.scrollHeight - box.scrollTop - box.clientHeight < 80
      last = box.scrollTop
      if (!small.matches || end) return wake()
      if (!up || form.contains(document.activeElement) || form.querySelector('#images').childElementCount) return
      line.textContent = ichor.composer.plain(field(form).value).replace(/\s+/g, ' ').trim() || field(form).placeholder
      form.classList.add('resting')
    }
    box.addEventListener('scroll', look, { passive: true })
    // The line gets the focus before its click. Opening right then would take it away from under the finger.
    form.addEventListener('focusin', e => { if (e.target !== line && !e.target.closest('.god-controls')) wake() })
    small.addEventListener('change', wake)
    later.push(() => small.removeEventListener('change', wake))
  }

  // --- Typing without a focus ---

  const nowhere = () => [document.body, document.documentElement, byId('main'), null].includes(document.activeElement)
  const target = () => {
    const form = composer(), area = form && field(form)
    return area?.checkVisibility() && nowhere() && !document.querySelector(':popover-open, dialog[open]') ? area : null
  }
  // The first key of a shortcut with two keys, such as "g h", waits until it is known that no shortcut follows.
  let held = null
  addEventListener('keydown', e => {
    const before = held
    held = null
    clearTimeout(before?.timer)
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return
    const area = target()
    if (!area) return
    const text = (before?.key ?? '') + e.key
    if (!before && byId('chord')) {
      held = { key: e.key, timer: setTimeout(() => { held = null; const a = target(); if (a) type(a, e.key) }, 1300) }
      return
    }
    if (e.key === ' ' && !before) return
    e.preventDefault()
    type(area, text)
  })
  function type(area, text) {
    area.focus()
    area.setRangeText(text, area.selectionStart, area.selectionEnd, 'end')
    changed(area)
  }
  addEventListener('paste', e => {
    const area = e.defaultPrevented ? null : target()
    if (!area || !e.clipboardData) return
    e.preventDefault()
    area.focus()
    const copy = new ClipboardEvent('paste', { clipboardData: e.clipboardData, bubbles: true, cancelable: true })
    if (area.dispatchEvent(copy)) { const text = e.clipboardData.getData('text'); if (text) type(area, text) }
  })

  // --- Questions while somebody types ---

  // A question that arrives while somebody types waits until they rest, so that no key and no tap meant for the message
  // answers it.
  const known = new Set()
  function guard(root, later) {
    const foot = root?.querySelector('.thread-foot'), form = foot?.querySelector('#composer')
    if (!form) return
    const cards = () => [...foot.querySelectorAll('#asks > [id]')].filter(c => !c.hidden)
    for (const c of cards()) known.add(c.id)
    let typed = 0, rest = 0
    const settle = () => { for (const c of foot.querySelectorAll('.comes-late')) c.classList.remove('comes-late'); for (const c of cards()) known.add(c.id) }
    form.addEventListener('input', () => { typed = performance.now(); clearTimeout(rest); rest = setTimeout(settle, 1500) })
    const watch = new MutationObserver(() => {
      const typing = performance.now() - typed < 1500
      for (const c of cards()) if (!known.has(c.id)) { if (typing) c.classList.add('comes-late'); else known.add(c.id) }
    })
    watch.observe(foot, { childList: true, subtree: true })
    later.push(() => { watch.disconnect(); clearTimeout(rest) })
  }

  // --- The next message ---

  let dismissed = ''
  function next(root, later) {
    const form = root?.querySelector('#composer')
    if (!form?.dataset.thread || form.dataset.suggest === 'off') return
    const area = field(form), usual = area.placeholder
    const hint = () => {
      const mark = byId('next-prompt'), fits = mark?.dataset.words && !area.value && dismissed !== mark.dataset.turn
      const text = fits ? mark.dataset.words : usual
      if (area.placeholder !== text) area.placeholder = text
      area.toggleAttribute('data-next', !!fits)
      return fits ? mark : null
    }
    let wanted = '', again = 0
    const want = () => {
      hint()
      const mark = byId('next-prompt'), turn = mark?.dataset.turn
      clearTimeout(again)
      if (!turn || mark.dataset.words || wanted === turn || area.value || document.hidden) return
      // The end of a turn arrives in pieces, and the button to stop can still be there.
      if (running()) { again = setTimeout(want, 700); return }
      wanted = turn
      post('/composer/next', { thread: form.dataset.thread }).then(async a => { await a.text(); if (!a.ok) wanted = '' }).catch(() => { wanted = '' })
    }
    area.addEventListener('keydown', e => {
      const mark = hint()
      if (!mark || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'Tab' || e.key === 'ArrowRight') {
        e.preventDefault()
        e.stopImmediatePropagation()
        area.setRangeText(mark.dataset.words, 0, 0, 'end')
        changed(area)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        dismissed = mark.dataset.turn
        hint()
      }
    }, true)
    area.addEventListener('input', want)
    const watch = new MutationObserver(want)
    watch.observe(form, { childList: true, attributes: true, subtree: true, attributeFilter: ['data-turn', 'data-words'] })
    // The answer and the Stop button can arrive in either order.
    const head = byId('head')
    if (head) watch.observe(head, { childList: true, subtree: true })
    document.addEventListener('visibilitychange', want)
    later.push(() => { watch.disconnect(); clearTimeout(again); document.removeEventListener('visibilitychange', want) })
    want()
  }

  // Shift and a click on the menu of models chooses more than one, see undo.js.
  addEventListener('mousedown', e => {
    const list = byId('several')
    if (!e.shiftKey || !e.target.closest?.('#composer [data-c="composer.model"]') || !document.querySelector('.composer .several')?.checkVisibility()) return
    e.preventDefault()
    list.showPopover()
  }, true)

  for (const feature of [rests, guard, next]) {
    feature(byId('main'), [])
    ichor.features.main.push(feature)
  }
  // Another page has another composer, and it has to know that the connection is gone.
  ichor.features.main.push(() => { if (ichor.away) show() })
}
