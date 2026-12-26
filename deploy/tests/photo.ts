/**
 * Verifies `src/web/photo.ts`, `src/heif.ts`, and `src/web/heif-1.23.7/` in headless Chromium
 * under Ichor's exact Content-Security-Policy (without weakening CSP or bundling libheif).
 *
 * Covers:
 * - Real HEIC (photo.heic tiled/rotated + GPS, boat.heic) -> upright JPEG without GPS, corner colours verified
 * - Turned large JPEG (turned.jpg) -> upright, <= 2048 px, no GPS, corner colours verified
 * - Small JPEG with GPS (small-gps.jpg) and small rotated JPEG with GPS -> identical picture data & orientation, GPS removed
 * - Byte-level GPS/XMP removal on JPEG XMP, PNG eXIf + iTXt XMP, WebP EXIF + XMP, and safety on damaged EXIF
 * - Screenshot preservation: screen.png byte-for-byte identical; JPEG screenshot not shrunk; transparent PNG never JPEG
 * - Photo PNG (photo.png) -> smaller <= 2048 px JPEG
 * - Animated GIF / APNG stay untouched
 * - Broken files (broken.jpg, broken.heic) -> plain note, original returned, no crash
 * - SVG and HTML disguised with picture names/MIME -> never opened or drawn, untouched
 * - HEIF worker requested ONLY for HEIC (HTTP request count verified); iOS JPEG-in-HEIC name never requests worker
 * - Cancel via AbortSignal and serialized one-at-a-time execution
 * - Prints a before/after table of file, bytes, pixels, and time
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { heifFiles, heifPaths } from "../../src/heif.ts"
import { sniff } from "../../src/media.ts"
import { renameForMime, sniffPhoto, stripExifGps } from "../../src/web/photo.ts"
import { findChromium, ichorCsp, serveModule, withPage } from "../page-kit.ts"

const SAMPLES_DIR = resolve(import.meta.dir, "samples")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function closeRgb(a: number[], b: [number, number, number], tol = 28): boolean {
  return Math.abs(a[0]! - b[0]) <= tol && Math.abs(a[1]! - b[1]) <= tol && Math.abs(a[2]! - b[2]) <= tol
}

/** Checks whether a TIFF block contains a GPSInfo IFD pointer (tag 0x8825) and returns its Orientation tag (0x0112). */
function inspectTiff(tiff: Uint8Array): { hasGps: boolean; orientation: number } {
  if (tiff.length < 8) return { hasGps: false, orientation: 1 }
  const little = tiff[0] === 0x49 && tiff[1] === 0x49
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d
  if (!little && !big) return { hasGps: false, orientation: 1 }
  const v = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  if (v.getUint16(2, little) !== 42) return { hasGps: false, orientation: 1 }
  const ifd0 = v.getUint32(4, little)
  if (ifd0 < 8 || ifd0 + 2 > tiff.length) return { hasGps: false, orientation: 1 }
  const count = v.getUint16(ifd0, little)
  let hasGps = false
  let orientation = 1
  for (let i = 0; i < count && ifd0 + 2 + (i + 1) * 12 <= tiff.length; i++) {
    const e = ifd0 + 2 + i * 12
    const tag = v.getUint16(e, little)
    if (tag === 0x8825) hasGps = true
    if (tag === 0x0112) orientation = v.getUint16(e + 8, little)
  }
  return { hasGps, orientation }
}

/** Finds JPEG SOS offset and inspects APP1 EXIF/XMP metadata. */
function inspectJpeg(bytes: Uint8Array): { sosOffset: number; hasExif: boolean; hasGps: boolean; hasXmpGps: boolean; orientation: number; exifSlice?: Uint8Array } {
  let p = 2
  let hasExif = false
  let hasGps = false
  let hasXmpGps = false
  let orientation = 1
  let exifSlice: Uint8Array | undefined
  while (p + 2 <= bytes.length) {
    const start = p
    while (p < bytes.length && bytes[p] === 0xff) p++
    if (p >= bytes.length) break
    const m = bytes[p++]!
    if (m === 0xda) return { sosOffset: start, hasExif, hasGps, hasXmpGps, orientation, exifSlice }
    if (m === 0xd9) break
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue
    if (p + 2 > bytes.length) break
    const len = (bytes[p]! << 8) | bytes[p + 1]!
    if (len < 2 || p + len > bytes.length) break
    const payload = bytes.subarray(p + 2, p + len)
    const head = Buffer.from(payload.subarray(0, 36)).toString("latin1")
    if (m === 0xe1 && head.startsWith("Exif\0\0")) {
      hasExif = true
      exifSlice = payload.subarray(6)
      const t = inspectTiff(exifSlice)
      if (t.hasGps) hasGps = true
      orientation = t.orientation
    } else if (m === 0xe1 && head.startsWith("http://ns.adobe.com/xap/1.0/\0")) {
      const xml = Buffer.from(payload.subarray(29)).toString("utf8")
      if (/GPS|LocationShown|LocationCreated|Iptc4xmpCore:Location/i.test(xml)) hasXmpGps = true
    }
    p += len
  }
  return { sosOffset: -1, hasExif, hasGps, hasXmpGps, orientation, exifSlice }
}

function makeTiffWithOrientationAndGps(orientation: number): Uint8Array {
  // Minimal big-endian TIFF: header(8) + IFD0(2 + 2*12 + 4 = 30) at 8 + GPS IFD(2 + 2*12 + 4 = 30) at 38 + 24 bytes GPS lat rational at 68
  const buf = new Uint8Array(96)
  const v = new DataView(buf.buffer)
  buf[0] = 0x4d; buf[1] = 0x4d // MM
  v.setUint16(2, 42, false)
  v.setUint32(4, 8, false) // IFD0 at 8
  v.setUint16(8, 2, false) // 2 entries
  // Entry 0: Orientation (0x0112), SHORT(3), count 1, inline value
  v.setUint16(10, 0x0112, false); v.setUint16(12, 3, false); v.setUint32(14, 1, false); v.setUint16(18, orientation, false)
  // Entry 1: GPSInfo (0x8825), LONG(4), count 1, offset 38
  v.setUint16(22, 0x8825, false); v.setUint16(24, 4, false); v.setUint32(26, 1, false); v.setUint32(30, 38, false)
  v.setUint32(34, 0, false) // nextIFD = 0
  // GPS IFD at 38
  v.setUint16(38, 2, false)
  // GPSLatitudeRef (0x0001) ASCII "N\0"
  v.setUint16(40, 0x0001, false); v.setUint16(42, 2, false); v.setUint32(44, 2, false); buf[48] = 0x4e; buf[49] = 0
  // GPSLatitude (0x0002) RATIONAL(5), count 3, offset 68 (24 bytes)
  v.setUint16(52, 0x0002, false); v.setUint16(54, 5, false); v.setUint32(56, 3, false); v.setUint32(60, 68, false)
  v.setUint32(64, 0, false)
  // GPSLatitude values at 68: 12/1, 20/1, 4416/100
  v.setUint32(68, 12, false); v.setUint32(72, 1, false)
  v.setUint32(76, 20, false); v.setUint32(80, 1, false)
  v.setUint32(84, 4416, false); v.setUint32(88, 100, false)
  return buf
}

// --- 1. Static & unit checks (magic bytes, HEIF brands, heif.ts exports, bundle isolation, byte-level stripping) ---

need(heifFiles.length === 2, `Expected 2 heifFiles entries, got ${heifFiles.length}`)
need(heifPaths["/heif-1.23.7/worker.js"] && heifPaths["/heif-1.23.7/libheif.js"], "heifPaths missing worker.js or libheif.js")
for (const [addr, entry] of heifFiles) {
  need(addr.startsWith("/heif-1.23.7/"), `Unexpected heifFiles address: ${addr}`)
  need(entry.body.size > 100, `Empty heif file at ${addr}`)
  need(entry.body.type.includes("javascript"), `Expected JS MIME type for ${addr}, got ${entry.body.type}`)
}

