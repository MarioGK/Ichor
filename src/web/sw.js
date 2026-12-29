// Service worker: offline recovery page, Web Push notifications, and sharing into Ichor.
// Nothing of the app itself is ever cached, so a deployment reaches the browser at once.
const SHARE_CACHE = "ichor-share"
const SHARE_NAME = /^ichor-share-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY = 24 * 60 * 60 * 1000
const MAX_FILES = 10
// Classic worker. Keep in sync with ATTACHMENT_MAX_BYTES in src/limits.ts.
const MAX_BYTES = 524288000

addEventListener("install", event => event.waitUntil(skipWaiting()))

// Metadata may still be in flight. Only the cache name tells us when a write began.
async function cleanCaches(activating) {
  const cutoff = Date.now() - DAY
  for (const name of await caches.keys()) {
    if (name === SHARE_CACHE) continue
    const share = SHARE_NAME.exec(name)
    if (share ? Number(share[1]) < cutoff : activating) await caches.delete(name)
  }
}

addEventListener("activate", event => event.waitUntil((async () => {
  await cleanCaches(true).catch(() => {})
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
<meta name="color-scheme" content="dark">
<title>Ichor — No connection</title>
<style>/* recovery style */</style>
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
    said.textContent="Ichor unavailable (HTTP "+r.status+"). Retrying…";
  }catch{
    said.textContent=navigator.onLine?"Still no answer from Ichor.":"This device is offline.";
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

const SHARE_MIME_EXT = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-word.document.macroenabled.12": "docm",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template": "dotx",
  "application/vnd.ms-word.template.macroenabled.12": "dotm",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsm",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.template": "xltx",
  "application/vnd.ms-excel.template.macroenabled.12": "xltm",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.ms-powerpoint.presentation.macroenabled.12": "pptm",
  "application/vnd.openxmlformats-officedocument.presentationml.template": "potx",
  "application/vnd.ms-powerpoint.template.macroenabled.12": "potm",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow": "ppsx",
  "application/vnd.ms-powerpoint.slideshow.macroenabled.12": "ppsm",
  "application/msword": "doc",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/vnd.oasis.opendocument.graphics": "odg",
  "application/rtf": "rtf",
  "text/rtf": "rtf",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
  "application/x-tar": "tar",
  "application/x-7z-compressed": "7z",
  "application/vnd.rar": "rar",
  "application/x-rar-compressed": "rar",
  "application/x-bzip2": "bz2",
  "application/x-xz": "xz",
  "application/zstd": "zst",
  "application/epub+zip": "epub",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/x-markdown": "md",
  "text/csv": "csv",
  "application/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/html": "html",
  "application/xhtml+xml": "xhtml",
  "image/svg+xml": "svg",
  "application/json": "json",
  "text/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "application/x-javascript": "js",
  "text/typescript": "ts",
  "application/typescript": "ts",
  "text/yaml": "yaml",
  "application/yaml": "yaml",
  "application/x-yaml": "yaml",
  "application/toml": "toml",
  "text/x-python": "py",
  "application/x-sh": "sh",
  "text/x-shellscript": "sh",
  "application/sql": "sql",
  "text/x-sql": "sql",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/webm": "weba",
  "audio/flac": "flac",
  "audio/aac": "aac",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/ogg": "ogv",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
  "application/vnd.android.package-archive": "apk",
  "application/java-archive": "jar",
  "application/x-apple-diskimage": "dmg",
  "application/vnd.debian.binary-package": "deb",
  "application/x-debian-package": "deb",
  "application/x-rpm": "rpm",
  "application/x-msdownload": "exe",
  "application/vnd.microsoft.portable-executable": "exe",
  "application/x-msi": "msi",
}

function extForMime(type) {
  const mime = (type || "").toLowerCase().split(";", 1)[0].trim()
  if (!mime) return ""
  if (SHARE_MIME_EXT[mime]) return SHARE_MIME_EXT[mime]
  const slash = mime.indexOf("/")
  if (slash <= 0) return ""
  const major = mime.slice(0, slash)
  const sub = mime.slice(slash + 1)
  if ((major === "image" || major === "audio" || major === "video") && /^[a-z0-9]{2,5}$/.test(sub)) return sub
  return ""
}

function isQuotaError(err) {
  return err?.name === "QuotaExceededError" || /quota|no (?:disk )?space|out of space|insufficient (?:storage|space)|(?:disk|storage) (?:is )?full/i.test(String(err?.message || ""))
}

function shareErrorRedirect(err, fallback = "store") {
  const code = isQuotaError(err) ? "full" : fallback
  return new Response(null, { status: 303, headers: { location: `/?share_err=${code}` } })
}

async function sniffNameless(file) {
  try {
    const b = new Uint8Array(await file.slice(0, 16).arrayBuffer())
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return { ext: "png", pic: true }
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", pic: true }
    if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return { ext: "gif", pic: true }
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { ext: "webp", pic: true }
    if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
      const brand = String.fromCharCode(b[8], b[9], b[10], b[11])
      if (brand === "avif" || brand === "avis") return { ext: "avif", pic: true }
      if (brand === "heic" || brand === "heix" || brand === "mif1") return { ext: "heic", pic: true }
    }
    if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return { ext: "pdf", pic: false }
    if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)) return { ext: "zip", pic: false }
  } catch {}
  return { ext: "", pic: false }
}

async function namelessName(file, type, counters) {
  const sniffed = await sniffNameless(file)
  const ext = extForMime(type) || sniffed.ext
  const pic = sniffed.pic
  const n = pic ? ++counters.pic : ++counters.file
  const stem = pic ? (n === 1 ? "picture" : `picture-${n}`) : (n === 1 ? "file" : `file-${n}`)
  return ext ? `${stem}.${ext}` : stem
}

