// Files: attaching them to a message, putting them into a folder, saving in the editor, tables and zoom. Nothing from a
// file becomes HTML here: names and cells are always set as text.

const PIECE = 2 * 1024 * 1024
const MOST_FILES = 100
const MOST_BYTES = 50 * 1024 * 1024
// A pasted text that is longer becomes a file.
const LONG_TEXT = 8000

function ichorToast(text) {
  const box = document.createElement('div')
  box.className = 'toast bad'
  box.textContent = text
  document.querySelector('#toasts')?.append(box)
}
window.ichorToast = ichorToast
window.ichorSize = ichorSize
window.ichorPut = ichorPut
window.ichorProblem = ichorProblem

function ichorSize(n) {
  return n < 1000 ? `${n} B` : n < 1e6 ? `${Math.ceil(n / 1000)} kB` : `${(n / 1e6).toFixed(1)} MB`
}

// Sends a file in pieces. The next piece leaves when the server has written the one before.
async function ichorPut(url, file, over, progress, signal) {
  const key = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('')
  let from = 0
  do {
    const part = file.slice(from, from + PIECE)
    const answer = await fetch(`${url}&key=${key}&from=${from}&total=${file.size}${over ? '&over=1' : ''}`, {
      method: 'POST', body: part, signal, headers: {'content-type': 'application/octet-stream'},
    })
    if (!answer.ok) throw Error('Ichor did not take the file. Reload the page and try again.')
    const {error} = await answer.json()
    if (error) throw Error(error)
    from += part.size
    progress(file.size ? from / file.size : 1)
  } while (from < file.size)
}

function ichorProblem(e) {
  if (e.name === 'NotFoundError' || e.name === 'NotReadableError') return 'The browser cannot read this. Folders cannot be sent, pack them first.'
  return e instanceof TypeError ? 'The connection was lost. Try again.' : e.message
}

// --- Files of a message ---

