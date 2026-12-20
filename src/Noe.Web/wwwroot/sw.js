/* Noe Service Worker — online-only installable PWA + Web Push.
 * ZERO offline data cache: purges any legacy caches on activate and passes all network requests through.
 */

const BYPASS_PREFIXES = [
  '/_blazor',
  '/hubs/',
  '/ws/',
  '/sse/',
  '/api/',
  '/auth/',
  '/_noe/',
  '/cmd/',
  '/hooks/',
  '/upload/',
  '/frag/',
  '/s/',
];

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#000000" />
  <title>Noe — Connection Required</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: #000000;
      color: #ededed;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main {
      max-width: 360px;
      width: 100%;
      padding: 24px;
      border: 1px solid #1f1f1f;
      border-radius: 12px;
      background: #080808;
      text-align: center;
    }
    h1 { margin: 0 0 8px; font-size: 1.125rem; font-weight: 600; }
    p { margin: 0 0 20px; color: #9a9a9a; font-size: 0.9375rem; line-height: 1.45; }
    button {
      appearance: none;
      border: 0;
      border-radius: 8px;
      padding: 10px 18px;
      background: #3d9cff;
      color: #000000;
      font-weight: 600;
      font-size: 0.9375rem;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <main>
    <h1>Reconnecting to Noe</h1>
    <p role="status">This page will reopen automatically when the server is back.</p>
    <button type="button" id="retry">Retry now</button>
    <script>
      let checking = false;
      let timer;
      async function retry() {
        if (checking) return;
        clearTimeout(timer);
        checking = true;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        try {
          const reply = await fetch("/manifest.webmanifest", {
            cache: "no-store", credentials: "omit", signal: controller.signal
          });
          if (reply.ok && (await reply.json()).name === "Noe") {
            location.reload();
            return;
          }
        } catch {}
        finally { clearTimeout(timeout); checking = false; }
        timer = setTimeout(retry, document.hidden ? 15000 : 4000);
      }
      document.getElementById("retry").onclick = retry;
      addEventListener("online", retry);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) retry(); });
      timer = setTimeout(retry, 3000);
    </script>
  </main>
</body>
</html>`;

function isBypassedPath(pathname) {
  for (const prefix of BYPASS_PREFIXES) {
    if (prefix.endsWith('/')) {
      if (pathname.startsWith(prefix) || pathname === prefix.slice(0, -1)) {
        return true;
      }
    } else if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function resolveSameOriginUrl(rawUrl) {
  try {
    const resolved = new URL(rawUrl || '/', self.location.origin);
    if (resolved.origin !== self.location.origin) {
      return new URL('/', self.location.origin).href;
    }
    return resolved.href;
  } catch {
    return new URL('/', self.location.origin).href;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('noe-')).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET requests.
  if (request.method !== 'GET') {
    return;
  }

  // Never intercept SSE streams regardless of path.
  const accept = request.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) {
    return;
  }

  const url = new URL(request.url);

  // Never intercept cross-origin requests.
  if (url.origin !== self.location.origin) {
    return;
  }

  // Strictly bypass real-time, Blazor, SignalR hubs, WebSockets, APIs, auth, and version/health routes.
  if (isBypassedPath(url.pathname)) {
    return;
  }

  // A rollout may briefly return a gateway error even when the device is online.
  // Recover only safe navigations. Never replay form submissions or cache user data.
  if (request.mode === 'navigate') {
    const recovery = () => new Response(OFFLINE_HTML, {
      status: 503,
      statusText: 'Service Unavailable',
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
    event.respondWith(fetch(request).then(
      response => [502, 503, 504].includes(response.status) ? recovery() : response,
      recovery
    ));
    return;
  }

  // Pure pass-through for all other requests (zero CacheStorage reads/writes).
  return;
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json() || {};
    } catch {
      payload = { body: event.data.text() };
    }
  }

  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title : 'Noe';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const url = resolveSameOriginUrl(typeof payload.url === 'string' ? payload.url : '/');
  const tag = typeof payload.tag === 'string' && payload.tag.trim() ? payload.tag : undefined;
  const urgent = Boolean(payload.urgent);
  const badgeCount = typeof payload.badgeCount === 'number' && Number.isFinite(payload.badgeCount)
    ? Math.max(0, Math.floor(payload.badgeCount))
    : null;

  const options = {
    body,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-maskable-512.png',
    requireInteraction: urgent,
    data: { url, urgent },
  };

  if (tag) {
    options.tag = tag;
    options.renotify = urgent;
  }

  const tasks = [self.registration.showNotification(title, options)];

  if (badgeCount !== null && self.navigator) {
    if (badgeCount > 0 && typeof self.navigator.setAppBadge === 'function') {
      tasks.push(self.navigator.setAppBadge(badgeCount).catch(() => {}));
    } else if (badgeCount === 0 && typeof self.navigator.clearAppBadge === 'function') {
      tasks.push(self.navigator.clearAppBadge().catch(() => {}));
    }
  }

  event.waitUntil(Promise.all(tasks));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const rawUrl = event.notification.data && typeof event.notification.data.url === 'string'
    ? event.notification.data.url
    : '/';
  const targetUrl = resolveSameOriginUrl(rawUrl);

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(async (clientList) => {
        const sameOriginClients = clientList.filter((client) => {
          try {
            return new URL(client.url).origin === self.location.origin;
          } catch {
            return false;
          }
        });

        const exactMatch = sameOriginClients.find((client) => client.url === targetUrl);
        if (exactMatch) {
          return exactMatch.focus();
        }

        const existing = sameOriginClients.find((client) => client.focused) || sameOriginClients[0];
        if (existing) {
          if ('navigate' in existing && existing.url !== targetUrl) {
            try {
              await existing.navigate(targetUrl);
            } catch {
              // Ignore navigation failure and still bring window to focus.
            }
          }
          return existing.focus();
        }

        return self.clients.openWindow(targetUrl);
      })
  );
});
