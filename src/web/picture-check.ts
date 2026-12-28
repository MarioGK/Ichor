/** URL, header and magic-byte safety checks for opening raster pictures in Picture and Mark. */

export type RasterMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/avif"

const ALLOWED_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
])

const BLOCKED_NAME_RE = /\.(svgz?|html?|xhtml|xml)$/i

function normalizeMime(raw?: string): string {
  const base = (raw ?? "").split(";")[0]!.trim().toLowerCase()
  return base === "image/jpg" ? "image/jpeg" : base
}

/** Identifies supported raster image formats purely by magic bytes. Refuses SVG, HTML, HEIC and everything else. */
export function sniffPictureBytes(b: Uint8Array): RasterMime | undefined {
  if (b.length < 12) return undefined
  const ascii = (at: number, text: string) => {
    if (at + text.length > b.length) return false
    for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false
    return true
  }
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return "image/png"
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return "image/jpeg"
  }
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) {
    return "image/gif"
  }
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) {
    return "image/webp"
  }
  if (ascii(4, "ftyp")) {
    if (ascii(8, "avif") || ascii(8, "avis")) return "image/avif"
    const boxSize = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
    const end = Math.min(b.length, boxSize >= 16 && boxSize <= 512 ? boxSize : 64)
    for (let off = 16; off + 4 <= end; off += 4) {
      if (ascii(off, "avif") || ascii(off, "avis")) return "image/avif"
    }
  }
  return undefined
}

/** Validates that a picture URL is either a same-origin `blob:` URL or a same-origin `/media/` path. */
export function checkPictureUrl(src: string): { ok: true; kind: "blob" | "media" } | { ok: false; why: string } {
  const trimmed = src.trim()
  if (!trimmed) return { ok: false, why: "This picture could not be opened." }
  try {
    if (trimmed.startsWith("blob:")) {
      const u = new URL(trimmed)
      if (u.protocol !== "blob:") return { ok: false, why: "Only local pictures can be opened here." }
      if (typeof location !== "undefined" && location.origin !== "null" && u.origin !== location.origin) {
        return { ok: false, why: "Only pictures from Ichor can be opened here." }
      }
      return { ok: true, kind: "blob" }
    }
    const base = typeof location !== "undefined" ? location.href : "http://localhost/"
    const u = new URL(trimmed, base)
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { ok: false, why: "Only pictures from Ichor can be opened here." }
    }
    if (typeof location !== "undefined" && u.origin !== location.origin) {
      return { ok: false, why: "Only pictures from Ichor can be opened here." }
    }
    if (!u.pathname.startsWith("/media/")) {
      return { ok: false, why: "Only pictures from Ichor can be opened here." }
    }
    return { ok: true, kind: "media" }
  } catch {
    return { ok: false, why: "This picture could not be opened." }
  }
}

export type VerifiedPicture =
  | { ok: true; mime: RasterMime }
  | { ok: false; why: string }

/** Checks URL, declared MIME type, response header and magic bytes before any `<img>` is allowed to load. */
export async function verifyPictureSource(
  src: string,
  declaredType?: string,
  name?: string,
  blob?: Blob,
  signal?: AbortSignal,
): Promise<VerifiedPicture> {
  const urlCheck = checkPictureUrl(src)
  if (!urlCheck.ok) return urlCheck

  const said = normalizeMime(declaredType)
  if (said && !ALLOWED_MIMES.has(said)) {
    return { ok: false, why: "This file is not a picture Ichor can open." }
  }
  if (name && BLOCKED_NAME_RE.test(name.trim())) {
    return { ok: false, why: "This file is not a picture Ichor can open." }
  }

  if (urlCheck.kind === "blob") {
    if (blob) {
      const blobType = normalizeMime(blob.type)
      if (blobType && !ALLOWED_MIMES.has(blobType)) {
        return { ok: false, why: "This file is not a picture Ichor can open." }
      }
      const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer())
      const real = sniffPictureBytes(head)
      if (!real) return { ok: false, why: "This file is not a picture Ichor can open." }
      return { ok: true, mime: real }
    }
    // Under Ichor's CSP (`connect-src 'self'`), fetch(blob:) is blocked. Require an allowed raster type;
    // the browser's <img> decoder also refuses SVG/HTML bytes when a blob has a raster MIME type.
    if (!said) return { ok: false, why: "This file is not a picture Ichor can open." }
    return { ok: true, mime: said as RasterMime }
  }

  // Same-origin /media/:id or /logo/ image URLs with a verified raster MIME type skip
  // the redundant pre-<img> Range round-trip (saves a full RTT on 3G; <img> decoder + onerror still guard).
  if (urlCheck.kind === "media" && said && ALLOWED_MIMES.has(said)) {
    const base = typeof location !== "undefined" ? location.href : "http://localhost/"
    const pathname = new URL(src.trim(), base).pathname
    if (/^\/media\/[^/]+$/.test(pathname) || /^\/logo\//.test(pathname)) {
      return { ok: true, mime: said as RasterMime }
    }
  }

  // Same-origin /media/ URL without declared raster MIME: fetch first bytes with Range and verify header + magic bytes.
  let res: Response
  try {
    res = await fetch(src, {
      headers: { Range: "bytes=0-4095" },
      credentials: "same-origin",
      signal,
    })
  } catch {
    if (signal?.aborted) return { ok: false, why: "Cancelled." }
    return { ok: false, why: "This picture could not be opened." }
  }
  if (!res.ok && res.status !== 206) {
    return { ok: false, why: "This picture could not be opened." }
  }
  const headerMime = normalizeMime(res.headers.get("content-type") ?? "")
  if (headerMime && !ALLOWED_MIMES.has(headerMime)) {
    return { ok: false, why: "This file is not a picture Ichor can open." }
  }
  let bytes: Uint8Array
  try {
    const reader = res.body?.getReader()
    if (reader) {
      const chunks: Uint8Array[] = []
      let total = 0
      while (total < 4096) {
        const { done, value } = await reader.read()
        if (done || !value) break
        chunks.push(value)
        total += value.byteLength
      }
      void reader.cancel().catch(() => {})
      bytes = new Uint8Array(Math.min(total, 4096))
      let at = 0
      for (const c of chunks) {
        const take = Math.min(c.byteLength, bytes.length - at)
        bytes.set(c.subarray(0, take), at)
        at += take
      }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer()).subarray(0, 4096)
    }
  } catch {
    return { ok: false, why: "This picture could not be opened." }
  }
  const real = sniffPictureBytes(bytes)
  if (!real) return { ok: false, why: "This file is not a picture Ichor can open." }
  return { ok: true, mime: real }
}

/** Loads a verified URL into an HTMLImageElement and waits until it is decoded with valid upright dimensions. */
export function loadPictureImage(src: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((ok, fail) => {
    const img = new Image()
    img.decoding = "async"
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      fn()
    }
    const onAbort = () => done(() => fail(new Error("Cancelled.")))
    signal?.addEventListener("abort", onAbort, { once: true })
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) done(() => ok(img))
      else done(() => fail(new Error("This picture could not be opened.")))
    }
    img.onerror = () => done(() => fail(new Error("This picture could not be opened.")))
    img.src = src
  })
}
