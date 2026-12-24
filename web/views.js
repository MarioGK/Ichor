// Selection toolbar (Copy / Cite), sidebar search with recent searches, and /goal slash handler.
(() => {
  const byId = id => document.getElementById(id)

  function threadId() {
    return location.pathname.match(/^\/t\/([\w-]+)$/)?.[1] ?? ''
  }

  // --- Selection toolbar on messages: "Copy" and "Cite" ---
  let toolbar = null
  function ensureToolbar() {
    if (toolbar?.isConnected) return toolbar
    toolbar = document.createElement('div')
    toolbar.id = 'sel-toolbar'
    toolbar.className = 'sel-toolbar'
    toolbar.hidden = true
    const cite = document.createElement('button')
    cite.type = 'button'
    cite.className = 'btn ghost'
    cite.dataset.c = 'selection.cite'
    cite.textContent = 'Cite'
    cite.onmousedown = e => e.preventDefault()
    cite.onclick = () => {
      const text = getSelection()?.toString().trim()
      toolbar.hidden = true
      if (text) noe.cite()
    }
    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'btn ghost'
    copy.dataset.c = 'selection.copy'
    copy.textContent = 'Copy'
    copy.onmousedown = e => e.preventDefault()
    // As Markdown, like Ctrl+C in a message.
    copy.onclick = async () => {
      const range = getSelection()?.rangeCount ? getSelection().getRangeAt(0) : null
      toolbar.hidden = true
      if (!range) return
      await navigator.clipboard.writeText(noe.chat.markdown(range.cloneContents()).trim() || range.toString())
      noe.chat.toast('Copied.')
    }
    toolbar.append(copy, cite)
    document.body.append(toolbar)
    return toolbar
  }
  function updateSelectionToolbar() {
    const tid = threadId()
    const head = byId('head')
    if (!tid || !head || head.dataset.guestCheck) {
      if (toolbar) toolbar.hidden = true
      return
    }
    const sel = getSelection()
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      if (toolbar) toolbar.hidden = true
      return
    }
    const range = sel.getRangeAt(0)
    const node = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement
    const said = node?.closest?.('#main article.it, #main article.mine'), answer = said?.matches('.it')
    const text = sel.toString().trim()
    if (!said || !text) {
      if (toolbar) toolbar.hidden = true
      return
    }
    const bar = ensureToolbar()
    const rect = range.getBoundingClientRect()
    bar.hidden = false
    bar.querySelector('[data-c="selection.cite"]').hidden = !answer
    bar.style.left = Math.max(8, Math.min(rect.left, innerWidth - bar.offsetWidth - 8)) + 'px'
    bar.style.top = Math.max(8, rect.top - bar.offsetHeight - 8) + 'px'
  }
  document.addEventListener('selectionchange', () => setTimeout(updateSelectionToolbar, 10))
  addEventListener('noe-page', () => { if (toolbar) toolbar.hidden = true })

  // --- Sidebar search (title, branch, project, server, message text) + recent searches ---
  const RECENT_KEY = 'noe.side.searches'
  const readRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') } catch { return [] } }
  const saveRecent = q => {
    const clean = q.trim()
    if (!clean) return
    const list = [clean, ...readRecent().filter(x => x !== clean)].slice(0, 8)
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)) } catch {}
  }

  let sideSearchTimer = 0
  let sideSearchIndex = -1
  function renderRecentSearches() {
    const box = byId('side-search-recent')
    const input = document.querySelector('[data-c="side.search"]')
    if (!box || !input) return
    const list = readRecent()
    if (!list.length || input.value.trim()) { box.hidden = true; return }
    box.replaceChildren()
    const head = document.createElement('div')
    head.className = 'line small muted'
    const lbl = document.createElement('span')
    lbl.className = 'grow'
    lbl.textContent = 'Recent searches'
    const clr = document.createElement('button')
    clr.type = 'button'
    clr.className = 'btn ghost'
    clr.dataset.c = 'side.search-clear'
    clr.textContent = 'Clear'
    clr.onmousedown = e => e.preventDefault()
    clr.onclick = () => {
      try { localStorage.removeItem(RECENT_KEY) } catch {}
      box.hidden = true
    }
    head.append(lbl, clr)
    box.append(head)
    for (const q of list) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn item'
      b.dataset.c = 'side.search-recent'
      b.textContent = q
      b.onmousedown = e => e.preventDefault()
      b.onclick = () => {
        input.value = q
        box.hidden = true
        runSideSearch(q)
      }
      box.append(b)
    }
    box.hidden = false
  }

  async function runSideSearch(q) {
    const list = byId('side-list')
    const out = byId('side-search-results')
    if (!list || !out) return
    const clean = q.trim()
    if (!clean) {
      list.classList.remove('side-searching')
      out.hidden = true
      out.replaceChildren()
      sideSearchIndex = -1
      return
    }
    const res = await fetch('/side/search', { method: 'POST', body: new URLSearchParams({ q: clean }) }).catch(() => null)
    if (!res?.ok) return
    const html = await res.text()
    const parsed = new DOMParser().parseFromString(html, 'text/html').body.firstElementChild
    if (parsed) out.replaceWith(parsed)
    list.classList.add('side-searching')
    sideSearchIndex = 0
    highlightSideHit()
  }

  function highlightSideHit() {
    const hits = [...document.querySelectorAll('#side-search-results .side-search-hit')]
    hits.forEach((h, i) => h.classList.toggle('active-hit', i === sideSearchIndex))
  }

  document.addEventListener('focusin', e => {
    if (e.target?.matches?.('[data-c="side.search"]')) renderRecentSearches()
  })
  document.addEventListener('focusout', e => {
    if (e.target?.matches?.('[data-c="side.search"]')) setTimeout(() => {
      if (document.activeElement?.closest?.('#side-search-recent, [data-c="side.search"]')) return
      const b = byId('side-search-recent')
      if (b) b.hidden = true
    }, 150)
  })
  document.addEventListener('input', e => {
    if (!e.target?.matches?.('[data-c="side.search"]')) return
    const val = e.target.value
    const box = byId('side-search-recent')
    if (box && val.trim()) box.hidden = true
    else if (!val.trim()) renderRecentSearches()
    clearTimeout(sideSearchTimer)
    sideSearchTimer = setTimeout(() => runSideSearch(val), 100)
  })
  document.addEventListener('keydown', e => {
    const input = e.target?.closest?.('[data-c="side.search"]')
    if (!input) return
    const hits = [...document.querySelectorAll('#side-search-results .side-search-hit')]
    if (e.key === 'ArrowDown' && hits.length) {
      e.preventDefault()
      sideSearchIndex = (sideSearchIndex + 1) % hits.length
      highlightSideHit()
    } else if (e.key === 'ArrowUp' && hits.length) {
      e.preventDefault()
      sideSearchIndex = (sideSearchIndex - 1 + hits.length) % hits.length
      highlightSideHit()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      saveRecent(input.value)
      const hit = hits[sideSearchIndex >= 0 ? sideSearchIndex : 0]
      if (hit) {
        const href = hit.getAttribute('href')
        input.value = ''
        runSideSearch('')
        if (href) noe.visit(href)
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      input.value = ''
      runSideSearch('')
      const box = byId('side-search-recent')
      if (box) box.hidden = true
      input.blur()
    }
  })
  document.addEventListener('click', e => {
    const hit = e.target?.closest?.('#side-search-results .side-search-hit')
    if (!hit) return
    const input = document.querySelector('[data-c="side.search"]')
    if (input?.value.trim()) saveRecent(input.value)
    if (input) input.value = ''
    runSideSearch('')
  }, true)

  if (window.noe?.slash) {
    noe.slash.goal = form => {
      const area = form.elements.text
      if (!area) return
      const rest = area.value.trim()
      const next = rest ? '/goal ' + rest : '/goal '
      if (area.replace) area.replace(0, area.value.length, next, 'set')
      else area.value = next
      area.focus()
    }
  }
})()
