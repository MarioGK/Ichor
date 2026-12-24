// The first line is the encrypted manifest. Each following line is one encrypted page.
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
  let checking = false
  async function checkBuild() {
    if (checking || document.hidden) return
    checking = true
    try {
      const response = await fetch('/_noe/version', {cache: 'no-store'})
      if (!response.ok) return
      const {version} = await response.json()
      if (!version || version === current || sessionStorage.getItem('noe.reload') === version) return
      if (document.querySelector('form:not(#composer) :is(input,textarea,select):focus')) return
      sessionStorage.setItem('noe.reload', version)
      location.reload()
    } catch { /* A restarting brain can be offline briefly. */ }
    finally { checking = false }
  }
  setInterval(checkBuild, 45000)
  document.addEventListener('visibilitychange', checkBuild)
  addEventListener('online', checkBuild)
}
