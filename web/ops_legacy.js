// Browser profiles and origins are separate. Only import an owner-selected
// storage export; never copy cookies, sessions, upload handles or client ids.
(() => {
  const key = 'noe.recovered-drafts.v1'
  const decode = value => {
    if (typeof value !== 'string') return value
    try { return JSON.parse(value) } catch { return value }
  }
  const status = text => {
    const el = document.getElementById('legacy-status')
    if (el) el.textContent = text
  }
  function show() {
    const list = document.getElementById('legacy-drafts')
    if (!list) return
    list.replaceChildren()
    const drafts = decode(localStorage.getItem(key))
    if (!Array.isArray(drafts)) return
    status(`Browser data imported. ${drafts.length} recovered ${drafts.length === 1 ? 'draft' : 'drafts'}.`)
    for (const text of drafts) {
      const item = document.createElement('article')
      const words = document.createElement('p')
      words.textContent = text
      const use = document.createElement('button')
      use.className = 'btn plain'
      use.dataset.c = 'legacy.use'
      use.textContent = 'Use as new draft'
      use.onclick = () => {
        if (localStorage.getItem('draft::')?.trim()) return status('Keep or discard the current new thread draft first.')
        localStorage.setItem('draft::', text)
        noe.visit('/')
      }
      const remove = document.createElement('button')
      remove.className = 'btn ghost'
      remove.dataset.c = 'legacy.remove'
      remove.textContent = 'Remove recovered copy'
      remove.onclick = () => {
        if (!confirm('Remove this recovered draft from the list? Your original export stays unchanged.')) return
        localStorage.setItem(key, JSON.stringify(drafts.filter(d => d !== text)))
        show()
      }
      item.append(words, use, remove)
      list.append(item)
    }
  }
  noe.importDevice = () => {
    if (localStorage.getItem(key) != null) return status('Already imported on this browser. Existing drafts and settings are unchanged.')
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.onchange = async () => {
      const file = input.files[0]
      if (!file) return
      try {
        if (file.size > 2 * 1024 * 1024) throw Error()
        const data = JSON.parse(await file.text())
        const store = data.localStorage ?? data
        const texts = new Set()
        const add = value => { if (typeof value === 'string' && value.trim()) texts.add(value) }
        const records = decode(store['t3code:composer-drafts:v1'])?.state?.draftsByThreadKey
        for (const draft of Object.values(records ?? {})) add(draft?.prompt)
        for (const [name, value] of Object.entries(data.sessionStorage ?? {})) if (name.startsWith('noe-draft:')) add(value)
        for (const [name, value] of Object.entries(store)) if (/^draft:[\w-]*:[\w-]*$/.test(name)) add(value)
        const width = decode(store.chat_thread_sidebar_width) ?? decode(store['noe-side-width'])?.width
        const layout = Number.isInteger(width) && width >= 180 && width <= 600
        const theme = decode(store['t3code:theme-appearance-mode'] ?? store['t3code:theme']) ?? decode(store['noe.reading'])?.appearance
        const appearance = ['', 'system', 'dark', 'light'].includes(theme)
        if (!texts.size && !layout && !appearance) throw Error()
        if (!confirm(`Import ${texts.size} drafts and missing display preferences once on this browser?`)) return
        if (localStorage.getItem(key) != null) return show()
        if (layout && localStorage.getItem('noe-side-width') == null) localStorage.setItem('noe-side-width', JSON.stringify({width, hidden:false}))
        const reading = decode(localStorage.getItem('noe.reading')) ?? {}
        if (appearance && typeof reading === 'object' && reading.appearance == null) {
          reading.appearance = theme === 'dark' ? '' : theme
          localStorage.setItem('noe.reading', JSON.stringify(reading))
        }
        localStorage.setItem(key, JSON.stringify([...texts]))
        location.reload()
      } catch { status('Choose a browser storage JSON export up to 2 MiB and check the available space on this device.') }
    }
    input.click()
  }
  noe.onMain(show)
})()