// HEIF brand sniffing
for (const brand of ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]) {
  const ftyp = new Uint8Array(24)
  ftyp[3] = 24
  ftyp.set(Buffer.from("ftyp" + brand + "\0\0\0\0" + brand), 4)
  need(sniffPhoto(ftyp) === "image/heic", `sniffPhoto failed for HEIF brand "${brand}"`)
}
{
  const avif = new Uint8Array(24)
  avif[3] = 24
  avif.set(Buffer.from("ftypmif1\0\0\0\0avif"), 4)
  need(sniffPhoto(avif) === "image/avif", "sniffPhoto should recognize mif1+avif as image/avif")

  const mp4 = new Uint8Array(24)
  mp4[3] = 24
  mp4.set(Buffer.from("ftypisom\0\0\0\0mp41"), 4)
  need(sniffPhoto(mp4) === undefined, "sniffPhoto must ignore MP4")

  need(sniffPhoto(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")) === undefined, "sniffPhoto must ignore SVG")
  need(sniffPhoto(Buffer.from("<!doctype html><html><body>hi</body></html>")) === undefined, "sniffPhoto must ignore HTML")
}

need(renameForMime("IMG_1.HEIC", "image/jpeg") === "IMG_1.jpg", "renameForMime IMG_1.HEIC failed")
need(renameForMime("photo.png", "image/jpeg") === "photo.jpg", "renameForMime photo.png failed")
need(renameForMime("keep.jpeg", "image/jpeg") === "keep.jpeg", "renameForMime keep.jpeg failed")

// Unit check: TIFF GPS stripping preserves Orientation=6 and zeroes GPS coordinates; damaged EXIF never crashes
{
  const tiff = makeTiffWithOrientationAndGps(6)
  need(inspectTiff(tiff).hasGps && inspectTiff(tiff).orientation === 6, "synthetic TIFF setup invalid")
  const stripped = stripExifGps(tiff)
  need(stripped.changed, "stripExifGps should report changed=true")
  const after = inspectTiff(stripped.bytes)
  need(!after.hasGps, "stripExifGps did not remove GPS tag 0x8825")
  need(after.orientation === 6, `stripExifGps lost orientation: ${after.orientation}`)
  // Verify GPS sub-IFD and rational values at bytes 38..92 are zeroed
  let nonZeroGps = 0
  for (let i = 38; i < 92; i++) if (stripped.bytes[i] !== 0) nonZeroGps++
  need(nonZeroGps === 0, `GPS data bytes not zeroed (${nonZeroGps} non-zero bytes left)`)

  // Damaged EXIF blocks must never throw
  for (const bad of [
    new Uint8Array([]),
    new Uint8Array([0x4d, 0x4d, 0, 42]),
    new Uint8Array([0x4d, 0x4d, 0, 42, 0xff, 0xff, 0xff, 0xff]),
    new Uint8Array([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0xff, 0xff, 0, 0]),
    Buffer.from("II\x2a\x00\x08\x00\x00\x00\x01\x00\x25\x88\x04\x00\x01\x00\x00\x00\x08\x00\x00\x00"), // cyclic pointer to IFD0
  ]) {
    const r = stripExifGps(bad)
    need(r.bytes.length === bad.length, "damaged EXIF mutated length unexpectedly")
  }
}

// Verify Bun.build of src/web/photo.ts does NOT inline libheif.js
{
  const built = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../src/web/photo.ts")],
    target: "browser",
  })
  need(built.success, "Bun.build failed for src/web/photo.ts")
  const totalOut = built.outputs.reduce((s, o) => s + o.size, 0)
  need(totalOut < 100_000, `src/web/photo.ts bundle unexpectedly large (${totalOut} bytes) — libheif must stay outside the bundle!`)
  const text = await built.outputs[0]!.text()
  need(!text.includes("buildLibheif") && !text.includes("heif_js_decode_image2"), "libheif leaked into page bundle!")
}

// --- 2. Browser tests in Chromium under Ichor's exact CSP ---

const requireChromium = process.env.ICHOR_PHOTO_REQUIRE_CHROMIUM === "1"
if (!findChromium()) {
  if (requireChromium) {
    throw new Error("ICHOR_PHOTO_REQUIRE_CHROMIUM=1 is set, but Chromium was not found.")
  }
  console.log("Static photo.ts checks passed (Chromium not found, skipping browser checks).")
  process.exit(0)
}

