// Notifications and a retry page. Retire any pages saved by an earlier worker.
addEventListener('install', event => event.waitUntil(skipWaiting()))
addEventListener('activate', event => event.waitUntil((async () => {
  await registration.navigationPreload?.disable()
  await Promise.all(['ichor-copies', 'ichor-files', 'ichor-pulls'].map(name => caches.delete(name)))
  await clients.claim()
})()))

// No message, title or other private content is available on a failed navigation.
addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'document' || new URL(request.url).origin !== location.origin) return
  event.respondWith(fetch(request).catch(() => new Response(`<!doctype html>
    <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="refresh" content="10"><title>Ichor cannot be reached</title>
    <style>body{color-scheme:light dark;background:Canvas;color:CanvasText;display:grid;min-height:100dvh;place-items:center;margin:0;font:16px/1.5 system-ui}main{padding:24px}h1{font-size:1.35rem}a{display:inline-block;padding:8px 16px;border:1px solid;border-radius:8px;color:inherit}</style></head>
    <body><main><h1>Ichor cannot be reached</h1><p>This page tries again in ten seconds.</p><a href="" data-c="offline.retry">Try again</a></main></body></html>`,
    { status: 503, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'" } })))
})

const post = (what, fields) => fetch('/notify/' + what, { method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(10_000) })

function setBadge(count) {
  const n = Number(count) || 0
  if (n > 0) navigator.setAppBadge?.(n).catch(() => {})
  else navigator.clearAppBadge?.().catch(() => {})
}

// A push has no content. What to show comes from Ichor, with the session of the person who is signed in here.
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
