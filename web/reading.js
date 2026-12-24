// The choices of Settings, Reading. They belong to this browser. `brain/reading.blood` draws the page.
(() => {
  const root = document.documentElement
  function all() {
    try {
      const value = JSON.parse(localStorage.getItem('noe.reading')) ?? {}
      if (typeof value !== 'object' || Array.isArray(value) || (value.font && typeof value.font !== 'string')) throw new TypeError()
      return value
    } catch (error) {
      window.noeReportError?.(error)
      return {}
    }
  }
  let now = all()

  function apply() {
    root.style.colorScheme = now.appearance === 'system' ? 'light dark' : now.appearance === 'light' ? 'light' : 'dark'
    root.dataset.chat = now.width ?? ''
    root.dataset.sendModifier = now.modifier ? 'yes' : ''
    root.dataset.quietTab = now.quietTab ? 'yes' : ''
    if (now.font) root.style.setProperty('--prompt-font', `"${now.font.replace(/["\\;{}]/g, '')}", var(--sans)`)
    else root.style.removeProperty('--prompt-font')
    const size = Number(now.size)
    if (size >= 10 && size <= 32) root.style.setProperty('--prompt-size', size + 'px')
    else root.style.removeProperty('--prompt-size')
    title()
    hide()
  }
  document.addEventListener('change', e => {
    const field = e.target
    if (field.form?.id !== 'reading') return
    now = { ...all(), [field.name]: field.type === 'checkbox' ? field.checked : field.value.trim() }
    localStorage.setItem('noe.reading', JSON.stringify(now))
    apply()
  })
  addEventListener('storage', e => { if (e.key === 'noe.reading') { now = all(); apply() } })

  // --- The title of the window ---

  const WORDS = { working: 'Working', approval: 'Needs approval', input: 'Needs your input' }
  const state = () => document.getElementById('thread-state')?.dataset
  function title() {
    const s = state()
    if (!s) return
    const parts = now.title ? [WORDS[s.state], s.title, s.project] : [s.title]
    const count = document.title.match(/^\(\d+\) /)?.[0] ?? ''
    const next = count + [...parts, 'Noe'].filter(Boolean).join(' · ')
    if (document.title !== next) document.title = next
  }

  // --- What a screen reader hears ---

  const heard = document.createElement('div')
  heard.id = 'heard'
  heard.className = 'only-heard'
  heard.setAttribute('role', 'log')
  heard.setAttribute('aria-live', 'polite')
  document.body.append(heard)
  // What matters is said in its order. A step only waits until a newer one comes.
  let line = [], step = '', speaking = false, thread = '', last = '', told = new Set()
  function speak() {
    if (speaking) return
    const text = line.shift() ?? step
    if (!text) return
    if (text === step) step = ''
    speaking = true
    const said = document.createElement('p')
    said.textContent = text
    heard.append(said)
    while (heard.children.length > 20) heard.firstChild.remove()
    setTimeout(() => { speaking = false; speak() }, 700)
  }
  const say = text => { line.push(text); speak() }
  const finished = () => [...document.querySelectorAll('#turns .turn:last-child > .it:not(.live)')].filter(e => e.querySelector('.md, .plan-card') || !e.querySelector('.step'))
  const steps = () => [...document.querySelectorAll('#turns .turn:last-child > .it .step > summary')]
  // Whoever has just sent the first message of a thread wants to hear that it begins.
  let sentAt = -1e6
  document.addEventListener('sent', () => { sentAt = performance.now() }, true)
  function listen() {
    const s = state()
    if (!s) { thread = ''; return }
    if (thread !== location.pathname) {
      // What was there before somebody came is no news.
      thread = location.pathname
      const own = performance.now() - sentAt < 10000
      last = own ? '' : s.state
      told = own ? new Set() : new Set([...finished(), ...steps().map(e => e.closest('article'))].map(e => e.id))
      if (!own) return
    }
    if (s.state !== last) {
      const was = last
      last = s.state
      if (s.state === 'working' && !was) say('Working')
      else if (s.state === 'approval' || s.state === 'input') say(WORDS[s.state])
      else if (!s.state) { step = ''; say('Done') }
    }
    if (now.announce) {
      // A message with nothing after it can still be the answer, which people read themselves.
      for (const e of finished()) if (!told.has(e.id) && e.nextElementSibling?.matches('.it')) {
        told.add(e.id)
        const text = e.innerText.trim()
        if (text) say(text.length > 300 ? text.slice(0, 300) + '…' : text)
      }
    }
    if (now.announce === 'all' && s.state) {
      const newest = steps().at(-1), id = newest?.closest('article').id
      if (newest && !told.has(id)) { told.add(id); step = newest.innerText.replace(/\s+/g, ' ').trim().slice(0, 160); speak() }
    }
  }

  // --- Private details ---

  const PRIVATE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abpr]|AKIA|AIza|eyJ)[-_\w.]{12,}/gi
  function hide() {
    if (!window.CSS?.highlights) return
    if (!now.broadcast) {
      CSS.highlights.delete('private')
      for (const e of document.querySelectorAll('.private-value')) e.classList.remove('private-value')
      return
    }
    const ranges = [], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walk.nextNode()) {
      const text = walk.currentNode
      if (text.data.length < 7 || text.parentElement.closest('script, style, template')) continue
      for (const m of text.data.matchAll(PRIVATE)) {
        const r = new Range()
        r.setStart(text, m.index)
        r.setEnd(text, m.index + m[0].length)
        ranges.push(r)
      }
    }
    CSS.highlights.set('private', new Highlight(...ranges))
    for (const e of document.querySelectorAll('input, textarea')) e.classList.toggle('private-value', e.value.search(PRIVATE) >= 0)
  }

  // --- The page ---

  function fill() {
    const form = document.getElementById('reading')
    if (!form || form.dataset.filled) return
    form.dataset.filled = '1'
    for (const field of form.elements) {
      if (field.type === 'checkbox') field.checked = !!now[field.name]
      else if (field.name) field.value = now[field.name] ?? ''
    }
    form.dispatchEvent(new Event('noe-reading-filled', {bubbles: true}))
  }
  let asked
  function changed() {
    if (asked) return
    asked = requestAnimationFrame(() => { asked = 0; fill(); title(); listen(); if (now.broadcast) hide() })
  }
  new MutationObserver(list => { if (list.some(m => !heard.contains(m.target))) changed() }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-state', 'data-title'] })
  document.addEventListener('input', () => { if (now.broadcast) changed() })
  apply()
  changed()
})()
