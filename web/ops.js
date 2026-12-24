// The first line is the encrypted manifest. Each following line is one encrypted page.
noe.importBackup = () => {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = '.jsonl'
  input.onchange = async () => {
    const file = input.files[0]
    if (!file) return
    let id, index = 0
    try {
      const start = await fetch('/settings/backups/import', {method: 'POST'})
      if (!start.ok) throw Error()
      id = await start.json()
      if (!/^[0-9a-f]{24}$/.test(id)) throw Error()
      const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      for (;;) {
        const {value, done} = await reader.read()
        buffer += value || ''
        if (done && buffer) buffer += '\n'
        for (let end; (end = buffer.indexOf('\n')) !== -1;) {
          const page = JSON.parse(buffer.slice(0, end))
          buffer = buffer.slice(end + 1)
          if (typeof page !== 'string' || !page.startsWith('-----BEGIN AGE ENCRYPTED FILE-----\n') || !page.trimEnd().endsWith('-----END AGE ENCRYPTED FILE-----')) throw Error()
          const response = await fetch(`/settings/backups/page/${id}/${index++}`, {method: 'POST', body: page})
          if (!response.ok) throw Error()
        }
        if (buffer.length > 80000000) throw Error()
        if (done) break
      }
      if (!index) throw Error()
      const finish = await fetch(`/settings/backups/upload/${id}/finish`, {method: 'POST'})
      if (!finish.ok || await finish.json() !== true) throw Error()
    } catch (error) {
      window.noeReportError?.(error)
      if (/^[0-9a-f]{24}$/.test(id)) await fetch(`/settings/backups/upload/${id}/cancel`, {method: 'POST'}).then(r => r.text()).catch(() => {})
      noe.say('Import failed. Choose an encrypted Noe backup and try again.')
    }
  }
  input.click()
}

noe.settingsFile = open => {
  const area = document.querySelector('#form-preferences textarea')
  if (!area) return
  if (open) {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.onchange = async () => {
      const file = input.files[0]
      if (!file) return
      try {
        if (file.size > 65536) throw Error()
        const text = await file.text()
        const parsed = JSON.parse(text)
        if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw Error()
        if (!area.isConnected) return
        area.value = text
        area.dispatchEvent(new Event('input', {bubbles: true}))
        area.focus()
        noe.say('Review the changes before applying settings.')
      } catch { noe.say(`Cannot read ${file.name}. Choose a JSON object up to 64 KiB.`) }
    }
    input.click()
    return
  }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([area.defaultValue, '\n'], {type: 'application/json'}))
  link.download = 'settings.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
  noe.say('Downloaded saved settings.json.')
}

noe.backup = async (id, pages) => {
  const parts = []
  try {
    for (let i = 0; i <= pages; i++) {
      const response = await fetch(`/export/backup/${id}/${i}`, {cache: 'no-store'})
      const text = await response.text()
      if (!response.ok || !text.startsWith('-----BEGIN AGE ENCRYPTED FILE-----')) throw Error()
      parts.push(new Blob([JSON.stringify(text), '\n']))
    }
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob(parts, {type: 'application/octet-stream'}))
    link.download = `noe-${id}.jsonl`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
    noe.say('Encrypted backup downloaded.')
  } catch { noe.say('Download failed. Verify the backup and try again.') }
}

document.addEventListener('input', e => {
  if (e.target.dataset.c !== 'licenses.search') return
  const needle = e.target.value.trim().toLowerCase()
  const rows = [...document.querySelectorAll('[data-notice]')]
  for (const row of rows) row.hidden = !row.dataset.notice.toLowerCase().includes(needle)
  document.getElementById('ops-empty').hidden = rows.some(r => !r.hidden)
})

noe.copyInstall = async () => {
  const line = document.getElementById('install-line')
  try { await navigator.clipboard.writeText(line.textContent); noe.say('Install command copied.') }
  catch { getSelection()?.selectAllChildren(line); noe.say('Copy the selected command.') }
}
noe.copyService = async () => {
  const details = document.querySelector('#main .card .ops-wrap')
  if (!details) return
  try { await navigator.clipboard.writeText(details.innerText); noe.say('Service details copied.') }
  catch { noe.say('Select the service details to copy them.') }
}

