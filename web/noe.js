// Two windows can show two workspaces. Each request says which one its page belongs to.
const workspace = document.body.dataset.workspace
if (workspace) {
  const send = window.fetch
  window.fetch = (address, options = {}) => {
    const headers = new Headers(options.headers)
    headers.set('X-Noe-Workspace', workspace)
    return send(address, { ...options, headers })
  }
}

// The menu with the workspaces is the one of the person who opens it.
document.addEventListener('toggle', async e => {
  if (e.target.id !== 'workspace-menu' || e.newState !== 'open') return
  const answer = await fetch('/settings/workspaces/menu', { method: 'POST' })
  if (answer.ok) document.querySelector('#workspace-list').outerHTML = await answer.text()
}, true)

// Sizes the frames of agent pages. A frame only says how tall its page is, and only its own height changes.
addEventListener('message', (event) => {
  // A sandboxed frame has no origin. Anything else is not one of ours.
  if (event.origin !== 'null' || !event.data || event.data.noe !== 'height') return
  const height = Number(event.data.height)
  if (!Number.isFinite(height)) return
  for (const frame of document.querySelectorAll('iframe[data-noe-frame]')) {
    if (frame.contentWindow !== event.source) continue
    frame.style.height = Math.min(Math.max(height, 40), 1200) + 'px'
  }
})

// Keeps the newest line of a thread in view, until the person scrolls up to read.
const scroll = document.getElementById('scroll')
if (scroll) {
  let follow = true
  const down = () => { if (follow) scroll.scrollTop = scroll.scrollHeight }
  scroll.addEventListener('scroll', () => { follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80 }, { passive: true })
  new MutationObserver(down).observe(scroll, { childList: true, subtree: true, characterData: true })
  new ResizeObserver(down).observe(scroll)
  down()
}

// The palette's results are regular links. Keep typing in the search field.
const palette = document.querySelector('#palette')
let searching
palette?.querySelector('input').addEventListener('input', e => {
  const term = e.target.value
  const request = fetch('/palette', {method:'POST', body:new URLSearchParams({term})})
    .then(r => { if (!r.ok) throw Error(); return r.text() })
    .then(html => {
      if (searching === request) palette.querySelector('#matches').outerHTML = html
    }).catch(() => {
      if (searching === request) palette.querySelector('#matches').textContent = 'Search failed. Try again.'
    })
  searching = request
})
palette?.addEventListener('toggle', e => {
  if (e.newState === 'open') palette.querySelector('input').focus()
})
addEventListener('keydown', async e => {
  if (!palette) return
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    palette.togglePopover()
  }
  if (!palette.matches(':popover-open')) return
  const enter = e.key === 'Enter' && e.target.matches('input')
  if (!enter && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  const pending = searching
  await pending
  if (searching !== pending || !palette.matches(':popover-open')) return
  const links = [...palette.querySelectorAll('#matches a')]
  if (enter) links[0]?.click()
  else {
    const i = links.indexOf(e.target)
    links[e.key === 'ArrowDown' ? (i + 1) % links.length : i <= 0 ? links.length - 1 : i - 1]?.focus()
  }
})

// The patch can refresh while review notes are being written.
document.querySelector('#diff')?.parentElement.addEventListener('click', e => {
  const line = e.target.closest('#diff .dl[id]')
  if (!line) return
  const label = document.createElement('label'), note = document.createElement('textarea')
  label.textContent = line.id.replaceAll('%20', ' ')
  note.name = 'line:' + label.textContent
  note.dataset.c = 'changes.comment'
  note.rows = 2
  label.append(note)
  document.querySelector('#comments').append(label)
  note.focus()
})

