/** Pure HTTP compression, strong ETag / 304 negotiation, and precompression helpers. */
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib"

const MIN_COMPRESS_BYTES = 256
const LARGE_ASSET_BYTES = 2 * 1024 * 1024

export type Encoding = "br" | "gzip"

export type Precompressed = {
  etag: string
  br?: Uint8Array
  gz?: Uint8Array
}

export type ServePrecompressedOptions = {
  raw: Uint8Array | Blob
  type: string
  cache: string
  etag?: string
  br?: Uint8Array
  gz?: Uint8Array
  extraHeaders?: Record<string, string>
}

const ALREADY_COMPRESSED_EXACT = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/gif",
  "font/woff2",
  "application/zip",
  "application/gzip",
  "application/pdf",
  "application/octet-stream",
])

const COMPRESSIBLE_EXACT = new Set([
  "application/javascript",
  "text/javascript",
  "application/json",
  "application/manifest+json",
  "image/svg+xml",
  "application/xml",
])

function baseContentType(contentType: string): string {
  const semi = contentType.indexOf(";")
  return (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
}

/** Returns true for text/code/JSON/SVG/XML types worth compressing; false for already-compressed/binary media. */
export function isCompressibleType(contentType: string): boolean {
  const ct = baseContentType(contentType)
  if (!ct) return false
  if (ALREADY_COMPRESSED_EXACT.has(ct)) return false
  if (ct.startsWith("audio/") || ct.startsWith("video/")) return false
  if (ct.startsWith("text/")) return true
  return COMPRESSIBLE_EXACT.has(ct)
}

function parseAcceptEncoding(header: string | null): Map<string, number> {
  const prefs = new Map<string, number>()
  if (!header) return prefs
  for (const rawPart of header.split(",")) {
    const part = rawPart.trim().toLowerCase()
    if (!part) continue
    const [rawName, ...params] = part.split(";")
    const name = rawName?.trim()
    if (!name) continue
    let q = 1
    let valid = true
    for (const p of params) {
      const eq = p.indexOf("=")
      if (eq === -1) continue
      const k = p.slice(0, eq).trim()
      if (k !== "q") continue
      const v = p.slice(eq + 1).trim()
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(v)) {
        valid = false
        break
      }
      q = Number(v)
    }
    if (!valid) continue
    const prev = prefs.get(name)
    if (prev === undefined || q < prev) prefs.set(name, q)
  }
  return prefs
}

function encodingQuality(prefs: Map<string, number>, name: Encoding): number {
  const explicit = prefs.get(name)
  if (explicit !== undefined) return explicit
  return prefs.get("*") ?? 0
}

/** Parses `Accept-Encoding` with q-values. Prefers `br` over `gzip` on ties; respects `q=0`. */
export function pickEncoding(acceptEncoding: string | null): Encoding | null {
  const prefs = parseAcceptEncoding(acceptEncoding)
  if (!prefs.size) return null
  const brQ = encodingQuality(prefs, "br")
  const gzQ = encodingQuality(prefs, "gzip")
  if (brQ <= 0 && gzQ <= 0) return null
  if (brQ >= gzQ && brQ > 0) return "br"
  return gzQ > 0 ? "gzip" : null
}

/** Strong ETag derived from the first 24 hex characters of SHA-256. */
export function makeEtag(bytes: Uint8Array): string {
  const hex = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 24)
  return `"${hex}"`
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") || tag.startsWith("w/") ? tag.slice(2) : tag
}

/** RFC 9110 weak comparison for `If-None-Match` against an ETag (supports `*`, lists, and `W/` prefixes). */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch || !etag) return false
  const target = stripWeak(etag.trim())
  for (const rawPart of ifNoneMatch.split(",")) {
    const candidate = rawPart.trim()
    if (!candidate) continue
    if (candidate === "*") return true
    if (stripWeak(candidate) === target) return true
  }
  return false
}

function mergeVary(existing: string | null, add: string): string {
  const parts: string[] = []
  const seen = new Set<string>()
  if (existing) {
    for (const raw of existing.split(",")) {
      const p = raw.trim()
      if (!p) continue
      const key = p.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      parts.push(p)
    }
  }
  if (!seen.has(add.toLowerCase())) parts.push(add)
  return parts.join(", ")
}

function brotliCompress(bytes: Uint8Array, quality: number): Uint8Array {
  const out = brotliCompressSync(bytes, {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
    },
  })
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

