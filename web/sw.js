// The service worker of Noe. It shows notifications (one per thread replaced on state change, with actions),
// clears them when read on any device, updates the app badge, and shows an offline page when Noe cannot be reached.
// Only pull requests saved by pulls.js for offline reading are available when Noe cannot answer.
const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10"><title>Noe cannot be reached</title><style>
:root { color-scheme: dark; } body { margin: 0; min-height: 100dvh; display: grid; place-content: center; gap: 12px; padding: 24px; background: #000; color: #fafafa; font: 15px/1.55 ui-sans-serif, system-ui, sans-serif; text-align: center; }
h1 { margin: 0; font-size: 20px; } p { margin: 0; color: #a1a1a1; } a { justify-self: center; padding: 8px 16px; border: 1px solid #2e2e2e; border-radius: 8px; color: inherit; text-decoration: none; }
</style></head><body><h1>Noe cannot be reached</h1><p>Your bots go on working. This page tries again every ten seconds.</p><a href="" data-c="offline.retry">Try again</a></body></html>`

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
      return new Response(OFFLINE, { status: 503, headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      } })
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
  let notice = { title: 'Noe', body: 'There is something new. Open Noe to see it.', url: '/activity', tag: '/activity', actions: [] }
  try {
    const sub = await registration.pushManager.getSubscription()
    if (sub) {
      const answer = await post('take', { endpoint: sub.endpoint })
      if (answer.ok) notice = await answer.json()
    }
  } catch {}
  if (notice.badge != null) setBadge(notice.badge)
  const tag = notice.tag || (notice.thread ? 'thread:' + notice.thread : notice.url)
  const opts = {
    body: notice.body,
    tag,
    renotify: true,
    icon: '/web/app-192.png',
    badge: '/web/badge-96.png',
    data: { url: notice.url, thread: notice.thread || '', tag },
  }
  if (Array.isArray(notice.actions) && notice.actions.length) opts.actions = notice.actions.slice(0, 2)
  // Browsers end a subscription when a push shows nothing, so there is always something.
  await registration.showNotification(notice.title, opts)
})()))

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
