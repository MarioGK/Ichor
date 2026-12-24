// The list on the left: choosing several threads, dragging, swiping, keys, renaming in place, drafts, the card beside a row,
// the filter by project, and the width of the list. The brain draws the list again at any time, so nothing here keeps an
// element for long, and everything listens on the document.
//
// What a key can do with threads is in `noe.commands`, see `brain/commands.blood`. `noe.post(address, fields)` sends something
// and does with the answer what Datastar would do.
(() => {
  const side = () => document.getElementById('side')
  if (!side()) return
  const $ = (css, root = document) => root.querySelector(css)
  const $$ = (css, root = document) => [...root.querySelectorAll(css)]
  const fine = () => matchMedia('(pointer: fine)').matches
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
  noe.say = toast
  noe.copyText = async text => {
    try { await navigator.clipboard.writeText(text); toast('Copied.') } catch { toast('The browser did not allow to copy.') }
  }
  noe.post = async (url, fields = {}) => {
    const answer = await fetch(url, { method: 'POST', body: fields instanceof URLSearchParams ? fields : new URLSearchParams(fields) }).catch(() => null)
    if (!answer) { toast('Noe does not answer. Try again in a moment.'); return null }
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

  // --- Rows ---

  const rows = () => $$('#side-list .side-line[data-thread]').filter(r => r.getClientRects().length)
  const rowOf = id => document.getElementById('side-' + id)
  const openThread = () => location.pathname.match(/^\/t\/([\w-]+)$/)?.[1] ?? ''
  const picked = new Set()
  let anchor = ''

  // The brain does not know what this window has chosen, so it is marked again after each drawing.
  function paint() {
    news()
    for (const r of $$('#side-list .side-line[data-thread]')) {
      const on = picked.has(r.dataset.thread)
      if (r.classList.contains('picked') !== on) r.classList.toggle('picked', on)
      const draft = !!localStorage.getItem(`draft:${r.dataset.thread}:`)?.trim()
      if (r.hasAttribute('data-draft') !== draft) r.toggleAttribute('data-draft', draft)
    }
    filter()
  }
  function select(ids) {
    picked.clear()
    if (!ids.length) anchor = ''
    for (const id of ids) picked.add(id)
    paint()
  }
  const between = (a, b) => {
    const list = rows().map(r => r.dataset.thread), i = list.indexOf(a), j = list.indexOf(b)
    return i < 0 || j < 0 ? [b] : list.slice(Math.min(i, j), Math.max(i, j) + 1)
  }
  addEventListener('click', e => {
    const row = e.target.closest?.('#side-list .side-line[data-thread]')
    if (!row || e.button || e.target.closest('.side-do, input')) return
    const id = row.dataset.thread
    if (e.ctrlKey || e.metaKey) {
      // The open thread is the first of a selection.
      if (!picked.size && openThread() && openThread() !== id && rowOf(openThread())) picked.add(openThread())
      picked.has(id) ? picked.delete(id) : picked.add(id)
      anchor = id
    } else if (e.shiftKey) {
      for (const x of between(anchor || openThread() || id, id)) picked.add(x)
    } else {
      anchor = id
      if (picked.size) select([])
      return
    }
    e.preventDefault()
    e.stopPropagation()
    paint()
  }, true)

  // What the menu, a key or a swipe is about, with the page to open when the open thread goes away.
  function fieldsFor(ids) {
    const fields = new URLSearchParams()
    for (const id of ids) fields.append('thread', id)
    const open = openThread()
    if (open && ids.includes(open)) {
      const list = rows(), at = list.findIndex(r => r.dataset.thread === open)
      const free = r => !ids.includes(r.dataset.thread) && r.dataset.part !== 'settled' && r.dataset.part !== 'snoozed'
      const next = list.slice(at + 1).find(free) ?? list.slice(0, Math.max(at, 0)).findLast(free)
      fields.set('here', open)
      fields.set('next', next ? '/t/' + next.dataset.thread : '/')
    }
    return fields
  }
  document.addEventListener('noe-menu', e => {
    const fields = e.detail.fields
    fields.set('zone', Intl.DateTimeFormat().resolvedOptions().timeZone)
    fields.set('projects', shownProjects().join(','))
    const id = e.target.closest('[data-thread]')?.dataset.thread ?? e.target.closest('[data-menu]')?.dataset.menu.match(/^\/menu\/t\/([\w-]+)/)?.[1]
    if (!id) return
    const ids = picked.has(id) ? [...picked] : [id]
    for (const [name, value] of fieldsFor(ids)) fields.append(name, value)
  })

  const ask = (what, text) => side().dataset['ask' + what] !== 'on' || confirm(text)
  async function act(verb, ids, more = {}) {
    if (!ids.length) return
    if (verb === 'unpin' && !ask('Unpin', ids.length > 1 ? `Unpin ${ids.length} threads?` : 'Unpin this thread?')) return
    if (verb === 'archive' && !ask('Archive', ids.length > 1 ? `Archive ${ids.length} threads?` : 'Archive this thread? It leaves the lists and takes no messages.')) return
    const fields = fieldsFor(ids)
    for (const [name, value] of Object.entries(more)) fields.set(name, value)
    const answer = await noe.post('/threads/' + verb, fields)
    if (answer?.ok) select([])
  }

  // A line of the menu did its work with the selection, so that is over. A line that opens a dialog keeps it until that is sent.
  document.addEventListener('click', e => {
    const line = picked.size && e.target.closest?.('#context-menu [data-c]')
    if (line && line.getAttribute('aria-disabled') !== 'true' && /@post\(.\/threads\/(?!delete|custom|grouping|tags)/.test(line.getAttribute('data-on:click') ?? '')) setTimeout(() => select([]))
  }, true)
  document.addEventListener('submit', e => { if (picked.size && e.target.closest?.('#ask-dialog')) setTimeout(() => select([])) }, true)

  // --- Buttons on a row, also over several rows ---

  let sweep = null
  const swept = () => {
    const list = rows().filter(r => $(`[data-c="${sweep.control}"]`, r)?.dataset.do === sweep.verb).map(r => r.dataset.thread)
    const i = list.indexOf(sweep.from), j = list.indexOf(sweep.to)
    return i < 0 || j < 0 ? [sweep.from] : list.slice(Math.min(i, j), Math.max(i, j) + 1)
  }
  const drawSweep = () => { for (const r of rows()) r.classList.toggle('swept', !!sweep && swept().includes(r.dataset.thread)) }
  addEventListener('pointerdown', e => {
    const button = e.target.closest?.('#side-list [data-do]')
    if (!button || e.button) return
    const id = button.closest('.side-line').dataset.thread
    sweep = { control: button.dataset.c, verb: button.dataset.do, from: id, to: id }
    e.preventDefault()
    drawSweep()
  }, true)
  addEventListener('pointermove', e => {
    if (!sweep) return
    const row = document.elementFromPoint(e.clientX, e.clientY)?.closest('#side-list .side-line[data-thread]')
    if (!row || $(`[data-c="${sweep.control}"]`, row)?.dataset.do !== sweep.verb) return
    sweep.to = row.dataset.thread
    drawSweep()
  })
  addEventListener('pointerup', () => {
    if (!sweep) return
    const { verb } = sweep, ids = swept()
    sweep = null
    drawSweep()
    act(verb, ids)
  })
  addEventListener('click', e => {
    const button = e.target.closest?.('#side-list [data-do]')
    if (!button) return
    e.preventDefault()
    e.stopPropagation()
    // The mouse is done already. This is the Enter key.
    if (e.detail === 0) act(button.dataset.do, [button.closest('.side-line').dataset.thread])
  }, true)

  // --- Dragging ---

  let drag = null, held = null, justDragged = false
  const ZONES = { pinned: 'Drop here to pin', snoozed: 'Drop here to snooze', settled: 'Drop here to settle' }
  function zones(on) {
    for (const z of $$('#side-list .drop-zone')) if (!on) z.remove()
    if (!on) return
    for (const [part, words] of Object.entries(ZONES)) {
      if ($(`#side-list [data-part="${part}"]`)) continue
      const z = document.createElement('div')
      z.className = 'drop-zone'
      z.dataset.part = part
      z.textContent = words
      const list = $('#side-list'), settled = $('#side-list .side-part[data-part="settled"]')
      if (part === 'pinned') list.prepend(z)
      else if (part === 'snoozed' && settled) settled.before(z)
      else list.append(z)
    }
  }
  function clearDrop() {
    for (const el of $$('.drop-before, .drop-after, .drop-in')) el.classList.remove('drop-before', 'drop-after', 'drop-in')
  }
  // Where the dragged thing would land: the section, the row after it and its group.
  function targetAt(x, y) {
    const el = document.elementFromPoint(x, y)
    if (!el) return null
    if (drag.kind === 'thread' && el.closest('#composer')) return { el: el.closest('#composer'), how: 'drop-in', composer: true }
    const list = el.closest('#side-list')
    if (!list) return null
    if (drag.kind === 'project') {
      const folder = el.closest('.side-folder')
      if (!folder || folder.dataset.project === drag.id) return null
      const box = folder.getBoundingClientRect(), after = y > box.top + box.height / 2
      const next = after ? folder.nextElementSibling : folder
      return { el: folder, how: after ? 'drop-after' : 'drop-before', before: next?.classList.contains('side-folder') ? next.dataset.project : '' }
    }
    if (drag.kind === 'group') {
      const group = el.closest('.side-group')
      if (group && group.dataset.group !== drag.id) {
        const box = group.getBoundingClientRect(), after = y > box.top + box.height / 2
        const next = after ? group.nextElementSibling : group
        return { el: group, how: after ? 'drop-after' : 'drop-before', part: group.dataset.part, before: next?.classList.contains('side-group') ? next.dataset.group : '' }
      }
      const part = el.closest('[data-part]')
      return part && part.dataset.part !== drag.part && part.dataset.part !== 'bot' ? { el: part, how: 'drop-in', part: part.dataset.part } : null
    }
    const heading = el.closest('.side-heading')
    if (heading) {
      const part = heading.parentElement.dataset.part
      return part === 'pinned' || part === 'active' ? { el: heading, how: 'drop-in', part, group: heading.dataset.heading, before: '' } : { el: heading, how: 'drop-in', part }
    }
    const row = el.closest('.side-line[data-thread]')
    if (row && !drag.ids.includes(row.dataset.thread) && row.dataset.part !== 'bot') {
      const part = row.dataset.part
      if (part === 'settled' || part === 'snoozed' || part === 'working') return { el: row.closest('.side-part') ?? row, how: 'drop-in', part }
      const box = row.getBoundingClientRect(), after = y > box.top + box.height / 2
      const group = row.dataset.group
      const all = rows().filter(r => r.dataset.part === part && r.dataset.group === group && !drag.ids.includes(r.dataset.thread))
      const next = after ? all[all.indexOf(row) + 1] : row
      return { el: row, how: after ? 'drop-after' : 'drop-before', part, group, before: next?.dataset.thread ?? '' }
    }
    const part = el.closest('.side-part, .drop-zone')
    if (!part) return row ? null : (el.closest('.side-folder') ? { el: el.closest('.side-folder'), how: 'drop-in', part: 'active', group: '', keep: true, project: el.closest('.side-folder').dataset.project } : null)
    const first = rows().find(r => r.dataset.part === part.dataset.part && !r.dataset.group)
    return { el: part, how: 'drop-in', part: part.dataset.part, group: '', before: first && !drag.ids.includes(first.dataset.thread) ? first.dataset.thread : '' }
  }
  addEventListener('pointerdown', e => {
    justDragged = false
    if (e.button || e.pointerType !== 'mouse' || e.ctrlKey || e.metaKey || e.shiftKey || e.target.closest?.('input, [data-do], .folder-fold')) return
    const line = e.target.closest?.('#side-list .side-line')
    if (!line) return
    const at = { x: e.clientX, y: e.clientY, line }
    if (line.dataset.thread) held = { ...at, kind: 'thread', ids: picked.has(line.dataset.thread) ? [...picked] : [line.dataset.thread], text: picked.has(line.dataset.thread) && picked.size > 1 ? `${picked.size} threads` : $('.name', line)?.textContent }
    else if (line.dataset.heading) held = { ...at, kind: 'group', id: line.dataset.heading, part: line.parentElement.dataset.part, text: $('.name', line).textContent, ids: $$('.side-line[data-thread]', line.parentElement).map(r => r.dataset.thread) }
    else if (line.dataset.folder) held = { ...at, kind: 'project', id: line.dataset.folder, ids: [], text: $('.name', line).textContent }
  })
  addEventListener('pointermove', e => {
    if (!held && !drag) return
    if (!drag) {
      if (Math.hypot(e.clientX - held.x, e.clientY - held.y) < 6) return
      drag = held
      hideCard()
      drag.ghost = document.createElement('div')
      drag.ghost.className = 'drag-ghost'
      drag.ghost.textContent = drag.text
      document.body.append(drag.ghost)
      document.documentElement.dataset.dragging = drag.kind
      for (const id of drag.ids) rowOf(id)?.classList.add('dragged')
      if (drag.kind !== 'project') zones(true)
    }
    e.preventDefault()
    drag.ghost.style.translate = `${e.clientX + 12}px ${e.clientY + 8}px`
    const list = $('#side-list'), box = list.getBoundingClientRect()
    if (e.clientX < box.right) {
      if (e.clientY < box.top + 28) list.scrollTop -= 12
      if (e.clientY > box.bottom - 28) list.scrollTop += 12
    }
    clearDrop()
    drag.to = targetAt(e.clientX, e.clientY)
    drag.to?.el.classList.add(drag.to.how)
  })
  function endDrag() {
    if (!drag) { held = null; return }
    for (const id of drag.ids) rowOf(id)?.classList.remove('dragged')
    drag.ghost.remove()
    clearDrop()
    zones(false)
    delete document.documentElement.dataset.dragging
    justDragged = true
    held = drag = null
  }
  addEventListener('pointerup', async () => {
    const d = drag, to = drag?.to
    endDrag()
    if (!to) return
    if (d.kind === 'project') return void noe.post(`/side/project/${d.id}/move`, { before: to.before })
    if (d.kind === 'group' && to.part === d.part) return void noe.post(`/side/group/${d.id}/move`, { before: to.before ?? '' })
    if (to.composer) return void d.ids.every(id => noe.chip({ kind: 'thread', label: $('.name', rowOf(id))?.textContent ?? 'Thread', value: id }))
    // On the folder of another project: the thread works there from now on.
    if (d.kind === 'thread' && to.project && d.ids.length === 1 && d.line.closest('.side-folder')?.dataset.project !== to.project) return void noe.post(`/t/${d.ids[0]}/place/to-project/${to.project}`)
    const fields = new URLSearchParams()
    for (const id of d.ids) fields.append('thread', id)
    fields.set('part', to.part)
    fields.set('group', d.kind === 'group' ? d.id : to.group ?? '')
    fields.set('before', to.before ?? '')
    if ((await noe.post('/threads/place', fields))?.ok) select([])
  })
  addEventListener('pointercancel', endDrag)
  addEventListener('click', e => { if (justDragged && e.target.closest?.('#side-list')) { justDragged = false; e.preventDefault(); e.stopPropagation() } }, true)

  // --- Swiping, on a touch screen: to the left does what the button of the row does, to the right snoozes ---

  let swipe = null
  addEventListener('pointerdown', e => {
    if (window.noePhone?.swipe) return
    const row = e.pointerType === 'touch' && e.target.closest?.('#side-list .side-line[data-thread]')
    swipe = row ? { row, x: e.clientX, y: e.clientY, on: false } : null
  }, { passive: true })
  addEventListener('pointermove', e => {
    if (!swipe || e.pointerType !== 'touch') return
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y
    if (!swipe.on) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { swipe = null; return }
      if (Math.abs(dx) < 14) return
      swipe.on = true
      swipe.row.setPointerCapture?.(e.pointerId)
    }
    swipe.dx = Math.max(-140, Math.min(140, dx))
    swipe.row.dataset.swipe = dx < 0 ? 'left' : 'right'
    swipe.row.toggleAttribute('data-far', Math.abs(swipe.dx) > 72)
    $('a.row', swipe.row).style.translate = `${swipe.dx}px`
  }, { passive: true })
  const swiped = e => {
    if (!swipe) return
    const { row, dx = 0, on } = swipe
    swipe = null
    if (!on) return
    justDragged = true
    $('a.row', row).style.translate = ''
    delete row.dataset.swipe
    row.removeAttribute('data-far')
    if (e.type !== 'pointerup' || Math.abs(dx) <= 72) return
    const id = row.dataset.thread
    if (dx < 0) act($('[data-c="side.settle"]', row).dataset.do, [id])
    else {
      const fields = fieldsFor([id])
      fields.set('zone', Intl.DateTimeFormat().resolvedOptions().timeZone)
      noe.menu(`/menu/t/${id}/snooze`, row, fields)
    }
  }
  addEventListener('pointerup', swiped)
  addEventListener('pointercancel', swiped)

  // --- Renaming in place ---

  function rename(id) {
    const row = rowOf(id), name = row && $('.name', row), old = name?.textContent
    const url = `/t/${id}/rename`
    if (!name || !row.getClientRects().length) { document.getElementById('rename')?.showPopover?.(); return }
    const field = document.createElement('input')
    field.className = 'row-rename'
    field.value = old
    field.maxLength = 512
    field.name = 'title'
    field.dataset.c = 'side.rename'
    field.setAttribute('aria-label', 'Title of the thread')
    row.toggleAttribute('data-ignore-morph', true)
    row.classList.add('renaming')
    row.append(field)
    field.focus()
    field.select()
    let over = false
    const end = save => {
      if (over) return
      const title = field.value.trim()
      if (save && !title) { toast('The title cannot be empty.'); field.focus(); return }
      over = true
      field.remove()
      row.classList.remove('renaming')
      row.removeAttribute('data-ignore-morph')
      if (save && title !== old) { name.textContent = title; noe.post(url, { title }) }
      $('a.row', row)?.focus({ preventScroll: true })
    }
    field.onkeydown = e => {
      e.stopPropagation()
      if (e.key === 'Enter') { e.preventDefault(); end(true) }
      if (e.key === 'Escape') { e.preventDefault(); end(false) }
    }
    field.onblur = () => end(!!field.value.trim())
  }

  // --- The filter by project, for this tab ---

  const shownProjects = () => (sessionStorage.getItem('noe-projects') || '').split(',').filter(Boolean)
  function showProjects(list) {
    sessionStorage.setItem('noe-projects', list.join(','))
    paint()
  }
  function filter() {
    const only = shownProjects(), list = $('#side-list')
    if (!list) return
    list.toggleAttribute('data-only', only.length > 0)
    for (const el of $$('.side-folder, .side-line[data-thread]', list)) {
      const away = only.length > 0 && !only.includes(el.dataset.project ?? '')
      if (el.hasAttribute('data-away') !== away) el.toggleAttribute('data-away', away)
    }
    // A new thread starts in the project that the list shows.
    const fresh = $('#side [data-c="side.new"]'), to = only.length === 1 ? '/p/' + only[0] : '/'
    if (fresh && fresh.getAttribute('href') !== to) fresh.setAttribute('href', to)
    const view = $('#side [data-c="side.view"]')
    view?.classList.toggle('on', only.length > 0)
  }
  addEventListener('input', e => {
    if (!e.target.matches?.('.side-find')) return
    const words = e.target.value.trim().toLowerCase()
    for (let r = e.target.nextElementSibling; r?.dataset.thread; r = r.nextElementSibling) r.toggleAttribute('data-unfound', !!words && !$('.name', r).textContent.toLowerCase().includes(words))
  })

  noe.side = { rename, selectNone: () => select([]), select, showProjects, toggleProject(id) {
    const list = shownProjects()
    showProjects(list.includes(id) ? list.filter(x => x !== id) : [...list, id])
  }, act, fieldsFor, picked: () => [...picked], togglePicked(id) {
    picked.has(id) ? picked.delete(id) : picked.add(id)
    paint()
    return [...picked]
  }, drafts }

  // --- What was typed and not sent ---

  function draftAge(ts) {
    if (!ts) return 'now'
    const s = Math.max(0, (Date.now() - ts) / 1000)
    return s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
  }
  function drafts() {
    const box = document.getElementById('side-drafts')
    if (!box) return
    const list = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i), at = key.match(/^draft::([\w:-]*)$/), text = at && localStorage.getItem(key).trim()
      // The composer keeps what else belongs to a draft beside it, see `composer.js`.
      if (!text || key.endsWith(':more') || at[1] === 'link') continue
      let more = {}
      try { more = JSON.parse(localStorage.getItem(key + ':more') || '{}') || {} } catch {}
      // A place can have several drafts, and each further one has an id of its own, see drafts.js.
      const [slot, id] = at[1].split(':')
      const projectId = slot.startsWith('pr_') ? slot : (more.fields?.project || '')
      const projectName = projectId ? (document.querySelector(`#side .side-folder[data-project="${CSS.escape(projectId)}"] .side-place .name`)?.textContent?.trim() || '') : ''
      const url = (slot.startsWith('gr_') ? '/?group=' + slot : slot ? '/p/' + slot : '/') + (id ? (slot.startsWith('gr_') ? '&' : '?') + 'draft=' + id : '')
      list.push({
        key, url, projectId, projectName,
        branch: more.fields?.base_branch || '',
        age: draftAge(more.updatedAt),
        text: (noe.composer?.plain(text) ?? text).split('\n')[0].slice(0, 80),
      })
    }
    list.sort((a, b) => a.key.localeCompare(b.key))
    const now = JSON.stringify(list)
    if (box.dataset.shown === now) return
    box.dataset.shown = now
    box.replaceChildren(...(list.length ? [title()] : []), ...list.map(d => {
      const line = document.createElement('div'), link = document.createElement('a'), lines = document.createElement('span'), name = document.createElement('span'), meta = document.createElement('small'), away = document.createElement('div'), drop = document.createElement('button')
      line.className = 'side-line side-draft-row'
      line.dataset.draftKey = d.key
      if (d.projectId) line.dataset.draftProject = d.projectId
      if (d.branch) line.dataset.draftBranch = d.branch
      link.className = 'row'
      link.href = d.url
      link.draggable = false
      link.dataset.c = 'side.draft'
      lines.className = 'grow'
      name.className = 'name'
      name.textContent = d.text
      meta.className = 'muted small draft-meta'
      meta.textContent = [d.projectName || 'No project', d.age].filter(Boolean).join(' · ')
      lines.append(name, ' ', meta)
      link.append(lines)
      const discard = () => noe.drafts.discard(d).then(bring => { drafts(); toast('Draft discarded.', 'Undo', () => bring().then(drafts)) })
      away.className = 'side-do'
      drop.type = 'button'
      drop.className = 'btn ghost icon'
      drop.dataset.c = 'side.drop-draft'
      drop.title = 'Discard this draft'
      drop.setAttribute('aria-label', 'Discard this draft')
      drop.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>'
      drop.onclick = discard
      line.addEventListener('contextmenu', e => {
        e.preventDefault()
        e.stopPropagation()
        const menu = document.getElementById('context-menu')
        if (!menu) return
        menu.replaceChildren()
        const addBtn = (ctrl, label, fn) => {
          const b = document.createElement('button')
          b.type = 'button'
          b.className = 'btn item'
          b.dataset.c = ctrl
          b.textContent = label
          b.onclick = () => { menu.hidePopover(); fn() }
          menu.append(b)
        }
        if (d.branch) addBtn('draft.copy-branch', 'Copy branch', () => noe.copyText(d.branch))
        if (d.projectId) addBtn('draft.project', 'Project settings', () => noe.visit('/p/' + d.projectId))
        addBtn('draft.discard', 'Discard draft', discard)
        menu.showPopover()
        menu.style.left = Math.min(e.clientX, innerWidth - menu.offsetWidth - 8) + 'px'
        menu.style.top = Math.min(e.clientY, innerHeight - menu.offsetHeight - 8) + 'px'
      })
      away.append(drop)
      line.append(link, away)
      return line
    }))
  }
  function title() {
    const el = document.createElement('div')
    el.className = 'side-title'
    el.innerHTML = '<span>Drafts</span>'
    return el
  }

  // A dialog of a menu opens with its `data-init`, and that runs again only when it is new on the element.
  document.addEventListener('toggle', e => {
    if (e.target.id !== 'ask-dialog' || e.newState !== 'closed') return
    e.target.removeAttribute('data-init')
    // What somebody wrote stays in a field when the next dialog is drawn over it.
    for (const form of $$('form', e.target)) form.reset()
  }, true)

  // --- News of other threads ---

  // The first look only learns what is there. Whoever looks at the page of the news needs no note.
  let lastNews = null
  function news() {
    if (document.getElementById('notify-state')) return
    const mark = document.getElementById('activity-mark')
    if (!mark) return
    const { last, lastText, lastUrl } = mark.dataset
    if (last === lastNews) return
    const first = lastNews === null
    lastNews = last
    if (first || !last || document.visibilityState !== 'visible' || location.pathname === lastUrl || location.pathname === '/activity') return
    if (JSON.parse(localStorage.getItem('noe.reading') || '{}').nonotes) return
    toast(lastText, 'Open', () => noe.visit(lastUrl), 'toast.open')
  }

  // --- Times ---

  function times() {
    const now = Date.now()
    for (const el of $$('.row-time[data-at]')) {
      const s = Math.max(0, (now - el.dataset.at) / 1000)
      const text = s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
      if (el.textContent !== text) el.textContent = text
    }
  }
  setInterval(times, 15_000)

  // --- The card beside a row ---

  const card = document.getElementById('side-card')
  let resting = 0, cardFor = null
  function hideCard() {
    clearTimeout(resting)
    cardFor = null
    if (card.matches(':popover-open')) card.hidePopover()
  }
  addEventListener('pointerover', e => {
    if (e.pointerType !== 'mouse') return
    const el = e.target.closest?.('[data-card], #main a[href^="/t/th_"], #panel a[href^="/t/th_"]')
    if (el === cardFor) return
    if (card.contains(e.target)) return
    hideCard()
    if (!el || drag || e.buttons) return
    cardFor = el
    resting = setTimeout(async () => {
      const url = el.dataset.card ?? '/card' + new URL(el.href).pathname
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
  for (const type of ['pointerdown', 'wheel', 'keydown', 'noe-page', 'noe-menu-open', 'blur']) addEventListener(type, hideCard, { capture: true, passive: true })

  // --- Width, hiding and showing ---

  const app = $('.app')
  const width = () => store.get('noe-side-width', { width: 268, hidden: false })
  function setWidth(value) {
    store.set('noe-side-width', value)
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

  const mine = () => (picked.size ? [...picked] : document.activeElement?.closest?.('#side-list .side-line[data-thread]') ? [document.activeElement.closest('.side-line').dataset.thread] : openThread() ? [openThread()] : [])
  // A thread that no list shows, such as one of an agent, still says in its head how it stands.
  const partOf = id => rowOf(id)?.dataset.part ?? $('#head')?.dataset.part ?? 'active'
  function focusNext(back) {
    const parts = [$('#side'), $('#main'), $('#panel')].filter(p => p?.getClientRects().length)
    const at = parts.findIndex(p => p.contains(document.activeElement)), next = parts[(at + (back ? -1 : 1) + parts.length) % parts.length]
    const first = next.id === 'main' ? $('#composer textarea', next) ?? next : next.id === 'side' ? $('[aria-current="page"]', next) ?? $('a, button', next) : $('a, button, textarea, input', next)
    first?.focus({ preventScroll: true })
  }
  const isNew = id => { const row = rowOf(id); return !!row && ['New answer', 'Woke from snooze'].includes($('.dot', row).title) }
  // A command that has nothing to act on leaves its key to the browser.
  const onThreads = f => Object.assign(() => { f(mine()) }, { can: () => mine().length > 0 })
  Object.assign(noe.commands, {
    pinThread: onThreads(ids => act(ids.every(id => partOf(id) === 'pinned') ? 'unpin' : 'pin', ids)),
    settleThread: onThreads(ids => act(ids.every(id => partOf(id) === 'settled') ? 'open' : 'settle', ids)),
    toggleRead: onThreads(ids => act(ids.some(isNew) ? 'read' : 'unread', ids)),
    archiveThread: onThreads(ids => act('archive', ids)),
    deleteThread: onThreads(ids => noe.post('/threads/delete', fieldsFor(ids))),
    renameThread: Object.assign(() => rename(mine()[0]), { can: () => !!rowOf(mine()[0])?.getClientRects().length }),
    threadMenu: Object.assign(what => {
      const ids = mine(), fields = fieldsFor(ids)
      fields.set('zone', Intl.DateTimeFormat().resolvedOptions().timeZone)
      noe.menu(`/menu/t/${ids[0]}${what ? '/' + what : ''}`, rowOf(ids[0]) ?? $('#head'), fields)
    }, { can: () => mine().length > 0 }),
    sidebar: toggleSide,
  })
  noe.commands.area ??= by => focusNext(by < 0)
  addEventListener('keydown', e => {
    if (e.key !== 'Escape') return
    if (sweep) { sweep = null; drawSweep() }
    else if (drag) endDrag()
    else if (picked.size && !document.querySelector(':popover-open')) select([])
    else return
    e.preventDefault()
    e.stopImmediatePropagation()
  }, true)
  addEventListener('keydown', e => {
    const row = e.target.closest?.('#side-list .side-line[data-thread]')
    if (!row || e.target.matches('input') || e.ctrlKey || e.metaKey || e.altKey) return
    const list = $$('#side-list a.row, #side-list button.row').filter(r => r.getClientRects().length), at = list.indexOf(e.target)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') list[at + (e.key === 'ArrowDown' ? 1 : -1)]?.focus()
    else if (e.key === 'F2') rename(row.dataset.thread)
    else if (e.key === 'Delete') noe.post('/threads/delete', fieldsFor(picked.has(row.dataset.thread) ? [...picked] : [row.dataset.thread]))
    else return
    e.preventDefault()
  })

  // --- Files for a thread ---

  // Files that somebody drops on a row open that thread and go into its composer.
  const files = e => [...e.dataTransfer?.types ?? []].includes('Files')
  addEventListener('dragover', e => {
    clearDrop()
    const row = files(e) && e.target.closest?.('#side-list .side-line[data-thread]')
    if (!row) return
    e.preventDefault()
    e.stopPropagation()
    row.classList.add('drop-in')
  }, true)
  addEventListener('drop', async e => {
    clearDrop()
    const row = files(e) && e.target.closest?.('#side-list .side-line[data-thread]')
    if (!row) return
    e.preventDefault()
    e.stopPropagation()
    const list = [...e.dataTransfer.files]
    if (openThread() !== row.dataset.thread) await noe.visit('/t/' + row.dataset.thread)
    document.querySelector('#composer')?.attachFiles?.(list)
  }, true)

  // --- The items of a row, in Settings ---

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
    noe.post(box.dataset.save, { row: $$('.row-shelf', box).map(s => $$('.row-token', s).map(t => t.dataset.item).join(',')).join('|') })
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

  // --- Touch swipe actions on a thread row (2 configurable actions per side) ---

  let rowTouch = null
  const runSwipeVerb = (verb, id) => {
    if (!verb || !id) return
    if (verb === 'snooze') return act('snooze', [id], { minutes: '60' })
    return act(verb, [id])
  }
  addEventListener('touchstart', e => {
    if (window.noePhone?.swipe) return
    if (e.touches.length !== 1) return
    const row = e.target.closest?.('#side-list .side-line[data-thread]')
    if (!row) return
    rowTouch = { row, id: row.dataset.thread, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, locked: false }
  }, { passive: true })
  addEventListener('touchmove', e => {
    if (!rowTouch || e.touches.length !== 1) return
    const dx = e.touches[0].clientX - rowTouch.x
    const dy = e.touches[0].clientY - rowTouch.y
    if (!rowTouch.locked) {
      if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx)) { rowTouch = null; return }
      if (Math.abs(dx) > 12) rowTouch.locked = true
    }
    if (rowTouch.locked) {
      rowTouch.dx = dx
      rowTouch.row.style.transform = `translateX(${Math.max(-140, Math.min(140, dx))}px)`
    }
  }, { passive: true })
  addEventListener('touchend', () => {
    if (!rowTouch) return
    const { row, id, dx } = rowTouch
    row.style.transform = ''
    rowTouch = null
    if (Math.abs(dx) < 50) return
    const nav = side()
    const leftActs = (nav?.dataset?.swipeLeft || 'settle,archive').split(',')
    const rightActs = (nav?.dataset?.swipeRight || 'snooze,wake').split(',')
    const deep = Math.abs(dx) >= 110
    const verb = dx < 0 ? (deep ? leftActs[1] : leftActs[0]) : (deep ? rightActs[1] : rightActs[0])
    runSwipeVerb(verb, id)
  }, { passive: true })

  // --- Start ---

  new MutationObserver(paint).observe(side(), { childList: true, subtree: true, attributeFilter: ['class', 'data-thread', 'data-project', 'data-last'] })
  addEventListener('input', e => { if (e.target.closest?.('#composer')) setTimeout(() => { drafts(); paint() }) })
  document.addEventListener('sent', () => setTimeout(() => { drafts(); paint() }), true)
  addEventListener('noe-page', () => { drafts(); paint() })
  addEventListener('storage', () => { drafts(); paint() })
  drafts()
  paint()
})()
