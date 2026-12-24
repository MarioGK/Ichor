// Interactive Home Screen widgets: checklists, counters with offline queueing & sync, button actions, and tap-to-thread.
(() => {
  const PREFIX = 'ichor-widget-edits:'
  const keyOf = id => PREFIX + id

  function loadQueue(id) {
    try {
      const raw = localStorage.getItem(keyOf(id))
      const parsed = raw ? JSON.parse(raw) : null
      if (parsed && Array.isArray(parsed.items) && Array.isArray(parsed.counters)) return parsed
    } catch {}
    return { items: [], counters: [] }
  }

  function saveQueue(id, q) {
    try {
      if (!q.items.length && !q.counters.length) localStorage.removeItem(keyOf(id))
      else localStorage.setItem(keyOf(id), JSON.stringify(q))
    } catch {}
  }

  function setStatus(id, msg) {
    for (const el of document.querySelectorAll(`[data-widget-status="${CSS.escape(id)}"]`)) {
      el.textContent = msg
    }
  }

  function upsertItemEdit(id, element, item, text, done) {
    const q = loadQueue(id)
    const idx = q.items.findIndex(x => x.element === element && x.item === item && x.text === text)
    const entry = { element, item, text, done }
    if (idx >= 0) q.items[idx] = entry
    else q.items.push(entry)
    saveQueue(id, q)
    return q
  }

  function upsertCounterEdit(id, element, label, value) {
    const q = loadQueue(id)
    const idx = q.counters.findIndex(x => x.element === element && x.label === label)
    const entry = { element, label, value }
    if (idx >= 0) q.counters[idx] = entry
    else q.counters.push(entry)
    saveQueue(id, q)
    return q
  }

  // A response can only acknowledge the taps that were in its own request.
  const pending = new Map()
  function sync(id) {
    const next = (pending.get(id) || Promise.resolve()).then(() => flush(id))
    pending.set(id, next)
    return next.finally(() => { if (pending.get(id) === next) pending.delete(id) })
  }

  async function flush(id) {
    const q = loadQueue(id)
    if (!q.items.length && !q.counters.length) return { applied: 0, skipped: 0, queued: 0 }
    if (!navigator.onLine) {
      setStatus(id, 'Saved on device · will sync when online')
      return { applied: 0, skipped: 0, queued: q.items.length + q.counters.length }
    }
    try {
      const res = await fetch('/w/' + encodeURIComponent(id) + '/edits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(q),
      })
      const text = await res.text()
      if (!res.ok) {
        setStatus(id, 'Saved on device · will retry')
        return { applied: 0, skipped: 0, queued: q.items.length + q.counters.length }
      }
      const data = JSON.parse(text || '{}')
      const still = loadQueue(id)
      for (const key of ['items', 'counters']) {
        still[key] = still[key].filter(x => !q[key].some(y => JSON.stringify(x) === JSON.stringify(y)))
      }
      saveQueue(id, still)
      if (data.skipped > 0 && !data.applied) setStatus(id, 'Widget changed before sync · skipped')
      else if (data.applied > 0) setStatus(id, 'Synced')
      return data
    } catch {
      setStatus(id, 'Saved on device · will sync when online')
      return { applied: 0, skipped: 0, queued: q.items.length + q.counters.length }
    }
  }

  async function syncAll() {
    const ids = []
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (k && k.startsWith(PREFIX)) ids.push(k.slice(PREFIX.length))
      }
    } catch {}
    const out = []
    for (const id of ids) out.push(await sync(id))
    return out
  }

  document.addEventListener('click', async e => {
    const toggle = e.target.closest?.('[data-widget-toggle]')
    if (toggle) {
      e.preventDefault()
      e.stopPropagation()
      const id = toggle.dataset.widgetToggle
      const el = Number(toggle.dataset.el)
      const item = Number(toggle.dataset.item)
      const text = toggle.dataset.text || ''
      const next = toggle.dataset.done !== '1'
      toggle.dataset.done = next ? '1' : '0'
      toggle.setAttribute('aria-checked', next ? 'true' : 'false')
      const li = toggle.closest('.widget-list-item')
      if (li) li.classList.toggle('is-done', next)
      const box = toggle.querySelector('.widget-box')
      if (box) box.textContent = next ? '✓' : ''
      window.ichorPhone?.haptic?.(8, 'tap')
      upsertItemEdit(id, el, item, text, next)
      await sync(id)
      return
    }

    const stepBtn = e.target.closest?.('[data-widget-counter]')
    if (stepBtn) {
      e.preventDefault()
      e.stopPropagation()
      const id = stepBtn.dataset.widgetCounter
      const el = Number(stepBtn.dataset.el)
      const label = stepBtn.dataset.label || ''
      const step = Number(stepBtn.dataset.step || '1') || 1
      const dir = Number(stepBtn.dataset.dir || '1') || 1
      const wrap = stepBtn.closest('.widget-counter')
      const cur = Number(wrap?.dataset.val || '0') || 0
      const next = cur + dir * step
      if (wrap) {
        wrap.dataset.val = String(next)
        const valEl = wrap.querySelector('.widget-counter-val')
        if (valEl) valEl.textContent = String(next)
      }
      window.ichorPhone?.haptic?.(8, 'tap')
      upsertCounterEdit(id, el, label, next)
      await sync(id)
      return
    }

    const actBtn = e.target.closest?.('[data-widget-act]')
    if (actBtn) {
      e.preventDefault()
      e.stopPropagation()
      const id = actBtn.dataset.widgetAct
      const payload = { element: Number(actBtn.dataset.el) }
      if (actBtn.dataset.cell !== undefined) payload.cell = Number(actBtn.dataset.cell)
      window.ichorPhone?.haptic?.(8, 'tap')
      try {
        const res = await fetch('/w/' + encodeURIComponent(id) + '/act', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const text = await res.text()
        if (!res.ok) {
          setStatus(id, text || 'Action failed')
          return
        }
        const data = JSON.parse(text || '{}')
        if (data.url) {
          if (window.ichor?.visit && !document.body.classList.contains('widget-page')) window.ichor.visit(data.url)
          else location.assign(data.url)
        }
      } catch {
        setStatus(id, 'Offline · cannot run button action')
      }
      return
    }

    // Tapping anywhere on a widget card outside interactive controls opens the thread that made it.
    const card = e.target.closest?.('.widget-card[data-widget-thread]')
    if (card && !e.target.closest('button, a, input, [data-widget-stop]')) {
      const target = card.dataset.widgetThread
      if (target && location.pathname !== target) {
        if (window.ichor?.visit && !document.body.classList.contains('widget-page')) window.ichor.visit(target)
        else location.assign(target)
      }
    }
  })

  addEventListener('online', () => { syncAll() })
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { syncAll() })
  else syncAll()

  window.ichorWidgets = {
    sync,
    syncAll,
    queueOf: loadQueue,
  }
})()