noe.checkRelease = async () => {
  const status = document.getElementById('ops-release')
  status.textContent = 'Checking the release folder…'
  try {
    const response = await fetch('/api/releases', {cache: 'no-store'})
    if (!response.ok) throw Error()
    const {current, available, notes, seconds} = await response.json()
    if (!available) { status.textContent = 'No published release is visible to this brain.'; return }
    status.textContent = current === available ? 'Up to date.' : `Available: ${available}`
    if (notes) status.append(document.createElement('br'), `${notes} · ${Math.max(0, Math.floor((Date.now() / 1000 - seconds) / 3600))} h ago · `)
    const link = document.createElement('a')
    link.href = `https://github.com/MarioGK/Noe/commit/${available}`
    link.rel = 'noopener noreferrer'
    link.target = '_blank'
    link.textContent = 'View release commit'
    link.dataset.c = 'updates.release'
    status.append(link)
  } catch { status.textContent = 'Could not reach the brain. Check the connection and try again.' }
}

// The composer persists drafts on input. Keep an unsaved settings form intact.
if (document.body.dataset.noeVersion) {
  const current = document.body.dataset.noeVersion
  if (sessionStorage.getItem('noe.reload') === current) sessionStorage.removeItem('noe.reload')
  let checking = false
  let later = 0
  let pending = null
  const editing = () => document.querySelector('form:not(#composer) :is(input,textarea,select):focus') || document.querySelector('#updates .update-row .badge, dialog[open]')
  const updating = async () => {
    if (document.body.hasAttribute('data-rights')) return false
    const release = await fetch('/api/releases', {cache: 'no-store'})
    return release.ok && (await release.json()).updating
  }
  const offerReload = version => {
    const box = document.createElement('aside')
    box.id = 'release-countdown'
    box.className = 'line'
    const label = document.createElement('span')
    label.role = 'status'
    const postpone = document.createElement('button')
    postpone.className = 'btn'
    postpone.dataset.c = 'updates.later'
    postpone.textContent = 'Later'
    const clear = () => { clearInterval(pending); pending = null; box.remove() }
    postpone.onclick = () => { later = Date.now() + 15 * 60_000; clear(); noe.say('Reload postponed for 15 minutes.') }
    let seconds = 8
    const tick = () => {
      if (editing() || document.hidden) return clear()
      if (seconds > 0) { label.textContent = `New version ready. Reloading in ${seconds--} s.`; return }
      clear()
      sessionStorage.setItem('noe.reload', version)
      location.reload()
    }
    box.append(label, postpone)
    document.body.append(box)
    pending = setInterval(tick, 1000)
    tick()
  }
  async function checkBuild() {
    if (checking || document.hidden || pending || later > Date.now()) return
    checking = true
    try {
      const response = await fetch('/_noe/version', {cache: 'no-store'})
      if (!response.ok) return
      const {version} = await response.json()
      if (!version || version === current || sessionStorage.getItem('noe.reload') === version) return
      if (!editing() && !await updating()) offerReload(version)
    } catch { /* A restarting brain can be offline briefly. */ }
    finally { checking = false }
  }
  setInterval(checkBuild, 45000)
  document.addEventListener('visibilitychange', checkBuild)
  addEventListener('online', checkBuild)
}

