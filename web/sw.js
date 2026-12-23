// The service worker of Noe. It shows notifications, and a page that says so when Noe cannot be reached. It keeps no
// copy of anything, so it can never show an old page or an old style.
const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10"><title>Noe cannot be reached</title><style>
:root { color-scheme: dark; } body { margin: 0; min-height: 100dvh; display: grid; place-content: center; gap: 12px; padding: 24px; background: #000; color: #fafafa; font: 15px/1.55 ui-sans-serif, system-ui, sans-serif; text-align: center; }
h1 { margin: 0; font-size: 20px; } p { margin: 0; color: #a1a1a1; } a { justify-self: center; padding: 8px 16px; border: 1px solid #2e2e2e; border-radius: 8px; color: inherit; text-decoration: none; }
</style></head><body><h1>Noe cannot be reached</h1><p>Your bots go on working. This page tries again every ten seconds.</p><a href="">Try again</a></body></html>`

addEventListener('install', () => skipWaiting())
addEventListener('activate', event => event.waitUntil((async () => {
  // The browser asks Noe while this worker still starts, so pages do not get slower.
  await registration.navigationPreload?.enable()
  await clients.claim()
})()))

addEventListener('fetch', event => {
  const { request } = event
  // Only whole pages. Signing in is left alone, because it leads to another site.
  if (request.mode !== 'navigate' || request.destination !== 'document' || new URL(request.url).pathname.startsWith('/auth/')) return
  event.respondWith((async () => {
    try { return await event.preloadResponse ?? await fetch(request) } catch {
      return new Response(OFFLINE, { status: 503, headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      } })
    }
  })())
})

const post = (what, fields) => fetch('/notify/' + what, { method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(10_000) })

// A push has no content. What to show comes from Noe, with the session of the person who is signed in here.
addEventListener('push', event => event.waitUntil((async () => {
  let notice = { title: 'Noe', body: 'There is something new. Open Noe to see it.', url: '/activity' }
  try {
    const { endpoint } = await registration.pushManager.getSubscription()
    const answer = await post('take', { endpoint })
    if (answer.ok) notice = await answer.json()
  } catch {}
  // Browsers end a subscription when a push shows nothing, so there is always something.
  await registration.showNotification(notice.title, {
    body: notice.body, tag: notice.url, renotify: true, icon: '/web/app-192.png', badge: '/web/badge-96.png', data: { url: notice.url },
  })
})()))

addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(event.notification.data?.url ?? '/activity', location.origin)
  event.waitUntil((async () => {
    for (const page of await clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      if (new URL(page.url).pathname === url.pathname) return page.focus()
    }
    return clients.openWindow(url.href)
  })())
})

// The push service gave this browser a new address.
addEventListener('pushsubscriptionchange', event => event.waitUntil((async () => {
  const old = event.oldSubscription
  const sub = event.newSubscription ?? (old && await registration.pushManager.subscribe(old.options))
  if (sub) await post('device', { endpoint: sub.endpoint, old: old?.endpoint ?? '' })
})()))