function gzipCompress(bytes: Uint8Array, level: number): Uint8Array {
  const out = gzipSync(bytes, { level })
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

/**
 * Computes a strong ETag and (for compressible assets >= 256 B) precomputes Brotli
 * (quality 11, or 6 for assets > 2 MB) and Gzip (level 9), keeping each only when strictly smaller.
 */
export function precompress(bytes: Uint8Array, contentType: string): Precompressed {
  const etag = makeEtag(bytes)
  if (!isCompressibleType(contentType) || bytes.byteLength < MIN_COMPRESS_BYTES) {
    return { etag }
  }
  const brQuality = bytes.byteLength > LARGE_ASSET_BYTES ? 6 : 11
  const brCandidate = brotliCompress(bytes, brQuality)
  const gzCandidate = gzipCompress(bytes, 9)
  const out: Precompressed = { etag }
  if (brCandidate.byteLength < bytes.byteLength) out.br = brCandidate
  if (gzCandidate.byteLength < bytes.byteLength) out.gz = gzCandidate
  return out
}

function chooseVariant(
  acceptEncoding: string | null,
  br?: Uint8Array,
  gz?: Uint8Array,
): { encoding: Encoding; bytes: Uint8Array } | null {
  if (!br && !gz) return null
  const prefs = parseAcceptEncoding(acceptEncoding)
  if (!prefs.size) return null
  const brQ = br ? encodingQuality(prefs, "br") : 0
  const gzQ = gz ? encodingQuality(prefs, "gzip") : 0
  if (brQ <= 0 && gzQ <= 0) return null
  if (brQ >= gzQ && br) return { encoding: "br", bytes: br }
  if (gz) return { encoding: "gzip", bytes: gz }
  return null
}

/**
 * Serves a static/precompressed asset with ETag/304 negotiation, `br`/`gzip` selection,
 * `Vary: Accept-Encoding` merging, accurate `content-length`, and clean `HEAD` support.
 */
export function servePrecompressed(req: Request, opts: ServePrecompressedOptions): Response {
  const headers = new Headers()
  if (opts.extraHeaders) {
    for (const [k, v] of Object.entries(opts.extraHeaders)) headers.set(k, v)
  }
  headers.set("cache-control", opts.cache)
  if (opts.etag) headers.set("etag", opts.etag)

  const hasCompressed = Boolean(opts.br || opts.gz)
  if (hasCompressed) {
    headers.set("vary", mergeVary(headers.get("vary"), "Accept-Encoding"))
  }

  const isHead = req.method === "HEAD"
  if (opts.etag && (req.method === "GET" || isHead) && etagMatches(req.headers.get("if-none-match"), opts.etag)) {
    headers.delete("content-type")
    headers.delete("content-encoding")
    headers.delete("content-length")
    return new Response(null, { status: 304, headers })
  }

  headers.set("content-type", opts.type)
  const chosen = chooseVariant(req.headers.get("accept-encoding"), opts.br, opts.gz)
  if (chosen) {
    headers.set("content-encoding", chosen.encoding)
    headers.set("content-length", String(chosen.bytes.byteLength))
    return new Response(isHead ? null : (chosen.bytes as BodyInit), { status: 200, headers })
  }

  const rawLen = opts.raw instanceof Uint8Array ? opts.raw.byteLength : opts.raw.size
  headers.set("content-length", String(rawLen))
  return new Response(isHead ? null : (opts.raw as BodyInit), { status: 200, headers })
}

/**
 * Compresses dynamic compressible responses (JSON/text >= 256 B) with low-latency
 * Brotli (q=4) or Gzip (level 6). Skips non-200, HEAD, Range, SSE, already-encoded, and small bodies.
 */
export async function compressResponse(req: Request, res: Response): Promise<Response> {
  if (req.method === "HEAD") return res
  if (res.status !== 200) return res
  if (req.headers.has("range")) return res
  if (res.headers.has("content-encoding")) return res
  if (!res.body) return res

  const ct = res.headers.get("content-type") ?? ""
  if (baseContentType(ct) === "text/event-stream" || !isCompressibleType(ct)) return res

  const enc = pickEncoding(req.headers.get("accept-encoding"))
  if (!enc) return res

  const clHeader = res.headers.get("content-length")
  if (clHeader !== null && /^\d+$/.test(clHeader) && Number(clHeader) < MIN_COMPRESS_BYTES) {
    return res
  }

  const raw = new Uint8Array(await res.arrayBuffer())
  const headers = new Headers(res.headers)
  if (raw.byteLength < MIN_COMPRESS_BYTES) {
    return new Response(raw as BodyInit, { status: res.status, statusText: res.statusText, headers })
  }

  const compressed = enc === "br" ? brotliCompress(raw, 4) : gzipCompress(raw, 6)
  headers.set("vary", mergeVary(headers.get("vary"), "Accept-Encoding"))
  if (compressed.byteLength < raw.byteLength) {
    headers.set("content-encoding", enc)
    headers.set("content-length", String(compressed.byteLength))
    return new Response(compressed as BodyInit, { status: res.status, statusText: res.statusText, headers })
  }
  headers.set("content-length", String(raw.byteLength))
  return new Response(raw as BodyInit, { status: res.status, statusText: res.statusText, headers })
}
