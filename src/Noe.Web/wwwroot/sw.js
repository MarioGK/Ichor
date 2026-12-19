/* Noe Service Worker — minimal OLED app shell cache + Web Push.
 * Strictly bypasses real-time streams, commands, uploads, webhooks, APIs, auth, and all non-GET requests.
 */

const CACHE_VERSION = 'v3';
const SHELL_CACHE = `noe-shell-${CACHE_VERSION}`;
const OFFLINE_URL = '/offline.html';

const SHELL_ASSETS = [
  '/css/tokens.css',
  '/css/noe.css',
  '/fonts/instrument-sans/instrument-sans-latin-ext-wght-normal.woff2',
  '/fonts/instrument-sans/instrument-sans-latin-wght-normal.woff2',
  '/fonts/instrument-sans/instrument-sans-latin-ext-wght-italic.woff2',
  '/fonts/instrument-sans/instrument-sans-latin-wght-italic.woff2',
  '/fonts/jetbrains-mono/jetbrains-mono-latin-ext-wght-normal.woff2',
  '/fonts/jetbrains-mono/jetbrains-mono-latin-wght-normal.woff2',
  '/fonts/jetbrains-mono/jetbrains-mono-latin-ext-wght-italic.woff2',
  '/fonts/jetbrains-mono/jetbrains-mono-latin-wght-italic.woff2',
  '/js/datastar-1.0.5.js',
  '/js/offline.js',
  '/offline.html',
  '/icons/icon.svg',
  '/icons/icon-maskable.svg',
];

const BYPASS_PREFIXES = [
  '/sse/',
  '/ws/',
  '/cmd/',
  '/hooks/',
  '/api/',
  '/auth/',
  '/upload/',
  '/frag/',
  '/s/',
  '/_noe/',
];

const SHELL_PREFIXES = [
  '/css/',
  '/fonts/',
  '/js/',
  '/icons/',
];

function isBypassedPath(pathname) {
  for (const prefix of BYPASS_PREFIXES) {
    if (pathname.startsWith(prefix) || pathname === prefix.slice(0, -1)) {
      return true;
    }
  }
  return false;
}

function isShellAssetPath(pathname) {
  if (pathname === OFFLINE_URL || pathname === '/manifest.webmanifest') {
    return true;
  }
  for (const prefix of SHELL_PREFIXES) {
    if (pathname.startsWith(prefix)) {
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
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((asset) => {
            const assetUrl = new URL(asset, self.location.origin).href;
            return cache.add(new Request(assetUrl, { cache: 'reload' })).catch(() => {});
          })
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('noe-shell-') && key !== SHELL_CACHE)
            .map((key) => caches.delete(key))
        )
      )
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

  // Strictly bypass dynamic, real-time, command, webhook, API, and auth routes.
  if (isBypassedPath(url.pathname)) {
    return;
  }

  // Network-first for HTML navigations, falling back to the cached OLED offline page.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const offlineUrl = new URL(OFFLINE_URL, self.location.origin).href;
        const cached = await caches.match(offlineUrl);
        if (cached) {
          return cached;
        }
        return new Response('Offline', {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      })
    );
    return;
  }

  // Cache-first for static app shell assets.
  if (isShellAssetPath(url.pathname)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) {
          return cached;
        }
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
          cache.put(request, response.clone()).catch(() => {});
        }
        return response;
      })
    );
  }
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
    icon: '/icons/icon.svg',
    badge: '/icons/icon-maskable.svg',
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
