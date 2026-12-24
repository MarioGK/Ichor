'use strict'
// Changing a waiting message in the composer, and the ways to send that are more than Enter. The keys are commands, see
// `brain/commands.blood`: this only says what they do.
{
  const composer = () => document.querySelector('#composer')
  const area = () => composer()?.elements.text
  const post = (url, fields = {}) => fetch(url, { method: 'POST', body: new URLSearchParams(fields) })
  // What stood in the composer before somebody changed a waiting message there.
  let before = null

  const write = text => {
    area().value = text
    // The editor says by itself that it has another text.
    if (area().localName === 'textarea') area().dispatchEvent(new Event('input', { bubbles: true }))
  }
  const set = (field, value) => {
    if (!field || value == null || ![...field.options].some(o => o.value === value)) return
    field.value = value
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function leave() {
    const form = composer()
    if (!form?.classList.contains('changing')) return
    form.classList.remove('changing')
    for (const old of form.querySelectorAll('[name=waiting], .kept-file')) old.remove()
    if (!before) return
    write(before.text)
    set(form.elements.model, before.model)
    set(form.elements.effort, before.effort)
    form.querySelector('#images').append(...before.files)
    before = null
    area().focus()
  }

  // The message comes into the composer, with its files and its model. The brain holds it until it is saved or let go.
  noe.changeWaiting = async url => {
    const form = composer(), answer = await post(url + '/edit').catch(() => null)
    if (!form || !answer?.ok) return
    const draft = await answer.json().catch(() => null)
    if (!draft) return
    leave()
    const files = form.querySelector('#images')
    before = { text: area().value, model: form.elements.model?.value, effort: form.elements.effort?.value, files: [...files.children] }
    files.replaceChildren()
    form.classList.add('changing')
    form.dataset.waiting = url
    const id = document.createElement('input')
    Object.assign(id, { type: 'hidden', name: 'waiting', value: draft.id })
    form.append(id)
    for (const file of draft.files) {
      const chip = document.createElement('div'), name = document.createElement('span'), kept = document.createElement('input'), remove = document.createElement('button')
      chip.className = 'chip kept-file'
      name.className = 'chip-name'
      name.textContent = name.title = file.name
      Object.assign(kept, { type: 'hidden', name: 'kept', value: file.id })
      Object.assign(remove, { type: 'button', className: 'btn ghost', textContent: '×' })
      remove.dataset.c = 'changing.remove'
      remove.setAttribute('aria-label', 'Remove ' + file.name)
      remove.onclick = () => chip.remove()
      chip.append(name, kept, remove)
      form.querySelector('#changing').after(chip)
    }
    write(draft.text)
    if (draft.files.length) area().required = false
    set(form.elements.model, draft.model)
    set(form.elements.effort, draft.effort)
    area().focus()
    area().setSelectionRange(draft.text.length, draft.text.length)
  }
  noe.leaveWaiting = () => {
    const url = composer()?.dataset.waiting
    if (url) post(url + '/release').catch(() => null)
    leave()
  }
  // The composer empties itself first.
  document.addEventListener('sent', () => setTimeout(leave), true)
  addEventListener('noe-page', () => { before = null })
  // Escape gives a message back that is being changed. This key belongs to the composer, and never stops the turn then.
  addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || document.querySelector(':popover-open') || !composer()?.classList.contains('changing')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    noe.leaveWaiting()
  }, true)

  // --- Commands ---

  const last = () => [...document.querySelectorAll('#queue .queued [data-c="queue.edit"]')].at(-1)?.closest('.queued')
  // Only at the start of the text, because the key moves the line there.
  noe.commands.editWaiting = () => {
    const row = last()
    if (!row || area()?.selectionStart > 0) return false
    noe.changeWaiting(row.dataset.move.replace(/\/to\/$/, ''))
  }
  noe.commands.editWaiting.can = () => !!last()

  const ready = () => composer() && (area().value.trim() || composer().querySelector('#images > *, .kept-file'))
  function send(way, then) {
    const form = composer()
    if (!ready()) return false
    form.elements.way.value = way
    if (then) form.addEventListener('sent', () => setTimeout(then), { once: true })
    form.requestSubmit()
  }
  // The thread that needs somebody most: a question, then a failure, then a new answer. Otherwise the one after this one.
  function nextThread() {
    const links = [...document.querySelectorAll('#side a[href^="/t/"]')].filter((a, i, all) => all.findIndex(b => b.getAttribute('href') === a.getAttribute('href')) === i)
    for (const tone of ['ask', 'bad', 'good']) {
      const wants = links.find(a => a.getAttribute('href') !== location.pathname && a.closest('.side-line, .row, a').querySelector('.dot.' + tone))
      if (wants) return wants.getAttribute('href')
    }
    const here = links.findIndex(a => a.getAttribute('href') === location.pathname)
    return links[here + 1]?.getAttribute('href') ?? (here > 0 ? links[0].getAttribute('href') : '/')
  }
  Object.assign(noe.commands, {
    sendOther: () => send('other'),
    // The new thread starts, and the composer stays for the next one, with the same choices.
    sendBackground: () => send('background'),
    sendNew: () => send('', () => noe.visit('/')),
    sendNext: () => { const to = nextThread(); return send('', () => noe.visit(to)) },
  })
  for (const name of ['sendOther', 'sendBackground', 'sendNew', 'sendNext']) noe.commands[name].can = () => !!ready()

  // With Control the button does the other one too. `detail` is 0 when Enter pressed it.
  document.addEventListener('click', e => {
    if (e.detail && (e.ctrlKey || e.metaKey) && e.target.closest?.('[data-c="composer.send"]') && composer()?.elements.way) composer().elements.way.value = 'other'
  }, true)
}

// How much of a text reaches a model, below fields with a limit.
{
  const count = area => {
    const line = area.parentElement.querySelector('.length-line') ?? area.nextElementSibling
    if (!line) return
    const lines = area.dataset.mostLines, most = Number(lines ?? area.dataset.most), have = lines ? area.value.split('\n').length : area.value.length
    const what = lines ? 'lines' : 'characters', over = have > most
    line.textContent = over ? `Too long: only the first ${most.toLocaleString('en')} ${what} are read, and this has ${have.toLocaleString('en')}` : `${have.toLocaleString('en')} of ${most.toLocaleString('en')} ${what}`
    line.classList.toggle('over', over)
  }
  const FIELDS = 'textarea[data-most], textarea[data-most-lines]'
  document.addEventListener('input', e => { if (e.target.matches?.(FIELDS)) count(e.target) })
  // An editor is drawn when its file has arrived.
  noe.features.main.push((root, later) => {
    const all = () => { for (const area of root.querySelectorAll(FIELDS)) if (!area.counted) { area.counted = true; count(area) } }
    const changes = new MutationObserver(all)
    changes.observe(root, { childList: true, subtree: true })
    later.push(() => changes.disconnect())
    all()
  })
  noe.fillText = (control, text) => {
    const area = document.querySelector(`[data-c="${control}"]`)
    area.value = text
    area.dispatchEvent(new Event('input', { bubbles: true }))
    area.focus()
  }
}

// Ctrl+S saves the editor of a file of a bot. The key belongs to this field.
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 's' || !e.target.matches?.('textarea[data-c="files.text"]')) return
  e.preventDefault()
  e.stopImmediatePropagation()
  e.target.form.requestSubmit()
}, true)
