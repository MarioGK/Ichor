/** Finds, checks, keeps and serves the logo of each workspace's repository. No agent and no model is used. */
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { open, rename, rm } from "node:fs/promises"
import { git } from "./quests.ts"
import { all, get, home, listen, save, terrascale } from "./store.ts"
import type { Change, Logo, LogoFile, Project } from "./types.ts"

export const MAX_FILE = 1024 * 1024
export const MAX_SCAN_FILES = 16
export const MAX_SCAN_BYTES = 4 * 1024 * 1024
export const MAX_TEXT_FILE = 256 * 1024
export const MIN_DIM = 16
export const MAX_DIM = 4096
export const MAX_LIST = 12

const dir = `${home}/logos`
mkdirSync(dir, { recursive: true, mode: 0o700 })
// TerraScale takes no "-" in the name of a bucket.
const BUCKET = "ichor_logos"
const SHA256_RE = /^[0-9a-f]{64}$/
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/
const RASTER_NOTIFY = new Set(["image/png", "image/jpeg", "image/webp"])

export class LogoTooBig extends Error { override message = "A logo may be at most 1 MB." }

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex")

// --- 1. Inspecting bytes by content (never by extension) ---

export type Inspected = { type: string; size: number; w?: number; h?: number }

const hasBytes = (b: Uint8Array, at: number, s: string) => {
  if (at + s.length > b.length) return false
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false
  return true
}
const u16be = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!
const u16le = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8)
const u32be = (b: Uint8Array, at: number) => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0
const u32le = (b: Uint8Array, at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0
const inRange = (w: number, h: number) => Number.isFinite(w) && Number.isFinite(h) && w >= MIN_DIM && w <= MAX_DIM && h >= MIN_DIM && h <= MAX_DIM

function pngDims(b: Uint8Array): { w: number; h: number } | undefined {
  if (b.length < 24 || !hasBytes(b, 0, "\x89PNG\r\n\x1a\n") || !hasBytes(b, 12, "IHDR")) return
  const w = u32be(b, 16), h = u32be(b, 20)
  return inRange(w, h) ? { w, h } : undefined
}

function jpegDims(b: Uint8Array): { w: number; h: number } | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return
  let i = 2
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return
    while (i < b.length && b[i] === 0xff) i++
    if (i >= b.length) return
    const marker = b[i++]!
    if (marker === 0xd9 || marker === 0xda) return
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue
    if (i + 2 > b.length) return
    const len = u16be(b, i)
    if (len < 2 || i + len > b.length) return
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (len < 7) return
      const h = u16be(b, i + 3), w = u16be(b, i + 5)
      return inRange(w, h) ? { w, h } : undefined
    }
    i += len
  }
}

function gifDims(b: Uint8Array): { w: number; h: number } | undefined {
  if (b.length < 10 || (!hasBytes(b, 0, "GIF87a") && !hasBytes(b, 0, "GIF89a"))) return
  const w = u16le(b, 6), h = u16le(b, 8)
  return inRange(w, h) ? { w, h } : undefined
}

function webpDims(b: Uint8Array): { w: number; h: number } | undefined {
  if (b.length < 25 || !hasBytes(b, 0, "RIFF") || !hasBytes(b, 8, "WEBP")) return
  let w = 0, h = 0
  if (hasBytes(b, 12, "VP8 ")) {
    if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return
    w = u16le(b, 26) & 0x3fff
    h = u16le(b, 28) & 0x3fff
  } else if (hasBytes(b, 12, "VP8L")) {
    if (b[20] !== 0x2f) return
    const bits = u32le(b, 21)
    w = (bits & 0x3fff) + 1
    h = ((bits >> 14) & 0x3fff) + 1
  } else if (hasBytes(b, 12, "VP8X")) {
    if (b.length < 30) return
    w = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16))
    h = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16))
  } else return
  return inRange(w, h) ? { w, h } : undefined
}

function icoDims(b: Uint8Array): { w: number; h: number } | undefined {
  if (b.length < 22 || b[0] !== 0 || b[1] !== 0 || b[2] !== 1 || b[3] !== 0) return
  const count = u16le(b, 4)
  if (count < 1 || count > 64 || 6 + count * 16 > b.length) return
  let best: { w: number; h: number } | undefined
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16
    const size = u32le(b, off + 8), imgOff = u32le(b, off + 12)
    if (size === 0 || imgOff < 6 + count * 16 || imgOff + size > b.length) return
    let w = b[off] === 0 ? 256 : b[off]!
    let h = b[off + 1] === 0 ? 256 : b[off + 1]!
    const slice = b.subarray(imgOff, imgOff + size)
    if (hasBytes(slice, 0, "\x89PNG\r\n\x1a\n")) {
      const p = pngDims(slice)
      if (!p) continue
      w = p.w; h = p.h
    }
    if (!inRange(w, h)) continue
    if (!best || Math.min(w, h) > Math.min(best.w, best.h) || (Math.min(w, h) === Math.min(best.w, best.h) && w * h > best.w * best.h)) {
      best = { w, h }
    }
  }
  return best
}

// --- Safe SVG inspection ---

const FORBIDDEN_SVG_TAGS = new Set(["script", "foreignobject", "iframe", "object", "embed", "applet", "base", "meta", "link", "handler", "listener"])
const REF_ATTRS = new Set(["href", "src", "action", "formaction"])
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", tab: "\t", newline: "\n" }

function decodeEntities(s: string): string {
  return s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex, dec, name) => {
    if (hex) {
      const n = parseInt(hex, 16)
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ""
    }
    if (dec) {
      const n = parseInt(dec, 10)
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ""
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? m
  })
}

function decodeCssEscapes(s: string): string {
  return s.replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_, hex, ch) => {
    if (ch) return ch
    const n = parseInt(hex, 16)
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ""
  })
}

function safeSvgRef(raw: string): boolean {
  const v = raw.trim()
  if (!v) return false
  const compact = v.replace(/[\x00-\x20]/g, "")
  if (/^(javascript|vbscript):/i.test(compact)) return false
  if (v.startsWith("#")) return v.length > 1 && !/[\x00-\x20]/.test(v)
  return /^data:image\/(png|jpeg|gif|webp)(?:;charset=[\w-]+)?(?:;base64)?,[A-Za-z0-9+/=%._~!*(),;:@&$-]*$/i.test(compact)
}