async function takeShare(request) {
  const at = Date.now()
  let form
  try {
    form = await request.formData()
  } catch (err) {
    return shareErrorRedirect(err, "form")
  }
  const title = typeof form.get("title") === "string" ? form.get("title") : ""
  const text = typeof form.get("text") === "string" ? form.get("text") : ""
  const url = typeof form.get("url") === "string" ? form.get("url") : ""
  const kept = []
  const skipped = []
  const counters = { file: 0, pic: 0 }
  for (const entry of form.getAll("files")) {
    if (!(entry instanceof File) || !entry.size) continue
    const type = (entry.type || "").replace(/[^\x20-\x7e]/g, "").trim() || "application/octet-stream"
    const rawName = (entry.name || "").trim()
    const name = rawName || await namelessName(entry, type, counters)
    if (entry.size > MAX_BYTES) { skipped.push({ name, why: "over 500 MB" }); continue }
    if (kept.length >= MAX_FILES) { skipped.push({ name, why: "over the 10-file limit" }); continue }
    kept.push({ file: entry, name, type })
  }
  const hasAnything = Boolean(title.trim() || text.trim() || url.trim() || kept.length || skipped.length)
  if (!hasAnything) {
    return new Response(null, { status: 303, headers: { location: "/" } })
  }
  let id, cache
  try {
    id = `${at}-${crypto.randomUUID()}`
    await cleanCaches(false).catch(() => {})
    cache = await caches.open(`${SHARE_CACHE}-${id}`)
  } catch (err) {
    return shareErrorRedirect(err)
  }
  async function discard(err) {
    try { await caches.delete(`${SHARE_CACHE}-${id}`) } catch {}
    return shareErrorRedirect(err)
  }
  const files = []
  let storeErr = ""
  for (let i = 0; i < kept.length; i++) {
    if (request.signal?.aborted) return discard(request.signal.reason)
    const item = kept[i]
    const key = `/__share/file/${i}`
    try {
      // Pass the File directly so the browser keeps it without a second copy in memory.
      await cache.put(key, new Response(item.file, { headers: { "content-type": item.type } }))
      files.push({ key, name: item.name, type: item.type, size: item.file.size })
    } catch (err) {
      if (err?.name === "AbortError") return discard(err)
      const full = isQuotaError(err)
      if (!storeErr || full) storeErr = full ? "full" : "store"
      skipped.push({ name: item.name, why: full ? "no room in browser storage" : "could not be kept" })
    }
  }
  if (request.signal?.aborted) return discard(request.signal.reason)
  const meta = {
    id,
    at,
    title,
    text,
    url,
    files,
    skipped,
    ...(storeErr ? { error: storeErr } : {}),
  }
  try {
    await cache.put("/__share/meta", new Response(JSON.stringify(meta), { headers: { "content-type": "application/json; charset=utf-8" } }))
  } catch (err) {
    return discard(err)
  }
  if (request.signal?.aborted) return discard(request.signal.reason)
  return new Response(null, { status: 303, headers: { location: `/?share=${id}` } })
}

function fetchWithTimeout(request, ms = 10_000) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return fetch(request, { signal: AbortSignal.timeout(ms) })
  }
  if (typeof AbortController !== "undefined") {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    return fetch(request, { signal: ac.signal }).finally(() => clearTimeout(timer))
  }
  return fetch(request)
}

addEventListener("fetch", event => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== location.origin) return
  // These retired images had a one-year immutable HTTP cache, separate from Cache Storage.
  if ((request.method === "GET" || request.method === "HEAD") &&
      /^\/(?:(?:realm|weather)-v1\.webp|(?:party|companions)-v1\.png)$/.test(url.pathname)) {
    event.respondWith(new Response(null, { status: 404, headers: { "cache-control": "no-store" } }))
    return
  }
  if (request.method === "POST" && url.pathname === "/share") {
    event.respondWith(takeShare(request))
    return
  }
  if (request.method === "GET" && request.mode === "navigate") {
    // Pass the navigation request untouched so redirects (/auth/login, /auth/callback, /open/, /join/) keep working.
    // Bound navigation waits so half-open TCP drops fall back cleanly instead of hanging 60-120 s.
    event.respondWith((async () => {
      try {
        const answer = await fetchWithTimeout(request, 10_000)
        if (isPage(url.pathname) && (answer.status === 502 || answer.status === 503 || answer.status === 504)) return offline()
        return answer
      } catch {
        return offline()
      }
    })())
  }
})

// The same list as `ANSWERED` in src/address.ts: what the server answers itself is no page of the app.
const ANSWERED = ["about", "add", "agent", "agents", "api", "auth", "changes", "diff-worker", "eta", "github", "health", "join", "live", "logo", "media", "models", "open", "pdfjs", "push", "quota", "relay", "release-goal", "report", "share", "voice"]
function isPage(path) {
  const [, first = "", second] = path.split("/")
  return path.startsWith("/") && !path.startsWith("//") && (!ANSWERED.includes(first.toLowerCase()) || (first === "quota" && !second)) && !first.includes(".")
}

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
  const pages = windows.filter(w => {
    try { return isPage(new URL(w.url).pathname) } catch { return false }
  })
  const page = pages.find(w => w.focused)
    ?? pages.find(w => w.visibilityState === "visible")
    ?? pages[0]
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
      // A stale action may belong to a previous account or a revoked workspace.
      if (!endpoint || !key) {
        event.notification.close()
        await openTarget("/")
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
        await openTarget(res.ok && typeof body?.url === "string" && body.url ? body.url : "/")
      } catch {
        event.notification.close()
        await openTarget("/")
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