function ichorComposer(composer) {
  if (window.ichorMedia?.setupComposer) return window.ichorMedia.setupComposer(composer)
  const area = composer.querySelector('[name=text]'), chips = composer.querySelector('#images')
  const pasted = composer.querySelector('#pasted'), pastedText = composer.querySelector('#pasted-text')
  let sending = false, open = null

  const button = (name, label, text) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'btn ghost'
    b.dataset.c = name
    b.setAttribute('aria-label', label)
    b.textContent = text
    return b
  }
  const describe = chip => { chip.querySelector('.chip-size').textContent = ichorSize(chip.file.size) }

  function add(file, text) {
    if (chips.childElementCount >= MOST_FILES) { ichorToast(`A message takes up to ${MOST_FILES} files.`); return }
    if (file.size > MOST_BYTES) { ichorToast(`${file.name} is larger than 50 MB.`); return }
    const chip = document.createElement('div'), name = document.createElement('span'), size = document.createElement('span')
    chip.className = 'chip'
    chip.file = file
    if (/^image\/(png|jpeg|gif|webp|avif)$/.test(file.type) && file.size < 1e7) {
      const picture = new Image()
      picture.alt = file.name
      const reader = new FileReader()
      reader.onload = () => { picture.src = reader.result }
      reader.readAsDataURL(file)
      const draw = button('picture.mark', 'Draw on ' + file.name, '')
      draw.classList.add('mark-thumbnail')
      draw.append(picture)
      draw.onclick = () => ichor.markPicture(picture)
      chip.append(draw)
    }
    name.className = 'chip-name'
    name.textContent = name.title = file.name
    size.className = 'chip-size muted small num'
    chip.append(name, size)
    if (text !== undefined) {
      chip.text = text
      const edit = button('composer.edit', 'Edit ' + file.name, 'Edit')
      edit.onclick = () => {
        open = chip
        pastedText.value = chip.text
        pasted.showPopover()
        pastedText.focus()
      }
      chip.append(edit)
    }
    const remove = button('composer.remove', 'Remove ' + file.name, '×')
    remove.onclick = () => { chip.stop?.abort(); chip.remove(); if (matchMedia('(pointer: fine)').matches) composer.querySelector('[name=text]').focus({ preventScroll: true }) }
    chip.append(remove)
    chips.append(chip)
    describe(chip)
  }
  const attach = files => { for (const file of files) add(file) }
  composer.attachAgain = add

  // The file takes every change at once, so there is nothing to save.
  pastedText.addEventListener('input', () => {
    if (!open) return
    open.text = pastedText.value
    open.file = new File([open.text], open.file.name, {type: 'text/plain'})
    forget(open)
    describe(open)
  })

  // Takes back that a file has arrived.
  const forget = chip => { chip.querySelector('input')?.remove(); chip.querySelector('progress')?.remove() }

  // Text is not needed when there are files.
  new MutationObserver(() => { area.required = !chips.childElementCount }).observe(chips, {childList: true})
  // Another bot or project can mean another server.
  composer.addEventListener('change', e => {
    if (!['bot', 'project', 'model'].includes(e.target.name) || !composer.dataset.reserved) return
    delete composer.dataset.reserved
    for (const chip of chips.children) forget(chip)
  })

  composer.querySelector('#attach').onchange = e => {
    attach(e.target.files)
    e.target.value = ''
    // The next words, or Enter, belong to the message and not to the button.
    if (!matchMedia('(pointer: fine)').matches) return
    const write = () => { if (!composer.contains(document.activeElement) || document.activeElement.localName !== 'ichor-editor') composer.querySelector('[name=text]').focus({ preventScroll: true }) }
    write()
    // The dialog of the system gives the focus back to the button when it is gone.
    setTimeout(() => { if (document.activeElement === document.body || document.activeElement?.closest('[data-c="composer.attach"]')) write() }, 150)
  }
  area.addEventListener('paste', e => {
    if (e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); return }
    const text = e.clipboardData.getData('text')
    if (text.length < LONG_TEXT) return
    e.preventDefault()
    const taken = new Set([...chips.children].map(c => c.file.name))
    let name = 'pasted-text.txt'
    for (let n = 2; taken.has(name); n++) name = `pasted-text-${n}.txt`
    add(new File([text], name, {type: 'text/plain'}), text)
  })
  composer.attachFiles = attach
  async function send() {
    const waiting = [...chips.children].filter(c => !c.querySelector('input'))
    const [, thread] = composer.dataset.draft.split(':')
    const fields = new URLSearchParams(new FormData(composer))
    fields.set('files', JSON.stringify(waiting.map(c => ({name: c.file.name, mime: c.file.type, size: c.file.size}))))
    fields.set('thread', composer.dataset.reserved || '')
    const answer = await fetch(`/attach/${thread || 'new'}`, {method: 'POST', body: fields})
    if (!answer.ok) throw Error('Ichor did not take the files. Reload the page and try again.')
    const {error, ids, thread: reserved} = JSON.parse(await answer.text())
    if (error) throw Error(error)
    if (!thread) composer.dataset.reserved = reserved
    for (const [i, chip] of waiting.entries()) {
      if (!chip.isConnected) continue
      const bar = document.createElement('progress')
      bar.max = 1
      bar.value = 0
      bar.setAttribute('aria-label', 'Sending ' + chip.file.name)
      chip.append(bar)
      chip.stop = new AbortController()
      try {
        await ichorPut(`/put/f/${ids[i]}?path=`, chip.file, false, part => { bar.value = part }, chip.stop.signal)
      } catch (e) {
        bar.remove()
        // The person removed it while it was on its way.
        if (!chip.isConnected) continue
        throw Error(`${chip.file.name}: ${ichorProblem(e)}`)
      }
      const field = document.createElement('input')
      field.type = 'hidden'
      field.name = 'file'
      field.value = ids[i]
      chip.append(field)
    }
  }

  // The message leaves when all of its files are on the server.
  composer.addEventListener('submit', async e => {
    if (!sending && [...chips.children].every(c => c.querySelector('input'))) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (sending) return
    sending = true
    composer.classList.add('sending')
    let done = false, held = true
    // The message waits for its files. Edit or Escape takes it back, and what has arrived stays.
    const back = () => {
      if (!held) return
      held = false
      for (const chip of chips.children) chip.stop?.abort()
      ichor.unnote('held')
      if (matchMedia('(pointer: fine)').matches) area.focus({ preventScroll: true })
    }
    const key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); back() } }
    addEventListener('keydown', key, true)
    const n = chips.childElementCount
    ichor.note({ id: 'held', text: n === 1 ? 'Sending once the file is ready' : `Sending once ${n} files are ready`, dismiss: false, actions: [{ control: 'note.edit', text: 'Edit', run: back }] })
    try { await send(); done = held } catch (problem) { if (held) ichorToast(ichorProblem(problem)) }
    removeEventListener('keydown', key, true)
    ichor.unnote('held')
    held = false
    sending = false
    composer.classList.remove('sending')
    // Removing the last file can leave nothing to send.
    if (done && (area.value.trim() || chips.childElementCount)) composer.requestSubmit()
  }, true)
  composer.addEventListener('sent', () => { delete composer.dataset.reserved })
}