function checkCssUrls(css: string): boolean {
  const clean = decodeCssEscapes(css.replace(/\/\*[\s\S]*?\*\//g, ""))
  const compact = clean.replace(/[\x00-\x20]/g, "")
  if (/@import/i.test(clean) || /javascript:|vbscript:|expression\s*\(|-moz-binding|behavior\s*:/i.test(compact)) return false
  const re = /url\s*\(/gi
  for (let m = re.exec(clean); m; m = re.exec(clean)) {
    let i = m.index + m[0].length
    while (i < clean.length && /\s/.test(clean[i]!)) i++
    let target = ""
    const q = clean[i]
    if (q === '"' || q === "'") {
      i++
      const start = i
      while (i < clean.length && clean[i] !== q) i++
      if (i >= clean.length) return false
      target = clean.slice(start, i)
      i++
      while (i < clean.length && /\s/.test(clean[i]!)) i++
      if (clean[i] !== ")") return false
    } else {
      const start = i
      while (i < clean.length && clean[i] !== ")") i++
      if (i >= clean.length) return false
      target = clean.slice(start, i).trim()
    }
    if (!safeSvgRef(target)) return false
    re.lastIndex = i + 1
  }
  return true
}

function parseSvgLength(raw: string | undefined): number | undefined {
  if (!raw) return
  const m = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(px|pt|pc|in|cm|mm)?\s*$/i.exec(raw)
  if (!m) return
  let v = Number(m[1])
  const u = (m[2] ?? "").toLowerCase()
  if (u === "pt") v *= 4 / 3
  else if (u === "pc") v *= 16
  else if (u === "in") v *= 96
  else if (u === "cm") v *= 96 / 2.54
  else if (u === "mm") v *= 96 / 25.4
  return Number.isFinite(v) && v > 0 ? v : undefined
}

function parseViewBox(raw: string | undefined): { w: number; h: number } | undefined {
  if (!raw) return
  const nums = raw.trim().split(/[\s,]+/).map(Number)
  if (nums.length !== 4 || nums.some(n => !Number.isFinite(n))) return
  const w = nums[2]!, h = nums[3]!
  return w > 0 && h > 0 ? { w, h } : undefined
}

function inspectSvg(b: Uint8Array): Inspected | undefined {
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) return
  }
  let text: string
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(b) } catch { return }
  if (text.startsWith("\uFEFF")) text = text.slice(1)
  // Refuse Git LFS pointers, ENTITY declarations and DOCTYPEs with an internal subset.
  if (/^version https:\/\/git-lfs\.github\.com\/spec\//i.test(text)) return
  if (/<!\s*entity\b/i.test(text) || /<!\s*doctype\b[^>]*\[/i.test(text)) return

  // Strip XML comments, refusing unclosed ones.
  let noComments = ""
  for (let i = 0; i < text.length;) {
    const start = text.indexOf("<!--", i)
    if (start < 0) { noComments += text.slice(i); break }
    noComments += text.slice(i, start)
    const end = text.indexOf("-->", start + 4)
    if (end < 0) return
    i = end + 3
  }

  // Skip optional XML declaration and external DOCTYPE (without internal subset).
  let pos = 0
  const skipWs = () => { while (pos < noComments.length && /\s/.test(noComments[pos]!)) pos++ }
  skipWs()
  if (noComments.slice(pos, pos + 5).toLowerCase() === "<?xml" && /[\s?]/.test(noComments[pos + 5] ?? "")) {
    const end = noComments.indexOf("?>", pos + 5)
    if (end < 0) return
    pos = end + 2
    skipWs()
  }
  if (/^<!doctype\s+svg\b/i.test(noComments.slice(pos))) {
    const end = noComments.indexOf(">", pos + 9)
    if (end < 0) return
    if (noComments.slice(pos, end).includes("[")) return
    pos = end + 1
    skipWs()
  }

  // Scan tags and <style> blocks; root element must be <svg>.
  let sawRoot = false, closedRoot = false, svgDepth = 0, inStyle = false
  let rootWidth: string | undefined, rootHeight: string | undefined, rootViewBox: string | undefined
  let styleText = ""

  while (pos < noComments.length) {
    const lt = noComments.indexOf("<", pos)
    if (lt < 0) {
      if (inStyle) return
      if (noComments.slice(pos).trim()) return
      break
    }
    const between = noComments.slice(pos, lt)
    if (!sawRoot && between.trim()) return
    if (closedRoot && between.trim()) return
    if (inStyle) styleText += between

    // CDATA section
    if (noComments.startsWith("<![CDATA[", lt)) {
      const end = noComments.indexOf("]]>", lt + 9)
      if (end < 0) return
      const body = noComments.slice(lt + 9, end)
      if (inStyle) styleText += body
      else if (/javascript:|<\s*(?:[\w.-]+:)?script\b/i.test(body)) return
      pos = end + 3
      continue
    }
    // No processing instructions (e.g. xml-stylesheet) or declarations inside the document.
    if (noComments[lt + 1] === "?" || noComments[lt + 1] === "!") return

    // Closing tag
    if (noComments[lt + 1] === "/") {
      const gt = noComments.indexOf(">", lt + 2)
      if (gt < 0) return
      const rawName = noComments.slice(lt + 2, gt).trim()
      const local = (rawName.includes(":") ? rawName.split(":").at(-1)! : rawName).toLowerCase()
      if (inStyle && local === "style") {
        if (!checkCssUrls(styleText)) return
        styleText = ""
        inStyle = false
      }
      if (local === "svg") {
        svgDepth--
        if (svgDepth === 0) closedRoot = true
        if (svgDepth < 0) return
      }
      pos = gt + 1
      continue
    }

    if (inStyle) {
      // Raw "<" inside <style> text: advance one char and keep reading until </style>.
      styleText += "<"
      pos = lt + 1
      continue
    }

    // Opening tag
    let i = lt + 1
    while (i < noComments.length && /[\w.:-]/.test(noComments[i]!)) i++
    const rawTag = noComments.slice(lt + 1, i)
    if (!rawTag) return
    const tagLocal = (rawTag.includes(":") ? rawTag.split(":").at(-1)! : rawTag).toLowerCase()
    if (!sawRoot) {
      if (tagLocal !== "svg") return
      sawRoot = true
    } else if (closedRoot) {
      return
    }
    if (FORBIDDEN_SVG_TAGS.has(tagLocal)) return

    const isRootTag = sawRoot && svgDepth === 0
    let selfClosing = false
    while (i < noComments.length) {
      while (i < noComments.length && /\s/.test(noComments[i]!)) i++
      if (i >= noComments.length) return
      if (noComments[i] === ">") { i++; break }
      if (noComments[i] === "/" && noComments[i + 1] === ">") { selfClosing = true; i += 2; break }
      const aStart = i
      while (i < noComments.length && !/[\s=/>"']/.test(noComments[i]!)) i++
      const rawAttr = noComments.slice(aStart, i)
      if (!rawAttr) return
      const attrLocal = (rawAttr.includes(":") ? rawAttr.split(":").at(-1)! : rawAttr).toLowerCase()
      if (/^on[a-z]/i.test(attrLocal) || attrLocal === "base") return
      while (i < noComments.length && /\s/.test(noComments[i]!)) i++
      let rawVal = ""
      if (noComments[i] === "=") {
        i++
        while (i < noComments.length && /\s/.test(noComments[i]!)) i++
        const q = noComments[i]
        if (q === '"' || q === "'") {
          i++
          const vStart = i
          while (i < noComments.length && noComments[i] !== q) i++
          if (i >= noComments.length) return
          rawVal = noComments.slice(vStart, i)
          i++
        } else {
          const vStart = i
          while (i < noComments.length && !/[\s>]/.test(noComments[i]!)) i++
          rawVal = noComments.slice(vStart, i)
        }
      }
      const val = decodeEntities(rawVal)
      const compact = val.replace(/[\x00-\x20]/g, "")
      if (/javascript:|vbscript:|data:text\/html|data:image\/svg/i.test(compact)) return
      if (REF_ATTRS.has(attrLocal) && !safeSvgRef(val)) return
      if (attrLocal === "attributename") {
        const target = (val.includes(":") ? val.split(":").at(-1)! : val).trim().toLowerCase()
        if (REF_ATTRS.has(target) || target === "style" || /^on[a-z]/i.test(target)) return
      }
      if (attrLocal === "style" && !checkCssUrls(val)) return
      if (/url\s*\(/i.test(val) && !checkCssUrls(val)) return
      if (isRootTag) {
        if (attrLocal === "width") rootWidth = val
        else if (attrLocal === "height") rootHeight = val
        else if (attrLocal === "viewbox") rootViewBox = val
      }
    }

    if (tagLocal === "svg") {
      if (selfClosing) { if (svgDepth === 0) closedRoot = true }
      else svgDepth++
    } else if (tagLocal === "style" && !selfClosing) {
      inStyle = true
      styleText = ""
    }
    pos = i
  }

  if (!sawRoot || !closedRoot || inStyle) return

  const pw = parseSvgLength(rootWidth), ph = parseSvgLength(rootHeight), vb = parseViewBox(rootViewBox)
  if ((rootWidth && !rootWidth.includes("%") && pw === undefined) || (rootHeight && !rootHeight.includes("%") && ph === undefined)) {
    // Reject explicit 0 or negative dimensions unless viewBox rescues a unit we didn't parse.
    if (/^\s*-?0+(?:\.0+)?\s*(?:px)?\s*$/i.test(rootWidth ?? "") || /^\s*-?0+(?:\.0+)?\s*(?:px)?\s*$/i.test(rootHeight ?? "")) return
  }
  const w = pw && ph ? Math.max(1, Math.round(pw)) : vb ? Math.max(1, Math.round(vb.w)) : undefined
  const h = pw && ph ? Math.max(1, Math.round(ph)) : vb ? Math.max(1, Math.round(vb.h)) : undefined
  return { type: "image/svg+xml", size: b.byteLength, ...(w !== undefined && h !== undefined && { w, h }) }
}

/** Identifies an allowed logo file purely from its bytes and checks size, dimensions and SVG safety. */
export function inspect(b: Uint8Array): Inspected | undefined {
  if (!b.byteLength || b.byteLength > MAX_FILE) return
  if (hasBytes(b, 0, "\x89PNG\r\n\x1a\n")) { const d = pngDims(b); return d && { type: "image/png", size: b.byteLength, ...d } }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) { const d = jpegDims(b); return d && { type: "image/jpeg", size: b.byteLength, ...d } }
  if (hasBytes(b, 0, "GIF87a") || hasBytes(b, 0, "GIF89a")) { const d = gifDims(b); return d && { type: "image/gif", size: b.byteLength, ...d } }
  if (hasBytes(b, 0, "RIFF") && hasBytes(b, 8, "WEBP")) { const d = webpDims(b); return d && { type: "image/webp", size: b.byteLength, ...d } }
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) { const d = icoDims(b); return d && { type: "image/x-icon", size: b.byteLength, ...d } }
  return inspectSvg(b)
}

// --- 2. Candidates from a Git tree listing and text files ---

export type TreeEntry = { mode: "100644" | "100755"; sha: string; size: number; path: string }
export type SourceKind = "name" | "manifest" | "html-icon" | "html-touch" | "readme"
export type Variant = "neutral" | "light" | "dark"
export type Candidate = {
  path: string
  sha: string
  size: number
  /** Lower is better: 0-5 exact names (logo..favicon), 6-9 compound logo/icon/brand/favicon names, 10 repo-name-only or manifest, 11 readme. */
  nameRank: number
  /** Lower is better: 0 root/public, 1 repo top dirs, 2 repo deeper, 3 frontend root/public, 4 frontend deeper, 5 pkg root/public, 6 pkg deeper. */
  placeRank: number
  variant: Variant
  sources: SourceKind[]
  /** Set when found inside a monorepo package/folder rather than repo root or usual places. */
  pkg?: string
  /** True when the base name matches a known logo/icon/brand/favicon word (exact or compound). */
  namedLogo: boolean
  /** True when matched only because the filename equals the repository name, without logo/icon/brand/favicon. */
  repoNameOnly?: boolean
  /** True when matched only by an icon-anchor filename inside a folder with several different icon-<word> files. */
  iconSetUnsure?: boolean
  /** True when referenced in the README with alt text describing a logo or icon. */
  readmeLogoAlt?: boolean
  /** True when referenced in the README with alt text saying screenshot, diagram, demo or preview. */
  readmeNonLogoAlt?: boolean
}

const IMAGE_EXTS = new Set(["svg", "png", "ico", "webp", "jpg", "jpeg", "gif"])
const EXCLUDED_DIRS = new Set(["node_modules", "vendor", "third_party", "dist", "build", "coverage", "test", "tests", "__tests__", "fixtures", "examples", "demo", "templates", ".git"])
const BASE_PLACES = new Set(["public", "assets", "static", "docs", ".github"])
const SUB_PLACES = new Set(["img", "images", "icons", "logo", "logos", "brand", "assets"])
const FRONTEND_DIRS = new Set(["web", "www", "site", "frontend", "client"])
const MONO_PARENTS = new Set(["apps", "packages"])

const extOf = (path: string) => {
  const base = path.split("/").at(-1) ?? ""
  const dot = base.lastIndexOf(".")
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ""
}
const dirOf = (path: string) => {
  const i = path.lastIndexOf("/")
  return i < 0 ? "" : path.slice(0, i)
}
const hasExcludedDir = (path: string) => path.split("/").slice(0, -1).some(seg => EXCLUDED_DIRS.has(seg.toLowerCase()))

/** Parses `git -c core.quotePath=false ls-tree -r -l` output, dropping symlinks, submodules, quoted and excluded paths. */
export function parseTree(out: string): TreeEntry[] {
  const entries: TreeEntry[] = []
  for (const line of out.split("\n")) {
    const tab = line.indexOf("\t")
    if (tab < 0) continue
    const meta = line.slice(0, tab).trim().split(/\s+/)
    const [mode, type, sha, sizeStr] = meta
    if ((mode !== "100644" && mode !== "100755") || type !== "blob" || !sha || !GIT_SHA_RE.test(sha)) continue
    const size = Number(sizeStr)
    if (!Number.isFinite(size) || size < 0) continue
    const path = line.slice(tab + 1)
    if (!path || path.startsWith('"') || path.includes("\0") || path.startsWith("/")) continue
    if (path.split("/").some(seg => !seg || seg === "." || seg === "..")) continue
    if (hasExcludedDir(path)) continue
    entries.push({ mode, sha, size, path })
  }
  return entries
}

/** Extracts the repository slug from a Git URL. */
export function repoName(url: string): string {
  return url.trim().replace(/\/+$/, "").split(/[/:]/).at(-1)?.replace(/\.git$/i, "").toLowerCase() ?? ""
}

function splitScope(dir: string): { pkg?: string; rel: string[]; scopeRank: number } {
  if (!dir) return { rel: [], scopeRank: 0 }
  const parts = dir.split("/").map(s => s.toLowerCase())
  if (MONO_PARENTS.has(parts[0]!) && parts.length >= 2) {
    return { pkg: `${parts[0]}/${parts[1]}`, rel: parts.slice(2), scopeRank: 2 }
  }
  if (FRONTEND_DIRS.has(parts[0]!)) {
    return { pkg: parts[0], rel: parts.slice(1), scopeRank: 1 }
  }
  return { rel: parts, scopeRank: 0 }
}

/** Returns place info if `dir` is one of the usual logo folders (or inside one level of a monorepo folder). */
function matchPlace(dir: string): { placeRank: number; pkg?: string } | undefined {
  const { pkg, rel, scopeRank } = splitScope(dir)
  let local: number | undefined
  if (rel.length === 0) local = 0
  else if (rel.length === 1 && rel[0] === "public") local = 0
  else if (rel.length === 1 && (BASE_PLACES.has(rel[0]!) || SUB_PLACES.has(rel[0]!) || rel[0] === "app")) local = 1
  else if (rel.length === 2 && BASE_PLACES.has(rel[0]!) && SUB_PLACES.has(rel[1]!)) local = 2
  else if (rel.length === 2 && rel[0] === "src" && (rel[1] === "assets" || rel[1] === "app")) local = 2
  else if (rel.length >= 2 && rel[0] === "src" && rel[rel.length - 1] === "brand") local = 2
  if (local === undefined) return
  if (scopeRank === 0) return { placeRank: local }
  if (scopeRank === 1) return { placeRank: local === 0 ? 3 : 4, pkg }
  return { placeRank: local === 0 ? 5 : 6, pkg }
}

function matchTextPlace(path: string): { placeRank: number; pkg?: string } | undefined {
  const d = dirOf(path)
  const hit = matchPlace(d)
  if (hit) return hit
  // Allow index.html and web manifests in src/ or src/<folder>/ (such as src/web/index.html).
  const { pkg, rel, scopeRank } = splitScope(d)
  if (rel.length >= 1 && rel.length <= 2 && rel[0] === "src") {
    return { placeRank: scopeRank === 0 ? 2 : scopeRank === 1 ? 4 : 6, ...(pkg && { pkg }) }
  }
}

/** Strips extension, trailing sizes (-512, @2x, 192x192) and variants (-light, -dark) from a filename. */
export function normalizeStem(path: string): { base: string; variant: Variant } {
  const file = path.split("/").at(-1) ?? ""
  const dot = file.lastIndexOf(".")
  let s = (dot > 0 ? file.slice(0, dot) : file).toLowerCase()
  let variant: Variant = "neutral"
  for (let pass = 0; pass < 4; pass++) {
    const prev = s
    const vMatch = s.match(/[-_.](light|dark)$/)
    if (vMatch && s.length > vMatch[0].length) {
      variant = vMatch[1] as "light" | "dark"
      s = s.slice(0, -vMatch[0].length)
      continue
    }
    const atMatch = s.match(/@[1-4]x$/)
    if (atMatch && s.length > atMatch[0].length) {
      s = s.slice(0, -atMatch[0].length)
      continue
    }
    const dimMatch = s.match(/[-_.]\d{1,4}x\d{1,4}$/)
    if (dimMatch && s.length > dimMatch[0].length) {
      s = s.slice(0, -dimMatch[0].length)
      continue
    }
    const szMatch = s.match(/[-_.]\d{2,4}(?:px)?$/)
    if (szMatch && s.length > szMatch[0].length) {
      s = s.slice(0, -szMatch[0].length)
      continue
    }
    const gluedDim = s.match(/\d{2,4}x\d{2,4}$/)
    if (gluedDim && s.length > gluedDim[0].length) {
      s = s.slice(0, -gluedDim[0].length)
      continue
    }
    const gluedSize = s.match(/^(logo|logomark|icon|favicon|brand|mark|app-icon|appicon|apple-touch-icon)(16|24|32|48|64|72|96|120|128|144|152|167|180|192|256|384|512|1024)$/)
    if (gluedSize) {
      s = gluedSize[1]!
      continue
    }
    if (s === prev) break
  }
  return { base: s.replace(/_/g, "-"), variant }
}

const COMPOUND_ANCHOR_RANK: Record<string, number> = {
  logo: 6,
  logomark: 6,
  wordmark: 6,
  brandmark: 6,
  icon: 7,
  appicon: 7,
  brand: 8,
  favicon: 9,
}
const LOGO_MONOGRAM_ANCHORS = new Set(["logo", "logomark", "wordmark", "brandmark", "brand"])
const LIGHT_VARIANT_WORDS = new Set([
  "light", "white", "branco", "branca", "claro", "clara", "blanco", "blanca", "blanc", "blanche", "weiss", "hell",
  "inverted", "invert", "invertido", "invertida", "reverse", "reversed", "negative", "negativo", "negativa",
  "knockout", "ondark", "darkbg",
])
const DARK_VARIANT_WORDS = new Set([
  "dark", "black", "preto", "preta", "escuro", "escura", "negro", "negra", "noir", "noire", "schwarz", "dunkel",
  "mono", "monochrome", "monocromatico", "monocromatica", "grayscale", "greyscale", "gray", "grey", "cinza", "gris", "grau",
  "onlight", "lightbg",
])
const COLOR_WORDS = new Set([
  // Colours (English, Portuguese, Spanish, French, German)
  "color", "colour", "colored", "coloured", "colorful", "colourful", "multicolor", "multicolour", "fullcolor", "fullcolour",
  "gradient", "rgb", "cmyk", "tint", "tinted",
  "red", "blue", "green", "yellow", "orange", "purple", "violet", "pink", "magenta", "cyan", "teal", "indigo", "navy",
  "amber", "gold", "golden", "silver", "bronze", "brown", "beige", "cream", "ivory", "coral", "crimson", "scarlet",
  "maroon", "burgundy", "lime", "olive", "mint", "emerald", "aqua", "turquoise", "sky", "cobalt", "azure", "cerulean",
  "lavender", "lilac", "plum", "peach", "ochre", "slate", "charcoal", "copper", "rose", "ruby", "sapphire", "jade",
  "cor", "colorido", "colorida", "azul", "vermelho", "vermelha", "verde", "amarelo", "amarela", "laranja", "roxo", "roxa",
  "violeta", "rosa", "ciano", "turquesa", "dourado", "dourada", "prata", "prateado", "prateada", "marrom", "bege", "creme",
  "vinho", "lilas", "esmeralda", "safira", "rubi", "cobre", "ouro", "degrade", "gradiente",
  "amarillo", "amarilla", "rojo", "roja", "morado", "morada", "naranja", "dorado", "dorada", "plateado", "plateada",
  "jaune", "rouge", "bleu", "bleue", "vert", "verte", "dore", "argente",
  "gelb", "rot", "blau", "gruen", "grun", "lila", "braun", "silber",
])
const SIZE_WORDS = new Set([
  "small", "sm", "medium", "md", "large", "lg", "big", "xl", "xxl", "tiny", "micro", "mini",
  "hd", "hi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi", "retina", "hires", "lowres",
])
const ICON_EXTRA_WORDS = new Set(["app", "pwa", "maskable"])
const LOGO_MODIFIER_WORDS = new Set([
  ...COLOR_WORDS,
  ...SIZE_WORDS,
  ...ICON_EXTRA_WORDS,
  // Secondary brand/shape nouns
  "mark", "symbol", "emblem", "monogram", "glyph", "lockup", "signet", "crest", "site", "web",
  // Role / prominence
  "primary", "secondary", "main", "default", "official", "standard", "alt", "alternate", "alternative",
  "principal", "secundario", "secundaria", "padrao", "oficial", "original", "classic", "modern", "new", "current", "final",
  "positive", "positivo", "positiva",
  // Shape / orientation / layout / style / PWA mask
  "full", "completo", "completa", "vertical", "horizontal", "stacked", "inline", "compact", "compacto", "compacta",
  "minimal", "simple", "simples", "simplified", "short", "long", "wide", "tall", "narrow",
  "expanded", "extended", "condensed",
  "text", "notext", "only", "solo", "alone",
  "square", "quadrado", "quadrada", "round", "rounded", "redondo", "redonda", "circle", "circular", "circulo",
  "pill", "oval", "hex", "hexagon", "diamond", "shield", "box", "boxed", "framed", "border", "bordered", "padded", "padding",
  "mask", "any", "adaptive", "transparent", "transparente", "alpha", "clear",
  "solid", "solido", "solida", "filled", "fill", "outline", "outlined", "stroke", "line", "flat", "plain", "clean",
  "glossy", "3d", "2d", "vector", "svg", "png",
  // Connectors used in variant names (logo-on-dark, logo-no-bg, logo-sem-fundo, logo-dark-mode)
  "on", "bg", "background", "fundo", "mode", "theme", "tema", "sem", "no", "with", "com",
])
const NON_OWNER_WORDS = new Set([
  "sponsor", "sponsors", "sponsored", "partner", "partners", "partnership",
  "backer", "backers", "donor", "donors", "supporter", "supporters",
  "powered", "affiliate", "vendor", "thirdparty", "client", "clients",
  "customer", "customers", "investor", "investors", "contributor", "contributors",
  "press", "media", "badge", "badges", "award", "awards", "cert", "certified",
])
const SIZE_TOKEN = /^(?:x?\d{2,4}(?:px)?|\d{1,4}x\d{1,4}|[1-4]x)$/
const SIZE_OR_VER_TOKEN = /^(?:x?\d{2,4}(?:px)?|\d{1,4}x\d{1,4}|[1-4]x|v\d{1,2})$/

function hasNonOwnerWord(path: string): boolean {
  const file = path.split("/").at(-1) ?? ""
  const dot = file.lastIndexOf(".")
  const stem = (dot > 0 ? file.slice(0, dot) : file).toLowerCase()
  return stem.split(/[-_.\s]+/).some(t => NON_OWNER_WORDS.has(t))
}

/** Returns the sorted non-size word key for `icon-<word>` / `<word>-icon` files, used to spot UI icon folders. */
function iconWordKey(path: string): string | undefined {
  const file = path.split("/").at(-1) ?? ""
  const dot = file.lastIndexOf(".")
  const stem = (dot > 0 ? file.slice(0, dot) : file).toLowerCase().replace(/@[1-4]x$/, "")
  const { base } = normalizeStem(path)
  if (base === "apple-touch-icon" || base === "apple-touch-icon-precomposed" || base === "android-chrome" || base === "app-icon") return
  const tokens = stem.split(/[-_.\s]+/).filter(Boolean)
  if (!tokens.includes("icon")) return
  if (tokens.some(t => t !== "icon" && COMPOUND_ANCHOR_RANK[t] !== undefined)) return
  const rest = tokens.filter(t => t !== "icon" && !SIZE_OR_VER_TOKEN.test(t))
  if (!rest.length) return
  return rest.sort().join("-")
}

function matchLogoName(path: string, repo: string): { rank: number; variant: Variant; repoNameOnly?: boolean; iconOnly?: boolean } | undefined {
  const { base, variant } = normalizeStem(path)
  if (!base) return
  const r = repo.toLowerCase().replace(/_/g, "-").replace(/[^a-z0-9-]/g, "")
  const rCompact = r.replace(/-/g, "")

  // Exact names (ranks 0..5)
  if (base === "logo" || base === "logomark") return { rank: 0, variant }
  if (r && (base === `${r}-logo` || base === `logo-${r}` || (rCompact && base === `${rCompact}logo`))) return { rank: 0, variant }
  if (base === "icon") return { rank: 1, variant, iconOnly: true }
  if (r && (base === `${r}-icon` || base === `icon-${r}`)) return { rank: 1, variant, iconOnly: true }
  if (base === "brand" || base === "mark") return { rank: 2, variant }
  if (base === "app-icon" || base === "appicon" || base === "android-chrome") return { rank: 3, variant }
  if (base === "apple-touch-icon" || base === "apple-touch-icon-precomposed") return { rank: 4, variant }
  if (base === "favicon") return { rank: 5, variant }

  // Compound names with logo/icon/brand/favicon as a whole word plus colour/shape/variant modifiers (ranks 6..9).
  const tokens = base.split(/[-.]+/).filter(Boolean)
  if (tokens.length >= 2) {
    let bestAnchor = Infinity
    let hasMonogramAnchor = false
    let hasNonIconAnchor = false
    for (const t of tokens) {
      const ar = COMPOUND_ANCHOR_RANK[t]
      if (ar !== undefined) {
        if (ar < bestAnchor) bestAnchor = ar
        if (LOGO_MONOGRAM_ANCHORS.has(t)) hasMonogramAnchor = true
        if (t !== "icon") hasNonIconAnchor = true
      }
    }
    if (bestAnchor < Infinity) {
      const iconOnly = !hasNonIconAnchor
      const repoTokens = r ? r.split("-").filter(Boolean) : []
      let rest = tokens
      if (repoTokens.length) {
        let stripped = false
        for (let i = 0; i <= tokens.length - repoTokens.length; i++) {
          let ok = true
          for (let j = 0; j < repoTokens.length; j++) {
            if (tokens[i + j] !== repoTokens[j]) { ok = false; break }
          }
          if (ok) {
            rest = [...tokens.slice(0, i), ...tokens.slice(i + repoTokens.length)]
            stripped = true
            break
          }
        }
        if (!stripped && repoTokens.length > 1 && rCompact) {
          const idx = tokens.indexOf(rCompact)
          if (idx >= 0) rest = [...tokens.slice(0, idx), ...tokens.slice(idx + 1)]
        }
      }

      let compoundVariant: Variant = variant
      let allAllowed = true
      for (const t of rest) {
        if (NON_OWNER_WORDS.has(t)) { allAllowed = false; break }
        if (COMPOUND_ANCHOR_RANK[t] !== undefined) continue
        if (LIGHT_VARIANT_WORDS.has(t)) {
          if (compoundVariant === "neutral") compoundVariant = "light"
          continue
        }
        if (DARK_VARIANT_WORDS.has(t)) {
          if (compoundVariant === "neutral") compoundVariant = "dark"
          continue
        }
        if (iconOnly) {
          if (ICON_EXTRA_WORDS.has(t) || COLOR_WORDS.has(t) || SIZE_WORDS.has(t) || SIZE_TOKEN.test(t)) continue
          allAllowed = false
          break
        }
        if (LOGO_MODIFIER_WORDS.has(t) || SIZE_OR_VER_TOKEN.test(t)) continue
        if (t.length === 1 && /^[a-z]$/.test(t) && (hasMonogramAnchor || (r && t === r[0]))) continue
        allAllowed = false
        break
      }
      if (allAllowed) return { rank: bestAnchor, variant: compoundVariant, ...(iconOnly && { iconOnly: true }) }
    }
  }

  // File named only like the repository, without logo/icon/brand/favicon in its name.
  if (r && (base === r || (rCompact && base === rCompact))) return { rank: 10, variant, repoNameOnly: true }
}

function joinPosix(...parts: string[]): string | undefined {
  const out: string[] = []
  for (const part of parts) {
    for (const seg of part.split("/")) {
      if (!seg || seg === ".") continue
      if (seg === "..") { if (!out.length) return; out.pop() }
      else out.push(seg)
    }
  }
  return out.join("/")
}

function resolveRef(fromFile: string, raw: string, byPath: Map<string, TreeEntry>): TreeEntry | undefined {
  let ref = raw.trim().replace(/[?#][\s\S]*$/, "").trim()
  if (!ref || /[\x00-\x1f\x7f]/.test(ref)) return
  // Ignore any URL with a scheme or protocol-relative //: never fetch from another site.
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("//")) return
  const tries = [ref]
  try { const dec = decodeURIComponent(ref); if (dec !== ref) tries.push(dec) } catch {}
  const baseDir = dirOf(fromFile)
  for (const t of tries) {
    if (t.startsWith("/")) {
      const rel = t.replace(/^\/+/, "")
      if (!rel) continue
      const guesses = [
        joinPosix(baseDir, rel),
        joinPosix(baseDir, "public", rel),
        joinPosix(baseDir, "static", rel),
      ]
      if (baseDir === "src" || baseDir.endsWith("/src")) {
        const up = dirOf(baseDir)
        guesses.push(joinPosix(up, "public", rel), joinPosix(up, "static", rel))
      }
      for (const g of guesses) {
        const hit = g ? byPath.get(g) : undefined
        if (hit) return hit
      }
    } else {
      const g = joinPosix(baseDir, t)
      const hit = g ? byPath.get(g) : undefined
      if (hit) return hit
    }
  }
}

function parseTagAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  // Skip the tag name itself.
  const space = tag.search(/\s/)
  if (space < 0) return out
  const body = tag.slice(space)
  for (const m of body.matchAll(re)) {
    const k = m[1]!.toLowerCase()
    const v = m[2] ?? m[3] ?? m[4] ?? ""
    out[k] = decodeEntities(v)
  }
  return out
}

function extractManifestIcons(content: string): string[] {
  try {
    const j = JSON.parse(content) as { icons?: unknown }
    if (!Array.isArray(j?.icons)) return []
    const out: string[] = []
    for (const item of j.icons) {
      if (item && typeof item === "object" && typeof (item as { src?: unknown }).src === "string") {
        out.push((item as { src: string }).src)
      }
    }
    return out
  } catch { return [] }
}

function extractHtmlLinks(content: string): { href: string; kind: "html-icon" | "html-touch" }[] {
  const out: { href: string; kind: "html-icon" | "html-touch" }[] = []
  const cleaned = content.replace(/<!--[\s\S]*?-->/g, "")
  for (const m of cleaned.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(m[0])
    const href = attrs.href?.trim()
    const rel = (attrs.rel ?? "").toLowerCase().trim().split(/\s+/).filter(Boolean)
    if (!href || !rel.length) continue
    if (rel.includes("icon")) out.push({ href, kind: "html-icon" })
    else if (rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed")) out.push({ href, kind: "html-touch" })
  }
  return out
}

const BADGE_PATH = /(?:^|[/_.-])(badges?|shields?|coverage|codecov|coveralls|travis|circleci|build[-_]?status|ci[-_]?status|github[-_]?actions|license|downloads|sponsor|donate|patreon|opencollective)(?:[/_.-]|$)/i
const BADGE_ALT = /\b(badge|build|ci|status|coverage|license|version|downloads|stars|passing|failing|workflow|npm|pypi|crates|release|discord|twitter|sponsor|donate)\b/i
const README_LOGO_WORDS = new Set(["logo", "logomark", "icon", "favicon", "brand", "brandmark", "emblem"])
const README_LOGO_FILLERS = new Set([
  "the", "our", "a", "of", "for",
  "project", "repo", "repository", "app", "application", "site", "web",
  "official", "main", "primary", "mark", "wordmark", "symbol",
  "light", "dark", "white", "black", "color", "colour", "mono", "monochrome", "theme", "mode",
  "image", "img", "svg", "png",
])
const README_NON_LOGO_ALT = /\b(screenshots?|screen[-_ ]?shots?|diagrams?|architecture|flowcharts?|previews?|demos?|screencasts?|recordings?)\b/i

function isBadge(src: string, alt: string): boolean {
  if (BADGE_PATH.test(src)) return true
  const a = alt.trim()
  if (a && BADGE_ALT.test(a) && !/\b(logo|icon|brand|mark)\b/i.test(a)) return true
  return false
}

function isReadmeLogoAlt(alt: string, repo = ""): boolean {
  const a = alt.trim()
  if (!a || README_NON_LOGO_ALT.test(a)) return false
  const tokens = a.toLowerCase().replace(/['’]s\b/g, "").match(/[\p{L}\p{N}]+/gu)
  if (!tokens?.length || !tokens.some(t => README_LOGO_WORDS.has(t))) return false
  const isPlain = (ts: readonly string[]) => ts.every(t => README_LOGO_WORDS.has(t) || README_LOGO_FILLERS.has(t))
  if (isPlain(tokens)) return true

  const repoTokens = repo.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  if (!repoTokens.length) return false
  const repoCompact = repoTokens.join("")

  for (let i = 0; i <= tokens.length - repoTokens.length; i++) {
    let ok = true
    for (let j = 0; j < repoTokens.length; j++) {
      if (tokens[i + j] !== repoTokens[j]) { ok = false; break }
    }
    if (ok) {
      const rest = [...tokens.slice(0, i), ...tokens.slice(i + repoTokens.length)]
      if (rest.some(t => README_LOGO_WORDS.has(t)) && isPlain(rest)) return true
    }
  }
  if (repoTokens.length > 1) {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === repoCompact) {
        const rest = [...tokens.slice(0, i), ...tokens.slice(i + 1)]
        if (rest.some(t => README_LOGO_WORDS.has(t)) && isPlain(rest)) return true
      }
    }
  }
  return false
}

function isReadmeOnlyUnnamed(c: Candidate): boolean {
  return !c.namedLogo && c.sources.length === 1 && c.sources[0] === "readme"
}

function extractReadmeImages(readmePath: string, content: string, byPath: Map<string, TreeEntry>): { entry: TreeEntry; alt: string; badge: boolean }[] {
  // Drop fenced code blocks and HTML comments before scanning for images.
  const stripped = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")

  const defs = new Map<string, string>()
  for (const m of stripped.matchAll(/^[ \t]{0,3}\[([^\]]+)\]:[ \t]*<?([^>\s]+)>?/gm)) {
    defs.set(m[1]!.trim().toLowerCase(), m[2]!)
  }

  const hits: { at: number; src: string; alt: string }[] = []
  for (const m of stripped.matchAll(/!\[([^\]]*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g)) {
    hits.push({ at: m.index!, alt: m[1] ?? "", src: m[2] ?? m[3] ?? "" })
  }
  for (const m of stripped.matchAll(/!\[([^\]]*)\]\[([^\]]*)\]/g)) {
    const ref = (m[2] || m[1] || "").trim().toLowerCase()
    const src = defs.get(ref)
    if (src) hits.push({ at: m.index!, alt: m[1] ?? "", src })
  }
  for (const m of stripped.matchAll(/<img\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(m[0])
    if (attrs.src) hits.push({ at: m.index!, alt: attrs.alt ?? "", src: attrs.src })
  }
  hits.sort((a, b) => a.at - b.at)

  const resolved: { entry: TreeEntry; alt: string; badge: boolean }[] = []
  for (const h of hits) {
    const entry = resolveRef(readmePath, h.src, byPath)
    if (entry) resolved.push({ entry, alt: h.alt, badge: isBadge(h.src, h.alt) })
  }
  return resolved
}

/** Finds and pre-ranks candidate logo files from a repository listing and any loaded manifest/index.html/README texts. */
export function candidates(
  entries: readonly TreeEntry[],
  opts: { repo?: string; texts?: Map<string, string> | Record<string, string> } = {},
): Candidate[] {
  const repo = (opts.repo ?? "").toLowerCase()
  const textMap = opts.texts instanceof Map ? opts.texts : new Map(Object.entries(opts.texts ?? {}))
  const byPath = new Map<string, TreeEntry>()
  const iconKeysByDir = new Map<string, Set<string>>()
  for (const e of entries) {
    if (IMAGE_EXTS.has(extOf(e.path)) && !hasExcludedDir(e.path)) {
      byPath.set(e.path, e)
      const key = iconWordKey(e.path)
      if (key) {
        const d = dirOf(e.path)
        let set = iconKeysByDir.get(d)
        if (!set) { set = new Set(); iconKeysByDir.set(d, set) }
        set.add(key)
      }
    }
  }
  const iconSetDirs = new Set<string>()
  for (const [d, keys] of iconKeysByDir) {
    if (keys.size >= 2) iconSetDirs.add(d)
  }

  const found = new Map<string, Candidate>()
  const add = (
    entry: TreeEntry,
    source: SourceKind,
    nameRank: number,
    placeRank: number,
    variant: Variant,
    namedLogo: boolean,
    pkg?: string,
    readmeLogoAlt?: boolean,
    repoNameOnly?: boolean,
    readmeNonLogoAlt?: boolean,
    iconSetUnsure?: boolean,
  ) => {
    const explicitLink = source === "manifest" || source === "html-icon" || source === "html-touch"
    const prev = found.get(entry.path)
    if (!prev) {
      found.set(entry.path, {
        path: entry.path, sha: entry.sha, size: entry.size,
        nameRank, placeRank, variant, sources: [source], namedLogo,
        ...(pkg && { pkg }),
        ...(repoNameOnly && { repoNameOnly: true }),
        ...(iconSetUnsure && !explicitLink && { iconSetUnsure: true }),
        ...(readmeLogoAlt && { readmeLogoAlt: true }),
        ...(readmeNonLogoAlt && { readmeNonLogoAlt: true }),
      })
      return
    }
    if (!prev.sources.includes(source)) prev.sources.push(source)
    if (nameRank < prev.nameRank) prev.nameRank = nameRank
    if (placeRank < prev.placeRank) { prev.placeRank = placeRank; prev.pkg = pkg }
    if (namedLogo) { prev.namedLogo = true; delete prev.repoNameOnly }
    else if (repoNameOnly && !prev.namedLogo) prev.repoNameOnly = true
    if (explicitLink) delete prev.iconSetUnsure
    else if (iconSetUnsure && !prev.sources.some(s => s === "manifest" || s === "html-icon" || s === "html-touch")) {
      prev.iconSetUnsure = true
    }
    if (readmeLogoAlt) prev.readmeLogoAlt = true
    if (readmeNonLogoAlt) prev.readmeNonLogoAlt = true
  }

  // 1. Direct filename matches in allowed places.
  for (const e of byPath.values()) {
    const d = dirOf(e.path)
    const place = matchPlace(d)
    if (!place) continue
    const named = matchLogoName(e.path, repo)
    if (!named) continue
    const inIconSet = !!named.iconOnly && iconSetDirs.has(d)
    add(e, "name", named.rank, place.placeRank, named.variant, !named.repoNameOnly, place.pkg, false, named.repoNameOnly, false, inIconSet)
  }

  // 2. Web manifests and index.html in allowed places, and root README.
  let rootReadme: { path: string; text: string } | undefined
  for (const e of entries) {
    if (e.size <= 0 || e.size > MAX_TEXT_FILE) continue
    const text = textMap.get(e.path)
    if (text === undefined || Buffer.byteLength(text, "utf8") > MAX_TEXT_FILE) continue
    const base = e.path.split("/").at(-1)!.toLowerCase()
    if (!e.path.includes("/") && /^readme(?:\.(?:md|markdown|mdx|txt|rst))?$/.test(base)) {
      if (!rootReadme || base === "readme.md") rootReadme = { path: e.path, text }
      continue
    }
    const tPlace = matchTextPlace(e.path)
    if (!tPlace) continue
    if (base === "manifest.json" || base.endsWith(".webmanifest")) {
      for (const src of extractManifestIcons(text)) {
        const img = resolveRef(e.path, src, byPath)
        if (!img) continue
        const named = matchLogoName(img.path, repo)
        const { variant } = normalizeStem(img.path)
        const imgPlace = matchPlace(dirOf(img.path))
        const place = imgPlace && imgPlace.placeRank < tPlace.placeRank ? imgPlace : tPlace
        add(
          img, "manifest", named && !named.repoNameOnly ? named.rank : 10, place.placeRank,
          named?.variant ?? variant, !!named && !named.repoNameOnly, place.pkg, false, named?.repoNameOnly,
        )
      }
    } else if (base === "index.html") {
      for (const link of extractHtmlLinks(text)) {
        const img = resolveRef(e.path, link.href, byPath)
        if (!img) continue
        const named = matchLogoName(img.path, repo)
        const { variant } = normalizeStem(img.path)
        const imgPlace = matchPlace(dirOf(img.path))
        const place = imgPlace && imgPlace.placeRank < tPlace.placeRank ? imgPlace : tPlace
        const defaultRank = link.kind === "html-touch" ? 4 : 5
        add(
          img, link.kind, named && !named.repoNameOnly ? named.rank : defaultRank, place.placeRank,
          named?.variant ?? variant, !!named && !named.repoNameOnly, place.pkg, false, named?.repoNameOnly,
        )
      }
    }
  }

  if (rootReadme) {
    const readmeImgs = extractReadmeImages(rootReadme.path, rootReadme.text, byPath)
    const hit = readmeImgs.find(h => !h.badge)
    if (hit) {
      const named = matchLogoName(hit.entry.path, repo)
      const { variant } = normalizeStem(hit.entry.path)
      const imgPlace = matchPlace(dirOf(hit.entry.path))
      add(
        hit.entry, "readme", named ? named.rank : 11, imgPlace?.placeRank ?? 2,
        named?.variant ?? variant, !!named && !named.repoNameOnly, imgPlace?.pkg,
        !hasNonOwnerWord(hit.entry.path) && isReadmeLogoAlt(hit.alt, repo),
        named?.repoNameOnly,
        README_NON_LOGO_ALT.test(hit.alt),
      )
    }
    // Also record non-logo alt text (screenshot, diagram, demo, preview) for any candidate referenced later in the README.
    for (const h of readmeImgs) {
      if (!README_NON_LOGO_ALT.test(h.alt)) continue
      const existing = found.get(h.entry.path)
      if (existing) existing.readmeNonLogoAlt = true
    }
  }

  // Pre-sort so the most promising candidates are fetched first (up to MAX_SCAN_FILES).
  return [...found.values()].sort((a, b) => {
    const aReadmeOnly = isReadmeOnlyUnnamed(a) ? 1 : 0
    const bReadmeOnly = isReadmeOnlyUnnamed(b) ? 1 : 0
    if (aReadmeOnly !== bReadmeOnly) return aReadmeOnly - bReadmeOnly
    const aRepoUnsure = a.repoNameOnly && a.readmeNonLogoAlt ? 1 : 0
    const bRepoUnsure = b.repoNameOnly && b.readmeNonLogoAlt ? 1 : 0
    if (aRepoUnsure !== bRepoUnsure) return aRepoUnsure - bRepoUnsure
    const aIconSetUnsure = a.iconSetUnsure ? 1 : 0
    const bIconSetUnsure = b.iconSetUnsure ? 1 : 0
    if (aIconSetUnsure !== bIconSetUnsure) return aIconSetUnsure - bIconSetUnsure
    const aGroup = nameGroup(a.nameRank)
    const bGroup = nameGroup(b.nameRank)
    if (aGroup !== bGroup) return aGroup - bGroup
    const aSvg = extOf(a.path) === "svg" ? 0 : 1
    const bSvg = extOf(b.path) === "svg" ? 0 : 1
    if (aSvg !== bSvg) return aSvg - bSvg
    if (a.nameRank !== b.nameRank) return a.nameRank - b.nameRank
    if (a.placeRank !== b.placeRank) return a.placeRank - b.placeRank
    const aVar = a.variant === "neutral" ? 0 : 1
    const bVar = b.variant === "neutral" ? 0 : 1
    if (aVar !== bVar) return aVar - bVar
    if (aSvg === 1 && b.size !== a.size) return b.size - a.size
    return a.path.localeCompare(b.path)
  })
}

/** Deterministic fingerprint of the candidate files, so commits touching other files skip rescanning. */
export function fingerprint(cands: readonly Pick<Candidate, "path" | "sha">[]): string {
  const lines = [...cands].sort((a, b) => a.path.localeCompare(b.path)).map(c => `${c.path}\0${c.sha}`)
  return sha256(lines.join("\n"))
}

// --- 3. Choosing the logo (ranking + UNSURE rules) ---

export type CandidateFile = { cand: Candidate; file: LogoFile }
export type Choice = { found?: LogoFile; list: LogoFile[]; icon?: LogoFile }

const FRAMEWORK_NAMES = new Set([
  "vite", "react", "next", "nextjs", "vercel", "nuxt", "nuxtjs", "svelte", "sveltekit",
  "angular", "tauri", "gatsby", "vue", "vuejs", "astro", "remix",
  "vite-logo", "react-logo", "next-logo", "nextjs-logo", "vercel-logo", "nuxt-logo", "svelte-logo", "angular-logo", "tauri-logo",
])
const FRAMEWORK_HASH_OWNERS: Record<string, readonly string[]> = {
  // Vite (create-vite)
  "61bc9a161de58248288e6905425d7180f0624c2865007b97d763fdac12043a66": ["vite"], // public/favicon.svg (Vite 8+)
  "4a748afd443918bb16591c834c401dae33e87861ab5dbad0811c3a3b4a9214fb": ["vite"], // public/vite.svg (Vite 3-7)
  "17e50649ce0babbf448e8a728d4475192b60b4d096a7d9414df727128435519e": ["vite"], // src/favicon.svg (Vite 2)
  // Next.js (create-next-app)
  "c28fdd2a4f31e2dc64f653962286da5c82a4cdfc518b242d32812c624e9a19a4": ["next", "nextjs", "next-js", "vercel"], // app/favicon.ico & public/favicon.ico (Next 15+)
  "2b8ad2d33455a8f736fc3a8ebf8f0bdea8848ad4c0db48a2833bd0f9cd775932": ["next", "nextjs", "next-js", "vercel"], // app/favicon.ico & public/favicon.ico (Next 13-15)
  "f081337b2fee635b455b63275406a3e7f39d6a014e25ad90dab5a67e62a12ac4": ["vercel", "next", "nextjs", "next-js"], // public/vercel.svg
  // Create React App
  "3d10f7da6c603178340081668c4ac5b3ae9743ca9a262ab0fcd312fbb9f48bdd": ["react", "create-react-app"], // public/favicon.ico
  "c386396ec70db3608075b5fbfaac4ab1ccaa86ba05a68ab393ec551eb66c3e00": ["react", "create-react-app"], // public/logo192.png
  "9ea4f4da7050c0cc408926f6a39c253624e9babb1d43c7977cd821445a60b461": ["react", "create-react-app"], // public/logo512.png
  // Astro
  "2d7a310283d6f9cc753210d83224cd6db6348cb82a5536348884e5831d46203f": ["astro"], // public/favicon.svg
  "09d2ac08d8cca9b6e1f90221f345a8c4dd0371c64a0dc52b6f96fc589b1e3d67": ["astro"], // public/favicon.ico
  // Svelte / SvelteKit
  "d7d9227f0fe5bfb4189fb6ba4dd9e2d524f6a1dfd02bd901c65330987675c0b3": ["svelte", "sveltekit", "kit"], // sv create favicon.svg
  "5146ed79b486cb9e1cdcdd7814cd22ae78e70ceb30fa06b4cd9a16cf121bc9e6": ["svelte", "sveltekit", "kit"], // SvelteKit static/favicon.png
  // Nuxt
  "1057b17aec08a7191d134000203947f195a8aa7c84c39f1164cee8d01279762a": ["nuxt", "nuxtjs"], // public/favicon.ico
  // Vue (create-vue)
  "db74ab0b78338c1f778f8398c45f4103c99aea0e845a3118a7750b4eeafd3445": ["vue", "vuejs", "create-vue"], // public/favicon.ico
  // Angular
  "f9102be80297c0529207607be5277b4f90bca89d65988fa1771b91c7894e815f": ["angular", "angular-cli"], // public/favicon.ico (Angular 18+)
  "2d0a4f5a77c788b084919b1b8cad5713d9dfc3388ef29969c4cb66c28092e683": ["angular", "angular-cli"], // src/favicon.ico (Angular 13-17)
  // React Router / Remix
  "c10d2b470d85e242fe26871931b22cd2caf3dfb69299e938d80fac0ca042feea": ["react-router", "remix"], // public/favicon.ico (React Router 7)
  "5e69dcb9a74402ac767f18703c01b10487bbd767f7d6c75b0d65c3d0d32a5a92": ["remix"], // public/favicon.ico (Remix)
  // Tauri
  "b5d93c8ec365c08b11bd006e46a46e227c681d30bb295af3d017573bfc752a83": ["tauri"], // icon.png
  "e38ca88e1d5490f3dcbc3c3fa525f7fcb7b80fff3cb2f3a4eb1b2d018c0915c1": ["tauri"], // icon.ico
  // Docusaurus
  "7fe55819f14792d942d86092f519b6d425e995337b482a8743e363cf5ac0ae30": ["docusaurus"], // static/img/favicon.ico
  "c2ae4b0e5603791e869ed5bc34a60a709d1ec6343fc22f75d97937aaafafd7f7": ["docusaurus"], // static/img/logo.svg
  // Gatsby
  "3046660f71962450db77df27f0cc7b5ffa4a1c4bb5090a6f73f4315eb8e1926f": ["gatsby"], // src/images/gatsby-icon.png
  // Expo
  "a4e030697a7571b3e95d31860e4da55d2f98e5e861e2b55e414f45a8556828ba": ["expo"], // assets/favicon.png
  // SolidStart
  "22b961653f6ad3887172b907e0299390c640ef904ac81f2c469c15c362beb8a7": ["solid", "solidstart", "solid-start"], // public/favicon.ico
}
/** Known sha256 hashes of unmodified starter-template icons (Vite, Next, CRA, Astro, Svelte, Nuxt, Vue, Angular, etc.). */
export const FRAMEWORK_HASHES = new Set<string>(Object.keys(FRAMEWORK_HASH_OWNERS))

export function isFrameworkDefault(path: string, id: string, repo = ""): boolean {
  const r = repo.toLowerCase().replace(/_/g, "-").replace(/[^a-z0-9-]/g, "")
  if (FRAMEWORK_HASHES.has(id)) {
    const owners = FRAMEWORK_HASH_OWNERS[id]
    return !r || !owners?.includes(r)
  }
  const { base } = normalizeStem(path)
  if (!FRAMEWORK_NAMES.has(base)) return false
  // If the repository itself is that framework, its own name is not a foreign starter icon.
  return !r || (base !== r && base !== `${r}-logo`)
}

function shapeOf(f: LogoFile): { tier: number; nearlySquare: boolean } | undefined {
  const isSvg = f.type === "image/svg+xml"
  if (f.w === undefined || f.h === undefined) {
    // Dimensionless SVG goes in the wide/fallback SVG tier.
    return isSvg ? { tier: 1, nearlySquare: false } : undefined
  }
  const ratio = Math.max(f.w / f.h, f.h / f.w)
  if (ratio <= 1.2) return { tier: isSvg ? 0 : 2, nearlySquare: true }
  // Wide wordmark up to 4:1, or stacked vertical SVG logo up to 2:1 (reject tall vertical rasters and >4:1 banners).
  if ((f.w >= f.h && ratio <= 4) || (isSvg && ratio <= 2)) return { tier: isSvg ? 1 : 3, nearlySquare: false }
  return undefined
}

/** Name specificity group: 0 exact names (0..5), 1 compound names (6..9), 2 repo-name-only / manifest / readme (10+). */
const nameGroup = (rank: number) => (rank <= 5 ? 0 : rank <= 9 ? 1 : 2)

type Ranked = {
  item: CandidateFile
  shapeTier: number
  nearlySquare: boolean
  framework: boolean
  iconSetUnsure: boolean
  readmeUnnamed: boolean
  repoNameUnsure: boolean
  minDim: number
  area: number
  variantRank: number
}

function compareRanked(a: Ranked, b: Ranked): number {
  if (a.framework !== b.framework) return a.framework ? 1 : -1
  // Icon-only candidates sitting in a folder with several different icon-<word> files rank behind confident logos.
  if (a.iconSetUnsure !== b.iconSetUnsure) return a.iconSetUnsure ? 1 : -1
  // Unsure repo-name-only pictures (non-square or screenshot/diagram/demo/preview alt) rank behind confident logos.
  if (a.repoNameUnsure !== b.repoNameUnsure) return a.repoNameUnsure ? 1 : -1
  // README-only unnamed pictures always rank behind every named, manifest or index.html icon (for SVG too).
  if (a.readmeUnnamed !== b.readmeUnnamed) return a.readmeUnnamed ? 1 : -1
  // Exact logo/icon/brand/favicon names always rank ahead of compound names and unnamed manifest/repo-only files;
  // within each group SVG stays preferred over rasters.
  const aGroup = nameGroup(a.item.cand.nameRank)
  const bGroup = nameGroup(b.item.cand.nameRank)
  if (aGroup !== bGroup) return aGroup - bGroup
  if (a.shapeTier !== b.shapeTier) return a.shapeTier - b.shapeTier
  // Within square rasters: prefer the largest square picture first, then name, place and variant.
  if (a.shapeTier === 2) {
    if (b.minDim !== a.minDim) return b.minDim - a.minDim
    if (b.area !== a.area) return b.area - a.area
    if (a.item.cand.nameRank !== b.item.cand.nameRank) return a.item.cand.nameRank - b.item.cand.nameRank
    if (a.item.cand.placeRank !== b.item.cand.placeRank) return a.item.cand.placeRank - b.item.cand.placeRank
    if (a.variantRank !== b.variantRank) return a.variantRank - b.variantRank
    return a.item.cand.path.localeCompare(b.item.cand.path)
  }
  if (a.item.cand.nameRank !== b.item.cand.nameRank) return a.item.cand.nameRank - b.item.cand.nameRank
  if (a.item.cand.placeRank !== b.item.cand.placeRank) return a.item.cand.placeRank - b.item.cand.placeRank
  if (a.variantRank !== b.variantRank) return a.variantRank - b.variantRank
  if (b.minDim !== a.minDim) return b.minDim - a.minDim
  if (b.area !== a.area) return b.area - a.area
  return a.item.cand.path.localeCompare(b.item.cand.path)
}

function pickNotifyIcon(show: LogoFile | undefined, pool: readonly LogoFile[]): LogoFile | undefined {
  if (!show || RASTER_NOTIFY.has(show.type)) return
  return pool.find(f => RASTER_NOTIFY.has(f.type))
}

/** Orders validated candidates, picks `found` when confident, builds `list` (max 12) and chooses a notification `icon`. */
export function choice(items: readonly CandidateFile[], opts: { repo?: string } = {}): Choice {
  const repo = opts.repo ?? ""
  const ranked: Ranked[] = []
  for (const item of items) {
    const sh = shapeOf(item.file)
    if (!sh) continue
    const w = item.file.w ?? 0, h = item.file.h ?? 0
    const minDim = Math.min(w, h)
    ranked.push({
      item,
      shapeTier: sh.tier,
      nearlySquare: sh.nearlySquare,
      framework: isFrameworkDefault(item.cand.path, item.file.id, repo),
      iconSetUnsure: !!item.cand.iconSetUnsure,
      readmeUnnamed: isReadmeOnlyUnnamed(item.cand),
      repoNameUnsure: !!item.cand.repoNameOnly && (!sh.nearlySquare || !!item.cand.readmeNonLogoAlt),
      minDim,
      area: w * h,
      variantRank: item.cand.variant === "neutral" ? 0 : 1,
    })
  }
  ranked.sort(compareRanked)

  // Deduplicate by content hash, keeping the best-ranked path for each picture.
  const seen = new Set<string>()
  const unique: Ranked[] = []
  for (const r of ranked) {
    if (seen.has(r.item.file.id)) continue
    seen.add(r.item.file.id)
    unique.push(r)
  }

  const list = unique.slice(0, MAX_LIST).map(r => r.item.file)
  const top = unique[0]
  if (!top) return { list }

  // UNSURE rules: keep the files in `list`, but leave `found` empty so the sigil stays.
  let unsure = false
  // 1. Known starter-template default of a framework.
  if (top.framework) unsure = true
  // 2. Icon-only filename inside a folder with several different icon-<word> files.
  if (!unsure && top.iconSetUnsure) unsure = true
  // 3. Picture known only from the README and not named like a logo must be really about square
  //    and have further evidence (such as alt text naming the repo or a plain logo/icon word).
  if (!unsure && top.readmeUnnamed && !(top.nearlySquare && top.item.cand.readmeLogoAlt)) {
    unsure = true
  }
  // 4. Picture named only like the repository (without logo/icon/brand/favicon) must be nearly square
  //    and must not have screenshot/diagram/demo/preview README alt text.
  if (!unsure && top.repoNameUnsure) {
    unsure = true
  }
  // 5. Monorepo has different non-framework logos in several packages and nothing at root or usual place.
  const nonFramework = unique.filter(r => !r.framework)
  const confidentLogos = nonFramework.filter(
    r => !r.iconSetUnsure && !r.repoNameUnsure && (!r.readmeUnnamed || (r.nearlySquare && !!r.item.cand.readmeLogoAlt)),
  )
  if (!unsure && top.item.cand.pkg && !confidentLogos.some(r => !r.item.cand.pkg)) {
    const otherPkg = confidentLogos.some(r => r.item.cand.pkg && r.item.cand.pkg !== top.item.cand.pkg && r.item.file.id !== top.item.file.id)
    if (otherPkg) unsure = true
  }

  const found = unsure ? undefined : top.item.file
  const notifyPool = confidentLogos.map(r => r.item.file)
  const icon = pickNotifyIcon(found, notifyPool)
  return { ...(found && { found }), list, ...(icon && { icon }) }
}

// --- 4. Owner choices and merging search results ---

function cleanLogo(l: Logo): Logo {
  const out: Logo = { pick: l.pick }
  if (l.show) out.show = l.show
  if (l.icon) out.icon = l.icon
  if (l.found) out.found = l.found
  if (l.list?.length) out.list = l.list
  if (l.own) out.own = l.own
  if (l.mark !== undefined) out.mark = l.mark
  if (l.commit !== undefined) out.commit = l.commit
  if (l.at !== undefined) out.at = l.at
  return out
}

/** Applies the owner's `logo` order (`auto`, `file`, `own`, `none`). */
export function chooseLogo(current: Logo | undefined, pick: Logo["pick"], fileId?: string): Logo {
  const prev = current ?? { pick: "auto" as const }
  if (pick === "auto") {
    const show = prev.found
    const icon = pickNotifyIcon(show, prev.list ?? [])
    return cleanLogo({ ...prev, pick: "auto", show, icon })
  }
  if (pick === "file") {
    if (!fileId) throw new Error("Choose a logo from the list.")
    const chosen = prev.list?.find(f => f.id === fileId)
    if (!chosen) throw new Error("That logo is not in the list.")
    const icon = pickNotifyIcon(chosen, prev.list ?? [])
    return cleanLogo({ ...prev, pick: "file", show: chosen, icon })
  }
  if (pick === "own") {
    if (!prev.own) throw new Error("Upload a picture first.")
    return cleanLogo({ ...prev, pick: "own", show: prev.own, icon: undefined })
  }
  return cleanLogo({ ...prev, pick: "none", show: undefined, icon: undefined })
}

/** Merges a new search result without ever replacing what the owner chose (`file`, `own`, `none`). */
export function mergeLogo(
  current: Logo | undefined,
  next: { found?: LogoFile; list: LogoFile[]; icon?: LogoFile; mark: string; commit?: string; at: number },
): Logo {
  const pick = current?.pick ?? "auto"
  const own = current?.own
  let show: LogoFile | undefined
  let icon: LogoFile | undefined
  if (pick === "auto") {
    show = next.found
    icon = next.icon ?? pickNotifyIcon(show, next.list)
  } else if (pick === "file") {
    show = (current?.show && next.list.find(f => f.id === current.show!.id)) ?? current?.show
    icon = pickNotifyIcon(show, next.list) ?? (show && !RASTER_NOTIFY.has(show.type) ? current?.icon : undefined)
  } else if (pick === "own") {
    show = own
  }
  return cleanLogo({
    pick,
    show,
    icon,
    found: next.found,
    list: next.list,
    own,
    mark: next.mark,
    commit: next.commit,
    at: next.at,
  })
}

// --- 5. Storage and HTTP serving ---

let made: Promise<void> | undefined
function bucket() {
  made ??= terrascale!.files().createBucket(BUCKET).then(r => {
    if (!r.ok && r.error.status !== 409) throw new Error(`TerraScale Files does not give a bucket: ${r.error.code}`)
  }).catch(e => { made = undefined; throw e })
  return made.then(() => terrascale!.files().bucket(BUCKET))
}

/** Stores validated logo bytes addressed by their sha256 hex id. */
export async function keepLogoBytes(id: string, data: Uint8Array, type: string): Promise<void> {
  if (!SHA256_RE.test(id)) throw new Error("That is no logo id.")
  if (terrascale) {
    const put = await (await bucket()).put(id, data, { contentType: type })
    if (!put.ok) { console.error("TerraScale Files took no logo:", put.error.code); throw new Error("The logo could not be stored. Try again.") }
    return
  }
  const dest = `${dir}/${id}`
  if (await Bun.file(dest).exists()) return
  const part = `${dir}/${id}.${process.pid}.${Math.random().toString(36).slice(2)}.part`
  try {
    const f = await open(part, "w", 0o600)
    try {
      for (let at = 0; at < data.byteLength;) at += (await f.write(data, at)).bytesWritten
    } finally { await f.close() }
    await rename(part, dest)
  } finally { await rm(part, { force: true }) }
}

async function readLogoBytes(id: string): Promise<BodyInit | undefined> {
  if (!SHA256_RE.test(id)) return
  if (terrascale) {
    const r = await (await bucket()).get(id, {})
    if (r.ok) return r.data.body ?? undefined
    if (r.error.status !== 404) throw new Error("TerraScale Files does not answer.")
  }
  const file = Bun.file(`${dir}/${id}`)
  if (await file.exists()) return file
}

/** Serves a workspace logo with a strict CSP (no scripts, no network loads) and nosniff. */
export async function serveLogo(file: LogoFile, head = false): Promise<Response> {
  const body = await readLogoBytes(file.id)
  if (body === undefined) return new Response("This logo is gone.", { status: 404 })
  return new Response(head ? null : body, {
    status: 200,
    headers: {
      "content-type": file.type,
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "private, max-age=31536000, immutable",
    },
  })
}

/** Takes the raw body of POST /logo/<project>, checks it by content, stores it and sets pick to "own". */
export async function uploadOwn(r: Request, projectId: string): Promise<LogoFile> {
  if (!get("project", projectId)) throw new Error("There is no such workspace.")
  if (Number(r.headers.get("content-length") ?? 0) > MAX_FILE) throw new LogoTooBig()
  const chunks: Uint8Array[] = []
  let size = 0
  if (r.body) {
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      if ((size += chunk.byteLength) > MAX_FILE) throw new LogoTooBig()
      chunks.push(chunk)
    }
  }
  if (!size) throw new Error("That file is empty.")
  const bytes = new Uint8Array(size)
  let off = 0
  for (const c of chunks) { bytes.set(c, off); off += c.byteLength }
  const meta = inspect(bytes)
  if (!meta) throw new Error("A logo must be a PNG, JPEG, WebP, GIF, ICO or safe SVG, up to 1 MB and 16 to 4096 pixels.")
  const id = sha256(bytes)
  await keepLogoBytes(id, bytes, meta.type)
  const file: LogoFile = { id, type: meta.type, size: meta.size, ...(meta.w !== undefined && { w: meta.w }), ...(meta.h !== undefined && { h: meta.h }) }
  const cur = get("project", projectId)
  if (!cur) throw new Error("There is no such workspace.")
  const logo = cleanLogo({ ...(cur.logo ?? { pick: "own" }), pick: "own", own: file, show: file, icon: undefined })
  save("project", { ...cur, logo })
  return file
}

// --- 6. Reading the repository on an own server (at most two `git` calls) ---

export const LIST_SCRIPT = `
COMMIT=$(git rev-parse --verify "origin/$MAIN^{commit}" 2>/dev/null) || exit 1
printf '@commit %s\\n' "$COMMIT"
printf '@tree\\n'
LIST=$(git -c core.quotePath=false ls-tree -r -l "origin/$MAIN" | awk -F '\\t' -v cap=20000 '
  BEGIN { n = 0 }
  NF >= 2 {
    split($1, m, /[[:space:]]+/)
    mode = m[1]; typ = m[2]; sha = m[3]
    path = $2
    if ((mode != "100644" && mode != "100755") || typ != "blob") next
    if (substr(path, 1, 1) == "\\"") next
    lp = tolower(path)
    if (lp ~ /(^|\\/)(node_modules|vendor|third_party|dist|build|coverage|test|tests|__tests__|fixtures|examples|demo|templates)\\//) next
    is_img = (lp ~ /\\.(svg|png|ico|webp|jpe?g|gif)$/)
    is_txt = (lp ~ /^readme(\\.(md|markdown|mdx|txt|rst))?$/ || lp ~ /(^|\\/)(index\\.html|manifest\\.json|[^\\/]+\\.webmanifest)$/)
    if (!is_img && !is_txt) next
    print $0
    if (++n >= cap) exit
  }
')
printf '%s\\n' "$LIST"
printf '@texts\\n'
printf '%s\\n' "$LIST" | awk -F '\\t' '
  NF >= 2 {
    split($1, m, /[[:space:]]+/)
    sha = m[3]; sz = m[4] + 0; path = $2; lp = tolower(path)
    if (sz <= 0 || sz > 262144) next
    if (lp ~ /^readme(\\.(md|markdown|mdx|txt|rst))?$/ || lp ~ /(^|\\/)(index\\.html|manifest\\.json|[^\\/]+\\.webmanifest)$/) {
      tmp = path
      depth = gsub(/\\//, "/", tmp)
      printf "%d\\t%d\\t%s\\t%s\\n", depth, sz, sha, path
    }
  }
' | sort -n | awk -F '\\t' -v maxf=12 -v maxb=1048576 '
  NF >= 4 {
    if (n >= maxf || total + $2 > maxb) exit
    n++; total += $2
    printf "%s\\t%s\\n", $3, $4
  }
' | while IFS=$'\\t' read -r sha path; do
  [[ "$sha" =~ ^[0-9a-f]{40,64}$ ]] || continue
  printf '@text %s\\t%s\\n' "$sha" "$path"
  git cat-file blob "$sha" | base64 | tr -d '\\n'
  printf '\\n@end\\n'
done
`

export const BLOB_SCRIPT = `
while IFS= read -r sha; do
  [ -n "$sha" ] || continue
  [[ "$sha" =~ ^[0-9a-f]{40,64}$ ]] || continue
  printf '@blob %s\\n' "$sha"
  git cat-file blob "$sha" | base64 | tr -d '\\n'
  printf '\\n@end\\n'
done <<< "$SHAS"
`

export function parseListOutput(out: string): { commit: string; tree: TreeEntry[]; texts: Map<string, string> } | undefined {
  const lines = out.split("\n")
  let commit = ""
  const treeLines: string[] = []
  const texts = new Map<string, string>()
  let section: "none" | "tree" | "texts" = "none"
  let curPath: string | undefined
  let curB64 = ""
  for (const line of lines) {
    if (line.startsWith("@commit ")) { commit = line.slice(8).trim(); continue }
    if (line === "@tree") { section = "tree"; continue }
    if (line === "@texts") { section = "texts"; continue }
    if (section === "tree") {
      if (line) treeLines.push(line)
      continue
    }
    if (section === "texts") {
      if (line.startsWith("@text ")) {
        const rest = line.slice(6)
        const tab = rest.indexOf("\t")
        if (tab > 0) { curPath = rest.slice(tab + 1); curB64 = "" }
      } else if (line === "@end" && curPath !== undefined) {
        try { texts.set(curPath, Buffer.from(curB64, "base64").toString("utf8")) } catch {}
        curPath = undefined
        curB64 = ""
      } else if (curPath !== undefined) {
        curB64 += line.trim()
      }
    }
  }
  if (!GIT_SHA_RE.test(commit)) return
  return { commit, tree: parseTree(treeLines.join("\n")), texts }
}

export function parseBlobsOutput(out: string): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>()
  let curSha: string | undefined
  let curB64 = ""
  for (const line of out.split("\n")) {
    if (line.startsWith("@blob ")) {
      const sha = line.slice(6).trim()
      if (GIT_SHA_RE.test(sha)) { curSha = sha; curB64 = "" }
    } else if (line === "@end" && curSha !== undefined) {
      try { map.set(curSha, new Uint8Array(Buffer.from(curB64, "base64"))) } catch {}
      curSha = undefined
      curB64 = ""
    } else if (curSha !== undefined) {
      curB64 += line.trim()
    }
  }
  return map
}

/** Picks up to MAX_SCAN_FILES candidates within per-file and per-search byte limits, loads their bytes and validates them. */
export async function loadCandidates(
  cands: readonly Candidate[],
  load: (picked: readonly Candidate[]) => Promise<Map<string, Uint8Array> | undefined>,
): Promise<{ valid: CandidateFile[]; bytesById: Map<string, { bytes: Uint8Array; type: string }> } | undefined> {
  const toFetch: Candidate[] = []
  const shas = new Set<string>()
  let totalBytes = 0
  for (const c of cands) {
    if (toFetch.length >= MAX_SCAN_FILES) break
    if (c.size <= 0 || c.size > MAX_FILE) continue
    if (!shas.has(c.sha)) {
      if (totalBytes + c.size > MAX_SCAN_BYTES) continue
      totalBytes += c.size
      shas.add(c.sha)
    }
    toFetch.push(c)
  }

  let blobs = new Map<string, Uint8Array>()
  if (shas.size) {
    const loaded = await load(toFetch)
    if (!loaded) return
    blobs = loaded
  }

  const valid: CandidateFile[] = []
  const bytesById = new Map<string, { bytes: Uint8Array; type: string }>()
  for (const cand of toFetch) {
    const raw = blobs.get(cand.sha)
    if (!raw) continue
    const meta = inspect(raw)
    if (!meta) continue
    const id = sha256(raw)
    const file: LogoFile = {
      id,
      type: meta.type,
      size: meta.size,
      ...(meta.w !== undefined && { w: meta.w }),
      ...(meta.h !== undefined && { h: meta.h }),
      path: cand.path,
    }
    valid.push({ cand, file })
    if (!bytesById.has(id)) bytesById.set(id, { bytes: raw, type: meta.type })
  }
  return { valid, bytesById }
}

const scanning = new Set<string>()

/** Looks in `p`'s repository on newest `origin/$MAIN` and updates `p.logo` only when candidate files changed. */
export async function scan(p: Project): Promise<Logo | undefined> {
  if (p.archived || scanning.has(p.id)) return
  scanning.add(p.id)
  try {
    const r1 = await git(p, LIST_SCRIPT)
    if (!r1.ok || !r1.ready) return
    const parsed = parseListOutput(r1.out)
    if (!parsed) return
    const repo = repoName(p.url)
    const cands = candidates(parsed.tree, { repo, texts: parsed.texts })
    const mark = fingerprint(cands)

    const cur = get("project", p.id)
    if (!cur || cur.archived) return
    // No candidate file changed: leave the project document completely untouched.
    if (cur.logo?.mark === mark) return cur.logo

    const loaded = await loadCandidates(cands, async picked => {
      const listShas = [...new Set(picked.map(c => c.sha))].filter(s => GIT_SHA_RE.test(s))
      if (!listShas.length) return new Map()
      const r2 = await git(p, BLOB_SCRIPT, { SHAS: listShas.join("\n") })
      if (!r2.ok || !r2.ready) return
      return parseBlobsOutput(r2.out)
    })
    if (!loaded) return
    const { valid, bytesById } = loaded

    const picked = choice(valid, { repo })
    const keepIds = new Set<string>()
    for (const f of picked.list) keepIds.add(f.id)
    if (picked.found) keepIds.add(picked.found.id)
    if (picked.icon) keepIds.add(picked.icon.id)
    for (const id of keepIds) {
      const entry = bytesById.get(id)
      if (entry) await keepLogoBytes(id, entry.bytes, entry.type)
    }

    const latest = get("project", p.id)
    if (!latest || latest.archived) return
    const nextLogo = mergeLogo(latest.logo, {
      found: picked.found,
      list: picked.list,
      icon: picked.icon,
      mark,
      commit: parsed.commit,
      at: Date.now(),
    })
    save("project", { ...latest, logo: nextLogo })
    return nextLogo
  } finally {
    scanning.delete(p.id)
  }
}

// --- 7. Background loop ---

const REFRESH_MS = 10 * 60_000
const RETRY_MS = 60_000
const LOOP_MS = 15_000

/** Background loop started alongside the other loops in main.ts. */
export async function logos(opts?: {
  scan?: (p: Project) => Promise<Logo | undefined>
  signal?: AbortSignal
  loopMs?: number
  refreshMs?: number
  retryMs?: number
}): Promise<void> {
  const scanFn = opts?.scan ?? scan
  const signal = opts?.signal
  const loopMs = opts?.loopMs ?? LOOP_MS
  const refreshMs = opts?.refreshMs ?? REFRESH_MS
  const retryMs = opts?.retryMs ?? RETRY_MS

  const dueAt = new Map<string, number>()
  const fails = new Map<string, number>()
  const reqSeq = new Map<string, number>()
  const seenUrl = new Map<string, string>()
  const seenDelivered = new Set<string>()
  let wakeLoop = () => {}
  let woken = false

  function scheduleNow(projectId: string) {
    dueAt.set(projectId, 0)
    fails.delete(projectId)
    reqSeq.set(projectId, (reqSeq.get(projectId) ?? 0) + 1)
    woken = true
    wakeLoop()
  }

  function onChange(c: Change) {
    if ("gone" in c) {
      if (c.kind === "project") {
        dueAt.delete(c.gone)
        fails.delete(c.gone)
        reqSeq.delete(c.gone)
        seenUrl.delete(c.gone)
      }
      return
    }
    if (c.kind === "project") {
      const key = `${c.doc.url}\0${c.doc.branch}`
      const prev = seenUrl.get(c.doc.id)
      seenUrl.set(c.doc.id, key)
      if (!c.doc.archived && (prev === undefined ? !c.doc.logo?.mark : prev !== key)) scheduleNow(c.doc.id)
    } else if (c.kind === "quest" && c.doc.state === "delivered" && !seenDelivered.has(c.doc.id)) {
      seenDelivered.add(c.doc.id)
      scheduleNow(c.doc.project)
    }
  }

  for (const p of all("project")) seenUrl.set(p.id, `${p.url}\0${p.branch}`)
  for (const q of all("quest")) if (q.state === "delivered") seenDelivered.add(q.id)
  const off = listen(onChange)
  const onAbort = () => wakeLoop()
  signal?.addEventListener("abort", onAbort, { once: true })

  try {
    while (!signal?.aborted) {
      woken = false
      const now = Date.now()
      for (const p of all("project")) {
        if (signal?.aborted) break
        if (p.archived) continue
        const next = dueAt.get(p.id) ?? (p.logo?.mark ? (p.logo.at ?? 0) + refreshMs : 0)
        if (next > now) continue
        const seq = reqSeq.get(p.id) ?? 0
        const res = await scanFn(p).catch(e => { console.error("Logo:", p.name, e); return undefined })
        if (signal?.aborted) break
        if (!seenUrl.has(p.id)) continue
        if ((reqSeq.get(p.id) ?? 0) !== seq) continue
        if (res) {
          fails.delete(p.id)
          dueAt.set(p.id, Date.now() + refreshMs)
        } else {
          const n = (fails.get(p.id) ?? 0) + 1
          fails.set(p.id, n)
          dueAt.set(p.id, Date.now() + Math.min(refreshMs, retryMs * Math.min(n, 10)))
        }
      }
      if (signal?.aborted) break
      if (woken) continue
      await new Promise<void>(done => {
        const t = setTimeout(() => { wakeLoop = () => {}; done() }, loopMs)
        wakeLoop = () => { clearTimeout(t); wakeLoop = () => {}; done() }
      })
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    off()
  }
}
