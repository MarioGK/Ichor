/** Serves a fixed allowlist of pdf.js browser assets under PDF_PATH: no request-derived paths, no wasm, no quickjs, no sandbox. */
import { existsSync, readdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { PDF_PATH } from "./kinds.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const CACHE = "public, max-age=31536000, immutable"
const JS = "text/javascript; charset=utf-8"

function findPdfjsDir(): string {
  try {
    return dirname(Bun.resolveSync("pdfjs-dist/package.json", ROOT))
  } catch {
    return join(ROOT, "node_modules", "pdfjs-dist")
  }
}

const assets = new Map<string, { body: Blob; type: string }>()

function addFile(urlPath: string, diskPath: string, type: string) {
  if (!existsSync(diskPath) || !statSync(diskPath).isFile()) return
  assets.set(urlPath, { body: Bun.file(diskPath), type })
}

function addDir(
  dir: string,
  urlPrefix: string,
  accept: (name: string) => string | undefined,
) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (name.startsWith(".") || name.includes("/") || name.includes("\\")) continue
    const lower = name.toLowerCase()
    if (lower.endsWith(".wasm") || lower.includes("quickjs") || lower.includes("sandbox")) continue
    const type = accept(name)
    if (type) assets.set(`${urlPrefix}${name}`, { body: Bun.file(join(dir, name)), type })
  }
}

const pdfjsDir = findPdfjsDir()
addFile(`${PDF_PATH}pdf.min.mjs`, join(pdfjsDir, "legacy", "build", "pdf.min.mjs"), JS)
addFile(`${PDF_PATH}pdf.worker.min.mjs`, join(pdfjsDir, "legacy", "build", "pdf.worker.min.mjs"), JS)
addDir(join(pdfjsDir, "cmaps"), `${PDF_PATH}cmaps/`, () => "application/octet-stream")
addDir(join(pdfjsDir, "standard_fonts"), `${PDF_PATH}standard_fonts/`, name =>
  name.endsWith(".ttf") ? "font/ttf" : "application/octet-stream",
)
addDir(join(pdfjsDir, "wasm"), `${PDF_PATH}wasm/`, name =>
  /^[A-Za-z0-9_.-]+_nowasm_fallback\.js$/.test(name) ? JS : undefined,
)

/** Serves a listed pdf.js asset by exact URL path, or undefined when the path is not on the fixed list. */
export function servePdfjs(path: string): Response | undefined {
  const asset = assets.get(path)
  if (!asset) return
  return new Response(asset.body, {
    headers: {
      "content-type": asset.type,
      "cache-control": CACHE,
      "x-content-type-options": "nosniff",
    },
  })
}
