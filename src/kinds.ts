/** Pure file kind detection, plain labels and shared readable shape. Runs in both Bun and the browser. */

export type Kind =
  | "picture"
  | "sound"
  | "video"
  | "pdf"
  | "word"
  | "excel"
  | "powerpoint"
  | "oldoffice"
  | "table"
  | "code"
  | "html"
  | "svg"
  | "text"
  | "zip"
  | "archive"
  | "program"
  | "unknown"

export type Readable = {
  kind: Kind
  text: string
  sheets?: { name: string; rows: string[][]; total?: number }[]
  entries?: { path: string; size: number; bad?: string }[]
  total?: number
  pages?: number
  missing: string[]
}

export const PDF_PATH = "/pdf-6.4.299/"

const OCTET = "application/octet-stream"
const TEXT = "text/plain"
const WORD_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const WORD_MACRO_TYPE = "application/vnd.ms-word.document.macroEnabled.12"
const EXCEL_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
const EXCEL_MACRO_TYPE = "application/vnd.ms-excel.sheet.macroEnabled.12"
const PPT_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
const PPT_MACRO_TYPE = "application/vnd.ms-powerpoint.presentation.macroEnabled.12"

const SAFE_SNIFFED = new Map<string, Kind>([
  ["image/png", "picture"],
  ["image/jpeg", "picture"],
  ["image/gif", "picture"],
  ["image/webp", "picture"],
  ["image/avif", "picture"],
  ["image/heic", "picture"],
  ["audio/wav", "sound"],
  ["audio/mp4", "sound"],
  ["audio/webm", "sound"],
  ["audio/ogg", "sound"],
  ["audio/flac", "sound"],
  ["audio/mpeg", "sound"],
  ["audio/aac", "sound"],
  ["video/mp4", "video"],
  ["video/webm", "video"],
  ["video/ogg", "video"],
  ["video/quicktime", "video"],
  ["application/pdf", "pdf"],
])

const SCRIPT_PROGRAM_EXTS = new Set(["sh", "bat", "cmd", "ps1"])
const BINARY_PROGRAM_EXTS = new Set(["exe", "msi", "com", "apk", "jar", "dmg", "deb", "rpm", "appimage"])
const PROGRAM_EXTS = new Set([...SCRIPT_PROGRAM_EXTS, ...BINARY_PROGRAM_EXTS])

const CODE_EXTS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx",
  "css", "scss", "sass", "less",
  "json", "jsonc", "json5", "yaml", "yml", "toml", "xml", "xsl", "xslt", "xsd", "plist",
  "graphql", "gql", "sql", "proto", "prisma", "hcl", "tf", "tfvars", "nix",
  "ini", "cfg", "conf", "properties", "env",
  "c", "h", "cc", "cpp", "cxx", "hh", "hpp", "hxx",
  "rs", "go", "zig", "v", "d", "nim", "odin", "asm", "s", "blood",
  "java", "kt", "kts", "scala", "groovy", "gradle", "clj", "cljs", "cljc", "edn",
  "cs", "fs", "fsx", "vb", "csproj", "fsproj", "sln",
  "py", "pyi", "pyw", "rb", "rake", "gemspec", "php", "pl", "pm", "lua", "r", "jl",
  "ex", "exs", "erl", "hrl", "hs", "lhs", "ml", "mli", "elm", "dart", "swift", "m", "mm",
  "awk", "sed", "bash", "zsh", "fish", "csh", "tcsh", "ksh", "nu",
  "vue", "svelte", "astro", "ejs", "hbs", "pug", "jade", "twig", "jinja", "jinja2", "j2", "mustache",
  "dockerfile", "makefile", "mk", "cmake", "bazel", "bzl", "star", "just",
  "diff", "patch", "tex", "bib", "typ", "sol", "move", "wgsl", "glsl", "hlsl", "vert", "frag",
])

