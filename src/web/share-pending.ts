import type { Kind } from "../kinds.ts"
import { ATTACHMENT_MAX_BYTES } from "../limits.ts"
import { nameFor } from "./filename.tsx"

const SHARE_CACHE = "ichor-share"
const DAY = 24 * 60 * 60 * 1000

type ShareErr = "full" | "form" | "store" | "worker"
type Skipped = { name: string; why: string }
type Stored = {
  id?: unknown
  at?: unknown
  title?: unknown
  text?: unknown
  url?: unknown
  error?: unknown
  files?: { key?: unknown; name?: unknown; type?: unknown; size?: unknown }[]
  skipped?: { name?: unknown; why?: unknown }[]
}
type PendingFile = {
  file: File
  kind: Kind
  kindLabel: string
  odd?: string
  preview?: string
}
export type Pending = {
  id: string
  discard?: () => Promise<void>
  at: number
  text: string
  files: PendingFile[]
  skipped: Skipped[]
  error?: string
}
function quota(err: unknown) {
  if (!err || typeof err !== "object") return false
  if ("name" in err && err.name === "QuotaExceededError") return true
  return "message" in err && /quota|no space|storage (is )?full/i.test(string(err.message))
}

function shareErrorText(code: ShareErr, partial = false): string {
  if (code === "worker") return "Ichor could not receive the share. Open Ichor and share again, or attach the files with the clip."
  if (code === "full") {
    const result = partial ? "Only part of the share is available." : "The share is unavailable."
    return `Browser storage is full. ${result} Free up space and share again, or attach it with the clip instead.`
  }
  if (code === "form") return "The shared data could not be read — attach it with the clip instead."
  return "The share could not be kept — attach it with the clip instead."
}

function combine(title: string, text: string, url: string) {
  const parts = [title.trim(), text.trim(), url.trim()].filter(Boolean)
  const kept: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!
    const inside = parts.some((other, j) => j !== i && (other === p ? j < i : other.includes(p)))
    if (!inside) kept.push(p)
  }
  return kept.join("\n")
}

const META = "/__share/meta"
const valid = (id: string) => /^[1-9]\d{12}-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id)
const missing = "Ichor could not read this share. Share again or attach the files with the clip."
const failure = (error: string): Pending => ({ id: "error", at: 0, text: "", files: [], skipped: [], error })

// Imported by Gate before app.tsx restores the last chat. A cancelled check must leave the marker for the next mount.
function capture() {
  if (typeof location === "undefined") return
  const params = new URL(location.href).searchParams
  const key = params.has("share_err") ? "share_err" : "share"
  const value = params.get(key)
  if (value !== null) return { key, value }
}
let landing = capture()

function handled(marker: NonNullable<typeof landing>) {
  landing = undefined
  const url = new URL(location.href)
  if (url.searchParams.get(marker.key) !== marker.value) return
  url.searchParams.delete(marker.key, marker.value)
  try { history.replaceState(history.state, "", url.pathname + url.search + url.hash) } catch {}
}

type Source = { id: string; at: number; meta: Stored; cache: Cache; discard: () => Promise<void> }

async function published(name: string): Promise<Source | undefined> {
  const legacy = name === SHARE_CACHE
  const id = name.slice(SHARE_CACHE.length + 1)
  if (!legacy && (!name.startsWith(SHARE_CACHE + "-") || !valid(id))) return
  if (!await caches.has(name)) return
  const cache = await caches.open(name)
  const manifest = await cache.match(META)
  if (!manifest?.ok) return // Files may still be arriving.
  const raw = await manifest.text()
  const meta: Stored = JSON.parse(raw)
  const at = meta.at
  if (typeof at !== "number" || !Number.isSafeInteger(at) || (!legacy && meta.id !== id)) return
  const discard = async () => {
    if (!legacy) {
      await caches.delete(name)
      return
    }
    // Old workers replace the entire cache. Keep using the captured handle, never delete its replacement.
    if (await (await cache.match(META))?.text() !== raw) return
    await cache.delete(META)
    for (const request of await cache.keys()) {
      if (/^\/__share\/file\/\d+$/.test(new URL(request.url).pathname)) await cache.delete(request)
    }
  }
  if (Date.now() - at > DAY) {
    await discard().catch(() => {})
    return
  }
  return { id: legacy ? "legacy-" + raw : id, at, meta, cache, discard }
}

const string = (s: unknown) => typeof s === "string" ? s : ""

