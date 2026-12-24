// Turns off what this person or this device may not do, and says why. The brain refuses it in any case: it sends the
// same rules that it uses itself, and only when some right is missing.
(() => {
  ichor.copy = async el => {
    const field = el.closest('.form').querySelector('input[readonly]')
    field.focus()
    field.select()
    const label = el.querySelector('span')
    try {
      await navigator.clipboard.writeText(field.value)
      label.textContent = 'Copied'
    } catch { label.textContent = 'Press Ctrl+C' }
  }

  ichor.share = el => navigator.share({ title: 'Ichor', url: el.closest('.form').querySelector('input[readonly]').value }).catch(() => {})

  // An old page can still show a button for something that was taken away since.
  const tell = why => {
    const note = document.createElement('div')
    note.className = 'toast'
    note.textContent = why
    document.getElementById('toasts')?.append(note)
  }
  document.addEventListener('datastar-fetch', e => {
    if (e.detail.type === 'error' && `${e.detail.argsRaw?.status}` === '403') tell(document.body.dataset.why || 'You may not do that any more. Load the page again.')
  })

  const { rights, rules, why } = document.body.dataset
  if (rights === undefined) return
  const have = new Set(rights.split(' ')), lines = JSON.parse(rules).map(([kind, path, right]) => ({ kind, path: path.split('/').filter(Boolean), right }))
  // Settings has other addresses for these.
  const same = { servers: 'fleet', routines: 'routines', reviews: 'reviews' }
  function may(kind, address) {
    let path = new URL(address, location.href).pathname.split('/').filter(Boolean)
    if (path[0] === 'settings' && same[path[1]]) path = [same[path[1]], ...path.slice(2)]
    for (const line of lines) {
      if (line.kind !== kind) continue
      const rest = line.path.indexOf('**'), fits = line.path.every((part, i) => part === '**' || (rest >= 0 && i > rest) || part === '*' ? part === '**' || (rest >= 0 && i > rest) || path[i] !== undefined : part === path[i])
      if (fits && (rest >= 0 ? path.length >= rest : path.length === line.path.length)) return line.right === 'own' || have.has(line.right)
    }
    return false
  }

  const posts = code => [...(code ?? '').matchAll(/@post\((["'])(.*?)\1/g)].map(m => m[2].replaceAll('\\u0024', '$').replaceAll('\\u0040', '@').split('?')[0])
  const FIELDS = 'input:not([type=hidden]), select, textarea, button, [contenteditable=true]'
  const off = el => {
    // Other scripts turn their buttons on again.
    if ('disabled' in el && !el.disabled) el.disabled = true
    if (el.classList.contains('may-not')) return
    if (el.isContentEditable) el.contentEditable = 'false'
    if (!('disabled' in el)) el.setAttribute('aria-disabled', 'true')
    el.classList.add('may-not')
    el.title = why
  }
  function look() {
    for (const el of document.querySelectorAll('[data-on\\:click], [data-on\\:change]')) {
      const to = posts(el.getAttribute('data-on:click') ?? el.getAttribute('data-on:change'))
      if (to.length && !to.every(x => may('P', x))) el.matches('form') ? el.querySelectorAll(FIELDS).forEach(off) : off(el)
    }
    for (const form of document.querySelectorAll('form')) {
      const to = form.dataset.post ? [form.dataset.post] : posts(form.getAttribute('data-on:submit__prevent') ?? form.getAttribute('data-on:submit'))
      if (to.length && !to.every(x => may('P', x))) form.querySelectorAll(FIELDS).forEach(off)
    }
    // A button that only opens a form nobody may send.
    for (const el of document.querySelectorAll('[popovertarget]:not([popovertargetaction])')) {
      const box = document.getElementById(el.getAttribute('popovertarget')), used = box?.querySelectorAll('form button, [data-on\\:click]')
      if (used?.length && [...used].every(x => x.classList.contains('may-not'))) off(el)
    }
    for (const link of document.querySelectorAll('.settings-nav a[href]')) link.hidden = !may('G', link.getAttribute('href'))
    const composer = document.querySelector('#composer')
    if (composer?.querySelector('.may-not') && !composer.querySelector('.may-not-note')) {
      const note = document.createElement('p')
      note.className = 'may-not-note'
      note.textContent = why
      composer.prepend(note)
    }
  }
  let soon
  new MutationObserver(() => { soon ??= requestAnimationFrame(() => { soon = null; look() }) }).observe(document.body, { childList: true, subtree: true, attributeFilter: ['disabled'] })
  look()
})()