const CODE_NAMES = new Set([
  "makefile", "gnumakefile", "dockerfile", "containerfile", "jenkinsfile", "procfile",
  "justfile", "rakefile", "gemfile", "brewfile", "vagrantfile", "cmakelists.txt",
  ".gitignore", ".gitattributes", ".gitmodules", ".editorconfig", ".dockerignore",
  ".npmrc", ".nvmrc", ".prettierrc", ".eslintrc", ".bashrc", ".zshrc", ".profile", ".env",
])

const EXPECTED_BY_EXT: Record<string, Kind> = {
  png: "picture", jpg: "picture", jpeg: "picture", gif: "picture", webp: "picture", avif: "picture", heic: "picture", heif: "picture",
  mp3: "sound", wav: "sound", m4a: "sound", ogg: "sound", oga: "sound", flac: "sound", aac: "sound", weba: "sound", mka: "sound",
  mp4: "video", m4v: "video", webm: "video", ogv: "video", mov: "video", qt: "video",
  pdf: "pdf",
  docx: "word", docm: "word", dotx: "word", dotm: "word",
  xlsx: "excel", xlsm: "excel", xltx: "excel", xltm: "excel",
  pptx: "powerpoint", pptm: "powerpoint", potx: "powerpoint", potm: "powerpoint", ppsx: "powerpoint", ppsm: "powerpoint",
  doc: "oldoffice", xls: "oldoffice", ppt: "oldoffice", dot: "oldoffice", xlt: "oldoffice", pps: "oldoffice",
  csv: "table", tsv: "table",
  html: "html", htm: "html", xhtml: "html",
  svg: "svg",
  txt: "text", md: "text", markdown: "text", log: "text", rst: "text", adoc: "text", text: "text", rtf: "text",
  zip: "zip", odt: "zip", ods: "zip", odp: "zip", odg: "zip", odf: "zip", epub: "zip",
  "7z": "archive", rar: "archive", gz: "archive", tgz: "archive", tar: "archive", xz: "archive", txz: "archive", bz2: "archive", tbz2: "archive", zst: "archive", lz4: "archive",
}
for (const e of PROGRAM_EXTS) EXPECTED_BY_EXT[e] = "program"
for (const e of CODE_EXTS) EXPECTED_BY_EXT[e] = "code"

const CONTAINER_MEDIA_EXTS = new Set(["mp4", "m4v", "m4a", "webm", "weba", "ogg", "oga", "ogv"])
const WIN1252_BAD = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d])

function eq(b: Uint8Array, at: number, s: string): boolean {
  if (at + s.length > b.length) return false
  for (let i = 0; i < s.length; i++) {
    if (b[at + i] !== s.charCodeAt(i)) return false
  }
  return true
}

function bytes(b: Uint8Array, at: number, ...xs: number[]): boolean {
  if (at + xs.length > b.length) return false
  for (let i = 0; i < xs.length; i++) {
    if (b[at + i] !== xs[i]) return false
  }
  return true
}

function baseName(name: string): string {
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"))
  return (slash >= 0 ? name.slice(slash + 1) : name).trim()
}

function extOf(name: string): string {
  const base = baseName(name)
  const dot = base.lastIndexOf(".")
  if (dot <= 0 || dot === base.length - 1) return ""
  return base.slice(dot + 1).toLowerCase()
}

function isZip(b: Uint8Array): boolean {
  return bytes(b, 0, 0x50, 0x4b, 0x03, 0x04)
    || bytes(b, 0, 0x50, 0x4b, 0x05, 0x06)
    || bytes(b, 0, 0x50, 0x4b, 0x07, 0x08)
}

function isMachO(b: Uint8Array): boolean {
  return bytes(b, 0, 0xfe, 0xed, 0xfa, 0xce)
    || bytes(b, 0, 0xce, 0xfa, 0xed, 0xfe)
    || bytes(b, 0, 0xfe, 0xed, 0xfa, 0xcf)
    || bytes(b, 0, 0xcf, 0xfa, 0xed, 0xfe)
    || bytes(b, 0, 0xca, 0xfe, 0xba, 0xbe)
    || bytes(b, 0, 0xbe, 0xba, 0xfe, 0xca)
    || bytes(b, 0, 0xca, 0xfe, 0xba, 0xbf)
    || bytes(b, 0, 0xbf, 0xba, 0xfe, 0xca)
}

