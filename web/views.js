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
  }
  checkProactive()
})()
