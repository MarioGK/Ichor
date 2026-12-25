// Service worker: offline recovery page, Web Push notifications, and sharing into Ichor.
// Nothing of the app itself is ever cached, so a deployment reaches the browser at once.
const SHARE_CACHE = "ichor-share"
const MAX_FILES = 10
const MAX_BYTES = 50 * 1024 * 1024

addEventListener("install", event => event.waitUntil(skipWaiting()))

addEventListener("activate", event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name !== SHARE_CACHE) await caches.delete(name)
  await clients.claim()
})()))

const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="112" height="112" fill="none" aria-hidden="true">
<defs>
<linearGradient id="wl" x1="72" y1="64" x2="248" y2="452" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#fff"/><stop offset="32%" stop-color="#dde2eb"/><stop offset="68%" stop-color="#9aa3b2"/><stop offset="100%" stop-color="#606978"/></linearGradient>
<linearGradient id="wr" x1="440" y1="64" x2="264" y2="452" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#fff"/><stop offset="32%" stop-color="#dde2eb"/><stop offset="68%" stop-color="#9aa3b2"/><stop offset="100%" stop-color="#606978"/></linearGradient>
<radialGradient id="cd" cx="50%" cy="68%" r="60%" fx="50%" fy="78%"><stop offset="0%" stop-color="#ff3b4e"/><stop offset="44%" stop-color="#d41328"/><stop offset="82%" stop-color="#690512"/><stop offset="100%" stop-color="#380208"/></radialGradient>
<linearGradient id="pl" x1="142" y1="150" x2="256" y2="364" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#7a0715"/><stop offset="44%" stop-color="#c41125"/><stop offset="82%" stop-color="#ff2b40"/><stop offset="100%" stop-color="#ff6675"/></linearGradient>
<linearGradient id="pr" x1="370" y1="150" x2="256" y2="364" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#7a0715"/><stop offset="44%" stop-color="#c41125"/><stop offset="82%" stop-color="#ff2b40"/><stop offset="100%" stop-color="#ff6675"/></linearGradient>
</defs>
<path d="M256 76C284 146 314 194 314 248C314 300 288 338 256 364C224 338 198 300 198 248C198 194 228 146 256 76Z" fill="url(#cd)"/>
<path d="M144 150C138 218 164 288 220 334C234 346 246 356 256 364C244 302 222 240 184 190C169 170 156 158 144 150Z" fill="url(#pl)"/>
<path d="M368 150C374 218 348 288 292 334C278 346 266 356 256 364C268 302 290 240 328 190C343 170 356 158 368 150Z" fill="url(#pr)"/>
<path d="M164 64C102 108 70 176 70 244C70 306 98 358 148 390C186 376 224 402 249 452L249 406C249 388 240 372 224 360C178 328 158 296 176 270C138 232 124 184 132 134C137 104 148 82 164 64Z" fill="url(#wl)"/>
<path d="M348 64C410 108 442 176 442 244C442 306 414 358 364 390C326 376 288 402 263 452L263 406C263 388 272 372 288 360C334 328 354 296 336 270C374 232 388 184 380 134C375 104 364 82 348 64Z" fill="url(#wr)"/>
</svg>`

const OFFLINE_HTML = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<title>Ichor — No connection</title>
<style>
:root{color-scheme:dark;--ground:#000;--raise:#14161b;--seam:#23262f;--seam-2:#383d49;--text:#eceef3;--dim:#969cab;--blood:#d41328;--bright:#ff5565;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
@media(prefers-color-scheme:light){:root{color-scheme:light;--ground:#fff;--raise:#eaecf1;--seam:#dee1e8;--seam-2:#bfc4cf;--text:#15171d;--dim:#565c6b;--bright:#b80f24}}
*{box-sizing:border-box;margin:0;padding:0}
body{min-height:100dvh;display:grid;align-content:center;justify-items:center;gap:14px;padding:24px;text-align:center;background:var(--ground);color:var(--text)}
h1{font-size:26px;font-weight:600;letter-spacing:.34em;margin-right:-.34em}
p{color:var(--dim);max-width:34ch}
button{font:inherit;font-size:14px;font-weight:550;color:#fff;background:var(--blood);border:1px solid var(--blood);border-radius:10px;padding:9px 20px;min-height:42px;cursor:pointer;box-shadow:inset 0 1px #ffffff2e}
button:hover{border-color:#ff8a95}
button:focus-visible{outline:2px solid var(--bright);outline-offset:2px}
#said{font-size:13px;min-height:1.5em}
</style>
</head><body>
${MARK}
<h1>ICHOR</h1>
<p>No connection right now. It will go on by itself as soon as Ichor answers.</p>
<button id="try" type="button">Try now</button>
<p id="said" role="status"></p>
<script>
let busy=false;
const said=document.getElementById("said");
async function check(manual){
  if(busy)return;
  busy=true;
  if(manual)said.textContent="Trying now...";
  try{
    const opts={cache:"no-store"};
    if(typeof AbortSignal!=="undefined"&&AbortSignal.timeout)opts.signal=AbortSignal.timeout(2500);
    const r=await fetch("/health",opts);
    if(r.ok){said.textContent="Ichor answered. Opening...";location.reload();return}
    if(manual)said.textContent="Ichor is not ready yet ("+r.status+").";
  }catch{
    if(manual)said.textContent=navigator.onLine?"Still no answer from Ichor.":"Still offline.";
  }finally{busy=false}
}
document.getElementById("try").addEventListener("click",()=>check(true));
addEventListener("online",()=>check(false));
setInterval(()=>check(false),3000);
</script>
</body></html>`

