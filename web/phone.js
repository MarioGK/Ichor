// Phone and installed-app behaviors: Web Share API, share_target draft handoff, and mobile interactions.
(() => {
  const byId = id => document.getElementById(id)

  function toast(text, bad) {
    const box = document.createElement('div')
    box.className = bad ? 'toast bad' : 'toast'
    box.textContent = text
    byId('toasts')?.append(box)
  }

  // --- Sharing out (navigator.share with clipboard fallback) ---

  async function share({ title = 'Noe', text = '', url = '', fileUrl = '', fileName = '' } = {}) {
    try {
      if (fileUrl && navigator.share && navigator.canShare) {
        const res = await fetch(fileUrl)
        if (res.ok) {
          const blob = await res.blob()
          const file = new File([blob], fileName || 'file', { type: blob.type || 'application/octet-stream' })
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({ title, text, files: [file] })
            return true
          }
        }
      }
      if (navigator.share) {
        const data = { title }
        if (text) data.text = text
        if (url) data.url = url
        await navigator.share(data)
        return true
      }
    } catch (e) {
      if (e?.name === 'AbortError') return false
    }
    const fallback = url || text || location.href
    if (window.noe?.copyText) await window.noe.copyText(fallback)
    else {
      try { await navigator.clipboard.writeText(fallback); toast('Copied.') } catch { toast('Could not share or copy.', true) }
    }
    return false
  }

  // --- Share into Noe (/share) ---

  async function uploadSharedFiles(form) {
    const rows = [...form.querySelectorAll('.share-file-row[data-share-file]')]
    if (!rows.length) return []
    const files = []
    for (const row of rows) {
      const res = await fetch(row.dataset.shareFile)
      if (!res.ok) throw Error(`Could not read ${row.dataset.shareName}`)
      const blob = await res.blob()
      files.push(new File([blob], row.dataset.shareName, { type: row.dataset.shareMime || blob.type }))
    }
    const meta = new URLSearchParams()
    meta.set('bot', form.elements.bot?.value ?? '')
    meta.set('project', form.elements.project?.value ?? '')
    meta.set('model', form.elements.model?.value ?? '')
    meta.set('files', JSON.stringify(files.map(f => ({ name: f.name, mime: f.type, size: f.size }))))
    const ans = await fetch('/attach/new', { method: 'POST', body: meta })
    if (!ans.ok) throw Error('Noe could not accept the files.')
    const { error, ids } = JSON.parse(await ans.text())
    if (error) throw Error(error)
    for (let i = 0; i < files.length; i++) {
      if (typeof noePut === 'function') await noePut(`/put/f/${ids[i]}?path=`, files[i], false, () => {}, undefined)
    }
    return ids
  }

  function initSharePage(root) {
    const form = root.querySelector('#share-form')
    if (!form) return
    const err = form.querySelector('#share-error')
    form.addEventListener('submit', async e => {
      const rows = form.querySelectorAll('.share-file-row[data-share-file]')
      if (!rows.length || form.querySelector('input[name="file"]')) return
      e.preventDefault()
      e.stopImmediatePropagation()
      err.textContent = ''
      try {
        const ids = await uploadSharedFiles(form)
        for (const id of ids) {
          const inp = document.createElement('input')
          inp.type = 'hidden'
          inp.name = 'file'
          inp.value = id
          form.append(inp)
        }
        form.requestSubmit()
      } catch (ex) {
        err.textContent = ex.message || 'Could not upload shared files. Try Retry files.'
      }
    }, true)
  }

  function shareToDraft() {
    const form = byId('share-form')
    if (!form) return
    const project = form.elements.project?.value ?? ''
    const text = form.elements.text?.value ?? ''
    const key = `draft::${project}`
    localStorage.setItem(key, text)
    window.noe?.visit(project ? `/p/${project}` : '/')
  }

  async function shareRetry() {
    const form = byId('share-form')
    if (!form) return
    const err = form.querySelector('#share-error')
    err.textContent = ''
    try {
      const ids = await uploadSharedFiles(form)
      for (const old of form.querySelectorAll('input[name="file"]')) old.remove()
      for (const id of ids) {
        const inp = document.createElement('input')
        inp.type = 'hidden'
        inp.name = 'file'
        inp.value = id
        form.append(inp)
      }
      toast(ids.length ? `${ids.length} file${ids.length === 1 ? '' : 's'} ready.` : 'Nothing to retry.')
    } catch (ex) {
      err.textContent = ex.message || 'Could not upload shared files.'
    }
  }

  if (window.noe) {
    window.noe.share = share
    window.noe.features.main.push(initSharePage)
  }
  window.noePhone = { share, shareToDraft, shareRetry }
  const main = byId('main')
  if (main) initSharePage(main)
})()
