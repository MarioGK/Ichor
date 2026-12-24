'use strict'
// The conversation: the choices of this device, the clock of a running turn, details that come when they are opened,
// and what can be done with a message. `ichor.chat` has what the buttons of a message call.
{
  const root = document.documentElement
  const USUAL = { activity: 'all', stream: 'words', begin: 'place', files: 'panel', web: 'tab' }
  const chosen = { ...USUAL, ...JSON.parse(localStorage.getItem('ichor-chat') || '{}') }
  const wear = () => { for (const name in chosen) root.dataset[name] = chosen[name] }
  wear()

  // --- The clock of a running turn ---

  // The brain says how old the turn is, because the clock of this device can be another one.
  const began = new WeakMap()
  function long(ms) {
    const s = Math.floor(ms / 1000), min = Math.floor(s / 60), h = Math.floor(min / 60)
    if (s < 60) return `${s} s`
    if (min < 60) return s % 60 ? `${min} min ${s % 60} s` : `${min} min`
    return min % 60 ? `${h} h ${min % 60} min` : `${h} h`
  }
  function tick() {
    for (const el of document.querySelectorAll('.working[data-age]')) {
      const known = began.get(el)
      if (!known || known.age !== el.dataset.age) began.set(el, { age: el.dataset.age, at: Date.now() - Number(el.dataset.age) })
      const ms = Date.now() - began.get(el).at
      const clock = el.querySelector('.clock')
      if (!clock) continue
      const words = `${el.dataset.word || 'Working'} for ${long(ms)}`
      // Writing the same words again would wake whoever watches the page, and that is this script too.
      if (Number(el.dataset.age) > 0 && ms >= 1000 && clock.textContent !== words) clock.textContent = words
    }
  }
  setInterval(tick, 1000)

  // --- Details that come when they are opened ---

  // Says when they are there, for whoever wants to show something inside of them.
  const coming = new WeakMap(), filled = new WeakSet()
  function fetchDetails(el) {
    if (!el?.dataset.load) return Promise.resolve()
    if (coming.has(el)) return coming.get(el)
    const body = el.querySelector(':scope > .turn-work-body, :scope > .step-body')
    const job = (async () => {
      try {
        const answer = await fetch(el.dataset.load, { method: 'POST' })
        if (!answer.ok) throw Error(answer.status)
        const page = new DOMParser().parseFromString(await answer.text(), 'text/html')
        // A step comes as a whole row, and only what is in it is wanted.
        const from = body.classList.contains('step-body') ? page.querySelector('.step-body') : page.body
        body.setAttribute('data-ignore-morph', '')
        body.replaceChildren(...from.childNodes)
        if (body.querySelector('article, .out, pre')) filled.add(el)
      } catch {
        coming.delete(el)
        body.textContent = 'This did not arrive. Close it and open it again.'
      }
    })()
    coming.set(el, job)
    return job
  }
  // An update that has a step from inside of an open one empties it. Then it comes again.
  function refill(turns) {
    for (const el of turns.querySelectorAll('details[data-load][open]')) {
      if (!filled.has(el) || el.querySelector(':scope > :is(.turn-work-body, .step-body)')?.childNodes.length) continue
      filled.delete(el)
      coming.delete(el)
      fetchDetails(el)
    }
  }
  document.addEventListener('toggle', e => { if (e.target.localName === 'details' && e.target.open) fetchDetails(e.target) }, true)

  // All of a long output, in the place of its end.
  async function earlier(button, url) {
    const body = button.closest('.step-body'), answer = await fetch(url, { method: 'POST' })
    if (!answer.ok) return toast('That did not work. Try again.')
    const page = new DOMParser().parseFromString(await answer.text(), 'text/html')
    body.setAttribute('data-ignore-morph', '')
    body.replaceChildren(...page.querySelector('.step-body').childNodes)
  }
  // The newest line of a running command stays in view, until somebody scrolls up in it.
  const held = new WeakSet()
  document.addEventListener('scroll', e => {
    if (!e.target.matches?.('.live-out .out')) return
    const el = e.target
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 20) held.delete(el); else held.add(el)
  }, true)
  function tails() { for (const el of document.querySelectorAll('.step[open] .live-out .out')) if (!held.has(el)) el.scrollTop = el.scrollHeight }

  // Shows something that is folded: opens everything around it, waits for what has to come, and goes there.
  async function reveal(fold, item) {
    const work = document.getElementById(fold)
    if (work) { work.open = true; await fetchDetails(work) }
    const el = document.getElementById(item)
    if (!el) return null
    for (let e = el.parentElement; e; e = e.parentElement) if (e.localName === 'details') e.open = true
    const step = el.querySelector('details.step')
    if (step) { step.open = true; await fetchDetails(step) }
    el.scrollIntoView({ block: 'center' })
    return el
  }

  // --- A long thread that Claude has forgotten ---

  // The next message shortens the memory first, unless somebody wants to keep all of it.
  let late = 0
  function offer() {
    const state = document.getElementById('compact-state'), form = document.querySelector('#composer'), place = form?.querySelector('#composer-extra')
    const old = document.getElementById('compact-first')
    clearTimeout(late)
    if (!state || !place) return old?.remove()
    const wait = Number(state.dataset.wait)
    if (wait > 0) {
      old?.remove()
      late = setTimeout(() => { state.dataset.wait = 0; offer() }, Math.min(wait, 2_000_000_000))
      return
    }
    if (old) return
    const box = document.createElement('span')
    box.id = 'compact-first'
    box.innerHTML = '<input type="hidden" name="compact" value="1"><button type="button" class="btn ghost" data-c="composer.compact" aria-pressed="true">Compact first</button>'
    const button = box.querySelector('button'), field = box.querySelector('input')
    button.title = `This thread has ${state.dataset.tokens} tokens, and Claude would read all of them again. A summary first costs less. Click to keep the whole history.`
    button.onclick = () => {
      const on = field.value !== '1'
      field.value = on ? '1' : ''
      button.textContent = on ? 'Compact first' : 'Keep everything'
      button.setAttribute('aria-pressed', on)
    }
    place.append(box)
  }

  // What a thread does from its menu shows in the thread, so the menu makes room.
  document.addEventListener('click', e => {
    const item = e.target.closest?.('#thread-menu .item')
    if (item?.getAttribute('data-on:click')?.includes('@post')) setTimeout(() => document.getElementById('thread-menu')?.hidePopover())
  })

  // --- Messages ---

  let picked = null
  document.addEventListener('click', e => {
    const more = e.target.closest?.('[data-c="message.more"]')
    if (!more) return
    picked = more.closest('.msg-acts')
    document.querySelector('[data-c="message.prompt-link"]').hidden = !picked.dataset.own
    const steps = Number(picked.dataset.steps), mission = document.querySelector('[data-c="message.mission"]')
    mission.hidden = !steps
    mission.querySelector('span').textContent = `Make it a quest with ${steps} tasks`
    speakWord()
  }, true)

  async function source(acts) {
    const answer = await fetch(`/t/${acts.dataset.thread}/source/${acts.dataset.message}`, { method: 'POST' })
    if (!answer.ok) throw Error(answer.status)
    return answer.json()
  }
  // Safari only lets a click write to the clipboard, and the text comes later. So it gets the promise.
  async function put(text) {
    const blob = Promise.resolve(text).then(words => new Blob([words], { type: 'text/plain' }))
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
  }
  function toast(words) {
    const note = document.createElement('div')
    note.className = 'toast'
    note.textContent = words
    document.getElementById('toasts').append(note)
    setTimeout(() => note.remove(), 4000)
  }
  async function done(work, words) {
    document.getElementById('message-menu')?.hidePopover()
    try { await work; toast(words) } catch (error) { console.warn(error); toast('That did not work. Try again.') }
  }

  async function copy(button) {
    try {
      await put(source(button.closest('.msg-acts')))
      toast('Copied.')
      button.classList.add('did')
      button.setAttribute('aria-label', 'Copied')
      setTimeout(() => { button.classList.remove('did'); button.setAttribute('aria-label', 'Copy') }, 1800)
    } catch (error) { console.warn(error); toast('That did not work. Try again.') }
  }
  function link() {
    const { thread, message } = picked.dataset
    return done(put(`${location.origin}/t/${thread}?at=${message}#i-${message}`), 'Link copied')
  }
  function prompt() {
    document.getElementById('message-menu')?.hidePopover()
    // A text that is too long says so itself.
    const text = source(picked).then(words => ichor.promptLinkOf(words) ?? Promise.reject(null))
    return put(text).then(() => toast('Copied.'), error => { if (error) { console.warn(error); toast('That did not work. Try again.') } })
  }

  function mission() {
    document.getElementById('message-menu')?.hidePopover()
    ichor.act(`post:/t/${picked.dataset.thread}/mission/${picked.dataset.message}`)
  }

  // The voice of the browser reads one message at a time.
  let reading = ''
  function speakWord() {
    const label = document.querySelector('[data-c="message.speak"] span')
    if (label) label.textContent = reading && reading === picked?.dataset.message ? 'Stop reading' : 'Read aloud'
  }
  function silence() {
    reading = ''
    root.removeAttribute('data-reading')
    speechSynthesis.cancel()
  }
  function speak() {
    const { message } = picked.dataset, again = reading === message
    document.getElementById('message-menu').hidePopover()
    silence()
    if (again) return
    const text = picked.closest('article').querySelector('.md').innerText
    reading = message
    root.dataset.reading = message
    const voice = new SpeechSynthesisUtterance(text)
    voice.onend = voice.onerror = () => { if (reading === message) silence() }
    speechSynthesis.speak(voice)
  }

  // --- Choices of this device ---

  function choices(main) {
    for (const el of main.querySelectorAll('[data-chat]')) el.value = chosen[el.dataset.chat]
  }
  addEventListener('change', e => {
    const name = e.target.dataset?.chat
    if (!name) return
    chosen[name] = e.target.value
    localStorage.setItem('ichor-chat', JSON.stringify(chosen))
    wear()
  })
  // Another window of this device chose something.
  addEventListener('storage', e => { if (e.key === 'ichor-chat') { Object.assign(chosen, USUAL, JSON.parse(e.newValue || '{}')); wear() } })

  function chat(main, later) {
    if (!main) return
    choices(main)
    tick()
    offer()
    const head = main.querySelector('#head')
    if (head) { const change = new MutationObserver(offer); change.observe(head, { childList: true, subtree: true }); later.push(() => { change.disconnect(); clearTimeout(late) }) }
    const turns = main.querySelector('#scroll'), found = main.querySelector('#found-in')
    if (!turns) return
    if (found) reveal(found.dataset.fold, found.dataset.item)
    const news = new MutationObserver(() => { tick(); tails(); refill(turns) })
    news.observe(turns, { childList: true, subtree: true, characterData: true })
    later.push(() => { news.disconnect(); if (reading) silence() })
  }
  ichor.features.main.push(chat)
  ichor.chat = { copy, link, prompt, mission, speak, fetchDetails, reveal, earlier, toast }
  // The first page has begun before this script ran.
  if (document.getElementById('main')) chat(document.getElementById('main'), [])
}