// Serialize keyboard writes per terminal, coalescing input while a POST is in flight.
for (const terminal of document.querySelectorAll('[data-terminal]')) {
  const screen = terminal.querySelector('.screen')
  const post = (action, fields) => fetch(terminal.dataset.terminal + '/' + action, {method:'POST', body:new URLSearchParams(fields)})
  let pending = '', busy = false
  async function write(text) {
    pending += text
    if (busy) return
    busy = true
    try {
      while (pending) {
        const text = pending
        pending = ''
        if (!(await post('write', {text})).ok) throw Error()
      }
    } catch { screen.textContent = 'Connection lost. Reopen the terminal.' }
    finally { busy = false }
  }
  const keys = {Enter:'\r', Tab:'\t', Backspace:'\x7f', Escape:'\x1b', ArrowUp:'\x1b[A', ArrowDown:'\x1b[B', ArrowRight:'\x1b[C', ArrowLeft:'\x1b[D', Delete:'\x1b[3~', Home:'\x1b[H', End:'\x1b[F'}
  screen.onkeydown = e => {
    if (e.metaKey || e.isComposing || (e.ctrlKey && e.key.toLowerCase() === 'v')) return
    const key = keys[e.key] || (e.key.length === 1 && (e.ctrlKey ? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) & 31) : e.key))
    if (key) { e.preventDefault(); write(key) }
  }
  screen.onpaste = e => { e.preventDefault(); write(e.clipboardData.getData('text')) }
  new ResizeObserver(() => post('resize', {cols:Math.floor(screen.clientWidth/7.83), rows:Math.floor(screen.clientHeight/18)})).observe(screen)
  new MutationObserver(() => { screen.scrollTop = screen.scrollHeight }).observe(screen, {subtree:true, childList:true})
  screen.focus()
}

// Keep only the text draft on this device. Images live in the form until accepted.
const composer = document.querySelector('#composer')
if (composer) {
  const area = composer.querySelector('textarea'), images = document.querySelector('#images')
  const key = composer.dataset.draft
  area.value = localStorage.getItem(key) || ''
  let folder
  const mention = () => area.value.slice(0, area.selectionStart).match(/(?:^|\s)@([^\s]*)$/)?.[1]
  function filterFiles() {
    const prefix = mention()
    for (const b of composer.querySelectorAll('[data-path]')) b.hidden = prefix == null || !b.dataset.path.startsWith(prefix)
  }
  area.oninput = () => {
    localStorage.setItem(key, area.value)
    const prefix = mention()
    const path = prefix?.slice(0, prefix.lastIndexOf('/') + 1)
    if (path != null && folder !== path) document.querySelector('#mention')?.dispatchEvent(new CustomEvent('mention', {detail:path}))
    folder = path
    filterFiles()
  }
  new MutationObserver(filterFiles).observe(document.querySelector('#mentions'), {childList:true})
  composer.onclick = e => {
    const path = e.target.closest('[data-path]')?.dataset.path
    const prefix = mention()
    if (!path || prefix == null) return
    area.setRangeText(path + (path.endsWith('/') ? '' : ' '), area.selectionStart - prefix.length, area.selectionStart, 'end')
    area.focus()
    area.oninput()
  }
  let reading = 0
  function attach(files) {
    for (const file of files) {
      if (images.childElementCount + reading >= 5 || file.size > 10485760 || !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
        alert('Use up to five PNG, JPEG, GIF or WebP images of 10 MB each.')
        break
      }
      const reader = new FileReader()
      reading++
      reader.onloadend = () => {
        reading--
        if (!reader.result) return
        const remove = document.createElement('button'), field = document.createElement('input'), preview = new Image()
        remove.type = 'button'
        remove.dataset.c = 'composer.remove'
        remove.onclick = () => remove.remove()
        preview.alt = 'Remove ' + file.name
        preview.src = reader.result
        field.type = 'hidden'
        field.name = file.type
        field.value = reader.result.split(',')[1].replaceAll('+','-').replaceAll('/','_')
        remove.append(preview, field)
        images.append(remove)
      }
      reader.readAsDataURL(file)
    }
  }
  document.querySelector('#attach').onchange = e => { attach(e.target.files); e.target.value = '' }
  composer.ondragover = e => e.preventDefault()
  composer.ondrop = e => { e.preventDefault(); attach(e.dataTransfer.files) }
  composer.onpaste = e => { if (e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files) } }
  composer.addEventListener('submit', e => {
    if (reading) { e.preventDefault(); e.stopImmediatePropagation() }
  }, true)
  composer.addEventListener('sent', () => {
    localStorage.removeItem(key)
    area.value = ''
    images.replaceChildren()
    filterFiles()
  })
}
