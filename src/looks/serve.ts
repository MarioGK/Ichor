/** HTTP route handler for /looks and each candidate design look. */
import { LOOKS } from "./all.ts"
import { artReady, esc } from "./art.ts"
import { comparePage } from "./compare.ts"
import { data } from "./data.ts"
import { weigh } from "./measure.ts"
import { PAGE_IDS, PAGE_NAMES, type Look, type LookId, type PageId } from "./types.ts"

const HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  "x-frame-options": "SAMEORIGIN",
}

function lookDoc(look: Look, page: PageId): string {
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

function compareDoc(body: string): string {
  return (
    `<!doctype html>\n` +
    `<html lang="en">\n` +
    `<head>\n` +
    `<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">\n` +
    `<meta name="color-scheme" content="dark">\n` +
    `<meta name="theme-color" content="#000000">\n` +
    `<title>Ichor looks</title>\n` +
    `<link rel="stylesheet" href="/looks/compare.css">\n` +
    `</head>\n` +
    `<body class="compare">\n` +
    `${body}\n` +
    `<script src="/looks/compare.js" defer></script>\n` +
    `</body>\n` +
    `</html>\n`
  )
}

async function asset(rel: string, type: string): Promise<Response | undefined> {
  const file = Bun.file(new URL(rel, import.meta.url))
  if (!(await file.exists())) return undefined
  return new Response(file, { headers: { ...HEADERS, "content-type": type } })
}

export async function looksRoute(path: string): Promise<Response | undefined> {
  if (path === "/looks") {
    await artReady()
    const pairs = await Promise.all(LOOKS.map(async l => [l.id, (await weigh(l)).start.gzip] as const))
    const weight = Object.fromEntries(pairs) as Record<LookId, number>
    return new Response(compareDoc(comparePage({ looks: LOOKS, weight })), {
      headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" },
    })
  }
  if (path === "/looks/compare.css") return asset("./compare.css", "text/css; charset=utf-8")
  if (path === "/looks/compare.js") return asset("./compare.js", "text/javascript; charset=utf-8")

  const parts = path.split("/")
  if (parts[0] !== "" || parts[1] !== "looks") return undefined
  const look = LOOKS.find(l => l.id === parts[2])
  if (!look) return undefined

  if (parts.length === 3) {
    return new Response(null, {
      status: 303,
      headers: { ...HEADERS, location: `/looks/${look.id}/start` },
    })
  }
  if (parts.length !== 4) return undefined

  const seg = parts[3]!
  if (seg === "look.css") return asset(`./${look.id}/look.css`, "text/css; charset=utf-8")
  if (seg === "look.js") return asset(`./${look.id}/look.js`, "text/javascript; charset=utf-8")
  if ((PAGE_IDS as readonly string[]).includes(seg)) {
    await artReady()
    return new Response(lookDoc(look, seg as PageId), {
      headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" },
    })
  }
  return undefined
}