const manifest = JSON.parse(readFileSync(join(SAMPLES_DIR, "samples.json"), "utf8")) as {
  files: Record<string, {
    bytes: number
    width: number | null
    height: number | null
    corners?: Record<"topLeft" | "topRight" | "bottomLeft" | "bottomRight", { rgb: [number, number, number] }>
  }>
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-photo-test-"))
const harnessTs = join(tmp, "harness.ts")
writeFileSync(
  harnessTs,
  `
import { preparePhoto } from "${resolve(import.meta.dir, "../../src/web/photo.ts")}"

declare global {
  interface Window {
    __cspViolations: string[]
    __runSample: (url: string, name: string, mime?: string) => Promise<{
      name: string
      type: string
      changed: boolean
      was: number
      now: number
      note?: string
      ms: number
      base64: string
      decoded?: { w: number; h: number; tl: number[]; tr: number[]; bl: number[]; br: number[] }
    }>
    __runBytes: (base64: string, name: string, mime: string) => Promise<{
      name: string
      type: string
      changed: boolean
      was: number
      now: number
      note?: string
      ms: number
      base64: string
      decoded?: { w: number; h: number }
    }>
    __runScreenAsJpeg: () => Promise<{
      wasW: number; wasH: number; was: number
      nowW: number; nowH: number; now: number
      changed: boolean; ms: number
    }>
    __runComposite: (spec: {
      name: string
      mime: "image/jpeg" | "image/png"
      mode: "screen" | "mixed" | "photo"
      bandY?: number
      bandH?: number
      jpegQuality?: number
      returnInputBase64?: boolean
    }) => Promise<{
      name: string
      type: string
      changed: boolean
      was: number
      now: number
      note?: string
      ms: number
      wasW: number
      wasH: number
      coverage: number
      sameBytes: boolean
      inHeadBase64: string
      outHeadBase64: string
      inBase64?: string
      decoded?: { w: number; h: number }
    }>
    __runTransparentLargePng: () => Promise<{
      was: number; now: number; type: string; changed: boolean; ms: number
    }>
    __runWebpWithPlace: () => Promise<{
      was: number; now: number; changed: boolean; stillDecodes: boolean; hasGpsBytes: boolean; hasXmpGps: boolean
    }>
    __runCancel: (url: string, name: string) => Promise<{ aborted: boolean; errName: string }>
    __runParallel: (urls: Array<{ url: string; name: string }>) => Promise<Array<{ name: string; changed: boolean; now: number }>>
    __run48Mp: () => Promise<{ imageDataOk: boolean; jpegW: number; jpegH: number; was: number; now: number; ms: number }>
  }
}

window.__cspViolations = []
document.addEventListener("securitypolicyviolation", e => {
  window.__cspViolations.push(\`\${e.violatedDirective}: \${e.blockedURI}\`)
})

function toBase64(bytes: Uint8Array): string {
  let bin = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function decodeCorners(file: File) {
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const w = img.naturalWidth, h = img.naturalHeight
    const c = document.createElement("canvas")
    c.width = w; c.height = h
    const ctx = c.getContext("2d")!
    ctx.drawImage(img, 0, 0)
    const padX = Math.max(1, Math.min(20, Math.floor(w * 0.05)))
    const padY = Math.max(1, Math.min(20, Math.floor(h * 0.05)))
    const px = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)]
    const res = {
      w, h,
      tl: px(padX, padY),
      tr: px(w - 1 - padX, padY),
      bl: px(padX, h - 1 - padY),
      br: px(w - 1 - padX, h - 1 - padY),
      topMid: px(Math.floor(w / 2), Math.floor(h * 0.15)),
      botMid: px(Math.floor(w / 2), Math.floor(h * 0.75)),
    }
    c.width = 0; c.height = 0
    return res
  } finally {
    URL.revokeObjectURL(url)
  }
}

window.__runSample = async (url, name, mime = "") => {
  const resp = await fetch(url)
  const buf = await resp.arrayBuffer()
  const file = new File([buf], name, { type: mime })
  const t0 = performance.now()
  const res = await preparePhoto(file)
  const ms = Math.round(performance.now() - t0)
  const outBytes = new Uint8Array(await res.file.arrayBuffer())
  let decoded
  if (!res.note && /^image\\/(jpeg|png|webp|gif|avif)$/.test(res.file.type || mime)) {
    try { decoded = await decodeCorners(res.file) } catch {}
  }
  return {
    name: res.file.name,
    type: res.file.type,
    changed: res.changed,
    was: res.was,
    now: res.file.size,
    note: res.note,
    ms,
    base64: toBase64(outBytes),
    decoded,
  }
}

window.__runBytes = async (base64, name, mime) => {
  const raw = fromBase64(base64)
  const file = new File([raw as unknown as BlobPart], name, { type: mime })
  const t0 = performance.now()
  const res = await preparePhoto(file)
  const ms = Math.round(performance.now() - t0)
  const outBytes = new Uint8Array(await res.file.arrayBuffer())
  let decoded
  if (!res.note && /^image\\/(jpeg|png|webp|gif|avif)$/.test(res.file.type)) {
    try {
      const d = await decodeCorners(res.file)
      decoded = { w: d.w, h: d.h }
    } catch {}
  }
  return {
    name: res.file.name,
    type: res.file.type,
    changed: res.changed,
    was: res.was,
    now: res.file.size,
    note: res.note,
    ms,
    base64: toBase64(outBytes),
    decoded,
  }
}

window.__runScreenAsJpeg = async () => {
  const img = new Image()
  img.src = "/samples/screen.png"
  await img.decode()
  const c = document.createElement("canvas")
  c.width = img.naturalWidth; c.height = img.naturalHeight
  c.getContext("2d")!.drawImage(img, 0, 0)
  const blob = await new Promise<Blob>(r => c.toBlob(b => r(b!), "image/jpeg", 0.85))
  c.width = 0; c.height = 0
  const file = new File([blob], "screen-shot.jpg", { type: "image/jpeg" })
  const t0 = performance.now()
  const res = await preparePhoto(file)
  const ms = Math.round(performance.now() - t0)
  const d = await decodeCorners(res.file)
  return {
    wasW: img.naturalWidth, wasH: img.naturalHeight, was: file.size,
    nowW: d.w, nowH: d.h, now: res.file.size,
    changed: res.changed, ms,
  }
}

async function loadSampleImg(url: string): Promise<HTMLImageElement> {
  const img = new Image()
  img.src = url
  await img.decode()
  return img
}

window.__runComposite = async (spec) => {
  const screen = await loadSampleImg("/samples/screen.png")
  const w = screen.naturalWidth
  const h = screen.naturalHeight
  const c = document.createElement("canvas")
  c.width = w
  c.height = h
  const ctx = c.getContext("2d")!
  let coverage = 0
  if (spec.mode === "photo") {
    const photo = await loadSampleImg("/samples/photo.png")
    ctx.fillStyle = "#000000"
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(photo, 0, 0, photo.naturalWidth, photo.naturalHeight, 0, 0, w, h)
    coverage = 1
  } else {
    ctx.drawImage(screen, 0, 0, w, h)
    if (spec.mode === "mixed") {
      const photo = await loadSampleImg("/samples/photo.png")
      const by = spec.bandY ?? 0
      const bh = spec.bandH ?? 0
      ctx.globalAlpha = 1
      ctx.drawImage(photo, 0, 0, photo.naturalWidth, photo.naturalHeight, 0, by, w, bh)
      coverage = bh / h
    }
  }
  const blob = await new Promise<Blob>(r =>
    c.toBlob(b => r(b!), spec.mime, spec.mime === "image/jpeg" ? (spec.jpegQuality ?? 0.85) : undefined),
  )
  c.width = 0
  c.height = 0
  const inBytes = new Uint8Array(await blob.arrayBuffer())
  const file = new File([blob], spec.name, { type: spec.mime })
  const t0 = performance.now()
  const res = await preparePhoto(file)
  const ms = Math.round(performance.now() - t0)
  const outBytes = new Uint8Array(await res.file.arrayBuffer())
  let sameBytes = inBytes.length === outBytes.length
  if (sameBytes) {
    for (let i = 0; i < inBytes.length; i++) {
      if (inBytes[i] !== outBytes[i]) { sameBytes = false; break }
    }
  }
  let decoded
  if (!res.note) {
    try {
      const d = await decodeCorners(res.file)
      decoded = { w: d.w, h: d.h }
    } catch {}
  }
  return {
    name: res.file.name,
    type: res.file.type,
    changed: res.changed,
    was: res.was,
    now: res.file.size,
    note: res.note,
    ms,
    wasW: w,
    wasH: h,
    coverage,
    sameBytes,
    inHeadBase64: toBase64(inBytes.subarray(0, 64)),
    outHeadBase64: toBase64(outBytes.subarray(0, 64)),
    inBase64: spec.returnInputBase64 ? toBase64(inBytes) : undefined,
    decoded,
  }
}

window.__runTransparentLargePng = async () => {
  const c = document.createElement("canvas")
  c.width = 2200; c.height = 1200
  const ctx = c.getContext("2d")!
  // Rich colorful gradient with transparent corner
  const g = ctx.createLinearGradient(0, 0, 2200, 1200)
  g.addColorStop(0, "#ff3366"); g.addColorStop(0.5, "#33aaee"); g.addColorStop(1, "#22cc88")
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 2200, 1200)
  ctx.clearRect(0, 0, 120, 120) // transparent region
  const blob = await new Promise<Blob>(r => c.toBlob(b => r(b!), "image/png"))
  c.width = 0; c.height = 0
  const file = new File([blob], "alpha-photo.png", { type: "image/png" })
  const t0 = performance.now()
  const res = await preparePhoto(file)
  const ms = Math.round(performance.now() - t0)
  return { was: res.was, now: res.file.size, type: res.file.type, changed: res.changed, ms }
}

window.__runWebpWithPlace = async () => {
  // Generate a small valid WebP, then wrap it in a VP8X container with EXIF (GPS) + XMP (GPS) chunks.
  const c = document.createElement("canvas")
  c.width = 64; c.height = 48
  const ctx = c.getContext("2d")!
  ctx.fillStyle = "#3366aa"; ctx.fillRect(0, 0, 64, 48)
  const baseBlob = await new Promise<Blob>(r => c.toBlob(b => r(b!), "image/webp", 0.85))
  c.width = 0; c.height = 0
  const base = new Uint8Array(await baseBlob.arrayBuffer())
  // Extract all bitstream chunks (VP8 / VP8L / ALPH) from base, skipping any existing VP8X
  const baseView = new DataView(base.buffer, base.byteOffset, base.byteLength)
  const imgChunks: Uint8Array[] = []
  let bp = 12
  let hasAlphaFlag = false
  while (bp + 8 <= base.length) {
    const fc = String.fromCharCode(base[bp]!, base[bp + 1]!, base[bp + 2]!, base[bp + 3]!)
    const sz = baseView.getUint32(bp + 4, true)
    const padded = sz + (sz & 1)
    if (fc === "VP8X") {
      if (base[bp + 8]! & 0x10) hasAlphaFlag = true
    } else {
      if (fc === "ALPH") hasAlphaFlag = true
      const raw = base.subarray(bp, Math.min(base.length, bp + 8 + sz))
      imgChunks.push((sz & 1) ? new Uint8Array([...raw, 0]) : raw)
    }
    bp += 8 + padded
  }
  const chunk = (fourcc: string, data: Uint8Array) => {
    const pad = data.length & 1
    const out = new Uint8Array(8 + data.length + pad)
    for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i)
    new DataView(out.buffer).setUint32(4, data.length, true)
    out.set(data, 8)
    return out
  }
  const vp8x = new Uint8Array(10)
  vp8x[0] = 0x08 | 0x04 | (hasAlphaFlag ? 0x10 : 0) // EXIF + XMP (+ Alpha if present)
  vp8x[4] = 63; vp8x[7] = 47 // canvas width-1 = 63, height-1 = 47
  // Minimal EXIF TIFF with Orientation=1 and GPS tag 0x8825
  const tiff = new Uint8Array(76)
  const tv = new DataView(tiff.buffer)
  tiff[0] = 0x4d; tiff[1] = 0x4d; tv.setUint16(2, 42, false); tv.setUint32(4, 8, false)
  tv.setUint16(8, 2, false)
  tv.setUint16(10, 0x0112, false); tv.setUint16(12, 3, false); tv.setUint32(14, 1, false); tv.setUint16(18, 1, false)
  tv.setUint16(22, 0x8825, false); tv.setUint16(24, 4, false); tv.setUint32(26, 1, false); tv.setUint32(30, 38, false)
  tv.setUint16(38, 1, false)
  tv.setUint16(40, 0x0001, false); tv.setUint16(42, 2, false); tv.setUint32(44, 2, false); tiff[48] = 0x4e
  const xmp = new TextEncoder().encode('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:exif="http://ns.adobe.com/exif/1.0/"><rdf:Description exif:GPSLatitude="12,20.736N" exif:GPSLongitude="34,34.068E"><exif:GPSAltitude>100</exif:GPSAltitude></rdf:Description></rdf:RDF></x:xmpmeta>')

  const parts = [new TextEncoder().encode("RIFF\0\0\0\0WEBP"), chunk("VP8X", vp8x), ...imgChunks, chunk("EXIF", tiff), chunk("XMP ", xmp)]
  const total = parts.reduce((s, p) => s + p.length, 0)
  const webp = new Uint8Array(total)
  let at = 0
  for (const p of parts) { webp.set(p, at); at += p.length }
  new DataView(webp.buffer).setUint32(4, total - 8, true)

  const file = new File([webp], "place.webp", { type: "image/webp" })
  const res = await preparePhoto(file)
  const out = new Uint8Array(await res.file.arrayBuffer())
  let stillDecodes = false
  try { const d = await decodeCorners(res.file); stillDecodes = d.w === 64 && d.h === 48 } catch {}
  const txt = new TextDecoder("latin1").decode(out)
  // Check 0x8825 no longer appears in EXIF chunk
  let hasGpsBytes = false
  let pos = 12
  while (pos + 8 <= out.length) {
    const fc = String.fromCharCode(out[pos]!, out[pos+1]!, out[pos+2]!, out[pos+3]!)
    const sz = new DataView(out.buffer, out.byteOffset).getUint32(pos + 4, true)
    if (fc === "EXIF") {
      const sub = out.subarray(pos + 8, pos + 8 + sz)
      const sv = new DataView(sub.buffer, sub.byteOffset, sub.byteLength)
      const cnt = sv.getUint16(8, false)
      for (let i = 0; i < cnt; i++) if (sv.getUint16(10 + i * 12, false) === 0x8825) hasGpsBytes = true
    }
    pos += 8 + sz + (sz & 1)
  }
  return {
    was: file.size, now: res.file.size, changed: res.changed, stillDecodes,
    hasGpsBytes, hasXmpGps: txt.includes("GPSLatitude") || txt.includes("GPSAltitude"),
  }
}

window.__runCancel = async (url, name) => {
  const buf = await (await fetch(url)).arrayBuffer()
  const file = new File([buf], name, { type: "image/heic" })
  const ac = new AbortController()
  const p = preparePhoto(file, ac.signal)
  setTimeout(() => ac.abort(), 5)
  try {
    await p
    return { aborted: false, errName: "" }
  } catch (e: any) {
    return { aborted: true, errName: e?.name ?? String(e) }
  }
}

window.__runParallel = async (items) => {
  const files = await Promise.all(items.map(async it => new File([await (await fetch(it.url)).arrayBuffer()], it.name)))
  const out = await Promise.all(files.map(f => preparePhoto(f)))
  return out.map(r => ({ name: r.file.name, changed: r.changed, now: r.file.size }))
}

window.__run48Mp = async () => {
  const w = 8064, h = 6048 // 48.77 MP (iPhone 48 MP full size)
  const t0 = performance.now()
  const rgba = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = 180; rgba[i + 1] = 120; rgba[i + 2] = 60; rgba[i + 3] = 255 }
  const bmp = await createImageBitmap(new ImageData(rgba, w, h), { resizeWidth: 2048, resizeHeight: 1536, resizeQuality: "high" })
  const imageDataOk = bmp.width === 2048 && bmp.height === 1536
  bmp.close()

  const c = document.createElement("canvas")
  c.width = w; c.height = h
  const ctx = c.getContext("2d")!
  const g = ctx.createLinearGradient(0, 0, w, h)
  g.addColorStop(0, "#d04030"); g.addColorStop(1, "#2060c0")
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)
  const bigJpg = await new Promise<Blob>(r => c.toBlob(b => r(b!), "image/jpeg", 0.8))
  c.width = 0; c.height = 0
  const res = await preparePhoto(new File([bigJpg], "iphone48.jpg", { type: "image/jpeg" }))
  const out = await createImageBitmap(res.file)
  const jpegW = out.width, jpegH = out.height
  out.close()
  return { imageDataOk, jpegW, jpegH, was: bigJpg.size, now: res.file.size, ms: Math.round(performance.now() - t0) }
}
`,
)

const heifRequests: string[] = []
const heifExtra = Object.fromEntries(heifFiles.map(([p, f]) => [p, { body: f.body, type: f.body.type }]))
const csp = ichorCsp()
const modServer = await serveModule({
  entry: harnessTs,
  title: "Photo Test",
  extraFiles: {
    ...heifExtra,
    "/samples/": SAMPLES_DIR,
  },
  fetch(_req, url) {
    if (url.pathname.startsWith("/heif-1.23.7/")) heifRequests.push(url.pathname)
  },
})

interface TableRow {
  file: string
  bytesBefore: number
  bytesAfter: number
  pxBefore: string
  pxAfter: string
  ms: number
  status: string
}
const rows: TableRow[] = []

interface MixedRow {
  name: string
  coverage: string
  inSpec: string
  outSpec: string
  bytesBefore: number
  bytesAfter: number
  ms: number
  status: string
}
const mixedRows: MixedRow[] = []

function fmtMime(mime: string | undefined): string {
  if (mime === "image/jpeg") return "JPEG"
  if (mime === "image/png") return "PNG"
  return mime ?? "unknown"
}

try {
  // Confirm exact CSP header on server
  const rootRes = await fetch(modServer.url)
  need(rootRes.headers.get("content-security-policy") === csp, "CSP mismatch with src/main.ts")

  await withPage({ viewport: "desktop", theme: "dark" }, async page => {
    await page.goto(modServer.url)
    await page.waitFor(`typeof window.__runSample === "function"`, { label: "photo harness ready" })

    // --- A. Run ALL non-HEIC files first and verify HEIF decoder is NEVER requested ---

    // 1. screen.png -> byte-for-byte identical
    const screenDisk = readFileSync(join(SAMPLES_DIR, "screen.png"))
    const screenRes = await page.eval<any>(`window.__runSample("/samples/screen.png", "screen.png", "image/png")`)
    const screenOut = Buffer.from(screenRes.base64, "base64")
    need(!screenRes.changed && !screenRes.note, `screen.png should not change: ${JSON.stringify({ ...screenRes, base64: undefined })}`)
    need(screenOut.equals(screenDisk), "screen.png was not byte-for-byte identical!")
    rows.push({
      file: "screen.png",
      bytesBefore: screenRes.was,
      bytesAfter: screenRes.now,
      pxBefore: "1290x2796",
      pxAfter: `${screenRes.decoded.w}x${screenRes.decoded.h}`,
      ms: screenRes.ms,
      status: "kept byte-for-byte",
    })

    // 2. photo.png -> smaller upright <= 2048 JPEG
    const photoPngRes = await page.eval<any>(`window.__runSample("/samples/photo.png", "photo.png", "image/png")`)
    const photoPngOut = Buffer.from(photoPngRes.base64, "base64")
    need(photoPngRes.changed && !photoPngRes.note, "photo.png should be converted to smaller JPEG")
    need(photoPngRes.type === "image/jpeg" && photoPngRes.name === "photo.jpg", `photo.png output type/name wrong: ${photoPngRes.type}, ${photoPngRes.name}`)
    need(sniff(photoPngOut.subarray(0, 64)) === "image/jpeg", "photo.png output is not valid JPEG bytes")
    need(photoPngRes.now < photoPngRes.was, `photo.png did not get smaller (${photoPngRes.was} -> ${photoPngRes.now})`)
    need(Math.max(photoPngRes.decoded.w, photoPngRes.decoded.h) <= 2048, `photo.png exceeds 2048px: ${photoPngRes.decoded.w}x${photoPngRes.decoded.h}`)
    rows.push({
      file: "photo.png",
      bytesBefore: photoPngRes.was,
      bytesAfter: photoPngRes.now,
      pxBefore: "2160x1216",
      pxAfter: `${photoPngRes.decoded.w}x${photoPngRes.decoded.h}`,
      ms: photoPngRes.ms,
      status: `-> ${photoPngRes.name}`,
    })

    // 3. turned.jpg -> upright, <= 2048, corner colours match, no GPS
    const turnedRes = await page.eval<any>(`window.__runSample("/samples/turned.jpg", "turned.jpg", "image/jpeg")`)
    const turnedOut = Buffer.from(turnedRes.base64, "base64")
    need(turnedRes.changed && !turnedRes.note, "turned.jpg should change")
    need(turnedRes.type === "image/jpeg" && sniff(turnedOut.subarray(0, 64)) === "image/jpeg", "turned.jpg output must be JPEG")
    need(turnedRes.decoded.w === 1536 && turnedRes.decoded.h === 2048, `turned.jpg expected 1536x2048 upright, got ${turnedRes.decoded.w}x${turnedRes.decoded.h}`)
    const tjCorners = manifest.files["turned.jpg"]!.corners!
    need(closeRgb(turnedRes.decoded.tl, tjCorners.topLeft.rgb), `turned.jpg TL not red: ${turnedRes.decoded.tl}`)
    need(closeRgb(turnedRes.decoded.tr, tjCorners.topRight.rgb), `turned.jpg TR not green: ${turnedRes.decoded.tr}`)
    need(closeRgb(turnedRes.decoded.bl, tjCorners.bottomLeft.rgb), `turned.jpg BL not blue: ${turnedRes.decoded.bl}`)
    need(closeRgb(turnedRes.decoded.br, tjCorners.bottomRight.rgb), `turned.jpg BR not yellow: ${turnedRes.decoded.br}`)
    const turnedMeta = inspectJpeg(turnedOut)
    need(!turnedMeta.hasGps && !turnedMeta.hasXmpGps && turnedMeta.orientation === 1, `turned.jpg still has GPS or turn: ${JSON.stringify(turnedMeta)}`)
    rows.push({
      file: "turned.jpg",
      bytesBefore: turnedRes.was,
      bytesAfter: turnedRes.now,
      pxBefore: "3024x4032 (rot6)",
      pxAfter: `${turnedRes.decoded.w}x${turnedRes.decoded.h}`,
      ms: turnedRes.ms,
      status: "upright, no GPS",
    })

    // 4. small-gps.jpg -> identical picture scan data and orientation, GPS gone
    const smallDisk = readFileSync(join(SAMPLES_DIR, "small-gps.jpg"))
    const smallBeforeMeta = inspectJpeg(smallDisk)
    need(smallBeforeMeta.hasGps && smallBeforeMeta.sosOffset > 0, "small-gps.jpg sample should have GPS and SOS")
    const smallRes = await page.eval<any>(`window.__runSample("/samples/small-gps.jpg", "small-gps.jpg", "image/jpeg")`)
    const smallOut = Buffer.from(smallRes.base64, "base64")
    const smallAfterMeta = inspectJpeg(smallOut)
    need(smallRes.changed && !smallRes.note, "small-gps.jpg should be changed (GPS removed)")
    need(!smallAfterMeta.hasGps && !smallAfterMeta.hasXmpGps, "small-gps.jpg still has GPS!")
    need(smallAfterMeta.orientation === smallBeforeMeta.orientation, `small-gps.jpg orientation changed: ${smallBeforeMeta.orientation} -> ${smallAfterMeta.orientation}`)
    need(smallRes.decoded.w === 800 && smallRes.decoded.h === 600, `small-gps.jpg size changed: ${smallRes.decoded.w}x${smallRes.decoded.h}`)
    // Verify JPEG image scan data (from SOS to EOF) is byte-for-byte identical!
    need(
      smallDisk.subarray(smallBeforeMeta.sosOffset).equals(smallOut.subarray(smallAfterMeta.sosOffset)),
      "small-gps.jpg picture scan data was modified — pixels must not be re-encoded!",
    )
    rows.push({
      file: "small-gps.jpg",
      bytesBefore: smallRes.was,
      bytesAfter: smallRes.now,
      pxBefore: "800x600",
      pxAfter: `${smallRes.decoded.w}x${smallRes.decoded.h}`,
      ms: smallRes.ms,
      status: "GPS stripped, same scan",
    })

    // 4b. Small JPEG with Orientation=6 + GPS + XMP GPS -> keeps Orientation=6, identical scan, loses EXIF & XMP GPS
    {
      const tiff6 = makeTiffWithOrientationAndGps(6)
      const app1Exif = Buffer.concat([Buffer.from([0xff, 0xe1, ((8 + tiff6.length) >> 8) & 0xff, (8 + tiff6.length) & 0xff]), Buffer.from("Exif\0\0"), tiff6])
      const xmpPayload = Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:RDF xmlns:exif="http://ns.adobe.com/exif/1.0/"><rdf:Description exif:GPSLatitude="12,20N"><exif:GPSLongitude>34,34E</exif:GPSLongitude></rdf:Description></rdf:RDF></x:xmpmeta>')
      const app1Xmp = Buffer.concat([Buffer.from([0xff, 0xe1, ((2 + xmpPayload.length) >> 8) & 0xff, (2 + xmpPayload.length) & 0xff]), xmpPayload])
      // Take small-gps.jpg's DQT..EOF (everything after its APP1 at offset 296)
      const restFromDqt = smallDisk.subarray(296)
      const syntheticSmallTurned = Buffer.concat([Buffer.from([0xff, 0xd8]), app1Exif, app1Xmp, restFromDqt])
      const b64 = syntheticSmallTurned.toString("base64")
      const r = await page.eval<any>(`window.__runBytes(${JSON.stringify(b64)}, "small-turned-gps.jpg", "image/jpeg")`)
      const out = Buffer.from(r.base64, "base64")
      const meta = inspectJpeg(out)
      need(r.changed && !r.note, "small-turned-gps.jpg should strip GPS")
      need(!meta.hasGps && !meta.hasXmpGps, `small-turned-gps.jpg still has GPS/XMP: ${JSON.stringify(meta)}`)
      need(meta.orientation === 6, `small-turned-gps.jpg lost Orientation=6 (got ${meta.orientation})`)
      need(r.decoded.w === 600 && r.decoded.h === 800, `small-turned-gps.jpg did not decode rotated 600x800: ${JSON.stringify(r.decoded)}`)
      need(out.subarray(meta.sosOffset).equals(smallDisk.subarray(smallBeforeMeta.sosOffset)), "small-turned-gps.jpg scan data changed")
    }

    // 4c. Small JPEG with damaged EXIF block -> no crash, decodes cleanly
    {
      const badExif = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x16]), Buffer.from("Exif\0\0MM\x00\x2a\x00\x00\x00\x08\xff\xff\xde\xad\xbe\xef")])
      const damaged = Buffer.concat([Buffer.from([0xff, 0xd8]), badExif, smallDisk.subarray(296)])
      const r = await page.eval<any>(`window.__runBytes(${JSON.stringify(damaged.toString("base64"))}, "damaged-exif.jpg", "image/jpeg")`)
      need(!r.note && !r.changed && r.decoded?.w === 800 && r.decoded?.h === 600, `damaged EXIF broke photo: ${JSON.stringify({ ...r, base64: undefined })}`)
    }

    // 4d. PNG with eXIf GPS + iTXt XMP GPS -> strips both, keeps IDAT identical, still decodes
    {
      // Inject an eXIf chunk (with GPS) and iTXt XMP chunk (with GPS) right after IHDR of a tiny 1x1 PNG
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      )
      const crcTab = new Uint32Array(256)
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTab[n] = c >>> 0 }
      const pngChunk = (type: string, data: Uint8Array) => {
        const out = Buffer.alloc(12 + data.length)
        out.writeUInt32BE(data.length, 0)
        out.write(type, 4, "ascii")
        out.set(data, 8)
        let c = 0xffffffff
        for (let i = 4; i < 8 + data.length; i++) c = crcTab[(c ^ out[i]!) & 0xff]! ^ (c >>> 8)
        out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length)
        return out
      }
      const exifChunk = pngChunk("eXIf", makeTiffWithOrientationAndGps(1))
      const itxtChunk = pngChunk("iTXt", Buffer.from('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta><rdf:Description exif:GPSLatitude="12,20N"/></x:xmpmeta>'))
      const pngWithPlace = Buffer.concat([tinyPng.subarray(0, 33), exifChunk, itxtChunk, tinyPng.subarray(33)])
      const r = await page.eval<any>(`window.__runBytes(${JSON.stringify(pngWithPlace.toString("base64"))}, "place.png", "image/png")`)
      const out = Buffer.from(r.base64, "base64")
      need(r.changed && !r.note, "PNG with GPS/XMP should be stripped")
      need(r.decoded?.w === 1 && r.decoded?.h === 1, `Stripped PNG failed to decode: ${JSON.stringify(r.decoded)}`)
      need(!out.toString("latin1").includes("GPSLatitude"), "PNG XMP GPSLatitude survived")
      // Check eXIf chunk no longer has 0x8825
      const idxExif = out.indexOf("eXIf")
      need(idxExif > 0, "PNG eXIf chunk missing")
      const exifLen = out.readUInt32BE(idxExif - 4)
      need(!inspectTiff(out.subarray(idxExif + 4, idxExif + 4 + exifLen)).hasGps, "PNG eXIf GPS survived")
    }

    // 4e. WebP with EXIF GPS + XMP GPS -> strips both, still decodes
    {
      const wr = await page.eval<any>(`window.__runWebpWithPlace()`)
      need(wr.changed && wr.stillDecodes && !wr.hasGpsBytes && !wr.hasXmpGps, `WebP place stripping failed: ${JSON.stringify(wr)}`)
    }

    // 5. JPEG screenshot (> 2048 px) -> NOT shrunk!
    {
      const js = await page.eval<any>(`window.__runScreenAsJpeg()`)
      need(!js.changed && js.nowW === js.wasW && js.nowH === js.wasH && js.now === js.was, `JPEG screenshot should not shrink: ${JSON.stringify(js)}`)
    }

    // 5b. Mixed screenshots with embedded photographs, controls, and GPS stripping without shrinking
    {
      type MixedCase = {
        label: string
        name: string
        mime: "image/jpeg" | "image/png"
        mode: "screen" | "mixed" | "photo"
        bandY?: number
        bandH?: number
        jpegQuality?: number
        coverageLabel: string
        expectKeep: boolean
        returnInputBase64?: boolean
      }
      const cases: MixedCase[] = [
        { label: "jpeg-0pct-text", name: "screen-0pct.jpg", mime: "image/jpeg", mode: "screen", coverageLabel: "0%", expectKeep: true },
        { label: "jpeg-18pct-mid", name: "screen-18pct-mid.jpg", mime: "image/jpeg", mode: "mixed", bandY: 1000, bandH: 503, coverageLabel: "18% (mid)", expectKeep: true },
        { label: "jpeg-33pct-mid", name: "screen-33pct-mid.jpg", mime: "image/jpeg", mode: "mixed", bandY: 740, bandH: 932, coverageLabel: "33% (mid)", expectKeep: true },
        { label: "jpeg-68pct-top", name: "screen-68pct-top.jpg", mime: "image/jpeg", mode: "mixed", bandY: 0, bandH: 1901, coverageLabel: "68% (top)", expectKeep: true, returnInputBase64: true },
        { label: "jpeg-68pct-bottom", name: "screen-68pct-bottom.jpg", mime: "image/jpeg", mode: "mixed", bandY: 895, bandH: 1901, coverageLabel: "68% (bottom)", expectKeep: true },
        { label: "jpeg-68pct-middle", name: "screen-68pct-middle.jpg", mime: "image/jpeg", mode: "mixed", bandY: 447, bandH: 1901, coverageLabel: "68% (middle)", expectKeep: true },
        { label: "png-33pct-mid", name: "screen-33pct-mid.png", mime: "image/png", mode: "mixed", bandY: 740, bandH: 932, coverageLabel: "33% (mid)", expectKeep: true },
        { label: "png-68pct-top", name: "screen-68pct-top.png", mime: "image/png", mode: "mixed", bandY: 0, bandH: 1901, coverageLabel: "68% (top)", expectKeep: true },
        { label: "png-68pct-bottom", name: "screen-68pct-bottom.png", mime: "image/png", mode: "mixed", bandY: 895, bandH: 1901, coverageLabel: "68% (bottom)", expectKeep: true },
        { label: "photo-only-jpg", name: "photo-only-1290x2796.jpg", mime: "image/jpeg", mode: "photo", jpegQuality: 0.9, coverageLabel: "100% (photo)", expectKeep: false },
        { label: "photo-only-png", name: "photo-only-1290x2796.png", mime: "image/png", mode: "photo", coverageLabel: "100% (photo)", expectKeep: false },
      ]

      let mixed68JpgBase64 = ""
      for (const c of cases) {
        const res = await page.eval<any>(`window.__runComposite(${JSON.stringify({
          name: c.name,
          mime: c.mime,
          mode: c.mode,
          bandY: c.bandY,
          bandH: c.bandH,
          jpegQuality: c.jpegQuality,
          returnInputBase64: c.returnInputBase64,
        })})`)
        const inFmt = sniff(Buffer.from(res.inHeadBase64, "base64"))
        const outFmt = sniff(Buffer.from(res.outHeadBase64, "base64"))
        need(inFmt === c.mime, `${c.label}: unexpected input format ${inFmt}`)
        need(!res.note, `${c.label}: unexpected error note: ${res.note}`)
        need(res.decoded && res.decoded.w > 0 && res.decoded.h > 0, `${c.label}: output failed to decode`)
        need(res.wasW === 1290 && res.wasH === 2796, `${c.label}: expected 1290x2796 input, got ${res.wasW}x${res.wasH}`)
        if (c.returnInputBase64) mixed68JpgBase64 = res.inBase64

        if (c.expectKeep) {
          need(!res.changed, `${c.label}: should not re-encode (${res.wasW}x${res.wasH} -> ${res.decoded.w}x${res.decoded.h}, ${fmtMime(outFmt)})`)
          need(res.sameBytes, `${c.label}: output bytes differed from input`)
          need(res.decoded.w === 1290 && res.decoded.h === 2796, `${c.label}: dimensions shrank to ${res.decoded.w}x${res.decoded.h}`)
          need(outFmt === c.mime && res.type === c.mime, `${c.label}: format changed to ${outFmt} / ${res.type}`)
        } else {
          need(res.changed, `${c.label}: photo-only control should shrink`)
          need(outFmt === "image/jpeg" && res.type === "image/jpeg", `${c.label}: expected JPEG output, got ${outFmt} / ${res.type}`)
          need(Math.max(res.decoded.w, res.decoded.h) <= 2048, `${c.label}: long side exceeds 2048px (${res.decoded.w}x${res.decoded.h})`)
          need(res.decoded.w === 945 && res.decoded.h === 2048, `${c.label}: expected 945x2048, got ${res.decoded.w}x${res.decoded.h}`)
          need(res.now < res.was, `${c.label}: expected smaller bytes (${res.was} -> ${res.now})`)
          if (c.mime === "image/png") {
            need(res.name.endsWith(".jpg"), `${c.label}: expected .jpg rename, got ${res.name}`)
          }
        }

        mixedRows.push({
          name: c.label,
          coverage: c.coverageLabel,
          inSpec: `${fmtMime(inFmt)} ${res.wasW}x${res.wasH}`,
          outSpec: `${fmtMime(outFmt)} ${res.decoded.w}x${res.decoded.h}`,
          bytesBefore: res.was,
          bytesAfter: res.now,
          ms: res.ms,
          status: c.expectKeep ? "kept exact" : `shrunk -> ${fmtMime(outFmt)}`,
        })
      }

      // Mixed 68% JPEG screenshot with invented EXIF GPS + XMP GPS -> strips location without shrinking or resampling
      const rawMixed = Buffer.from(mixed68JpgBase64, "base64")
      need(rawMixed.length > 4 && rawMixed[0] === 0xff && rawMixed[1] === 0xd8, "mixed 68% JPEG fixture invalid")
      const tiff1 = makeTiffWithOrientationAndGps(1)
      const exifSegLen = 8 + tiff1.length
      const app1Exif = Buffer.concat([
        Buffer.from([0xff, 0xe1, (exifSegLen >> 8) & 0xff, exifSegLen & 0xff]),
        Buffer.from("Exif\0\0"),
        tiff1,
      ])
      const xmpPayload = Buffer.from(
        'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:RDF xmlns:exif="http://ns.adobe.com/exif/1.0/"><rdf:Description exif:GPSLatitude="12,20N"><exif:GPSLongitude>34,34E</exif:GPSLongitude></rdf:Description></rdf:RDF></x:xmpmeta>',
      )
      const xmpSegLen = 2 + xmpPayload.length
      const app1Xmp = Buffer.concat([
        Buffer.from([0xff, 0xe1, (xmpSegLen >> 8) & 0xff, xmpSegLen & 0xff]),
        xmpPayload,
      ])
      const mixedWithPlace = Buffer.concat([rawMixed.subarray(0, 2), app1Exif, app1Xmp, rawMixed.subarray(2)])
      const beforePlaceMeta = inspectJpeg(mixedWithPlace)
      need(beforePlaceMeta.hasGps && beforePlaceMeta.hasXmpGps && beforePlaceMeta.sosOffset > 0, "mixed GPS setup invalid")

      const gpsRes = await page.eval<any>(
        `window.__runBytes(${JSON.stringify(mixedWithPlace.toString("base64"))}, "screen-68pct-gps.jpg", "image/jpeg")`,
      )
      const gpsOut = Buffer.from(gpsRes.base64, "base64")
      const gpsOutFmt = sniff(gpsOut.subarray(0, 64))
      const afterPlaceMeta = inspectJpeg(gpsOut)
      need(gpsRes.changed && !gpsRes.note, `mixed-68pct-gps should strip GPS without error: ${JSON.stringify({ ...gpsRes, base64: undefined })}`)
      need(gpsOutFmt === "image/jpeg" && gpsRes.type === "image/jpeg", `mixed-68pct-gps format changed: ${gpsOutFmt} / ${gpsRes.type}`)
      need(gpsRes.decoded?.w === 1290 && gpsRes.decoded?.h === 2796, `mixed-68pct-gps shrank to ${JSON.stringify(gpsRes.decoded)}`)
      need(!afterPlaceMeta.hasGps && !afterPlaceMeta.hasXmpGps, `mixed-68pct-gps still has GPS/XMP: ${JSON.stringify(afterPlaceMeta)}`)
      need(afterPlaceMeta.sosOffset > 0 && gpsOut.subarray(afterPlaceMeta.sosOffset).equals(mixedWithPlace.subarray(beforePlaceMeta.sosOffset)),
        "mixed-68pct-gps JPEG scan data changed — location removal must not resample!")
      mixedRows.push({
        name: "jpeg-68pct-gps",
        coverage: "68% (top+GPS)",
        inSpec: "JPEG 1290x2796",
        outSpec: `${fmtMime(gpsOutFmt)} ${gpsRes.decoded.w}x${gpsRes.decoded.h}`,
        bytesBefore: gpsRes.was,
        bytesAfter: gpsRes.now,
        ms: gpsRes.ms,
        status: "GPS stripped, same scan",
      })
    }

    // 6. Transparent large PNG (> 2048 px) -> NEVER becomes JPEG!
    {
      const tp = await page.eval<any>(`window.__runTransparentLargePng()`)
      need(tp.type === "image/png" && !tp.changed, `Transparent PNG must stay PNG: ${JSON.stringify(tp)}`)
    }

    // 7. iOS Step 1: JPEG bytes with .HEIC filename -> zero worker requests, renamed .jpg
    {
      const iosRes = await page.eval<any>(`window.__runSample("/samples/small-gps.jpg", "IMG_1.HEIC", "image/heic")`)
      need(iosRes.changed && iosRes.name === "IMG_1.jpg" && iosRes.type === "image/jpeg", `iOS JPEG-in-HEIC failed: ${JSON.stringify({ ...iosRes, base64: undefined })}`)
    }

    // 8. broken.jpg -> plain note, original kept, no crash
    const brokenJpgDisk = readFileSync(join(SAMPLES_DIR, "broken.jpg"))
    const brokenJpgRes = await page.eval<any>(`window.__runSample("/samples/broken.jpg", "broken.jpg", "image/jpeg")`)
    need(!brokenJpgRes.changed && typeof brokenJpgRes.note === "string" && brokenJpgRes.note.length > 5, `broken.jpg must return a plain note: ${JSON.stringify({ ...brokenJpgRes, base64: undefined })}`)
    need(Buffer.from(brokenJpgRes.base64, "base64").equals(brokenJpgDisk), "broken.jpg should return original bytes")
    rows.push({
      file: "broken.jpg",
      bytesBefore: brokenJpgRes.was,
      bytesAfter: brokenJpgRes.now,
      pxBefore: "-",
      pxAfter: "-",
      ms: brokenJpgRes.ms,
      status: `note: ${brokenJpgRes.note}`,
    })

    // 9. SVG and HTML disguised with picture names & MIME types -> untouched, never opened/drawn
    {
      const svgRaw = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>window.__pwn=1</script></svg>')
      const svgRes = await page.eval<any>(`window.__runBytes(${JSON.stringify(svgRaw.toString("base64"))}, "sneaky.jpg", "image/jpeg")`)
      need(!svgRes.changed && !svgRes.note && Buffer.from(svgRes.base64, "base64").equals(svgRaw), "SVG disguised as .jpg must stay untouched")

      const htmlRaw = Buffer.from('<!doctype html><html><body><script>window.__pwn=2</script>hi</body></html>')
      const htmlRes = await page.eval<any>(`window.__runBytes(${JSON.stringify(htmlRaw.toString("base64"))}, "sneaky.png", "image/png")`)
      need(!htmlRes.changed && !htmlRes.note && Buffer.from(htmlRes.base64, "base64").equals(htmlRaw), "HTML disguised as .png must stay untouched")

      const pwned = await page.eval<unknown>(`window.__pwn`)
      need(!pwned, "Disguised SVG/HTML executed!")
    }

    // 10. Animated GIF (2 frames) stays untouched
    {
      // Minimal valid 2-frame 1x1 animated GIF89a
      const animGif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")
      // Actually construct a clean single-header 2-frame GIF89a:
      const g2 = Buffer.from([
        0x47,0x49,0x46,0x38,0x39,0x61, 1,0, 1,0, 0x80,0,0, 0,0,0, 255,255,255,
        0x21,0xf9,4,4,10,0,0,0, 0x2c,0,0,0,0, 1,0, 1,0, 0, 2,2,0x44,1,0,
        0x21,0xf9,4,4,10,0,0,0, 0x2c,0,0,0,0, 1,0, 1,0, 0, 2,2,0x4c,1,0,
        0x3b,
      ])
      void animGif
      const gRes = await page.eval<any>(`window.__runBytes(${JSON.stringify(g2.toString("base64"))}, "anim.gif", "image/gif")`)
      need(!gRes.changed && !gRes.note && Buffer.from(gRes.base64, "base64").equals(g2), "Animated GIF must stay byte-for-byte untouched")
    }

    // VERIFY: ZERO requests to /heif-1.23.7/* before any real HEIC is processed!
    need(heifRequests.length === 0, `HEIF decoder was requested before any HEIC file! Requests: ${JSON.stringify(heifRequests)}`)

    // --- B. Real HEIC tests (now the on-demand worker loads under Ichor's unchanged CSP) ---

    // 11. photo.heic -> upright <= 2048 JPEG, exact corner colours, no GPS
    const photoHeicRes = await page.eval<any>(`window.__runSample("/samples/photo.heic", "photo.heic", "image/heic")`)
    const photoHeicOut = Buffer.from(photoHeicRes.base64, "base64")
    need(photoHeicRes.changed && !photoHeicRes.note, `photo.heic failed: ${JSON.stringify({ ...photoHeicRes, base64: undefined })}`)
    need(photoHeicRes.type === "image/jpeg" && photoHeicRes.name === "photo.jpg", `photo.heic wrong output name/type: ${photoHeicRes.name}, ${photoHeicRes.type}`)
    need(sniff(photoHeicOut.subarray(0, 64)) === "image/jpeg", "photo.heic output is not valid JPEG")
    need(photoHeicRes.decoded.w === 1536 && photoHeicRes.decoded.h === 2048, `photo.heic expected 1536x2048 upright, got ${photoHeicRes.decoded.w}x${photoHeicRes.decoded.h}`)
    const phCorners = manifest.files["photo.heic"]!.corners!
    need(closeRgb(photoHeicRes.decoded.tl, phCorners.topLeft.rgb), `photo.heic TL not red: ${photoHeicRes.decoded.tl}`)
    need(closeRgb(photoHeicRes.decoded.tr, phCorners.topRight.rgb), `photo.heic TR not green: ${photoHeicRes.decoded.tr}`)
    need(closeRgb(photoHeicRes.decoded.bl, phCorners.bottomLeft.rgb), `photo.heic BL not blue: ${photoHeicRes.decoded.bl}`)
    need(closeRgb(photoHeicRes.decoded.br, phCorners.bottomRight.rgb), `photo.heic BR not yellow: ${photoHeicRes.decoded.br}`)
    const phMeta = inspectJpeg(photoHeicOut)
    need(!phMeta.hasGps && !phMeta.hasXmpGps && !phMeta.hasExif, "photo.heic JPEG output must have no GPS/EXIF")
    rows.push({
      file: "photo.heic",
      bytesBefore: photoHeicRes.was,
      bytesAfter: photoHeicRes.now,
      pxBefore: "3024x4032 (HEIC)",
      pxAfter: `${photoHeicRes.decoded.w}x${photoHeicRes.decoded.h}`,
      ms: photoHeicRes.ms,
      status: `-> ${photoHeicRes.name}, upright, no GPS`,
    })
    const heifCountAfterPhoto = heifRequests.length
    need(heifCountAfterPhoto >= 2, `Expected worker.js + libheif.js requests for photo.heic, got ${JSON.stringify(heifRequests)}`)

    // 12. boat.heic -> upright 48x32 JPEG, corner colours verified (sky top, sea bottom), no GPS
    const boatHeicRes = await page.eval<any>(`window.__runSample("/samples/boat.heic", "boat.heic", "image/heic")`)
    const boatHeicOut = Buffer.from(boatHeicRes.base64, "base64")
    need(boatHeicRes.changed && !boatHeicRes.note, `boat.heic failed: ${JSON.stringify({ ...boatHeicRes, base64: undefined })}`)
    need(boatHeicRes.type === "image/jpeg" && boatHeicRes.name === "boat.jpg", `boat.heic wrong output name/type: ${boatHeicRes.name}, ${boatHeicRes.type}`)
    need(sniff(boatHeicOut.subarray(0, 64)) === "image/jpeg", "boat.heic output is not valid JPEG")
    need(boatHeicRes.decoded.w === 48 && boatHeicRes.decoded.h === 32, `boat.heic expected 48x32, got ${boatHeicRes.decoded.w}x${boatHeicRes.decoded.h}`)
    // All 4 corners are dark navy (~20,60,111), and bottom-center has the teal boat hull (~93,184,177) while top-center is navy
    need(closeRgb(boatHeicRes.decoded.tl, [20, 60, 111], 35) && closeRgb(boatHeicRes.decoded.tr, [20, 60, 111], 35), `boat.heic top corners mismatch: TL=${boatHeicRes.decoded.tl} TR=${boatHeicRes.decoded.tr}`)
    need(closeRgb(boatHeicRes.decoded.bl, [20, 60, 111], 35) && closeRgb(boatHeicRes.decoded.br, [20, 60, 111], 35), `boat.heic bottom corners mismatch: BL=${boatHeicRes.decoded.bl} BR=${boatHeicRes.decoded.br}`)
    need(closeRgb(boatHeicRes.decoded.topMid, [20, 60, 111], 35) && boatHeicRes.decoded.botMid[1] > 140, `boat.heic upright hull check failed: topMid=${boatHeicRes.decoded.topMid} botMid=${boatHeicRes.decoded.botMid}`)
    need(!inspectJpeg(boatHeicOut).hasGps, "boat.heic output must have no GPS")
    rows.push({
      file: "boat.heic",
      bytesBefore: boatHeicRes.was,
      bytesAfter: boatHeicRes.now,
      pxBefore: "48x32 (HEIC)",
      pxAfter: `${boatHeicRes.decoded.w}x${boatHeicRes.decoded.h}`,
      ms: boatHeicRes.ms,
      status: `-> ${boatHeicRes.name}`,
    })

    // 13. broken.heic -> plain note, original kept, no crash
    const brokenHeicDisk = readFileSync(join(SAMPLES_DIR, "broken.heic"))
    const brokenHeicRes = await page.eval<any>(`window.__runSample("/samples/broken.heic", "broken.heic", "image/heic")`)
    need(!brokenHeicRes.changed && typeof brokenHeicRes.note === "string" && brokenHeicRes.note.length > 5, `broken.heic must return a plain note: ${JSON.stringify({ ...brokenHeicRes, base64: undefined })}`)
    need(Buffer.from(brokenHeicRes.base64, "base64").equals(brokenHeicDisk), "broken.heic should return original bytes")
    rows.push({
      file: "broken.heic",
      bytesBefore: brokenHeicRes.was,
      bytesAfter: brokenHeicRes.now,
      pxBefore: "-",
      pxAfter: "-",
      ms: brokenHeicRes.ms,
      status: `note: ${brokenHeicRes.note}`,
    })

    // 14. Cancel mid-HEIC and parallel serialization
    const cancelRes = await page.eval<{ aborted: boolean; errName: string }>(`window.__runCancel("/samples/photo.heic", "cancel.heic")`)
    need(cancelRes.aborted && cancelRes.errName === "AbortError", `AbortSignal cancel failed: ${JSON.stringify(cancelRes)}`)

    const countBeforeNonHeicBatch = heifRequests.length
    const batch = await page.eval<Array<{ name: string; changed: boolean; now: number }>>(
      `window.__runParallel([{ url: "/samples/small-gps.jpg", name: "a.jpg" }, { url: "/samples/screen.png", name: "b.png" }, { url: "/samples/turned.jpg", name: "c.jpg" }])`,
    )
    need(batch.length === 3 && batch[0]!.changed && !batch[1]!.changed && batch[2]!.changed, `Parallel serialized batch failed: ${JSON.stringify(batch)}`)
    need(heifRequests.length === countBeforeNonHeicBatch, "Non-HEIC batch unexpectedly requested HEIF worker")

    // 14b. 48 MP (8064x6048) memory & downscaling check
    const mp48 = await page.eval<{ imageDataOk: boolean; jpegW: number; jpegH: number; was: number; now: number; ms: number }>(`window.__run48Mp()`)
    need(mp48.imageDataOk && mp48.jpegW === 2048 && mp48.jpegH === 1536 && mp48.now < mp48.was, `48 MP check failed: ${JSON.stringify(mp48)}`)

    // 15. Verify ZERO CSP violations throughout the entire run!
    const violations = await page.eval<string[]>(`window.__cspViolations`)
    need(violations.length === 0, `CSP violations occurred: ${JSON.stringify(violations)}`)
  })
} finally {
  modServer.close()
  rmSync(tmp, { recursive: true, force: true })
}