noe.onMain((root, ending) => {
  if (!root.querySelector('.settings-nav')) return
  const memory = root.querySelector('#brain-memory')
  if (memory) fetch('/api/diagnostics/memory').then(r => r.json()).then(kib => {
    memory.textContent = kib > 0 ? `Brain resident memory · ${Math.ceil(kib / 1024)} MiB` : 'Resident memory unavailable on this platform.'
  }).catch(() => { memory.textContent = 'Could not read resident memory.' })
  if (root.querySelector('[data-storage-busy], [data-archive-busy], [data-service-busy]')) {
    const timer = setTimeout(() => noe.visit(location.pathname + location.search), 900)
    ending.push(() => clearTimeout(timer))
  }
  const target = new URLSearchParams(location.search).get('setting')
  if (target) requestAnimationFrame(() => {
    let field = root.querySelector(`[data-c="${CSS.escape(target)}"]`)
    if (field && !field.getClientRects().length && ['look.font.prompt', 'look.size.prompt'].includes(target)) field = root.querySelector('[data-c="look.fonts"]')
    if (!field?.isConnected) return
    field.closest('details')?.setAttribute('open', '')
    const row = field.closest('label, .look-row') || field
    row.classList.add('ops-mark')
    row.scrollIntoView({block: 'center'})
    field.focus({preventScroll: true})
  })
  // Use each form's normal saving path, including the local-only Reading page.
  const defaults = new Map([
    ['settings.hour', '3'], ['settings.zone', 'UTC'], ['settings.model', ''],
    ['reading.announce', ''], ['reading.title', false], ['reading.modifier', false], ['reading.quietTab', false], ['reading.nonotes', false],
    ['list-ask.delete', true], ['list-ask.unpin', false], ['list-ask.archive', false],
    ['list-groups.tint', false], ['list-tags.on', false], ['list-tags.tags', ''],
    ['thread-settings.enter', 'wait'], ['thread-settings.days', '7'], ['thread-settings.mode', ''],
    ['thread-settings.gate', ''], ['thread-settings.side-target', 'panel'], ['thread-settings.proactive', 'off'],
    ['file-settings.autosave', false],
    ['terminal-look.size', '13'], ['terminal-look.font', ''], ['terminal-look.confirm', true], ['terminal-shell.name', '']
  ])
  const button = (name, label) => {
    const el = document.createElement('button')
    el.type = 'button'
    el.className = 'btn ghost ops-reset'
    el.dataset.c = name
    el.textContent = label
    return el
  }
  const all = button('settings.restore', 'Restore defaults')
  const entries = []
  const refresh = () => {
    for (const item of entries) item.reset.hidden = !item.dirty()
    all.hidden = !entries.some(item => item.dirty())
  }
  const restore = items => {
    const forms = new Set()
    for (const {field, key, value} of items) {
      field[key] = value
      field.dispatchEvent(new Event('input', {bubbles: true}))
      field.dispatchEvent(new Event('change', {bubbles: true}))
      if (field.form.id !== 'reading') forms.add(field.form)
    }
    refresh()
    items[0].field.focus()
    for (const form of forms) form.requestSubmit()
  }
  for (const field of root.querySelectorAll('form :is(input,select,textarea)[data-c]')) {
    const name = field.dataset.c
    if (!defaults.has(name) || !field.form || field.disabled) continue
    const key = field.type === 'checkbox' ? 'checked' : 'value'
    const value = defaults.get(name)
    if (field.tagName === 'SELECT' && !Array.from(field.options).some(o => o.value === value)) continue
    const row = field.closest('label') || field
    const label = field.getAttribute('aria-label') || row.querySelector('.label')?.textContent || row.innerText.split('\n')[0] || field.name
    const reset = button('settings.reset', 'Reset')
    reset.value = label
    reset.setAttribute('aria-label', `Reset ${label}`)
    const item = {field, key, value, label, reset, dirty: () => !field.disabled && field[key] !== value}
    entries.push(item)
    reset.onclick = () => restore([item])
    row.after(reset)
  }
  if (!entries.length) return
  all.onclick = () => {
    const changed = entries.filter(item => item.dirty())
    if (changed.length && confirm(`Restore defaults for these settings?\n${changed.map(item => item.label).join('\n')}`)) restore(changed)
  }
  entries.at(-1).field.form.after(all)
  // Revealing a reset button on blur would move Save between pointerdown and click.
  root.addEventListener('input', refresh)
  root.addEventListener('change', refresh)
  root.addEventListener('noe-reading-filled', refresh)
  ending.push(() => { root.removeEventListener('input', refresh); root.removeEventListener('change', refresh); root.removeEventListener('noe-reading-filled', refresh) })
  refresh()
})