// --- Files of a folder ---

async function ichorUpload(input, files) {
  const box = document.querySelector('#uploads')
  for (const file of files) {
    const row = document.createElement('div'), name = document.createElement('span'), bar = document.createElement('progress')
    row.className = 'line'
    name.className = 'grow'
    name.textContent = file.name
    bar.max = 1
    bar.value = 0
    bar.setAttribute('aria-label', 'Sending ' + file.name)
    row.append(name, bar)
    box.append(row)
    const path = (input.dataset.folder ? input.dataset.folder + '/' : '') + file.name
    const put = over => ichorPut(input.dataset.put + encodeURIComponent(path), file, over, part => { bar.value = part })
    try {
      try { await put(false) } catch (e) {
        if (!e.message.startsWith('There is already something') || !confirm(`${file.name} is already there. Replace it?`)) throw e
        await put(true)
      }
      row.remove()
    } catch (e) {
      bar.remove()
      name.className = 'grow wrong'
      name.textContent = `${file.name}: ${ichorProblem(e)}`
    }
  }
  // An open editor stays as it is.
  if (byId('desk')) ichorDesk.refresh()
  if (!document.querySelector('form[data-edit]')) document.querySelector('[data-shelf]')?.dispatchEvent(new Event('refresh'))
}

addEventListener('change', e => {
  if (e.target.id !== 'shelf-files') return
  const files = [...e.target.files]
  ichorUpload(e.target, files)
  e.target.value = ''
})
addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() })
addEventListener('drop', e => {
  if (!e.dataTransfer?.files.length) return
  // Without this the browser would leave Ichor and show the file.
  e.preventDefault()
  if (window.ichorMedia?.handleDrop) return window.ichorMedia.handleDrop(e, ichorUpload)
  const folder = document.querySelector('#shelf-files'), composer = document.querySelector('#composer')
  if (folder && (!composer || e.target.closest?.('#panel'))) ichorUpload(folder, [...e.dataTransfer.files])
  else composer?.attachFiles([...e.dataTransfer.files])
})

// --- The editor ---

// One save at a time: the next one has to compare with the text of the one before.
function ichorSaved(form) {
  clearTimeout(form.limit)
  form.saving = false
  const said = form.querySelector('#shelf-saved')
  if (said.textContent === 'Saving…') {
    said.className = 'wrong'
    said.textContent = 'Not saved. Ichor does not answer.'
  }
  form.dispatchEvent(new CustomEvent('ichor-saved', {bubbles: true, detail: !said.classList.contains('wrong')}))
  if (form.again && form.isConnected) form.requestSubmit()
}
addEventListener('submit', e => {
  const form = e.target
  if (!form.matches?.('form[data-edit]')) return
  clearTimeout(form.pause)
  if (form.saving) {
    e.preventDefault()
    e.stopImmediatePropagation()
    form.again = true
    return
  }
  form.again = false
  form.saving = true
  form.sent = form.querySelector('textarea').value
  form.querySelector('#shelf-saved').textContent = 'Saving…'
  form.limit = setTimeout(() => ichorSaved(form), 70000)
}, true)
document.addEventListener('datastar-fetch', e => {
  if (e.detail.type === 'finished' && e.detail.el?.matches?.('form[data-edit]')) ichorSaved(e.detail.el)
})
addEventListener('input', e => {
  const form = e.target.closest?.('form[data-autosave]')
  // While somebody has to choose between two texts, nothing is written.
  if (!form || form.stuck) return
  clearTimeout(form.pause)
  form.pause = setTimeout(() => form.requestSubmit(), 1500)
})

// --- Pictures ---

// 0 fits the picture into the panel, 1 is its real size, and any other number makes it larger or smaller by that much.
window.ichorZoom = (el, by) => {
  const box = el.closest('.picture'), picture = box.querySelector('img')
  // A drawing without a size has none of its own.
  const real = picture.naturalWidth || 300
  const width = by === 1 ? real : Math.min(Math.max(picture.getBoundingClientRect().width * by, 16), 20000)
  picture.style.maxWidth = by ? 'none' : ''
  picture.style.width = by ? width + 'px' : ''
  box.querySelector('[role=status]').textContent = by ? Math.round(100 * width / real) + '%' : ''
}

// --- Tables ---

const ROW = 28