function offline() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
    },
  })
}

async function takeShare(request) {
  try {
    const form = await request.formData()
    const title = typeof form.get("title") === "string" ? form.get("title") : ""
    const text = typeof form.get("text") === "string" ? form.get("text") : ""
    const url = typeof form.get("url") === "string" ? form.get("url") : ""
    const kept = []
    const skipped = []
    for (const entry of form.getAll("files")) {
      if (!(entry instanceof File) || !entry.size) continue
      const name = entry.name || "picture"
      if (entry.size > MAX_BYTES) { skipped.push({ name, why: "over 50 MB" }); continue }
      if (kept.length >= MAX_FILES) { skipped.push({ name, why: "over the 10-file limit" }); continue }
      kept.push(entry)
    }
    // A second share before the first was used replaces it.
    await caches.delete(SHARE_CACHE)
    if (title.trim() || text.trim() || url.trim() || kept.length || skipped.length) {
      const cache = await caches.open(SHARE_CACHE)
      const files = []
      for (let i = 0; i < kept.length; i++) {
        const f = kept[i]
        const key = `/__share/file/${i}`
        const type = f.type || "application/octet-stream"
        await cache.put(key, new Response(await f.arrayBuffer(), { headers: { "content-type": type } }))
        files.push({ key, name: f.name || `picture-${i + 1}`, type, size: f.size })
      }
      const meta = { at: Date.now(), title, text, url, files, skipped }
      await cache.put("/__share/meta", new Response(JSON.stringify(meta), { headers: { "content-type": "application/json; charset=utf-8" } }))
    }
  } catch {}
  return new Response(null, { status: 303, headers: { location: "/" } })
}

addEventListener("fetch", event => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== location.origin) return
  if (request.method === "POST" && url.pathname === "/share") {
    event.respondWith(takeShare(request))
    return
  }
  if (request.method === "GET" && request.mode === "navigate") {
    // Pass the navigation request untouched so redirects (/auth/login, /auth/callback, /open/, /join/) keep working.
    event.respondWith((async () => {
      try {
        const answer = await fetch(request)
        if (url.pathname === "/" && (answer.status === 502 || answer.status === 503 || answer.status === 504)) return offline()
        return answer
      } catch {
        return offline()
      }
    })())
  }
})

function setBadge(count) {
  const n = Number(count)
  if (!Number.isFinite(n)) return
  if (n > 0) navigator.setAppBadge?.(n).catch(() => {})
  else navigator.clearAppBadge?.().catch(() => {})
}

function resolveUrl(raw) {
  let target = new URL("/", location.origin)
  if (typeof raw === "string" && raw) {
    try {
      const parsed = new URL(raw, location.origin)
      if (parsed.origin === location.origin) target = parsed
    } catch {}
  }
  return target
}

async function openTarget(raw) {
  const target = resolveUrl(raw)
  const windows = await clients.matchAll({ type: "window", includeUncontrolled: true })
  const page = windows.find(w => {
    try { return new URL(w.url).pathname === "/" } catch { return false }
  })
  if (page) {
    try { await page.focus() } catch {}
    page.postMessage({ go: target.href })
    return
  }
  await clients.openWindow(target.href)
}

