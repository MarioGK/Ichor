// The service worker of Noe. It shows notifications, and what this browser kept when Noe cannot be reached: the copy of the
// page from `offline.js`, or a page that lists the copies. While Noe answers it never shows a copy.
const escaped = text => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
const OFFLINE = list => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10"><title>Noe cannot be reached</title><style>
:root { color-scheme: dark; } body { margin: 0; min-height: 100dvh; display: grid; place-content: center; gap: 12px; padding: 24px; background: #000; color: #fafafa; font: 15px/1.55 ui-sans-serif, system-ui, sans-serif; text-align: center; }
h1 { margin: 0; font-size: 20px; } p { margin: 0; color: #a1a1a1; } a { justify-self: center; padding: 8px 16px; border: 1px solid #2e2e2e; border-radius: 8px; color: inherit; text-decoration: none; }
h2 { margin: 20px 0 0; font-size: 15px; } ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; text-align: left; max-width: min(520px, 90vw); } li a { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style></head><body><h1>Noe cannot be reached</h1><p>Your bots go on working. This page tries again every ten seconds.</p><a href="" data-c="offline.again">Try again</a>${list}</body></html>`

// The copy of a page, with the time when it was made, or the list of threads that can be read.
async function keptPage(url) {
  const copies = await caches.open('noe-copies'), one = await copies.match(url.origin + url.pathname)
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
  if (one) {
    const html = (await one.text()).replace('<body ', `<body data-kept="${Number(one.headers.get('Noe-Kept'))}" `)
    return new Response(html, { headers: { ...headers, 'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self'; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'" } })
  }
  const rows = []
  for (const request of await copies.keys()) {
    const path = new URL(request.url).pathname
    if (!path.startsWith('/t/')) continue
    const h = (await copies.match(request)).headers
    rows.push([+h.get('Noe-Kept'), `<li><a href="${escaped(path)}" data-c="offline.thread">${escaped(decodeURIComponent(h.get('Noe-Title') ?? '')) || 'A thread'}</a></li>`])
  }
  rows.sort((a, b) => b[0] - a[0])
  const list = rows.length ? `<h2>Threads that you can read here</h2><ul>${rows.slice(0, 20).map(r => r[1]).join('')}</ul>` : ''
  return new Response(OFFLINE(list), { status: 503, headers: { ...headers, 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } })
}

// Windows that show a copy.
const copied = new Set()

addEventListener('install', () => skipWaiting())
addEventListener('activate', event => event.waitUntil((async () => {
  await registration.navigationPreload?.enable()
  await clients.claim()
})()))

// A copy of a pull request or of a file that its page needs, with a line that says how old it is.
async function kept(request) {
  if (!await caches.has('noe-pulls')) return
  const url = new URL(request.url)
  const copy = await (await caches.open('noe-pulls')).match(url.pathname.startsWith('/web/') ? url.pathname : url.pathname + url.search, { ignoreSearch: url.pathname.startsWith('/web/') })
  if (!copy || url.pathname.startsWith('/web/')) return copy
  const when = new Date(copy.headers.get('Date') ?? Date.now()).toLocaleString()
  const html = (await copy.text()).replace('<div id="toasts"', `<p class="pr-offline" role="status">No connection. This copy is from ${when}.</p><div id="toasts"`)
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': copy.headers.get('Content-Security-Policy') ?? '' } })
}

addEventListener('fetch', event => {
  const { request } = event
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return
  // The scripts and styles of a copy, when the browser has lost its own.
  if (new URL(request.url).pathname.startsWith('/web/') && copied.has(event.clientId)) {
    event.respondWith(fetch(request).catch(async () => await caches.match(request) ?? Response.error()))
    return
  }
  const path = new URL(request.url).pathname
  if (request.mode !== 'navigate' && (path.startsWith('/web/') || /^\/pulls(\/|$)/.test(path))) {
    event.respondWith(fetch(request).catch(async error => { const copy = await kept(request); if (copy) return copy; throw error }))
    return
  }
  // Only whole pages. Signing in is left alone, because it leads to another site.
  if (request.mode !== 'navigate' || request.destination !== 'document' || path.startsWith('/auth/')) return
  event.respondWith((async () => {
    try { return await event.preloadResponse ?? await fetch(request) } catch {
      const copy = await kept(request)
      if (copy) return copy
      if (event.resultingClientId) copied.add(event.resultingClientId)
      return keptPage(new URL(request.url))
    }
  })())
})

const post = (what, fields) => fetch('/notify/' + what, { method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(10_000) })

function setBadge(count) {
  const n = Number(count) || 0
  if (n > 0) navigator.setAppBadge?.(n).catch(() => {})
  else navigator.clearAppBadge?.().catch(() => {})
}

// A push has no content. What to show comes from Noe, with the session of the person who is signed in here.
addEventListener('push', event => event.waitUntil((async () => {
  let notices = []
  try {
    const sub = await registration.pushManager.getSubscription()
    if (sub) {
      const answer = await post('take', { endpoint: sub.endpoint })
      if (answer.ok) notices = await answer.json()
    }
  } catch {}
  if (!Array.isArray(notices)) notices = [notices]
  for (const notice of notices) await showNotice(notice)
})()))

async function showNotice(notice) {
  if (notice.badge != null) setBadge(notice.badge)
  const tag = notice.tag || (notice.thread ? 'thread:' + notice.thread : notice.url)
  const opts = {
    body: notice.body,
    tag,
    renotify: true,
    icon: notice.icon || '/web/app-192.png',
    badge: '/web/badge-96.png',
    data: { url: notice.url, thread: notice.thread || '', ask: notice.ask || '', tag },
  }
  if (Array.isArray(notice.actions) && notice.actions.length) opts.actions = notice.actions.slice(0, 2)
  if (notice.ask) opts.actions = [{ action: 'reply', type: 'text', title: 'Answer', placeholder: 'Your answer' }, { action: 'open', title: 'Open' }]
  try { await registration.showNotification(notice.title, opts) }
  catch { delete opts.actions; await registration.showNotification(notice.title, opts) }
}

addEventListener('notificationclick', event => {
  const data = event.notification.data ?? {}
  event.notification.close()
  if (event.action === 'seen') {
    event.waitUntil((async () => {
      try {
        const ans = await post('seen', { url: data.url || '', thread: data.thread || '' })
        if (ans.ok) {
          const info = await ans.json()
          if (info.badge != null) setBadge(info.badge)
        }
      } catch {}
    })())
    return
  }
  const url = new URL(data.url ?? '/activity', location.origin)
  event.waitUntil((async () => {
    if (event.action === 'reply' && data.ask && event.reply?.trim()) {
      try {
        const sent = await fetch(`/asks/${encodeURIComponent(data.ask)}/answer`, {
          method: 'POST', body: new URLSearchParams({ text: event.reply.trim() }), signal: AbortSignal.timeout(10000),
        })
        if (sent.status === 204) {
          const info = await post('status', {}).then(r => r.json())
          setBadge(info.badge)
          return
        }
      } catch {}
    }
    for (const page of await clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      if (new URL(page.url).pathname === url.pathname) return page.focus()
    }
    return clients.openWindow(url.href)
  })())
})

// Tabs notify the worker when threads are read (locally or on another device) so stale notifications close.
addEventListener('message', event => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'clear' && Array.isArray(msg.tags)) {
    event.waitUntil((async () => {
      const wanted = new Set(msg.tags)
      for (const n of await registration.getNotifications()) {
        if (wanted.has(n.tag) || wanted.has(n.data?.url) || wanted.has(n.data?.tag)) n.close()
      }
    })())
  } else if (msg.type === 'badge') {
    setBadge(msg.count)
  }
})

// The push service gave this browser a new address.
addEventListener('pushsubscriptionchange', event => event.waitUntil((async () => {
  const old = event.oldSubscription
  const sub = event.newSubscription ?? (old && await registration.pushManager.subscribe(old.options))
  if (sub) await post('device', { endpoint: sub.endpoint, old: old?.endpoint ?? '' })
})()))