// The rows of a table as text. A line break inside of quotes belongs to its cell.
function ichorRows(text) {
  text = text.replace(/^\uFEFF/, '')
  if (!text.includes('"')) return text.split(/\r\n|\n|\r/)
  const rows = []
  let from = 0, quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 34) quoted = !quoted
    else if (c === 10 && !quoted) {
      rows.push(text.slice(from, text.charCodeAt(i - 1) === 13 ? i - 1 : i))
      from = i + 1
    }
  }
  rows.push(text.slice(from))
  return rows
}
function ichorCells(row, mark) {
  if (!row.includes('"')) return row.split(mark)
  const cells = []
  let cell = '', quoted = false
  for (let i = 0; i < row.length; i++) {
    const c = row[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (row[i + 1] === '"') { cell += '"'; i++ }
      else quoted = false
    } else if (c === '"') quoted = true
    else if (c === mark) { cells.push(cell); cell = '' }
    else cell += c
  }
  cells.push(cell)
  return cells
}

// Only the rows in view are on the page, so a long table is as fast as a short one.
window.ichorSheet = async el => {
  if (el.dataset.ready) return
  el.dataset.ready = '1'
  if (Number(el.dataset.size) > 40e6) { el.textContent = 'This table is too large to show. Download it.'; return }
  let rows
  try {
    const answer = await fetch(el.dataset.src)
    if (!answer.ok) throw Error()
    rows = ichorRows(await answer.text())
  } catch { el.textContent = 'The table could not be loaded.'; return }
  while (rows.length && !rows[rows.length - 1]) rows.pop()
  if (!rows.length) { el.textContent = 'This table is empty.'; return }
  const count = c => rows[0].split(c).length
  const mark = el.dataset.tabs ? '\t' : [',', ';', '\t', '|'].reduce((a, b) => count(b) > count(a) ? b : a)
  const head = ichorCells(rows[0], mark).slice(0, 200)
  // The browser cannot draw a box that is higher than some 33 million pixels.
  const total = Math.min(rows.length - 1, 1e6)
  const widths = head.map(c => c.length)
  for (const row of rows.slice(1, 300)) ichorCells(row, mark).forEach((c, i) => { if (i < widths.length) widths[i] = Math.max(widths[i], c.length) })
  const columns = `7ch ${widths.map(w => Math.min(Math.max(w + 3, 7), 44) + 'ch').join(' ')}`
  const line = (cells, n, kind) => {
    const row = document.createElement('div')
    row.className = kind
    row.setAttribute('role', 'row')
    row.style.gridTemplateColumns = columns
    for (const [i, text] of [n, ...cells].entries()) {
      const cell = document.createElement('span')
      cell.setAttribute('role', kind === 'sheet-head' ? 'columnheader' : 'cell')
      cell.textContent = text
      if (i && text.length > 40) cell.title = text.slice(0, 2000)
      row.append(cell)
    }
    return row
  }
  const about = document.createElement('div'), box = document.createElement('div'), body = document.createElement('div')
  about.className = 'muted small'
  about.textContent = `${total.toLocaleString('en')} ${total === 1 ? 'row' : 'rows'}, ${head.length} ${head.length === 1 ? 'column' : 'columns'}`
  if (rows.length - 1 > total) about.textContent += '. Only the first million is shown.'
  box.className = 'sheet-box'
  box.tabIndex = 0
  box.setAttribute('role', 'table')
  box.setAttribute('aria-rowcount', total + 1)
  body.className = 'sheet-body'
  body.style.height = total * ROW + 'px'
  box.append(line(head, '', 'sheet-head'), body)
  let first = -1
  const draw = () => {
    const from = Math.max(0, Math.floor(box.scrollTop / ROW) - 15)
    if (from === first) return
    first = from
    const to = Math.min(total, from + Math.ceil(box.clientHeight / ROW) + 30)
    const shown = []
    for (let i = from; i < to; i++) {
      const row = line(ichorCells(rows[i + 1], mark).slice(0, head.length), String(i + 1), 'sheet-row')
      row.style.top = i * ROW + 'px'
      row.setAttribute('aria-rowindex', i + 2)
      shown.push(row)
    }
    body.replaceChildren(...shown)
  }
  el.replaceChildren(about, box)
  box.addEventListener('scroll', () => requestAnimationFrame(draw), {passive: true})
  new ResizeObserver(() => { first = -1; draw() }).observe(box)
  draw()
}

// The first page is there already. Every later one goes through ichor.js.
function ichorCompose(root) {
  const form = root?.querySelector('#composer')
  if (form) ichorComposer(form)
}
window.ichorCompose = ichorCompose
addEventListener('DOMContentLoaded', () => { ichorCompose(document.getElementById('main')) })
ichor.features.main.push(ichorCompose)
