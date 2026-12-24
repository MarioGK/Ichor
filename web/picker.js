// The workspace god's model. The search, provider list and favorites share the same rows.
(() => {
  const plain = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const box = () => document.getElementById('picker')
  const part = (css, all) => all ? [...(box()?.querySelectorAll(css) ?? [])] : box()?.querySelector(css)
  const field = name => part(`input[name="${name}"], input[name="god-${name}"]`)
  const label = level => level === 'xhigh' ? 'Extra high' : level ? level[0].toUpperCase() + level.slice(1) : 'Auto'
  const levels = row => JSON.parse(row?.dataset.efforts || '[]')
  async function post(control, data) {
    const { workspace, thread } = control.dataset
    const res = await fetch('/settings/models/chat', {
      method: 'POST', body: new URLSearchParams({ workspace, thread, ...data })
    })
    if (!res.ok) throw new Error('Could not save the change. Try again.')
    const result = await res.json()
    if (result.error) throw new Error(result.error)
    return result
  }
  async function pause(button) {
    button.disabled = true
    try {
      const { paused } = await post(button.closest('.god-controls'), { action: 'pause', paused: button.ariaPressed === 'true' ? '0' : '1' })
      button.ariaPressed = String(paused)
      const words = button.matches('.item') && button.querySelector('span')
      if (words) words.textContent = paused ? 'Resume' : 'Pause after this answer'
      else button.ariaLabel = button.title = paused ? 'Resume God' : 'Pause God after the current answer'
      const state = button.closest('.god-controls').querySelector('.god-state')
      if (state) state.textContent = paused ? 'Paused' : 'Active'
      button.closest(':popover-open')?.hidePopover()
      ichor.say(paused ? 'Paused. New messages will wait.' : 'Resumed.')
    } catch (error) { ichor.say(error.message) }
    finally { button.disabled = false }
  }
  const rows = () => part('[data-c="picker.row"]', true)
  const open = id => document.getElementById(id)?.matches(':popover-open')
  let side = '', active = null

  const rowOf = key => rows().find(r => r.value === key)
  const chosen = () => rowOf(field('model').value)
  function bars(at, all) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', `0 0 ${all * 5 - 1} 14`)
    svg.setAttribute('class', 'effort-bars')
    svg.setAttribute('aria-hidden', 'true')
    for (let i = 0; i < all; i++) {
      const bar = document.createElementNS(svg.namespaceURI, 'rect'), high = 4 + 10 * i / Math.max(all - 1, 1)
      for (const [name, value] of Object.entries({ x: i * 5, y: 14 - high, width: 4, height: high })) bar.setAttribute(name, value)
      if (i <= at) bar.setAttribute('class', 'on')
      svg.append(bar)
    }
    return svg
  }
  addEventListener('ichor-look', () => { if (box()) show() })
  const accentCss = c => !c ? '' : c.startsWith('#') ? c : `var(--${c})`
  function show() {
    const row = chosen(), button = part('.picker-model')
    if (!row) return
    const effort = field('effort'), choices = part('.picker-choices')
    const offered = levels(row)
    if (!offered.includes(effort.value)) effort.value = ''
    button.value = field('model').value
    button.style.borderInlineStart = row.dataset.accent ? `4px solid ${accentCss(row.dataset.accent)}` : ''
    button.dataset.effort = effort.value
    const level = button.querySelector('.picker-level'), at = offered.indexOf(effort.value)
    // As bars when somebody wants that, see `look.effort`. Without a chosen level there is only the word.
    if (document.documentElement.dataset.effort === 'bars' && at >= 0) level.replaceChildren(bars(at, offered.length))
    else level.textContent = label(effort.value)
    button.title = `${row.dataset.name} · ${label(effort.value)} (Ctrl+Shift+M)`
    choices.parentElement.hidden = !offered.length
    choices.replaceChildren(...['', ...offered].map(level => {
      const choice = document.createElement('button')
      choice.type = 'button'
      choice.className = 'picker-choice'
      choice.dataset.c = 'god.level'
      choice.value = level
      choice.textContent = label(level)
      choice.setAttribute('aria-pressed', String(level === effort.value))
      return choice
    }))
    button.querySelector('.picker-name').textContent = row.dataset.name
    button.querySelector('.picker-sign').replaceChildren(row.querySelector('svg').cloneNode(true))
    for (const r of rows()) {
      r.setAttribute('aria-selected', String(r === row))
      r.style.borderInlineStart = r.dataset.accent ? `4px solid ${accentCss(r.dataset.accent)}` : ''
    }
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
    const count = `${shown.length} ${shown.length === 1 ? 'model' : 'models'}`
    document.getElementById('model-picker').ariaLabel = terms.length ? `Choose a model: ${count} matching ${terms.join(' ')}` : 'Choose a model'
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
  async function take(row, level = field('effort').value) {
    if (!row) return
    if (row.ariaDisabled === 'true') { ichor.say(row.title); return }
    const parent = box(), control = parent.closest('.god-controls')
    if (parent.hasAttribute('aria-busy')) return
    const effort = levels(row).includes(level) ? level : ''
    if (control) {
      parent.setAttribute('aria-busy', 'true')
      try { await post(control, { model: row.value, effort }) }
      catch (error) { ichor.say(error.message); return }
      finally { parent.removeAttribute('aria-busy') }
      if (!parent.isConnected) return
      ichor.say('Saved for the next answer.')
    }
    field('model').value = row.value
    field('effort').value = effort
    show()
    if (open('model-picker')) document.getElementById('model-picker').hidePopover()
    part('.picker-model').focus()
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
    if (!answer?.ok) return ichor.say('Could not update favorites. Try again.')
    button.setAttribute('aria-pressed', String(on))
    button.title = on ? 'Remove from favorites' : 'Add to favorites'
    button.setAttribute('aria-label', `${button.title}: ${row.dataset.name}`)
    row.dataset.star = on ? '1' : ''
    filter()
    if (button.checkVisibility()) button.focus()
    else part('.picker-find').focus()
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
  }
  document.addEventListener('change', e => {
    if (box() && e.target.name === 'project' && e.target.form === box().closest('form')) { accounts(); show() }
  })
  // A new page brings a new picker.
  function begin() {
    if (!box()) return
    side = ''; active = null
    accounts()
    Object.defineProperty(field('model'), 'options', { configurable: true, get: () => rows() })
    show()
  }
  document.addEventListener('beforetoggle', e => {
    if (e.target.id !== 'model-picker' || e.newState !== 'open') return
    part('.picker-find').value = ''
    side = ''
  }, true)
  document.addEventListener('toggle', e => {
    if (e.newState !== 'open') return
    if (e.target.id === 'model-picker') { filter(); if (matchMedia('(pointer: fine)').matches) part('.picker-find').focus() }
  }, true)
  document.addEventListener('input', e => {
    if (e.target === part('.picker-find')) filter()
  })
  document.addEventListener('click', e => {
    const edit = e.target.closest?.('[data-c="models.edit"], [data-c="models.add"]')
    if (edit) {
      const dialog = document.getElementById('own-model'), form = dialog.querySelector('form')
      const key = edit.dataset.key || '', slash = key.indexOf('/')
      form.reset()
      form.elements.was.value = key
      if (key) form.elements.provider.value = key.slice(0, slash)
      form.elements.namedItem('id').value = key.slice(slash + 1)
      form.elements.namedItem('name').value = edit.dataset.name || ''
      dialog.ariaLabel = dialog.querySelector('h2').textContent = key ? `Change ${key.slice(slash + 1)}` : 'Add a model'
      form.querySelector('.wrong').textContent = ''
    }
    if (e.target.closest?.('[data-c="limit.dismiss"]')) document.getElementById('limit-snapshot')?.remove()
    const pauseButton = e.target.closest?.('[data-c="god.pause"]')
    if (pauseButton) return pause(pauseButton)
    const level = e.target.closest?.('[data-c="god.level"]')
    if (level) return take(chosen(), level.value)
    const b = e.target.closest?.('button[data-c^="picker."]')
    if (!b || !box()?.contains(b)) return
    switch (b.dataset.c) {
      case 'picker.row': take(b); break
      case 'picker.side': side = b.value; part('.picker-find').value = ''; filter(); break
      case 'picker.star': star(b); break
    }
  })
  document.addEventListener('keydown', e => {
    if (!box() || e.isComposing) return
    const mod = e.ctrlKey || e.metaKey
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
    else if (inFind && e.key === 'ArrowRight' && !find.value && !part('.god-levels').hidden) { stop(); part('.picker-choice[aria-pressed=true]')?.focus() }
    else if (inFind && e.key === 'Enter') { stop(); take(active) }
    else if (inFind && !find.value && e.key === 'ArrowLeft') { stop(); part('[data-c="picker.side"][aria-selected="true"]').focus() }
  }, true)

  // The numbers beside the rows, and the providers.
  ichor.commands.pickModel = Object.assign(n => take(shownRows()[n - 1]), { can: n => open('model-picker') && !!shownRows()[n - 1] })
  ichor.commands.pickProvider = Object.assign(by => turn(Number(by)), { can: () => open('model-picker') })

  ichor.slash.model = form => form.querySelector('.god-controls .picker-model')?.click()
  ichor.slash['clean-dictation'] = async form => {
    const field = form.querySelector('[name=text]'), before = field.value
    if (!before.trim()) return ichor.say('Write or dictate a draft first.')
    const ask = async data => {
      const response = await fetch('/settings/texts/voice', { method: 'POST', body: new URLSearchParams(data) })
      if (!response.ok) throw new Error()
      return response.json()
    }
    ichor.say('Cleaning up dictation…')
    try {
      let result = await ask({ text: before, project: form.elements.project?.value || form.dataset.scope || '' })
      const until = Date.now() + 90000
      while (!result.error && result.ticket && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 500))
        result = await ask({ ticket: result.ticket })
      }
      if (!field.isConnected || field.value !== before) return
      if (result.error || !result.text) return ichor.say(result.error || 'The model did not answer. Your draft is unchanged.')
      field.setRangeText(result.text, 0, before.length, 'end')
      if (field.localName === 'textarea') field.dispatchEvent(new Event('input', { bubbles: true }))
    } catch { ichor.say('Could not clean up dictation. Your draft is unchanged.') }
  }

  ichor.slash['usage-limits'] = async () => {
    const answer = await fetch('/settings/usage/snapshot', { method: 'POST', body: new URLSearchParams({ model: document.getElementById('head')?.dataset.model || '' }) })
    if (!answer.ok) return
    document.getElementById('limit-snapshot')?.remove()
    document.getElementById('composer-notes').insertAdjacentHTML('beforeend', await answer.text())
  }

  addEventListener('ichor-page', begin)
  begin()
})()
