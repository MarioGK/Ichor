// Notifications of this browser, the installed app, per-device sound and in-app banners, cross-device clearing,
// and the count in the title, badge and icon of the tab. Parts of a page can change at any time and a page can change
// without loading, so nothing here keeps an element.
(() => {
  // Nobody is signed in on this page.
  if (document.querySelector('main.login')) return
  const root = document.documentElement
  const post = (what, fields) => fetch('/notify/' + what, { method: 'POST', body: new URLSearchParams(fields) })
  const installed = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches
  const iphone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  const can = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  // The address of this browser at its push service, once it has one.
  let device = ''

  // --- Synthesized notification sounds (two distinct tones: finished vs needs-you) ---

  let audioCtx = null
  function sound(kind, show) {
    const type = kind === 'need' ? 'need' : 'done'
    window.dispatchEvent(new CustomEvent('ichor-sound', { detail: { kind: type } }))
    if (show) {
      const el = document.getElementById('notify-mode-said')
      if (el) el.textContent = type === 'need' ? 'Played needs-you sound.' : 'Played finished sound.'
    }
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext
      if (!Ctx) return false
      audioCtx ??= new Ctx()
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {})
      const t = audioCtx.currentTime
      const notes = type === 'need'
        ? [[523.25, 0, 0.11, 'triangle'], [659.25, 0.13, 0.11, 'triangle'], [783.99, 0.26, 0.16, 'triangle']]
        : [[440, 0, 0.10, 'sine'], [587.33, 0.10, 0.18, 'sine']]
      for (const [freq, start, dur, wave] of notes) {
        const osc = audioCtx.createOscillator(), gain = audioCtx.createGain()
        osc.type = wave
        osc.frequency.setValueAtTime(freq, t + start)
        gain.gain.setValueAtTime(0.001, t + start)
        gain.gain.exponentialRampToValueAtTime(0.12, t + start + 0.015)
        gain.gain.exponentialRampToValueAtTime(0.001, t + start + dur)
        osc.connect(gain).connect(audioCtx.destination)
        osc.start(t + start)
        osc.stop(t + start + dur + 0.02)
      }
      return true
    } catch { return false }
  }

  // --- What is in front of the person ---

  sessionStorage.ichorTab ||= Math.random().toString(36).slice(2)
  let told = '', toldAt = 0, usedAt = Date.now()
  for (const e of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus']) {
    addEventListener(e, () => { usedAt = Date.now() }, { capture: true, passive: true })
  }
  function look() {
    // A page that is open on a desk without anybody there does not count.
    const here = document.visibilityState === 'visible' && Date.now() - usedAt < 300_000
    const page = here ? location.pathname : ''
    if (page === told && (!here || Date.now() - toldAt < 40_000)) return
    told = page
    toldAt = Date.now()
    post('look', { tab: sessionStorage.ichorTab, page, device }).catch(() => {})
    if (page) clearTags([page, ...(page.startsWith('/t/') ? ['thread:' + page.slice(3)] : [])])
  }

  // Open notifications made directly by this tab (by tag), so we can replace/close them when the thread is read.
  const openNotices = new Map()
  async function clearTags(tags) {
    if (!tags?.length) return
    const set = new Set(tags)
    for (const [tag, n] of [...openNotices]) {
      if (set.has(tag) || set.has(n._url)) { try { n.close() } catch {}; openNotices.delete(tag) }
    }
    for (const el of document.querySelectorAll('#toasts .notice-banner')) {
      if (set.has(el.dataset.noticeTag) || set.has(el.dataset.noticeUrl)) el.remove()
    }
    try {
      const r = await navigator.serviceWorker?.getRegistration('/')
      r?.active?.postMessage({ type: 'clear', tags })
      for (const n of await r?.getNotifications() ?? []) {
        if (set.has(n.tag) || set.has(n.data?.url) || set.has(n.data?.tag)) n.close()
      }
    } catch {}
  }
  // Not at once: the browser also says "hidden" while it leaves a page, and then the next one says what is true.
  document.addEventListener('visibilitychange', () => setTimeout(look, 300))
  addEventListener('ichor-page', () => {
    const p = location.pathname
    clearTags([p, ...(p.startsWith('/t/') ? ['thread:' + p.slice(3)] : [])])
    look()
  })

  // --- Live alerts for this browser (tab notifications, sounds, in-app banners, cross-device clear) ---

  const seenIds = new Set()
  let seeded = false
  let lastCleared = ''

  function showInApp(ev) {
    const box = document.getElementById('toasts')
    if (!box) return
    for (const old of box.querySelectorAll('.notice-banner')) {
      if (old.dataset.noticeTag === ev.tag) old.remove()
    }
    const note = document.createElement('div')
    note.className = 'toast notice-banner' + (ev.needs ? ' needs' : '')
    note.dataset.noticeTag = ev.tag || ev.url
    note.dataset.noticeUrl = ev.url
    note.dataset.stay = ''
    const body = document.createElement('div')
    body.className = 'notice-body grow'
    const title = document.createElement('div')
    title.className = 'notice-title'
    title.textContent = ev.title || 'Ichor'
    const text = document.createElement('div')
    text.className = 'notice-text'
    text.textContent = ev.text || ''
    body.append(title, text)
    const open = document.createElement('a')
    open.className = 'btn plain'
    open.href = ev.url || '/activity'
    open.dataset.c = 'notice.open'
    open.textContent = 'Open'
    open.onclick = () => note.remove()
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'btn ghost icon'
    close.dataset.c = 'notice.close'
    close.title = 'Dismiss'
    close.setAttribute('aria-label', 'Dismiss')
    close.textContent = '×'
    close.onclick = () => note.remove()
    if (ev.icon) {
      const icon = new Image()
      icon.alt = ''
      icon.className = 'picon large'
      icon.src = ev.icon
      note.append(icon)
    }
    note.append(body, open, close)
    if (ev.ask) {
      const form = document.createElement('form')
      form.className = 'line notice-reply'
      const field = document.createElement('input')
      field.dataset.c = 'notice.text'
      field.placeholder = field.ariaLabel = 'Your answer'
      field.required = true
      field.className = 'grow'
      const send = document.createElement('button')
      send.className = 'btn plain'
      send.dataset.c = 'notice.reply'
      send.textContent = 'Answer'
      form.append(field, send)
      form.onsubmit = async e => {
        e.preventDefault()
        if (!field.value.trim() || send.disabled) return
        send.disabled = true
        try {
          const result = await fetch(`/asks/${encodeURIComponent(ev.ask)}/answer`, { method: 'POST', body: new URLSearchParams({ text: field.value }) })
          if (result.status === 204) return note.remove()
        } catch {}
        send.disabled = false
        text.textContent = 'Could not answer. Open the chat to retry.'
      }
      note.append(form)
    }
    box.append(note)
  }

  async function showSystemNotice(ev) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return
    const tag = ev.tag || ev.url
    const opts = {
      body: ev.text || '',
      tag,
      renotify: true,
      icon: ev.icon || '/web/app-192.png',
      badge: '/web/badge-96.png',
      data: { url: ev.url || '/activity', thread: ev.thread || '', ask: ev.ask || '', tag },
    }
    try {
      const r = await navigator.serviceWorker?.getRegistration('/')
      if (r?.active) {
        opts.actions = [
          ev.ask ? { action: 'reply', type: 'text', title: 'Answer', placeholder: 'Your answer' } : { action: 'open', title: 'Open' },
          { action: 'seen', title: 'Mark seen' },
        ]
        try { await r.showNotification(ev.title || 'Ichor', opts) }
        catch { delete opts.actions; await r.showNotification(ev.title || 'Ichor', opts) }
        return
      }
    } catch {}
    try {
      delete opts.actions
      const n = new Notification(ev.title || 'Ichor', opts)
      n._url = ev.url
      openNotices.set(tag, n)
      n.onclick = () => {
        window.focus()
        n.close()
        openNotices.delete(tag)
        if (ev.url) window.ichor?.visit ? window.ichor.visit(ev.url) : location.assign(ev.url)
      }
      n.onclose = () => { if (openNotices.get(tag) === n) openNotices.delete(tag) }
    } catch {}
  }

  function processNoticeState() {
    const el = document.getElementById('notify-state')
    if (!el) return
    const clearedRaw = el.dataset.cleared || '[]'
    if (clearedRaw !== lastCleared) {
      lastCleared = clearedRaw
      try { clearTags(JSON.parse(clearedRaw)) } catch {}
    }
    let events = []
    try { events = JSON.parse(el.dataset.events || '[]') } catch {}
    if (!seeded) {
      seeded = true
      for (const ev of events) seenIds.add(ev.id)
      return
    }
    const mode = document.body?.dataset.notifyMode || 'off'
    const inApp = document.body?.dataset.notifyInApp === 'on'
    for (const ev of events) {
      if (!ev.id || seenIds.has(ev.id)) continue
      seenIds.add(ev.id)
      const onPage = document.visibilityState === 'visible' && ev.url && location.pathname === ev.url
      if (onPage) continue
      if (mode === 'sound' || mode === 'both') sound(ev.needs ? 'need' : 'done')
      if (mode === 'notifications' || mode === 'both') showSystemNotice(ev)
      if (inApp && document.visibilityState === 'visible') showInApp(ev)
    }
  }

  document.addEventListener('change', e => {
    const form = e.target.closest?.('.notify-device-mode')
    if (!form) return
    if (form.elements.mode) document.body.dataset.notifyMode = form.elements.mode.value
    const inApp = form.querySelector('input[name="in-app"]')
    if (inApp) document.body.dataset.notifyInApp = inApp.checked ? 'on' : ''
  })

  // --- Notifications of this browser ---

  const register = () => navigator.serviceWorker.register('/web/sw.js', { scope: '/', updateViaCache: 'none' })
  const subscription = async () => (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription()
  const set = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value) }
  const say = text => { const el = document.getElementById('notify-said'); if (el) el.textContent = text }
  const digests = new Map()
  async function digest(text) {
    if (!digests.has(text)) {
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
      digests.set(text, [...bytes].map(b => b.toString(16).padStart(2, '0')).join(''))
    }
    return digests.get(text)
  }

  let painting = false
  // Writes on the page what this browser can do and whether it is on. The style shows the parts that fit.
  async function paint() {
    if (painting || !document.getElementById('notify-device')) return
    painting = true
    try {
      let state = 'off'
      if (!can) state = iphone && !installed ? 'iphone' : 'unsupported'
      else if (Notification.permission === 'denied') state = 'denied'
      else {
        device = (await subscription())?.endpoint ?? ''
        const id = device && await digest(device)
        for (const row of document.querySelectorAll('[data-device]')) {
          const mine = row.dataset.device === id
          if (row.hasAttribute('data-here') !== mine) row.toggleAttribute('data-here', mine)
          if (mine) state = 'on'
        }
      }
      set(root, 'data-notify', state)
    } finally { painting = false }
  }

  function name() {
    const ua = navigator.userAgent
    const system = iphone ? (/iPhone/.test(ua) ? 'iPhone' : 'iPad') : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : 'Linux'
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : 'Safari'
    return `${installed ? 'Ichor app' : browser} on ${system}`
  }

  let install = null
  addEventListener('beforeinstallprompt', e => {
    install = e
    set(root, 'data-installable', '')
  })
  addEventListener('appinstalled', () => root.removeAttribute('data-installable'))

  window.ichorNotify = {
    sound,
    clearTags,
    showInApp,
    showSystemNotice,
    register,
    async on() {
      say('')
      try {
        // First, because a browser only asks right after a click.
        if (await Notification.requestPermission() !== 'granted') return say('Notifications are not allowed in this browser.')
        await register()
        const { pushManager } = await navigator.serviceWorker.ready
        const text = document.getElementById('notify-device').dataset.key
        const key = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
        let sub = await pushManager.getSubscription()
        const old = sub && new Uint8Array(sub.options.applicationServerKey ?? [])
        if (old && (old.length !== key.length || old.some((b, i) => b !== key[i]))) {
          await sub.unsubscribe()
          sub = null
        }
        sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
        const answer = await post('device', { endpoint: sub.endpoint, name: name() })
        if (!answer.ok) throw Error('Ichor did not answer.')
        const { problem } = await answer.json()
        if (problem) {
          await sub.unsubscribe()
          say(problem)
        }
      } catch (e) { say('This browser could not turn on notifications: ' + e.message) }
      finally { paint() }
    },
    async off() {
      say('')
      try {
        const sub = await subscription()
        if (sub) {
          await post('remove/' + await digest(sub.endpoint), {})
          await sub.unsubscribe()
        }
        device = ''
      } catch (e) { say('This browser could not turn off notifications: ' + e.message) }
      finally { paint() }
    },
    async test() {
      const answer = await post('test', { endpoint: device }).catch(() => null)
      say(answer?.ok ? 'Sent. It arrives in a few seconds.' : 'The test could not be sent.')
    },
    install() { install?.prompt() },
  }

  // --- The tab and app badge ---

  let shown = '', badged = -1
  function count() {
    const state = document.getElementById('notify-state')
    const quiet = root.dataset.quietTab === 'yes'
    const badgeCount = Number(state?.dataset.badge) || 0
    const all = quiet ? 0 : badgeCount
    const plain = document.title.replace(/^\(\d+\) /, ''), title = all ? `(${all}) ${plain}` : plain
    if (document.title !== title) document.title = title
    if (badgeCount !== badged) {
      badged = badgeCount
      if (badgeCount > 0) navigator.setAppBadge?.(badgeCount).catch(() => {})
      else navigator.clearAppBadge?.().catch(() => {})
      navigator.serviceWorker?.getRegistration('/').then(r => r?.active?.postMessage({ type: 'badge', count: badgeCount })).catch(() => {})
    }
    const color = all ? '#f6b745' : ''
    const key = document.body?.dataset.workspace
    const picture = key && document.querySelector(`#side img[data-picture="${CSS.escape(key)}"]`)?.getAttribute('src')
    const version = `${picture || ''}:${color}`
    if (version === shown) return
    shown = version
    draw(color, picture, version)
  }
  async function draw(color, picture, version) {
    const touch = document.querySelector('link[rel="apple-touch-icon"]')
    if (touch) touch.href = picture || '/web/app-touch-180.png'
    // One sign for a dark tab strip and one for a light one.
    for (const link of document.querySelectorAll('link[rel="icon"]')) {
      const src = picture || `/web/icon${link.media.includes('light') ? '-light' : ''}.svg`
      if (!color) { link.href = src; continue }
      const icon = await fetch(src).then(r => r.ok && r.text()).catch(() => undefined)
      if (!icon || version !== shown) return
      const size = picture ? 'cx="148" cy="44" r="39"' : 'cx="396" cy="116" r="104"'
      const dot = `<circle ${size} fill="${color}" stroke="#000" stroke-width="${picture ? 12 : 32}"/></svg>`
      link.href = 'data:image/svg+xml,' + encodeURIComponent(icon.replace('</svg>', dot))
    }
  }
  // A tab in the background has slow clocks, so changes are not left to them.
  new MutationObserver(() => { count(); processNoticeState() }).observe(root, { subtree: true, childList: true, attributeFilter: ['data-done', 'data-failed', 'data-events', 'data-cleared', 'data-badge', 'data-quiet-tab', 'src'] })
  new MutationObserver(count).observe(document.head, { subtree: true, childList: true, characterData: true })

  async function start() {
    if (can) {
      try {
        if (installed) await register()
        device = (await subscription())?.endpoint ?? ''
      } catch {}
    }
    processNoticeState()
    let lowTicks = 0
    const tick = () => { look(); paint(); count(); processNoticeState() }
    tick()
    setInterval(() => {
      if (document.body?.dataset.lowPower === 'on' && (++lowTicks % 10 !== 0)) return
      tick()
    }, 1000)
  }
  window.ichorNotify.intervalMs = () => document.body?.dataset.lowPower === 'on' ? 10_000 : 1_000
  start()
})()
