// Notifications of this browser, the installed app, and the count in the title and icon of the tab. Parts of a page can
// change at any time and a page can change without loading, so nothing here keeps an element.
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

  // --- What is in front of the person ---

  sessionStorage.noeTab ||= Math.random().toString(36).slice(2)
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
    post('look', { tab: sessionStorage.noeTab, page, device }).catch(() => {})
    if (page && device) clear(page)
  }
  // The notification of a page that is open now has done its work.
  async function clear(page) {
    const r = await navigator.serviceWorker.getRegistration('/')
    for (const n of await r?.getNotifications() ?? []) if (n.data?.url === page) n.close()
  }
  // Not at once: the browser also says "hidden" while it leaves a page, and then the next one says what is true.
  document.addEventListener('visibilitychange', () => setTimeout(look, 300))

  // --- Notifications of this browser ---

  // The service worker is only there for notifications and for the installed app.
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
    return `${installed ? 'Noe app' : browser} on ${system}`
  }

  let install = null
  addEventListener('beforeinstallprompt', e => {
    install = e
    set(root, 'data-installable', '')
  })
  addEventListener('appinstalled', () => root.removeAttribute('data-installable'))

  window.noeNotify = {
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
        if (!answer.ok) throw Error('Noe did not answer.')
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
        if (!installed) await (await navigator.serviceWorker.getRegistration('/'))?.unregister()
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

  // --- The tab ---

  let icon, shown = ''
  function count() {
    const mark = document.getElementById('activity-mark')
    if (!mark) return
    const failed = Number(mark.dataset.failed), all = failed + Number(mark.dataset.done)
    const plain = document.title.replace(/^\(\d+\) /, ''), title = all ? `(${all}) ${plain}` : plain
    if (document.title !== title) document.title = title
    const color = failed ? '#f7655f' : all ? '#3ecf8e' : ''
    if (color === shown) return
    shown = color
    if (installed) (all ? navigator.setAppBadge?.(all) : navigator.clearAppBadge?.())?.catch(() => {})
    draw(color)
  }
  async function draw(color) {
    const link = document.querySelector('link[rel="icon"]')
    if (!link) return
    if (!color) { link.href = '/web/icon.svg'; return }
    icon ??= await fetch('/web/icon.svg').then(r => r.text()).catch(() => undefined)
    if (!icon || color !== shown) return
    const dot = `<circle cx="396" cy="116" r="104" fill="${color}" stroke="#000" stroke-width="32"/></svg>`
    link.href = 'data:image/svg+xml,' + encodeURIComponent(icon.replace('</svg>', dot))
  }
  // A tab in the background has slow clocks, so changes are not left to them.
  new MutationObserver(count).observe(root, { subtree: true, attributeFilter: ['data-done', 'data-failed'] })
  new MutationObserver(count).observe(document.head, { subtree: true, childList: true, characterData: true })

  async function start() {
    if (can) {
      try {
        if (installed) await register()
        device = (await subscription())?.endpoint ?? ''
      } catch {}
    }
    const tick = () => { look(); paint(); count() }
    tick()
    setInterval(tick, 1000)
  }
  start()
})()
