// Guest entry page (`/guest`), periodic 30-second access check, and guest proposal submission.
(() => {
  const by = id => document.getElementById(id)

  // --- Guest join form (`/guest#c=...`) ---
  const join = by('guest-join')
  if (join) {
    const code = join.elements.code, name = join.elements.name, btn = join.querySelector('[data-c="guest.join"]')
    const wrong = text => { by('guest-wrong').textContent = text; by('guest-wrong').hidden = !text }
    const given = decodeURIComponent((/^#c=([^&]{4,60})$/.exec(location.hash) ?? [])[1] ?? '')
    if (location.hash) history.replaceState(null, '', location.pathname)
    async function call(what) {
      btn.disabled = true
      try {
        const res = await fetch('/guest/' + what, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.value, name: name.value }) })
        if (!res.ok && res.status !== 429) throw Error()
        return await res.json()
      } catch { return { error: 'Ichor does not answer. Try again in a moment.', again: true } }
      finally { btn.disabled = false }
    }
    if (given) {
      code.value = given
      code.hidden = true
      call('look').then(said => {
        if (said.error) { code.hidden = false; wrong(said.error); return }
        if (said.title) by('guest-title').textContent = said.title
        name.focus()
      })
    } else code.focus()
    join.addEventListener('submit', async e => {
      e.preventDefault()
      wrong('')
      const said = await call('use')
      if (said.error) { wrong(said.error); return }
      location.replace(said.to)
    })
    return
  }

  // The newest line stays in view until somebody scrolls up. The page of the owner has more, see `follow.js`.
  function followEnd(root, later) {
    // This script is on every page, and only guests have nothing better.
    const box = root?.querySelector('#head[data-guest-check]') && root.querySelector('#scroll')
    if (!box) return
    let stay = true
    const down = () => { if (stay) box.scrollTop = box.scrollHeight }
    box.addEventListener('scroll', () => { stay = box.scrollHeight - box.scrollTop - box.clientHeight < 80 }, { passive: true })
    const news = new MutationObserver(down), size = new ResizeObserver(down)
    news.observe(box, { childList: true, subtree: true, characterData: true })
    size.observe(box)
    later.push(() => { news.disconnect(); size.disconnect() })
    down()
  }

  // --- Periodic 30-second access re-check on guest thread view ---
  function startGuest(root, later) {
    const head = root?.querySelector('#head[data-guest-check]')
    if (!head) return
    const checkUrl = head.dataset.guestCheck
    const timer = setInterval(async () => {
      const res = await fetch(checkUrl).catch(() => null)
      if (res && !res.ok) location.reload()
    }, 30_000)
    later.push(() => clearInterval(timer))

    const form = root.querySelector('#guest-propose')
    if (!form) return
    const attachInput = form.querySelector('#guest-attach')
    const list = form.querySelector('#guest-files')
    const uploaded = []
    if (attachInput) {
      attachInput.addEventListener('change', async () => {
        const files = [...attachInput.files]
        attachInput.value = ''
        if (!files.length) return
        const meta = files.map(f => ({ name: f.name, mime: f.type || 'application/octet-stream', size: f.size }))
        const res = await fetch(`/guest/${form.dataset.thread}/attach`, { method: 'POST', body: new URLSearchParams({ files: JSON.stringify(meta) }) }).catch(() => null)
        if (!res?.ok) return ichor.say?.('Could not attach files.')
        const said = await res.json().catch(() => ({ error: 'Upload failed.' }))
        if (said.error) return ichor.say?.(said.error)
        for (let i = 0; i < files.length; i++) {
          const fid = said.ids[i], file = files[i]
          try { await ichorPut(`/put/f/${fid}?path=`, file, false, () => {}) }
          catch { ichor.say?.(`Could not upload ${file.name}.`); continue }
          uploaded.push({ id: fid, name: file.name })
          const chip = document.createElement('span')
          chip.className = 'file-chip'
          chip.textContent = file.name
          list.append(chip)
        }
      })
    }
    form.addEventListener('submit', async e => {
      e.preventDefault()
      const fields = new URLSearchParams()
      fields.set('text', form.elements.text.value)
      for (const f of uploaded) fields.append('file', f.id)
      const res = await fetch(form.dataset.post, { method: 'POST', body: fields }).catch(() => null)
      if (!res) return ichor.say?.('Ichor does not answer.')
      if (res.status === 403 || res.status === 401) return location.reload()
      const html = await res.text()
      if (res.ok) {
        form.elements.text.value = ''
        uploaded.length = 0
        list.replaceChildren()
        if (html) by('toasts')?.insertAdjacentHTML('beforeend', html)
      }
    })
  }
  if (window.ichor?.features?.main) {
    startGuest(by('main'), [])
    followEnd(by('main'), [])
    ichor.features.main.push(startGuest, followEnd)
  }
})()