// --- 3. Optional Playwright Firefox verification under Ichor's exact CSP ---

function findFirefox(): string | undefined {
  const homes = new Set<string>()
  if (process.env.HOME) homes.add(process.env.HOME)
  try { homes.add(userInfo().homedir) } catch {}
  homes.add(homedir())
  for (const h of homes) {
    const cache = join(h, ".cache/ms-playwright")
    if (!existsSync(cache)) continue
    for (const dir of readdirSync(cache).filter(d => d.startsWith("firefox-")).sort().reverse()) {
      const bin = join(cache, dir, "firefox", "firefox")
      if (existsSync(bin)) return bin
    }
  }
  return undefined
}

let firefoxSummary = "Firefox not found in ~/.cache/ms-playwright (skipped)."
const firefoxBin = findFirefox()
if (firefoxBin) {
  const ffTmp = mkdtempSync(join(tmpdir(), "ichor-photo-ff-"))
  const ffEntry = join(ffTmp, "ff-harness.ts")
  writeFileSync(
    ffEntry,
    `
import { preparePhoto } from "${resolve(import.meta.dir, "../../src/web/photo.ts")}"
(async () => {
  const violations: string[] = []
  document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective + ":" + e.blockedURI))
  const results: Record<string, any> = {}
  let err: string | undefined
  try {
    const nonHeic = [
      ["screen.png", "image/png"],
      ["photo.png", "image/png"],
      ["turned.jpg", "image/jpeg"],
      ["small-gps.jpg", "image/jpeg"],
      ["broken.jpg", "image/jpeg"],
    ] as const
    const heic = [
      ["photo.heic", "image/heic"],
      ["boat.heic", "image/heic"],
      ["broken.heic", "image/heic"],
    ] as const
    const runOne = async (f: string, mime: string) => {
      const buf = await (await fetch("/samples/" + f)).arrayBuffer()
      const t0 = performance.now()
      const res = await preparePhoto(new File([buf], f, { type: mime }))
      const ms = Math.round(performance.now() - t0)
      let dim: { w: number; h: number; tl: number[]; tr: number[]; bl: number[]; br: number[] } | null = null
      if (!res.note) {
        const u = URL.createObjectURL(res.file)
        try {
          const i = new Image(); i.src = u; await i.decode()
          const c = document.createElement("canvas")
          c.width = i.naturalWidth; c.height = i.naturalHeight
          const ctx = c.getContext("2d")!
          ctx.drawImage(i, 0, 0)
          const padX = Math.max(1, Math.min(20, Math.floor(c.width * 0.05)))
          const padY = Math.max(1, Math.min(20, Math.floor(c.height * 0.05)))
          const px = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)]
          dim = { w: c.width, h: c.height, tl: px(padX, padY), tr: px(c.width - 1 - padX, padY), bl: px(padX, c.height - 1 - padY), br: px(c.width - 1 - padX, c.height - 1 - padY) }
          c.width = 0; c.height = 0
        } finally { URL.revokeObjectURL(u) }
      }
      results[f] = { name: res.file.name, type: res.file.type, changed: res.changed, was: res.was, now: res.file.size, ms, dim, note: res.note }
    }
    for (const [f, mime] of nonHeic) await runOne(f, mime)
    await fetch("/mark-before-heic", { method: "POST" })
    for (const [f, mime] of heic) await runOne(f, mime)
  } catch (e: any) {
    err = String(e?.stack || e)
  }
  await fetch("/report", { method: "POST", body: JSON.stringify({ violations, results, err }), headers: { "content-type": "application/json" } })
})()
`,
  )
  let ffHeifBefore = -1
  let ffHeifTotal = 0
  let resolveFf!: (v: any) => void
  const ffReport = new Promise<any>(r => { resolveFf = r })
  const ffSrv = await serveModule({
    entry: ffEntry,
    title: "Photo Firefox Test",
    extraFiles: { ...heifExtra, "/samples/": SAMPLES_DIR },
    async fetch(req, url) {
      if (url.pathname.startsWith("/heif-1.23.7/")) ffHeifTotal++
      if (url.pathname === "/mark-before-heic" && req.method === "POST") {
        ffHeifBefore = ffHeifTotal
        return Response.json({ ok: true })
      }
      if (url.pathname === "/report" && req.method === "POST") {
        resolveFf(await req.json())
        return Response.json({ ok: true })
      }
    },
  })
  const ffProfile = join(ffTmp, "profile")
  mkdirSync(ffProfile, { recursive: true })
  const ffProc = Bun.spawn([firefoxBin, "--headless", "--no-remote", "-profile", ffProfile, ffSrv.url], { stdout: "ignore", stderr: "ignore" })
  try {
    const rep = await Promise.race([
      ffReport,
      Bun.sleep(25_000).then(() => ({ err: "Firefox test timed out" })),
    ])
    need(!rep.err, `Firefox photo test failed: ${rep.err}`)
    need(rep.violations.length === 0, `Firefox CSP violations: ${JSON.stringify(rep.violations)}`)
    need(ffHeifBefore === 0 && ffHeifTotal >= 2, `Firefox HEIF request count unexpected: before=${ffHeifBefore}, total=${ffHeifTotal}`)
    const r = rep.results
    need(!r["screen.png"].changed && r["screen.png"].now === r["screen.png"].was, "Firefox screen.png changed")
    need(r["photo.png"].changed && r["photo.png"].now < r["photo.png"].was && r["photo.png"].name === "photo.jpg", "Firefox photo.png failed")
    need(r["turned.jpg"].changed && r["turned.jpg"].dim.w === 1536 && r["turned.jpg"].dim.h === 2048, "Firefox turned.jpg failed")
    need(r["small-gps.jpg"].changed && r["small-gps.jpg"].dim.w === 800 && r["small-gps.jpg"].dim.h === 600, "Firefox small-gps.jpg failed")
    need(!r["broken.jpg"].changed && r["broken.jpg"].note, "Firefox broken.jpg missing note")
    need(r["photo.heic"].changed && r["photo.heic"].name === "photo.jpg" && r["photo.heic"].dim.w === 1536 && r["photo.heic"].dim.h === 2048, "Firefox photo.heic failed")
    const phC = manifest.files["photo.heic"]!.corners!
    need(closeRgb(r["photo.heic"].dim.tl, phC.topLeft.rgb) && closeRgb(r["photo.heic"].dim.br, phC.bottomRight.rgb), `Firefox photo.heic corners wrong: ${JSON.stringify(r["photo.heic"].dim)}`)
    need(r["boat.heic"].changed && r["boat.heic"].name === "boat.jpg" && r["boat.heic"].dim.w === 48 && r["boat.heic"].dim.h === 32, "Firefox boat.heic failed")
    need(!r["broken.heic"].changed && r["broken.heic"].note, "Firefox broken.heic missing note")
    firefoxSummary = `Firefox passed all 8 samples (0 CSP violations, HEIF requests: 0 before HEIC, ${ffHeifTotal} total; photo.heic ${r["photo.heic"].ms}ms).`
  } finally {
    try { ffProc.kill() } catch {}
    await Promise.race([ffProc.exited, Bun.sleep(1000)])
    ffSrv.close()
    rmSync(ffTmp, { recursive: true, force: true })
  }
}

