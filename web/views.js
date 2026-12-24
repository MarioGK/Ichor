// Side chats selection toolbar, split right-panel thread navigation (Ctrl/Cmd+click & middle-click),
// proactive panels for new subagents, reopen closed panel tab (Ctrl/Cmd+Shift+T), and pop-out windows.
(() => {
  const byId = id => document.getElementById(id)
  const PROACTIVE_KEY = 'noe-proactive-dismissed'
  const openPopouts = new Map()

  function threadId() {
    return location.pathname.match(/^\/t\/([\w-]+)$/)?.[1] ?? ''
  }

  // Mark proactive panel dismissed whenever the user closes the panel via toggle.
  document.addEventListener('click', e => {
    const toggle = e.target.closest?.('#panel-toggle')
    if (toggle && toggle.getAttribute('href')?.includes('panel=off')) markProactiveDismissed()
  }, true)

  async function postSide(url, fields) {
    const body = new URLSearchParams({ ...fields, json: '1' })
    const res = await fetch(url, { method: 'POST', body })
    if (!res.ok) return false
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('application/json')) {
      const target = await res.json().catch(() => '')
      if (target) noe.visit(target)
      return true
    }
    const html = await res.text()
    if (html) byId('toasts')?.insertAdjacentHTML('beforeend', html)
    return false
  }

  // --- Ctrl/Cmd+click or middle-click on subagents & side chats opens in the opposite view ---
  function handleSplitClick(e) {
    const link = e.target.closest?.('[data-main-href]')
    if (!link) return
    const modified = e.button === 1 || e.ctrlKey || e.metaKey
    const preferMain = link.dataset.sideLink === '1' && document.body.dataset.sideTarget === 'main'
    if (preferMain && !modified && e.type === 'click') {
      e.preventDefault()
      e.stopPropagation()
      noe.visit(link.dataset.mainHref)
    } else if (modified) {
      e.preventDefault()
      e.stopPropagation()
      const dest = preferMain ? link.getAttribute('href') : link.dataset.mainHref
      if (dest) noe.visit(dest)
    }
  }
  document.addEventListener('click', handleSplitClick, true)
  document.addEventListener('auxclick', handleSplitClick, true)

  // --- Proactive panels: open Subagents tab when a new subagent starts ---
  function dismissedSet(tid) {
    try { return new Set(JSON.parse(sessionStorage.getItem(PROACTIVE_KEY) || '{}')[tid] || []) } catch { return new Set() }
  }
  function saveDismissed(tid, set) {
    try {
      const all = JSON.parse(sessionStorage.getItem(PROACTIVE_KEY) || '{}')
      all[tid] = [...set]
      sessionStorage.setItem(PROACTIVE_KEY, JSON.stringify(all))
    } catch {}
  }
  function markProactiveDismissed() {
    const tid = threadId()
    const head = byId('head')
    if (!tid || !head) return
    const running = (head.dataset.subagents || '').split(',').filter(Boolean)
    const seen = dismissedSet(tid)
    for (const id of running) seen.add(id)
    saveDismissed(tid, seen)
  }
  function checkProactive() {
    if (document.body.dataset.proactive !== 'on') return
    const tid = threadId()
    const head = byId('head')
    if (!tid || !head) return
    const running = (head.dataset.subagents || '').split(',').filter(Boolean)
    if (!running.length) return
    const seen = dismissedSet(tid)
    const fresh = running.some(id => !seen.has(id))
    if (!fresh) return
    const panel = byId('panel')
    const alreadyAgents = panel && !panel.hidden && panel.querySelector('[data-c="panel.subagents"][aria-current="page"]')
    if (alreadyAgents) {
      for (const id of running) seen.add(id)
      saveDismissed(tid, seen)
      return
    }
    for (const id of running) seen.add(id)
    saveDismissed(tid, seen)
    noe.visit(`/t/${tid}?panel=subagents`)
  }
  new MutationObserver(checkProactive).observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ['data-subagents'] })
  addEventListener('noe-page', checkProactive)

  // --- Selection toolbar on assistant answers: "Ask in side chat" and "Cite" ---
  let toolbar = null
  function ensureToolbar() {
    if (toolbar?.isConnected) return toolbar
    toolbar = document.createElement('div')
    toolbar.id = 'sel-toolbar'
    toolbar.className = 'sel-toolbar'
    toolbar.hidden = true
    const ask = document.createElement('button')
    ask.type = 'button'
    ask.className = 'btn ghost'
    ask.dataset.c = 'selection.side-chat'
    ask.textContent = 'Ask in side chat'
    ask.onmousedown = e => e.preventDefault()
    ask.onclick = async () => {
      const tid = threadId()
      const text = getSelection()?.toString().trim()
      toolbar.hidden = true
      if (!tid || !text) return
      await postSide(`/t/${tid}/side`, { quote: text })
    }
    const cite = document.createElement('button')
    cite.type = 'button'
    cite.className = 'btn ghost'
    cite.dataset.c = 'selection.cite'
    cite.textContent = 'Cite'
    cite.onmousedown = e => e.preventDefault()
    cite.onclick = () => {
      const text = getSelection()?.toString().trim()
      toolbar.hidden = true
      if (!text) return
      noe.chip?.({ kind: 'quote', label: text.slice(0, 60), value: text })
    }
    toolbar.append(ask, cite)
    document.body.append(toolbar)
    return toolbar
  }
  function updateSelectionToolbar() {
    const tid = threadId()
    const head = byId('head')
    if (!tid || !head || head.dataset.sideChat === '1' || head.dataset.guestCheck) {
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
    const answer = node?.closest?.('#main article.it')
    const text = sel.toString().trim()
    if (!answer || !text) {
      if (toolbar) toolbar.hidden = true
      return
    }
    const bar = ensureToolbar()
    const rect = range.getBoundingClientRect()
    bar.hidden = false
    bar.style.left = Math.max(8, Math.min(rect.left, innerWidth - bar.offsetWidth - 8)) + 'px'
    bar.style.top = Math.max(8, rect.top - bar.offsetHeight - 8) + 'px'
  }
  document.addEventListener('selectionchange', () => setTimeout(updateSelectionToolbar, 10))
  addEventListener('noe-page', () => { if (toolbar) toolbar.hidden = true })

  // --- Pop-out window (closest web form: window.open without sidebar + focus existing + main-window banner) ---
  function showPoppedNotice(tid, win) {
    let box = byId('popout-notice')
    const main = byId('main')
    if (!main) return
    if (!box) {
      box = document.createElement('div')
      box.id = 'popout-notice'
      box.className = 'card line popout-notice'
      const msg = document.createElement('span')
      msg.className = 'grow'
      msg.textContent = 'This thread is in its own window.'
      const showBtn = document.createElement('button')
      showBtn.type = 'button'
      showBtn.className = 'btn'
      showBtn.dataset.c = 'popout.focus'
      showBtn.textContent = 'Show window'
      showBtn.onclick = () => { const w = openPopouts.get(tid); if (w && !w.closed) w.focus() }
      const backBtn = document.createElement('button')
      backBtn.type = 'button'
      backBtn.className = 'btn ghost'
      backBtn.dataset.c = 'popout.bring-back'
      backBtn.textContent = 'Bring back here'
      backBtn.onclick = () => {
        const w = openPopouts.get(tid)
        if (w && !w.closed) w.close()
        openPopouts.delete(tid)
        box.remove()
      }
      box.append(msg, showBtn, backBtn)
      main.prepend(box)
    }
    const watch = setInterval(() => {
      if (!win || win.closed) {
        clearInterval(watch)
        openPopouts.delete(tid)
        byId('popout-notice')?.remove()
      }
    }, 500)
  }

  function popoutCurrent() {
    const tid = threadId()
    if (!tid) return false
    const existing = openPopouts.get(tid)
    if (existing && !existing.closed) {
      existing.focus()
      return true
    }
    const win = window.open(`/t/${tid}`, `noe-${tid}`, 'popup,width=960,height=800')
    if (win) {
      openPopouts.set(tid, win)
      showPoppedNotice(tid, win)
      return true
    }
    noe.say?.('The browser blocked opening a new window.')
    return true
  }

  // --- Sidebar thread search (title, branch, project, server, PR, message text) + recent searches ---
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

  // --- New thread project picker (when multiple projects are open; Shift+click uses current project) ---
  document.addEventListener('click', e => {
    const btn = e.target?.closest?.('[data-c="side.new"]')
    if (!btn) return
    const projects = [...document.querySelectorAll('#side .side-folder[data-project], #side .side-member[data-member]')].map(el => ({
      id: el.dataset.project || el.dataset.member,
      name: el.querySelector('.side-place .name, [data-c="side.member"]')?.textContent?.trim() || el.dataset.project || el.dataset.member,
    }))
    if (projects.length < 2) return
    e.preventDefault()
    e.stopPropagation()
    const currentProj = byId('main')?.dataset?.project || ''
    if (e.shiftKey) {
      noe.visit(currentProj ? `/p/${currentProj}` : '/')
      return
    }
    let menu = byId('new-thread-picker')
    if (menu) menu.remove()
    menu = document.createElement('div')
    menu.id = 'new-thread-picker'
    menu.className = 'menu context'
    menu.setAttribute('popover', 'auto')
    menu.setAttribute('role', 'menu')
    for (const p of projects) {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'btn item'
      item.dataset.c = 'new.pick-project'
      item.textContent = p.name
      item.onclick = () => { menu.hidePopover(); noe.visit(`/p/${p.id}`) }
      menu.append(item)
    }
    const none = document.createElement('button')
    none.type = 'button'
    none.className = 'btn item'
    none.dataset.c = 'new.pick-none'
    none.textContent = 'No project'
    none.onclick = () => { menu.hidePopover(); noe.visit('/') }
    menu.append(none)
    document.body.append(menu)
    menu.showPopover()
    const rect = btn.getBoundingClientRect()
    menu.style.left = Math.max(8, rect.left) + 'px'
    menu.style.top = (rect.bottom + 4) + 'px'
  }, true)

  // --- Previous worktree shortcut (button and Alt+Shift+W) ---
  noe.pickPrevWorktree = id => {
    const sel = document.querySelector('#composer [data-c="composer.existing-worktree"]')
    if (sel && [...sel.options].some(o => o.value === id)) {
      sel.value = id
      sel.dispatchEvent(new Event('change', { bubbles: true }))
      noe.say?.('Selected previous worktree.')
    }
  }
  document.addEventListener('keydown', e => {
    if (e.altKey && e.shiftKey && e.key.toLowerCase() === 'w') {
      const btn = document.querySelector('[data-c="composer.prev-worktree"]')
      if (btn) { e.preventDefault(); btn.click() }
    }
  })

  // --- Right-click on a pull request URL inside chat: Link to thread / Unlink from thread ---
  document.addEventListener('contextmenu', e => {
    const link = e.target?.closest?.('#main a[href]')
    if (!link) return
    const href = link.getAttribute('href') || ''
    if (!/\/(?:pull|pulls|merge_requests)\/\d+/.test(href)) return
    const tid = threadId()
    if (!tid) return
    e.preventDefault()
    e.stopPropagation()
    const menu = byId('context-menu')
    if (!menu) return
    menu.replaceChildren()
    const addBtn = (ctrl, label, url) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn item'
      b.dataset.c = ctrl
      b.textContent = label
      b.onclick = async () => {
        menu.hidePopover()
        await noe.post?.(url, { text: href })
      }
      menu.append(b)
    }
    addBtn('chat-pr.link', 'Link to thread', `/t/${tid}/pull`)
    addBtn('chat-pr.unlink', 'Unlink from thread', `/t/${tid}/pull/unlink`)
    menu.showPopover()
    menu.style.left = Math.min(e.clientX, innerWidth - menu.offsetWidth - 8) + 'px'
    menu.style.top = Math.min(e.clientY, innerHeight - menu.offsetHeight - 8) + 'px'
  }, true)

  // --- Register commands & slash handlers ---
  if (window.noe?.commands) {
    Object.assign(noe.commands, {
      popout: Object.assign(() => popoutCurrent(), { can: () => !!threadId() }),
    })
  }
  if (window.noe?.slash) {
    noe.slash.side = form => {
      const area = form.elements.text
      if (!area) return
      const rest = area.value.trim()
      if (!rest) {
        postSide(`/t/${form.dataset.thread}/side`, {})
      } else {
        area.value = '/side ' + rest
        form.requestSubmit()
      }
    }
    noe.slash.btw = noe.slash.side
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
  checkProactive()
})()
