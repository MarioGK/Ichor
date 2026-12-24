// The picker of models in the composer. The brain draws the list, and everything else happens here: the search, the
// providers, the keys, and the effort and options of the chosen model. The hidden fields `model`, `effort`,
// `option.<id>` travel with the message.
(() => {
  const words = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', persistent: 'Persistent', ultra: 'Ultra' }
  // These stand above the scale of the bars and keep their name.
  const named = ['max', 'ultra', 'persistent']
  const plain = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const box = () => document.getElementById('picker')
  const part = (css, all) => all ? [...(box()?.querySelectorAll(css) ?? [])] : box()?.querySelector(css)
  const field = name => part(`input[name="${name}"]`)
  const rows = () => part('[data-c="picker.row"]', true)
  const open = id => document.getElementById(id)?.matches(':popover-open')
  let options = {}, side = '', active = null

  const rowOf = key => rows().find(r => r.value === key)
  const chosen = () => rowOf(field('model').value) ?? rows()[0]
  const efforts = () => chosen()?.dataset.efforts.split(' ').filter(Boolean) ?? []
  const knobs = () => JSON.parse(chosen()?.dataset.knobs || '[]')
  const valueOf = k => options[k.id] || k.usual || ''

  // --- What the composer shows ---

  function bars(level) {
    const all = efforts().filter(e => !named.includes(e) && e !== 'none')
    if (all.length < 2 || all.length > 7) return null
    const at = named.includes(level) ? all.length : all.indexOf(level) + 1
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', `0 0 ${all.length * 4 - 2} 14`)
    svg.setAttribute('class', 'effort-bars')
    svg.setAttribute('aria-hidden', 'true')
    svg.style.width = all.length * 4 - 2 + 'px'
    all.forEach((_, i) => {
      const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect'), high = 12 - (all.length - 1 - i) * Math.max(1, Math.round(6 / (all.length - 1)))
      for (const [name, value] of Object.entries({ x: i * 4, y: 13 - high, width: 2, height: high, opacity: i < at ? 1 : .35 })) bar.setAttribute(name, value)
      svg.append(bar)
    })
    return svg
  }
  // What was chosen besides the effort, in a few letters.
  function marks() {
    return knobs().filter(k => options[k.id] && options[k.id] !== k.usual).map(k =>
      k.choices.length ? k.choices.find(c => c.id === options[k.id])?.name ?? '' : options[k.id] === 'on' ? k.name : `No ${k.name.toLowerCase()}`)
  }
  function show() {
    const row = chosen(), model = part('.picker-model'), effort = part('.picker-effort')
    if (!row) return
    const known = knobs(), list = efforts()
    for (const [id, value] of Object.entries(options)) {
      const knob = known.find(k => k.id === id)
      if (!knob || !(knob.choices.length ? knob.choices.some(c => c.id === value) : ['on', 'off'].includes(value))) delete options[id]
    }
    if (field('effort').value && !list.includes(field('effort').value)) field('effort').value = ''
    model.value = field('model').value
    model.style.borderInlineStart = row.dataset.accent ? `4px solid var(--${row.dataset.accent})` : ''
    model.querySelector('.picker-name').textContent = row.dataset.name
    model.querySelector('.picker-sign').replaceChildren(row.querySelector('svg').cloneNode(true))
    const level = field('effort').value, usual = level || row.dataset.usual
    effort.value = level
    effort.hidden = !list.length && !known.length
    const glyph = box().dataset.bars && list.includes(usual) ? bars(usual) : null
    const word = list.length ? (glyph && !named.includes(usual) ? '' : level ? words[level] ?? level : 'Effort') : ''
    effort.replaceChildren(...[glyph, ...[word, ...marks()].filter(Boolean).map(t => Object.assign(document.createElement('span'), { textContent: t }))].filter(Boolean))
    if (!effort.childNodes.length) effort.append(Object.assign(document.createElement('span'), { textContent: 'Options' }))
    effort.setAttribute('aria-label', `Effort and options: ${[words[usual] ?? usual, ...marks()].filter(Boolean).join(', ') || 'usual'}`)
    part('.picker-fields').replaceChildren(
      ...Object.entries(options).map(([id, value]) => Object.assign(document.createElement('input'), { type: 'hidden', name: `option.${id}`, value })))
    for (const r of rows()) r.setAttribute('aria-selected', String(r === row))
    drawOptions()
    limits()
    // Other scripts ask the fields for their choices and hear when one changes, like with a list of the browser.
    const now = `${field('model').value} ${field('effort').value}`
    if (told !== null && told !== now) {
      const model = told.split(' ')[0] !== field('model').value
      told = now
      field(model ? 'model' : 'effort').dispatchEvent(new Event('change', { bubbles: true }))
    }
    told = now
  }
  let told = null
  // The notice about a used-up plan belongs to the chosen model. It lies above the message until somebody closes it.
  let closed = []
  function limits() {
    const place = document.getElementById('composer-notes'), all = [...document.querySelectorAll('.limit-choice')]
    const now = field('model').value, own = all.find(n => n.dataset.side === `second:${now}`) ?? all.find(n => n.dataset.side === chosen()?.dataset.side.replace(/@[^/]+\//, '/'))
    for (const note of all) {
      if (place && note.parentElement !== place) place.append(note)
      note.hidden = note !== own || closed.includes(note.dataset.side)
    }
  }

  // --- Effort and options ---

  function choice(control, name, value, label, on, about) {
    const b = Object.assign(document.createElement('button'), { type: 'button', value, className: 'picker-choice', title: about || '' })
    b.dataset.c = control
    b.dataset.knob = name
    b.setAttribute('aria-pressed', String(on))
    b.append(Object.assign(document.createElement('span'), { textContent: label }))
    return b
  }
  function group(title, about, buttons) {
    const g = document.createElement('div'), head = document.createElement('div')
    g.className = 'picker-group'
    head.className = 'label small'
    head.textContent = title
    g.append(head)
    const line = document.createElement('div')
    line.className = 'picker-choices'
    line.append(...buttons)
    g.append(line)
    if (about) g.append(Object.assign(document.createElement('div'), { className: 'muted small', textContent: about }))
    return g
  }
  function drawOptions() {
    const list = efforts(), level = field('effort').value, usual = chosen()?.dataset.usual, known = knobs()
    for (const place of part('.picker-options', true)) {
      const focus = place.contains(document.activeElement) && [document.activeElement.dataset.c, document.activeElement.dataset.knob, document.activeElement.value]
      const all = []
      if (list.length) {
        all.push(group('Effort', level === 'persistent' ? 'It works longer on one task. This can use up your limits faster.' : '', list.map(e =>
          choice('picker.effort', '', e, (words[e] ?? e) + (e === usual ? ' (usual)' : ''), level ? e === level : e === usual))))
      }
      for (const k of known) {
        const now = valueOf(k), list = k.choices.length ? k.choices : [{ id: 'on', name: 'On' }, { id: 'off', name: 'Off' }]
        all.push(group(k.name, list.find(c => c.id === now)?.about || k.about, list.map(c => choice('picker.option', k.id, c.id, c.name || c.id, c.id === now, c.about))))
      }
      if (list.length > 1 && place.closest('#effort-picker')) {
        const b = choice('picker.bars', '', '', 'Show the effort as bars', !!box().dataset.bars)
        b.classList.add('wide')
        all.push(b)
      }
      if (!all.length) all.push(Object.assign(document.createElement('div'), { className: 'muted small', textContent: 'There is nothing to choose about this model.' }))
      place.replaceChildren(...all)
      if (focus) [...place.querySelectorAll('button')].find(b => b.dataset.c === focus[0] && b.dataset.knob === focus[1] && b.value === focus[2])?.focus()
    }
  }
  function step(by) {
    const list = efforts()
    if (!list.length) return
    const now = list.indexOf(field('effort').value || chosen().dataset.usual)
    field('effort').value = list[Math.min(list.length - 1, Math.max(0, now < 0 ? Math.floor(list.length / 2) : now + by))]
    show()
  }

  // --- The list ---

  // How well a model fits: its name begins with the words, a word of it does, or they are somewhere.
  function fit(row, terms) {
    const text = row.dataset.find, name = plain(row.dataset.name)
    if (!terms.every(t => text.includes(t))) return 0
    const first = terms[0] ?? ''
    return name.startsWith(first) ? 3 : name.split(/[^a-z0-9.]+/).some(w => w.startsWith(first)) ? 2 : 1
  }
  function filter() {
    const terms = plain(part('.picker-find').value).split(/\s+/).filter(Boolean), list = part('.picker-list')
    const found = []
    rows().forEach((row, i) => {
      row.dataset.at ??= i
      const here = !side || (side === 'favorites' ? row.dataset.star : row.dataset.side === side && row.value)
      // A search goes through all providers, but the favorites stay among themselves.
      const good = !row.disabled && (terms.length ? (side === 'favorites' ? here : true) && row.value && fit(row, terms) : here)
      row.parentElement.hidden = !good
      if (good) found.push([row, terms.length ? Number(good) : 0])
    })
    found.sort(([a, scoreA], [b, scoreB]) => scoreB - scoreA || Number(!b.value) - Number(!a.value) ||
      Number(!!b.dataset.star) - Number(!!a.dataset.star) || a.dataset.at - b.dataset.at)
    for (const [row] of found) list.append(row.parentElement)
    list.append(part('.picker-none'))
    part('.picker-none').hidden = found.length > 0
    for (const s of part('.picker-state', true)) s.hidden = s.dataset.side !== side || terms.length > 0
    for (const s of part('[data-c="picker.side"]', true)) s.setAttribute('aria-selected', String(s.value === side))
    const shown = found.map(f => f[0])
    shown.forEach((row, i) => { if (i < 9) row.dataset.number = i + 1; else delete row.dataset.number })
    point(terms.length ? shown[0] : shown.includes(chosen()) ? chosen() : shown[0])
  }
  const shownRows = () => rows().filter(r => !r.parentElement.hidden)
  function point(row) {
    active?.classList.remove('active')
    active = row ?? null
    active?.classList.add('active')
    if (active) part('.picker-find').setAttribute('aria-activedescendant', active.id)
    else part('.picker-find').removeAttribute('aria-activedescendant')
    if (open('model-picker')) active?.scrollIntoView({ block: 'nearest' })
  }
  function take(row) {
    if (!row) return
    if (row.ariaDisabled === 'true') { noe.say(row.title); return }
    field('model').value = row.value
    show()
    document.getElementById('model-picker').hidePopover()
    box().closest('form').elements.text?.focus()
  }
  function turn(by) {
    const all = part('[data-c="picker.side"]', true).filter(s => !s.hidden), at = all.findIndex(s => s.value === side)
    side = all[(at + by + all.length) % all.length].value
    filter()
  }
  async function star(button) {
    const on = button.getAttribute('aria-pressed') !== 'true', row = rowOf(button.dataset.of)
    button.disabled = true
    const answer = await fetch('/settings/models/star?of=' + encodeURIComponent(button.dataset.of), { method: 'POST' }).catch(() => null)
    button.disabled = false
    if (!button.isConnected) return
    if (!answer?.ok) return noe.say('Could not update favorites. Try again.')
    button.setAttribute('aria-pressed', String(on))
    button.title = on ? 'Remove from favorites' : 'Add to favorites'
    button.setAttribute('aria-label', `${button.title}: ${row.dataset.name}`)
    row.dataset.star = on ? '1' : ''
    filter()
    if (button.checkVisibility()) button.focus()
    else part('.picker-find').focus()
  }

  // Models that only this project has. The server looks into its folder, which takes a moment.
  async function ofProject(again = 0) {
    const picker = box(), project = picker?.dataset.project
    if (!project || again > 70) return
    const answer = await fetch(`/p/${project}/models${again ? '?again=1' : ''}`, { method: 'POST' })
    if (!answer.ok) return
    const got = document.createElement('div')
    got.innerHTML = await answer.text()
    if (box() !== picker || picker.dataset.project !== project) return
    const list = got.querySelectorAll('.picker-row')
    const key = row => row.querySelector('[data-c="picker.row"]').value
    if (got.firstElementChild && !got.firstElementChild.dataset.waits) {
      const offered = new Set([...list].map(key))
      for (const row of part('.picker-row[data-project]', true)) {
        if (!offered.has(key(row)) && key(row) !== field('model').value) row.remove()
      }
    }
    for (const row of list) if (!rowOf(key(row))) {
      row.dataset.project = project
      part('.picker-list').append(row)
    }
    if (open('model-picker')) filter()
    if (got.firstElementChild?.dataset.waits) setTimeout(() => { if (box() === picker && picker.dataset.project === project) ofProject(again + 1) }, 1000)
  }

  // --- Events ---

  function accounts() {
    const project = box().closest('form').elements.project?.value ?? box().dataset.project
    if (box().dataset.project !== project) {
      part('.picker-row[data-project]', true).forEach(r => r.remove())
      box().dataset.project = project
    }
    const sides = new Map()
    for (const row of rows()) {
      const d = row.dataset
      if (!d.account) continue
      if (!sides.has(d.side)) {
        const tab = part('[data-c="picker.side"]', true).find(s => s.value === d.side) ?? part('.picker-side').cloneNode(true)
        tab.value = d.side
        tab.replaceChildren(row.querySelector('svg').cloneNode(true), Object.assign(document.createElement('span'), {textContent: d.account}))
        tab.title = tab.ariaLabel = d.account
        tab.hidden = !!d.exceptions && (d.enabled === '1') === d.exceptions.split(' ').includes(project)
        part('.picker-sides').append(tab)
        sides.set(d.side, tab)
      }
      row.disabled = sides.get(d.side).hidden
      row.parentElement.hidden = row.disabled
    }
    if (!rowOf(field('model').value) || chosen().disabled) field('model').value = ''
  }
  document.addEventListener('change', e => {
    if (box() && e.target.name === 'project' && e.target.form === box().closest('form')) { accounts(); show() }
  })
  // A new page brings a new picker.
  function begin() {
    if (!box()) return
    options = Object.fromEntries(JSON.parse(box().dataset.options || '[]').map(p => [p.name, p.value]))
    side = ''; active = null; closed = []; told = null
    accounts()
    Object.defineProperty(field('model'), 'options', { configurable: true, get: () => rows() })
    Object.defineProperty(field('effort'), 'options', { configurable: true, get: () => ['', ...efforts()].map(value => ({ value })) })
    show()
  }
  document.addEventListener('beforetoggle', e => {
    if (e.target.id !== 'model-picker' || e.newState !== 'open') return
    part('.picker-find').value = ''
    side = ''
  }, true)
  document.addEventListener('toggle', e => {
    if (e.newState !== 'open') return
    if (e.target.id === 'model-picker') { ofProject(); filter(); if (matchMedia('(pointer: fine)').matches) part('.picker-find').focus() }
    if (e.target.id === 'effort-picker') e.target.querySelector('[aria-pressed="true"], button')?.focus()
  }, true)
  document.addEventListener('input', e => {
    if (e.target === part('.picker-find')) filter()
  })
  document.addEventListener('click', e => {
    const note = e.target.closest?.('#composer-notes button[data-c^="limit."]')
    if (note?.dataset.c === 'limit.dismiss') {
      const row = note.closest('.cnote')
      if (row.id) row.remove()
      else { closed.push(row.dataset.side); limits() }
    } else if (note) { field('model').value = note.value; show() }
  })
  document.addEventListener('click', e => {
    const b = e.target.closest?.('button[data-c^="picker."]')
    if (!b || !box()?.contains(b)) return
    switch (b.dataset.c) {
      case 'picker.row': take(b); break
      case 'picker.side': side = b.value; part('.picker-find').value = ''; filter(); break
      case 'picker.star': star(b); break
      case 'picker.effort': field('effort').value = field('effort').value === b.value ? '' : b.value; show(); break
      case 'picker.option': options[b.dataset.knob] = b.value; show(); break
      case 'picker.bars': {
        const on = !box().dataset.bars
        fetch('/settings/models/bars?of=' + (on ? 'bars' : 'word'), { method: 'POST' })
        box().dataset.bars = on ? '1' : ''
        document.documentElement.dataset.effort = on ? 'bars' : ''
        show()
      }
    }
  })
  document.addEventListener('change', e => { if (box() && (e.target === field('model') || e.target === field('effort')) && told !== `${field('model').value} ${field('effort').value}`) show() })
  document.addEventListener('keydown', e => {
    if (!box() || e.isComposing) return
    const mod = e.ctrlKey || e.metaKey
    if (open('effort-picker') && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      const all = [...document.querySelectorAll('#effort-picker button')], at = all.indexOf(document.activeElement)
      e.preventDefault()
      all[(at + (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1) + all.length) % all.length]?.focus()
      return
    }
    if (!open('model-picker')) return
    const find = part('.picker-find'), inSides = e.target.matches('[data-c="picker.side"]'), inFind = e.target === find
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation() }
    if (e.shiftKey && !mod && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { stop(); turn(e.key === 'ArrowDown' ? 1 : -1) }
    else if (inSides && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { stop(); turn(e.key === 'ArrowDown' ? 1 : -1); part('[data-c="picker.side"][aria-selected="true"]').focus() }
    else if (inSides && e.key === 'ArrowRight') { stop(); find.focus() }
    else if (inFind && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const all = shownRows()
      stop()
      point(all[(all.indexOf(active) + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length])
    }
    else if (inFind && e.key === 'Enter') { stop(); take(active) }
    else if (inFind && !find.value && e.key === 'ArrowLeft') { stop(); part('[data-c="picker.side"][aria-selected="true"]').focus() }
    else if (inFind && !find.value && e.key === 'ArrowRight') { stop(); part('#model-picker .picker-options button')?.focus() }
  }, true)

  // The keys and `/model` are in the list of commands.
  const effort = by => step(Number(by))
  effort.can = () => !!box() && efforts().length > 0
  noe.commands.effort = effort
  // The numbers beside the rows, and the providers.
  noe.commands.pickModel = Object.assign(n => take(shownRows()[n - 1]), { can: n => open('model-picker') && !!shownRows()[n - 1] })
  noe.commands.pickProvider = Object.assign(by => turn(Number(by)), { can: () => open('model-picker') })
  noe.slash.model = () => { if (box()) document.getElementById('model-picker').showPopover() }

  noe.slash['clean-dictation'] = async form => {
    const field = form.querySelector('[name=text]'), before = field.value
    if (!before.trim()) return noe.say('Write or dictate a draft first.')
    const ask = async data => {
      const response = await fetch('/settings/texts/voice', { method: 'POST', body: new URLSearchParams(data) })
      if (!response.ok) throw new Error()
      return response.json()
    }
    noe.say('Cleaning up dictation…')
    try {
      let result = await ask({ text: before, project: box()?.dataset.project || '' })
      const until = Date.now() + 90000
      while (!result.error && result.ticket && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 500))
        result = await ask({ ticket: result.ticket })
      }
      if (!field.isConnected || field.value !== before) return
      if (result.error || !result.text) return noe.say(result.error || 'The model did not answer. Your draft is unchanged.')
      field.setRangeText(result.text, 0, before.length, 'end')
      if (field.localName === 'textarea') field.dispatchEvent(new Event('input', { bubbles: true }))
    } catch { noe.say('Could not clean up dictation. Your draft is unchanged.') }
  }

  noe.slash['usage-limits'] = async () => {
    const answer = await fetch('/settings/usage/snapshot', { method: 'POST', body: new URLSearchParams({ model: field('model')?.value ?? '' }) })
    if (!answer.ok) return
    document.getElementById('limit-snapshot')?.remove()
    document.getElementById('composer-notes').insertAdjacentHTML('beforeend', await answer.text())
  }

  addEventListener('noe-page', begin)
  addEventListener('noe-look', () => {
    if (!box()) return
    box().dataset.bars = document.documentElement.dataset.effort === 'bars' ? '1' : ''
    show()
  })
  begin()
})()