function sniffMedia(b: Uint8Array, said: string, ext: string): { type: string; kind: Kind } | undefined {
  if (bytes(b, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { type: "image/png", kind: "picture" }
  if (bytes(b, 0, 0xff, 0xd8, 0xff)) return { type: "image/jpeg", kind: "picture" }
  if (eq(b, 0, "GIF87a") || eq(b, 0, "GIF89a")) return { type: "image/gif", kind: "picture" }
  if (eq(b, 0, "RIFF") && eq(b, 8, "WEBP")) return { type: "image/webp", kind: "picture" }
  if (eq(b, 0, "RIFF") && eq(b, 8, "WAVE")) return { type: "audio/wav", kind: "sound" }
  if (eq(b, 4, "ftyp")) {
    if (eq(b, 8, "avif") || eq(b, 8, "avis")) return { type: "image/avif", kind: "picture" }
    if (eq(b, 8, "heic") || eq(b, 8, "heix") || eq(b, 8, "mif1")) return { type: "image/heic", kind: "picture" }
    if (eq(b, 8, "M4A ")) return { type: "audio/mp4", kind: "sound" }
    if (eq(b, 8, "qt  ")) return { type: "video/quicktime", kind: "video" }
    const isAudio = said.startsWith("audio/") || ext === "m4a"
    return isAudio ? { type: "audio/mp4", kind: "sound" } : { type: "video/mp4", kind: "video" }
  }
  if (bytes(b, 0, 0x1a, 0x45, 0xdf, 0xa3)) {
    const isAudio = said.startsWith("audio/") || ext === "weba" || ext === "mka"
    return isAudio ? { type: "audio/webm", kind: "sound" } : { type: "video/webm", kind: "video" }
  }
  if (eq(b, 0, "OggS")) {
    const isVideo = said.startsWith("video/") || ext === "ogv"
    return isVideo ? { type: "video/ogg", kind: "video" } : { type: "audio/ogg", kind: "sound" }
  }
  if (eq(b, 0, "fLaC")) return { type: "audio/flac", kind: "sound" }
  if (eq(b, 0, "ID3") || (b.length >= 2 && b[0] === 0xff && (b[1] === 0xfb || b[1] === 0xf3 || b[1] === 0xf2))) {
    return { type: "audio/mpeg", kind: "sound" }
  }
  if (b.length >= 2 && b[0] === 0xff && (b[1] === 0xf1 || b[1] === 0xf9)) return { type: "audio/aac", kind: "sound" }
  if (eq(b, 0, "%PDF-")) return { type: "application/pdf", kind: "pdf" }
  return undefined
}

function sniffArchive(b: Uint8Array): boolean {
  if (bytes(b, 0, 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) return true // 7z
  if (bytes(b, 0, 0x52, 0x61, 0x72, 0x21, 0x1a, 0x07)) return true // rar
  if (bytes(b, 0, 0x1f, 0x8b)) return true // gz
  if (bytes(b, 0, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)) return true // xz
  if (eq(b, 0, "BZh") && b.length >= 4 && b[3]! >= 0x31 && b[3]! <= 0x39) return true // bz2
  if (eq(b, 257, "ustar")) return true // tar
  if (bytes(b, 0, 0x28, 0xb5, 0x2f, 0xfd)) return true // zstd
  if (bytes(b, 0, 0x04, 0x22, 0x4d, 0x18)) return true // lz4
  return false
}

function decodeUtf16(b: Uint8Array, stream = true): string | undefined {
  if (b.length < 2) return undefined
  let enc: "utf-16le" | "utf-16be"
  if (b[0] === 0xff && b[1] === 0xfe) {
    // Reject UTF-32LE BOM (FF FE 00 00) as UTF-16
    if (b.length >= 4 && b[2] === 0x00 && b[3] === 0x00) return undefined
    enc = "utf-16le"
  } else if (b[0] === 0xfe && b[1] === 0xff) {
    enc = "utf-16be"
  } else {
    return undefined
  }
  if (!stream && b.length % 2) return undefined
  const rest = b.subarray(2, b.length - ((b.length - 2) % 2))
  let text: string
  try {
    text = new TextDecoder(enc, { fatal: true }).decode(rest, { stream })
  } catch {
    return undefined
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if ((c < 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13) || c === 0x7f) return undefined
  }
  return text
}

function decodeUtf8(b: Uint8Array, stream = true): string | undefined {
  if (!b.length) return undefined
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!
    if (c < 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13 && c !== 27) return undefined
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(b, { stream })
    return text.startsWith("\uFEFF") ? text.slice(1) : text
  } catch {
    return undefined
  }
}

function decodeWin1252(b: Uint8Array): string | undefined {
  if (!b.length) return undefined
  let ascii = 0
  let high = 0
  let c1 = 0
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!
    if (c < 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13) return undefined
    if (c === 0x7f || WIN1252_BAD.has(c)) return undefined
    if (c < 0x80) {
      ascii++
    } else {
      high++
      if (c < 0xa0) c1++
    }
  }
  if (b.length >= 16) {
    if (ascii / b.length < 0.6 || c1 / b.length > 0.15) return undefined
  } else {
    if (ascii === 0 || high > b.length / 2) return undefined
  }
  try {
    return new TextDecoder("windows-1252").decode(b)
  } catch {
    return undefined
  }
}

function stripLeadingMarkup(text: string): string {
  let s = text.trimStart()
  for (let i = 0; i < 8; i++) {
    if (s.startsWith("<?")) {
      const end = s.indexOf("?>")
      if (end < 0) break
      s = s.slice(end + 2).trimStart()
    } else if (s.startsWith("<!--")) {
      const end = s.indexOf("-->")
      if (end < 0) break
      s = s.slice(end + 3).trimStart()
    } else {
      break
    }
  }
  return s
}

function classifyText(text: string, ext: string, base: string, utf8: boolean): { kind: Kind; type: string; shebang?: boolean; script?: boolean } {
  const outType = utf8 ? TEXT : OCTET
  if (text.startsWith("#!")) return { kind: "program", type: outType, shebang: true, script: true }

  const trimmed = text.trimStart()
  const afterProlog = stripLeadingMarkup(text)

  if (/^<!doctype\s+svg\b/i.test(afterProlog) || /^<svg(?=[\s/>]|$)/i.test(afterProlog)) {
    return { kind: "svg", type: outType }
  }
  if (
    /^<!doctype\s+html\b/i.test(afterProlog)
    || /^<(html|head|body|iframe|frameset|title|meta|link)(?=[\s/>]|$)/i.test(afterProlog)
    || (ext !== "vue" && ext !== "svelte" && /^<(script|style)(?=[\s/>]|$)/i.test(afterProlog))
  ) {
    return { kind: "html", type: outType }
  }
  if (ext === "svg") return { kind: "svg", type: outType }
  if (ext === "html" || ext === "htm" || ext === "xhtml") return { kind: "html", type: outType }
  if (SCRIPT_PROGRAM_EXTS.has(ext)) return { kind: "program", type: outType, script: true }
  if (BINARY_PROGRAM_EXTS.has(ext)) return { kind: "program", type: OCTET }
  if (ext === "csv" || ext === "tsv") return { kind: "table", type: outType }
  if (CODE_EXTS.has(ext) || CODE_NAMES.has(base.toLowerCase())) return { kind: "code", type: outType }
  if (/^<\?xml\b/i.test(trimmed)) return { kind: "code", type: outType }
  return { kind: "text", type: outType }
}

function article(kind: Kind): string {
  switch (kind) {
    case "picture": return "a picture"
    case "sound": return "a sound file"
    case "video": return "a video"
    case "pdf": return "a PDF"
    case "word": return "a Word document"
    case "excel": return "an Excel spreadsheet"
    case "powerpoint": return "a PowerPoint presentation"
    case "oldoffice": return "an old Office file"
    case "table": return "a table"
    case "code": return "a code file"
    case "html": return "a web page"
    case "svg": return "an SVG image"
    case "text": return "a text file"
    case "zip": return "a zip archive"
    case "archive": return "an archive"
    case "program": return "a program"
    case "unknown": return "an unknown file"
  }
}

function mismatch(ext: string, actual: Kind, opts?: { shebang?: boolean; headLen?: number }): string | undefined {
  if (!ext) return undefined
  const expected = EXPECTED_BY_EXT[ext]
  if (!expected || expected === actual) return undefined
  if (opts?.shebang && expected === "code" && actual === "program") return undefined
  if (CONTAINER_MEDIA_EXTS.has(ext) && ((expected === "sound" && actual === "video") || (expected === "video" && actual === "sound"))) {
    return undefined
  }
  if (ext === "tar" && (opts?.headLen ?? 0) < 262 && actual === "unknown") return undefined
  return `Named as ${article(expected)}, but it is ${article(actual)}.`
}

function finish(ext: string, type: string, kind: Kind, opts?: { macros?: boolean; shebang?: boolean; headLen?: number }) {
  const odd = mismatch(ext, kind, opts)
  return {
    type,
    kind,
    ...(odd ? { odd } : {}),
    ...(opts?.macros ? { macros: true } : {}),
  }
}

function classifyZip(ext: string, entries?: string[]): { type: string; kind: Kind; odd?: string; macros?: boolean } {
  if (entries !== undefined) {
    const norm = entries.map(e => e.replace(/\\/g, "/").replace(/^\/+/, ""))
    const hasTypes = norm.some(e => e.toLowerCase() === "[content_types].xml")
    const macros = norm.some(e => /(^|\/)vbaproject\.bin$/i.test(e))
    if (hasTypes) {
      if (norm.some(e => e.toLowerCase().startsWith("word/"))) {
        return finish(ext, macros ? WORD_MACRO_TYPE : WORD_TYPE, "word", { macros })
      }
      if (norm.some(e => e.toLowerCase().startsWith("xl/"))) {
        return finish(ext, macros ? EXCEL_MACRO_TYPE : EXCEL_TYPE, "excel", { macros })
      }
      if (norm.some(e => e.toLowerCase().startsWith("ppt/"))) {
        return finish(ext, macros ? PPT_MACRO_TYPE : PPT_TYPE, "powerpoint", { macros })
      }
    }
    if (ext === "apk" || ext === "jar") return finish(ext, OCTET, "program")
    return finish(ext, "application/zip", "zip")
  }
  if (ext === "docx" || ext === "docm" || ext === "dotx" || ext === "dotm") {
    return finish(ext, ext === "docm" || ext === "dotm" ? WORD_MACRO_TYPE : WORD_TYPE, "word")
  }
  if (ext === "xlsx" || ext === "xlsm" || ext === "xltx" || ext === "xltm") {
    return finish(ext, ext === "xlsm" || ext === "xltm" ? EXCEL_MACRO_TYPE : EXCEL_TYPE, "excel")
  }
  if (ext === "pptx" || ext === "pptm" || ext === "potx" || ext === "potm" || ext === "ppsx" || ext === "ppsm") {
    return finish(ext, ext === "pptm" || ext === "potm" || ext === "ppsm" ? PPT_MACRO_TYPE : PPT_TYPE, "powerpoint")
  }
  if (ext === "apk" || ext === "jar") return finish(ext, OCTET, "program")
  return finish(ext, "application/zip", "zip")
}

function sniffSignature(head: Uint8Array, said: string, ext: string, entries?: string[]) {
  const media = sniffMedia(head, said, ext)
  if (media) return finish(ext, media.type, media.kind, { headLen: head.length })

  if (bytes(head, 0, 0x7f, 0x45, 0x4c, 0x46)) return finish(ext, OCTET, "program", { headLen: head.length }) // ELF
  if (bytes(head, 0, 0x4d, 0x5a)) return finish(ext, OCTET, "program", { headLen: head.length }) // MZ
  if (isMachO(head)) return finish(ext, OCTET, "program", { headLen: head.length }) // Mach-O
  if (bytes(head, 0, 0xed, 0xab, 0xee, 0xdb)) return finish(ext, OCTET, "program", { headLen: head.length }) // RPM

  if (bytes(head, 0, 0xd0, 0xcf, 0x11, 0xe0)) {
    if (ext === "msi") return finish(ext, OCTET, "program", { headLen: head.length })
    return finish(ext, OCTET, "oldoffice", { headLen: head.length })
  }

  if (isZip(head)) return classifyZip(ext, entries)

  if (eq(head, 0, "!<arch>\n")) {
    if (ext === "deb" || eq(head, 8, "debian-binary")) return finish(ext, OCTET, "program", { headLen: head.length })
    return finish(ext, OCTET, "archive", { headLen: head.length })
  }

  if (sniffArchive(head)) return finish(ext, OCTET, "archive", { headLen: head.length })
}

/** Only the isolated reader decodes the entire file. A sniff may end mid-character. */
export function scriptSource(bytes: Uint8Array, name: string): string | undefined {
  const ext = extOf(name)
  if (sniffSignature(bytes, "", ext)) return undefined

  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff
  const utf8 = utf16 ? undefined : decodeUtf8(bytes, false)
  const text = utf16 ? decodeUtf16(bytes, false) : utf8 ?? decodeWin1252(bytes)
  if (text === undefined || /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/.test(text)) return undefined
  return classifyText(text, ext, baseName(name), utf8 !== undefined).script ? text : undefined
}

export function kindOf(x: {
  head: Uint8Array
  name: string
  type?: string
  entries?: string[]
}): { type: string; kind: Kind; odd?: string; macros?: boolean } {
  const { head, name, entries } = x
  const said = (x.type ?? "").toLowerCase().split(";", 1)[0]!.trim()
  const base = baseName(name)
  const ext = extOf(name)

  if (head.length === 0) {
    const safeKind = SAFE_SNIFFED.get(said)
    if (safeKind) return finish(ext, said, safeKind, { headLen: 0 })
    if (said === TEXT) {
      const t = classifyText("", ext, base, true)
      return finish(ext, t.type, t.kind, { headLen: 0 })
    }
    if (PROGRAM_EXTS.has(ext)) return finish(ext, OCTET, "program", { headLen: 0 })
    return finish(ext, OCTET, "unknown", { headLen: 0 })
  }

  const signature = sniffSignature(head, said, ext, entries)
  if (signature) return signature

  const utf16 = decodeUtf16(head)
  if (utf16 !== undefined) {
    const t = classifyText(utf16, ext, base, false)
    return finish(ext, OCTET, t.kind, { shebang: t.shebang, headLen: head.length })
  }

  const utf8 = decodeUtf8(head)
  if (utf8 !== undefined) {
    const t = classifyText(utf8, ext, base, true)
    return finish(ext, t.type, t.kind, { shebang: t.shebang, headLen: head.length })
  }

  const win1252 = decodeWin1252(head)
  if (win1252 !== undefined) {
    const t = classifyText(win1252, ext, base, false)
    return finish(ext, OCTET, t.kind, { shebang: t.shebang, headLen: head.length })
  }

  if (BINARY_PROGRAM_EXTS.has(ext)) return finish(ext, OCTET, "program", { headLen: head.length })
  return finish(ext, OCTET, "unknown", { headLen: head.length })
}

export function label(kind: Kind, name?: string): string {
  switch (kind) {
    case "picture": return "Picture"
    case "sound": return "Sound"
    case "video": return "Video"
    case "pdf": return "PDF"
    case "word": return "Word"
    case "excel": return "Excel"
    case "powerpoint": return "PowerPoint"
    case "oldoffice": {
      const ext = name ? extOf(name) : ""
      if (ext === "doc" || ext === "dot") return "Old Word"
      if (ext === "xls" || ext === "xlt") return "Old Excel"
      if (ext === "ppt" || ext === "pps") return "Old PowerPoint"
      return "Old Office"
    }
    case "table": return "Table"
    case "code": return "Code"
    case "html": return "Web page"
    case "svg": return "SVG"
    case "text": return "Text"
    case "zip": return "Zip"
    case "archive": return "Archive"
    case "program": return "Program"
    case "unknown": return "File"
  }
}
