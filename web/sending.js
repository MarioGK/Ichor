'use strict'
// Around sending: the connection, the ways to send by key, commands after `/`, typing without a focus, and the composer
// that rests while somebody reads on a phone. It builds on `noe.composer` from composer.js and on `noe.commands` from
// keys.js.
{
  const { form: composer, field, say, post, ready, entersSend, fine } = noe.composer
  const byId = id => document.getElementById(id)
  const changed = area => { if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true })) }

  // --- The connection ---

  // The live connection says when it breaks. From then on the brain is asked until it answers.
  let asking = 0, pause = 1000
  function lost() {
    if (noe.away) return
    noe.away = true
    pause = 1000
    show()
    again()
  }
  function show() {
    ready(composer())
    const off = !navigator.onLine
    noe.note({
      id: 'connection', tone: 'ask', dismiss: false, text: off ? 'You are offline. What you write stays here.' : 'Noe does not answer. Connecting again…',
      actions: [{ control: 'note.retry', text: 'Retry now', run: () => { pause = 1000; ask() } }],
    })
  }
  function again() {
    clearTimeout(asking)
    asking = setTimeout(ask, pause)
    pause = Math.min(pause * 1.6, 15000)
  }
  const alive = async () => navigator.onLine && await fetch('/_noe/livez', { cache: 'no-store' }).then(a => a.text().then(() => a.ok)).catch(() => false)
  async function ask() {
    clearTimeout(asking)
    if (!await alive()) { if (noe.away) { show(); again() } return }
    noe.away = false
    reopen()
    noe.unnote('connection')
    ready(composer())
  }
  // A brain that stops in order ends its streams, and Datastar opens an ended one never again. The page would stand still
  // from then on, so the ended ones open once more as soon as the brain answers.
  const ended = new Set()
  const isLive = el => el?.isConnected && /\/live\?/.test(el.getAttribute('data-init') ?? '')
  function reopen() {
    for (const el of ended) if (isLive(el)) el.setAttribute('data-init', el.getAttribute('data-init') + ' ')
    ended.clear()
  }
  let probing = 0
  function probe(left) {
    clearTimeout(probing)
    if (!noe.away && left) probing = setTimeout(async () => { if ((await alive())) probe(left - 1); else lost() }, 700)
  }
  document.addEventListener('datastar-fetch', ({ detail: { type, el } }) => {
    if (!isLive(el) || type === 'started') return
    if (type === 'finished' || type === 'retries-failed') ended.add(el)
    if (['finished', 'retries-failed', 'retrying', 'error'].includes(type)) probe(5)
  })
  addEventListener('offline', lost)
  addEventListener('online', () => { pause = 1000; ask() })

  // --- Ways to send ---

  const running = () => !!document.querySelector('#head [data-c="thread.stop"]')
  // When Ctrl+Enter is the way to send, it does only that. And the next thread waits while this one is not done.
  for (const name of ['sendOther', 'sendBackground', 'sendNew', 'sendNext']) {
    const can = noe.commands[name].can
    noe.commands[name].can = () => { const form = composer(); return !!form && entersSend(form) && !(name === 'sendNext' && document.querySelector('#queue .queued')) && can() }
  }

  // --- Commands ---

  noe.insert = sign => {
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
    const off = () => { form.elements[name].value = ''; noe.unnote(name) }
    noe.note({ id: name, text, dismiss: false, actions: [{ control, text: action, run: () => { off(); field(form).focus() } }] })
    field(form).focus()
  }
  noe.slash.clear = form => mode(form, 'fresh', 'Your next message starts a new session. The model will not know what is above.', 'Keep the current session', 'composer.keep-session')
  noe.slash.aside = (form = composer()) => {
    byId('composer-menu')?.hidePopover()
    mode(form, 'aside', 'Your next message is only for people. The model does not get it.', 'Write to the model', 'composer.no-aside')
  }
  noe.slash.stash = () => noe.stash()
  // The rest of the text is what the mission is about.
  noe.slash.mission = async form => {
    const text = noe.composer.plain(field(form).value).trim()
    await noe.visit('?panel=missions')
    const goal = document.querySelector('#panel [data-c="panel-missions.goal"]')
    if (!goal) return
    goal.value = text
    goal.dispatchEvent(new Event('input', { bubbles: true }))
    goal.focus()
  }
  noe.slash.soul = (form, bot) => noe.visit(`/b/${bot}/edit/SOUL.md`)
  noe.slash.fleet = () => noe.visit('/settings/servers')
  addEventListener('noe-sent', ({ detail: { form } }) => { for (const name of ['fresh', 'aside']) { form.elements[name].value = ''; noe.unnote(name) } })

  // --- The size of the composer ---

  noe.expand = () => {
    const form = composer(), tall = form.classList.toggle('tall')
    byId('composer-menu').hidePopover()
    const word = byId('composer-menu').querySelector('[data-c="composer.expand"] span')
    word.textContent = tall ? 'Small composer' : 'Large composer'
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
      line.textContent = noe.composer.plain(field(form).value).replace(/\s+/g, ' ').trim() || field(form).placeholder
      form.classList.add('resting')
    }
    box.addEventListener('scroll', look, { passive: true })
    form.addEventListener('focusin', wake)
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
    let wanted = ''
    const want = () => {
      hint()
      const mark = byId('next-prompt'), turn = mark?.dataset.turn
      if (!turn || mark.dataset.words || wanted === turn || area.value || document.hidden || running()) return
      wanted = turn
      post('/composer/next', { thread: form.dataset.thread }).then(a => a.text()).catch(() => {})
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
    area.addEventListener('input', hint)
    const watch = new MutationObserver(want)
    watch.observe(form, { childList: true, attributes: true, subtree: true, attributeFilter: ['data-turn', 'data-words'] })
    document.addEventListener('visibilitychange', want)
    later.push(() => { watch.disconnect(); document.removeEventListener('visibilitychange', want) })
    want()
  }

  // Shift and a click on the menu of models chooses more than one, see undo.js.
  addEventListener('mousedown', e => {
    const list = byId('several')
    if (!e.shiftKey || !e.target.matches?.('#composer select[name=model]') || !document.querySelector('.composer .several')?.checkVisibility()) return
    e.preventDefault()
    list.showPopover()
  }, true)

  // --- The project of a new thread ---

  function hero(root) {
    const form = root?.querySelector('#composer'), box = root?.querySelector('#project-pick'), list = form?.elements.project
    if (!box || list?.localName !== 'select') return
    const search = box.querySelector('input'), rows = [...box.querySelectorAll('[data-c="home.pick"]')]
    const look = () => {
      const name = list.value && list.selectedOptions[0].text
      byId('greet').textContent = name ? `What should happen in ${name}?` : 'What should happen?'
      root.querySelector('[data-c="home.project"] span').textContent = name || 'Without a project'
    }
    search.oninput = () => { for (const r of rows) r.hidden = !r.textContent.toLowerCase().includes(search.value.trim().toLowerCase()) }
    search.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); rows.find(r => !r.hidden)?.click() } }
    box.addEventListener('toggle', e => { if (e.newState === 'open') { search.value = ''; search.oninput(); search.focus() } })
    box.addEventListener('click', e => {
      const row = e.target.closest('[data-project]')
      if (!row) return
      list.value = row.dataset.project
      list.dispatchEvent(new Event('change', { bubbles: true }))
      box.hidePopover()
      field(form).focus()
    })
    form.addEventListener('change', look)
    form.addEventListener('input', look)
    look()
  }

  for (const feature of [rests, guard, next, hero]) {
    feature(byId('main'), [])
    noe.features.main.push(feature)
  }
  // Another page has another composer, and it has to know that the connection is gone.
  noe.features.main.push(() => { if (noe.away) show() })
}