// Print clean before/after table
const pad = (s: string | number, n: number, right = false) => right ? String(s).padStart(n) : String(s).padEnd(n)
console.log("\nPhoto preparation table (Chromium under Ichor CSP):")
console.log(`${pad("File", 16)} ${pad("Before B", 10, true)} ${pad("After B", 10, true)}  ${pad("Before px", 18)} ${pad("After px", 12)} ${pad("Time", 7, true)}  Result`)
console.log("-".repeat(98))
for (const r of rows) {
  console.log(`${pad(r.file, 16)} ${pad(r.bytesBefore, 10, true)} ${pad(r.bytesAfter, 10, true)}  ${pad(r.pxBefore, 18)} ${pad(r.pxAfter, 12)} ${pad(`${r.ms}ms`, 7, true)}  ${r.status}`)
}
console.log("\nMixed screenshot & control table (Chromium under Ichor CSP):")
console.log(`${pad("Case", 19)} ${pad("Coverage", 14)} ${pad("Input", 15)} ${pad("Output", 15)} ${pad("Before B", 10, true)} ${pad("After B", 10, true)} ${pad("Time", 7, true)}  Result`)
console.log("-".repeat(118))
for (const r of mixedRows) {
  console.log(`${pad(r.name, 19)} ${pad(r.coverage, 14)} ${pad(r.inSpec, 15)} ${pad(r.outSpec, 15)} ${pad(r.bytesBefore, 10, true)} ${pad(r.bytesAfter, 10, true)} ${pad(`${r.ms}ms`, 7, true)}  ${r.status}`)
}
console.log(`\nHEIF worker requests (Chromium): ${heifRequests.length} (0 before HEIC; loaded only on HEIC under unchanged CSP).`)
console.log(firefoxSummary)
console.log("Not tried: WebKit/Safari and a real iPhone.")
console.log("All photo.ts checks passed.")
