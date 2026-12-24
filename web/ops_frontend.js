// A local style layer over the bundled Ichor client. Only explicitly supported
// rules reach the page; no imports, scripts, URLs or generated content.
(() => {
  const key = 'ichor.frontend'
  const tokens = new Set(['--bg', '--side-bg', '--card', '--raised', '--active', '--line', '--line-strong', '--line-hover', '--line-bright', '--text', '--soft', '--muted', '--faint', '--accent', '--accent-deep', '--accent-ink', '--accent-hover'])
  // CSSOM expands shorthands before the allowlist is applied.
  const sizes = new Set(['row-gap', 'column-gap', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius', 'font-size', 'line-height'])
  const layer = document.createElement('style')
  const status = message => {
    const label = document.querySelector('#ops-frontend [role=status]')
    if (label) label.textContent = message
  }
  function checked(text) {
    if (!text || text.length > 65536 || /[@\\]|url\s*\(/i.test(text)) throw Error()
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(text)
    const output = []
    for (const rule of sheet.cssRules) {
      if (![':root', '.card', '.line', '.stack', '.btn', '.side-line', '.message', '.form'].includes(rule.selectorText)) throw Error()
      const fields = []
      for (const name of rule.style) {
        const value = rule.style.getPropertyValue(name).trim()
        if (rule.selectorText === ':root') {
          if (!tokens.has(name) || !/^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(value)) throw Error()
        } else {
          if (!sizes.has(name) || !/^\d{1,2}px$/.test(value) || parseInt(value) > 32 || (['font-size', 'line-height'].includes(name) && parseInt(value) < 12)) throw Error()
        }
        fields.push(`${name}:${value}`)
      }
      if (fields.length) output.push(`${rule.selectorText}{${fields.join(';')}}`)
    }
    if (!output.length) throw Error()
    return output.join('\n')
  }
  let source, timer, generation = 0
  function apply(css, name) {
    const clean = checked(css)
    if (clean !== layer.textContent) layer.textContent = clean
    if (!layer.isConnected) document.head.append(layer)
    document.documentElement.toggleAttribute('data-own-styles', true)
    status(`Using ${name}`)
  }
  async function database() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(key, 1)
      req.onupgradeneeded = () => req.result.createObjectStore('local')
      req.onerror = () => reject(req.error)
      req.onsuccess = () => resolve(req.result)
    })
  }
  async function store(value) {
    const db = await database()
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('local', value === undefined ? 'readonly' : 'readwrite')
        const files = tx.objectStore('local')
        const req = value === undefined ? files.get('source') : value ? files.put(value, 'source') : files.delete('source')
        tx.oncomplete = () => resolve(req.result)
        tx.onabort = () => reject(tx.error)
      })
    } finally { db.close() }
  }
  function clear() {
    generation++
    clearTimeout(timer)
    source = null
    layer.remove()
    document.documentElement.removeAttribute('data-own-styles')
    status('Using the bundled frontend.')
  }
  ichor.restoreFrontend = async () => {
    clear()
    document.getElementById('frontend-recovery')?.remove()
    try { await store(null); ichor.say('Using the bundled frontend.') }
    catch { ichor.say('Restored for this tab. Could not clear the saved choice.') }
  }
  async function theme({thread, port, fingerprint = ''}, id) {
    const body = new URLSearchParams({thread, port, fingerprint})
    for (let attempt = 0; attempt < 20 && id === generation; attempt++) {
      const response = await fetch('/settings/look/frontend', {method: 'POST', body, signal: AbortSignal.timeout(5000)})
      if (!response.ok) throw Error()
      const result = await response.json()
      if (result === null) throw Error()
      if (result) {
        if (!/^[a-f0-9]{64}$/.test(result.fingerprint) || (fingerprint && result.fingerprint !== fingerprint)) throw Error()
        return result
      }
      body.set('read', 'yes')
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    throw Error()
  }
  ichor.liveFrontend = async () => {
    const thread = document.querySelector('[data-c="frontend.thread"]').value
    const value = document.querySelector('[data-c="frontend.address"]').value.trim()
    const port = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{4,5})\/?$/.exec(value)?.[1]
    if (!thread || !port || +port < 1024 || +port > 65535) return status('Choose a thread and enter its local HTTP address and port.')
    if (!confirm(`Trust live style changes from ${value} in this thread? The server can change how Ichor looks on this device.`)) return
    const id = generation
    try {
      const result = await theme({thread, port}, id)
      const css = checked(result.css)
      if (id !== generation) return
      const next = {thread, port, fingerprint: result.fingerprint, name: `${value} · ${result.fingerprint.slice(0, 12)}`}
      await store(next)
      if (id !== generation) return
      clear()
      source = next
      apply(css, next.name)
      const active = generation
      timer = setTimeout(() => refresh(active), 2000)
    } catch { if (id === generation) status('No supported stylesheet at that address. Check the thread, port and ichor-theme.css.') }
  }
  async function refresh(id) {
    if (id !== generation || !source) return
    try {
      const current = source
      const file = current.directory && await (await current.directory.getFileHandle('ichor-theme.css')).getFile()
      if (file?.size > 65536) throw Error()
      const css = current.thread ? (await theme(current, id)).css : file ? await file.text() : current.css
      if (id !== generation) return
      apply(css, current.name)
      if (file || current.thread) timer = setTimeout(() => refresh(id), 2000)
    } catch (error) {
      if (id === generation) {
        clear()
        window.ichorOfferRecovery?.()
        status('Style source unavailable. Using the bundled frontend.')
        store(null).catch(() => {})
      }
    }
  }
  async function trust(file, directory) {
    if (file.size > 65536) throw Error()
    const css = checked(await file.text())
    const name = directory ? `${directory.name}/ichor-theme.css` : file.name
    if (!confirm(`Trust and use ${name}? This changes how Ichor looks on this device.${directory ? ' Edits in this folder will apply automatically.' : ''}`)) return
    const next = directory ? {directory, name} : {css, name}
    await store(next)
    clear()
    source = next
    await refresh(generation)
  }
  const problem = error => {
    if (error.name !== 'AbortError') status('Cannot use this source. Choose an Ichor stylesheet up to 64 KiB with supported colors and sizes.')
  }
  ichor.chooseFrontend = async folder => {
    if (folder && window.showDirectoryPicker) {
      try {
        const dir = await showDirectoryPicker({mode: 'read'})
        await trust(await (await dir.getFileHandle('ichor-theme.css')).getFile(), dir)
      } catch (error) { problem(error) }
      return
    }
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.css'
    input.webkitdirectory = folder
    input.onchange = () => {
      const file = folder ? [...input.files].find(f => f.webkitRelativePath.split('/').length === 2 && f.name === 'ichor-theme.css') : input.files[0]
      if (file) trust(file).catch(problem)
      else problem(Error())
    }
    input.click()
  }
  // This URL bypasses all overrides, including a broken saved choice.
  const recovery = new URLSearchParams(location.search).get('frontend') === 'bundled'
  if (recovery) ichor.restoreFrontend()
  ichor.onMain(async () => {
    clear()
    if (recovery) return
    const id = generation
    try {
      const saved = await store()
      if (id !== generation || !saved) return
      source = saved
      await refresh(id)
    } catch { if (id === generation) clear() }
  })
  addEventListener('keydown', event => {
    if (event.altKey && event.shiftKey && event.code === 'KeyB' && layer.isConnected) ichor.restoreFrontend()
  })
})()