async function unpack({ id, at, meta, cache, discard }: Source): Promise<Pending | undefined> {
  const text = combine(string(meta.title), string(meta.text), string(meta.url))
  const skipped: Skipped[] = (Array.isArray(meta.skipped) ? meta.skipped : [])
    .filter(s => typeof s?.name === "string" && typeof s?.why === "string")
    .map(s => ({ name: string(s.name), why: string(s.why) }))
  const files: PendingFile[] = []
  let full = meta.error === "full"
  let error = meta.error === "form" || meta.error === "store" ? shareErrorText(meta.error) : undefined
  let unnamedFile = 0, unnamedPic = 0
  const seen = new Set<string>()
  for (const item of Array.isArray(meta.files) ? meta.files : []) {
    const rawName = string(item?.name).trim()
    const displayName = rawName || "File"
    try {
      const key = string(item?.key)
      if (!/^\/__share\/file\/[0-9]$/.test(key)) throw new Error()
      if (seen.has(key)) continue
      seen.add(key)
      if (typeof item.size === "number" && item.size > ATTACHMENT_MAX_BYTES) {
        skipped.push({ name: displayName, why: "over 500 MB" })
        continue
      }
      const res = await cache.match(key)
      if (!res?.ok) throw new Error()
      const blob = await res.blob()
      if (blob.size > ATTACHMENT_MAX_BYTES) {
        skipped.push({ name: displayName, why: "over 500 MB" })
        continue
      }
      if (!blob.size || (item.size !== undefined && blob.size !== item.size)) throw new Error()
      const { kindOf, label } = await import("../kinds.ts")
      const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer())
      const saidType = typeof item.type === "string" && item.type ? item.type : blob.type || "application/octet-stream"
      const initial = kindOf({ head, name: rawName || "file", type: saidType })
      let name = rawName
      if (!name) {
        const isPic = head.length > 0 && initial.kind === "picture"
        const n = isPic ? ++unnamedPic : ++unnamedFile
        const stem = isPic ? (n === 1 ? "picture" : `picture-${n}`) : (n === 1 ? "file" : `file-${n}`)
        name = nameFor(initial.kind !== "unknown" ? initial.type : saidType, stem)
      }
      const detected = rawName ? initial : kindOf({ head, name, type: saidType })
      // Only preview what is genuinely a raster picture by its first bytes, never SVG or HTML.
      const isRealPicture = head.length > 0 && detected.kind === "picture"
      const file = new File([blob], name, { type: detected.type })
      files.push({
        file,
        kind: detected.kind,
        kindLabel: label(detected.kind, name),
        odd: detected.odd,
        preview: isRealPicture ? URL.createObjectURL(file) : undefined,
      })
    } catch (err) {
      if (quota(err)) {
        full = true
        skipped.push({ name: displayName, why: "no room in browser storage" })
      } else {
        skipped.push({ name: displayName, why: "could not be read" })
        error ??= missing
      }
    }
  }
  if (full) error = shareErrorText("full", !!text || files.length > 0)
  if (!text && !files.length && !skipped.length && !error) return
  return { id, at, text, files, skipped, error, discard }
}

async function readPending(marker: typeof landing, dismissed: Set<string>, shown?: Pending) {
  if (marker?.key === "share_err") {
    const code = marker.value
    return failure(shareErrorText(code === "worker" || code === "full" || code === "form" ? code : "store"))
  }
  try {
    if (marker) {
      const name = SHARE_CACHE + "-" + marker.value
      const source = valid(marker.value) && await published(name)
      return (source && await unpack(source)) || failure(missing)
    }
    if (typeof caches === "undefined") return
    const sources: Source[] = []
    let full = false
    for (const name of await caches.keys()) {
      const source = await published(name).catch(err => { if (quota(err)) full = true })
      if (source && !dismissed.has(source.id)) sources.unshift(source)
    }
    // Cache names are in creation order. Prefer the last created on a timestamp tie.
    for (const source of sources.sort((a, b) => b.at - a.at)) {
      if (shown?.id === source.id || (shown && shown.at > source.at)) return
      const next = await unpack(source)
      if (next) return next
    }
    if (full && !shown) return failure(shareErrorText("full"))
  } catch (err) {
    if (marker) return failure(quota(err) ? shareErrorText("full") : missing)
  }
}

function revoke(p?: Pending) {
  for (const f of p?.files ?? []) if (f.preview) URL.revokeObjectURL(f.preview)
}

export function shareReader(display: (p?: Pending) => void) {
  let current: Pending | undefined
  let alive = true, busy = false, reading = false, again = false, pinned = false
  const dismissed = new Set<string>()
  let revision = 0
  const check = async () => {
    if (!alive) return
    if (busy || reading) { again = true; return }
    reading = true
    try {
      do {
        again = false
        const marker = landing ??= capture()
        if (pinned && !marker) return
        const start = revision
        const next = await readPending(marker, dismissed, current)
        if (!alive || busy || start !== revision) { revoke(next); continue }
        if (marker) handled(marker)
        if (!next) continue
        pinned = !!marker
        revoke(current)
        current = next
        display(next)
      } while (alive && !busy && again)
    } finally { reading = false }
  }
  return {
    check,
    begin(p: Pending) {
      if (!alive || busy || p !== current) return false
      busy = true
      if (reading) again = true
      revision++
      return true
    },
    active: (p: Pending) => alive && busy && current === p,
    async finish(p: Pending, accepted: boolean) {
      if (!alive || !busy || current !== p) return
      if (accepted) {
        // A storage failure must not offer the same files again on the next focus.
        await p.discard?.().catch(() => dismissed.add(p.id))
        if (!alive) return
        revoke(current)
        current = undefined
        pinned = false
        display(undefined)
      } else pinned = true
      busy = false
      if (again) await check()
    },
    showing: () => !!current,
    stop() { alive = false; revoke(current) },
  }
}
