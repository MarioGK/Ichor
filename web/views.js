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
      if (text) ichor.cite()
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
      await navigator.clipboard.writeText(ichor.chat.markdown(range.cloneContents()).trim() || range.toString())
      ichor.chat.toast('Copied.')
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
  addEventListener('ichor-page', () => { if (toolbar) toolbar.hidden = true })

  if (window.ichor?.slash) {
    ichor.slash.goal = form => {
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