addEventListener("push", event => event.waitUntil((async () => {
  let data
  try { data = event.data?.json() } catch {}
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    await registration.showNotification("Something needs you in Ichor", {
      icon: "/app-192.png",
      badge: "/badge.png",
      data: { url: "/" },
    })
    return
  }
  if (data.badge != null) setBadge(data.badge)
  if (data.close === true) {
    const tags = Array.isArray(data.tags) ? new Set(data.tags.filter(t => typeof t === "string" && t)) : null
    if (tags && tags.size && typeof registration.getNotifications === "function") {
      try {
        for (const n of await registration.getNotifications()) {
          if (n.tag && tags.has(n.tag)) n.close()
        }
      } catch {}
    }
    return
  }
  const title = typeof data.title === "string" && data.title ? data.title : "Something needs you in Ichor"
  const tag = typeof data.tag === "string" && data.tag ? data.tag : undefined
  const icon = typeof data.icon === "string" && /^\/logo\/[\w.-]+\/[0-9a-f]{64}$/.test(data.icon) ? data.icon : "/app-192.png"
  const keys = Array.isArray(data.keys) ? data.keys.filter(k => typeof k === "string" && k) : []
  const opts = {
    body: typeof data.body === "string" ? data.body : "",
    icon,
    badge: "/badge.png",
    data: {
      url: typeof data.url === "string" && data.url ? data.url : "/",
      kind: typeof data.kind === "string" ? data.kind : undefined,
      keys,
    },
  }
  if (tag) {
    opts.tag = tag
    opts.renotify = true
  }
  const maxActions = typeof Notification !== "undefined" && typeof Notification.maxActions === "number"
    ? Math.max(0, Math.min(2, Math.floor(Notification.maxActions)))
    : 2
  if (Array.isArray(data.actions) && maxActions > 0) {
    const actions = []
    for (const a of data.actions) {
      if (actions.length >= maxActions) break
      if (!a || typeof a !== "object") continue
      if (typeof a.action !== "string" || !a.action) continue
      if (typeof a.title !== "string" || !a.title) continue
      actions.push({ action: a.action, title: a.title })
    }
    if (actions.length) opts.actions = actions
  }
  await registration.showNotification(title, opts)
  if (tag === "needs" && keys.length && typeof registration.getNotifications === "function") {
    const keySet = new Set(keys)
    try {
      for (const n of await registration.getNotifications()) {
        if (!n.tag || !n.tag.startsWith("need-")) continue
        const nKeys = Array.isArray(n.data?.keys) ? n.data.keys : []
        if (nKeys.some(k => keySet.has(k))) n.close()
      }
    } catch {}
  }
})()))

addEventListener("notificationclick", event => {
  const rawUrl = event.notification.data?.url
  if (event.action) {
    event.waitUntil((async () => {
      const keys = Array.isArray(event.notification.data?.keys) ? event.notification.data.keys : []
      const key = typeof keys[0] === "string" ? keys[0] : ""
      let endpoint = ""
      try {
        const sub = await registration.pushManager?.getSubscription?.()
        endpoint = sub?.endpoint || ""
      } catch {}
      if (!endpoint || !key) {
        event.notification.close()
        await openTarget(rawUrl)
        return
      }
      try {
        const res = await fetch("/push/answer", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint, key, action: event.action }),
        })
        let body = null
        try { body = await res.json() } catch {}
        if (res.ok && body && body.ok === true) {
          event.notification.close()
          return
        }
        event.notification.close()
        await openTarget(typeof body?.url === "string" && body.url ? body.url : rawUrl)
      } catch {
        event.notification.close()
        await openTarget(rawUrl)
      }
    })())
    return
  }
  event.notification.close()
  event.waitUntil(openTarget(rawUrl))
})

addEventListener("pushsubscriptionchange", event => event.waitUntil((async () => {
  const old = event.oldSubscription
  let sub = event.newSubscription
  if (!sub && old?.options) {
    try { sub = await registration.pushManager.subscribe(old.options) } catch {}
  }
  const json = sub?.toJSON?.()
  if (!json?.endpoint || !json.keys?.p256dh || !json.keys?.auth) return
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  await fetch("/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      tz,
      old: old?.endpoint,
      v: 2,
    }),
  }).catch(() => {})
})()))
