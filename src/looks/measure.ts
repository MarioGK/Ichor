/** Contrast ratio (WCAG) and transfer weight measurement for candidate design looks. */
import { artReady, esc } from "./art.ts"
import { data } from "./data.ts"
import { PAGE_IDS, PAGE_NAMES, type Look, type PageId } from "./types.ts"

const enc = new TextEncoder()

function channel(byte: number): number {
  const s = byte / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  let s = hex.trim().replace(/^#/, "")
  if (s.length === 3) s = s.replace(/./g, c => c + c)
  if (!/^[0-9a-fA-F]{6}$/.test(s)) throw new Error(`Invalid hex color: ${hex}`)
  const r = parseInt(s.slice(0, 2), 16)
  const g = parseInt(s.slice(2, 4), 16)
  const b = parseInt(s.slice(4, 6), 16)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** WCAG 2.x contrast ratio between two #rrggbb (or #rgb) colors. */
export function ratio(ink: string, ground: string): number {
  const l1 = luminance(ink)
  const l2 = luminance(ground)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

function renderDocument(look: Look, page: PageId): string {
  return (
    `<!doctype html>\n` +
    `<html lang="en">\n` +
    `<head>\n` +
    `<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">\n` +
    `<meta name="color-scheme" content="dark">\n` +
    `<meta name="theme-color" content="#000000">\n` +
    `<title>Ichor look: ${esc(look.name)}, ${esc(PAGE_NAMES[page])}</title>\n` +
    `<link rel="stylesheet" href="/looks/${look.id}/look.css">\n` +
    `</head>\n` +
    `<body class="look look-${look.id}" data-page="${page}">\n` +
    `${look.pages[page](data)}\n` +
    `<script src="/looks/${look.id}/look.js" defer></script>\n` +
    `</body>\n` +
    `</html>\n`
  )
}

async function readBytes(rel: string): Promise<Uint8Array<ArrayBuffer>> {
  const file = Bun.file(new URL(rel, import.meta.url))
  if (!(await file.exists())) return new Uint8Array(0)
  return new Uint8Array(await file.arrayBuffer())
}

const gzBytes = (bytes: Uint8Array<ArrayBuffer>): number => (bytes.byteLength ? Bun.gzipSync(bytes).byteLength : 0)

/** Measure raw and gzipped byte weight of each page (HTML document + its look.css + look.js). */
export async function weigh(look: Look): Promise<Record<PageId, { raw: number; gzip: number }>> {
  await artReady()
  const [css, js] = await Promise.all([
    readBytes(`./${look.id}/look.css`),
    readBytes(`./${look.id}/look.js`),
  ])
  const cssRaw = css.byteLength
  const cssGz = gzBytes(css)
  const jsRaw = js.byteLength
  const jsGz = gzBytes(js)

  const out = {} as Record<PageId, { raw: number; gzip: number }>
  for (const page of PAGE_IDS) {
    const html = enc.encode(renderDocument(look, page))
    out[page] = {
      raw: html.byteLength + cssRaw + jsRaw,
      gzip: gzBytes(html) + cssGz + jsGz,
    }
  }
  return out
}
