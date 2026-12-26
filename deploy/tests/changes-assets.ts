/** Keep Changes off the first page while quest and task line counts stay styled. */
import { bundleWeb, DIFF_WORKER_PREFIX } from "../../src/bundle.ts"

const files = await bundleWeb()
const html = await files.get("/")!.body.text()

// Match measureFirstPageWeight in deploy/phone.ts. Compress each response separately
// and keep transitive imports out of the reported totals.
const direct = new Set(["/"])
for (const match of html.matchAll(/<(?:script[^>]+src|link[^>]+rel="(?:stylesheet|icon)"[^>]+href)="([^"]+)"/gi)) {
  if (match[1]!.startsWith("/")) direct.add(match[1]!)
}
let rawBytes = 0
let gzipBytes = 0
for (const path of direct) {
  const file = files.get(path)
  if (!file) throw new Error(`Missing first-page asset ${path}`)
  const bytes = new Uint8Array(await file.body.arrayBuffer())
  const gzip = Bun.gzipSync(bytes).byteLength
  console.log(`${path} raw=${bytes.byteLength} gzip=${gzip}`)
  rawBytes += bytes.byteLength
  gzipBytes += gzip
}
console.log(`First page raw=${rawBytes} gzip=${gzipBytes}`)

const assets = new Map<string, string>()
for (const [path, file] of files) {
  if (!path.startsWith(DIFF_WORKER_PREFIX) && /\.(js|css)$/.test(path)) assets.set(path, await file.body.text())
}

// As in quota-assets, follow static imports and re-exports, stopping at import().
const js = new Bun.Transpiler({ loader: "js" })
const initial = new Set<string>()
function visit(specifier: string, from = "/") {
  const path = new URL(specifier, "http://ichor" + from).pathname
  if (initial.has(path)) return
  initial.add(path)
  const source = assets.get(path)
  if (source === undefined) throw new Error(`Missing production asset ${path} from ${from}`)
  if (path.endsWith(".js")) {
    for (const dep of js.scanImports(source)) if (dep.kind === "import-statement") visit(dep.path, path)
  } else {
    for (const match of source.matchAll(/@import\s*(?:url\()?["']([^"']+)["']/g)) visit(match[1]!, path)
  }
}
for (const match of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) {
  if (/\.(js|css)$/.test(match[1]!)) visit(match[1]!)
}
for (const ext of [".js", ".css"]) {
  if (![...initial].some(path => path.endsWith(ext))) throw new Error(`Missing initial ${ext}`)
}

for (const marker of [".chg-file-toggle", ".chg-pick-row"]) {
  if (html.includes(marker)) throw new Error(`Initial HTML includes ${marker}`)
  const paths = [...assets].filter(([, source]) => source.includes(marker)).map(([path]) => path)
  for (const path of paths) if (initial.has(path)) throw new Error(`Initial asset ${path} includes ${marker}`)
  if (!paths.length) throw new Error(`Missing deferred style ${marker}`)
  console.log(`Deferred ${marker} in ${paths.join(", ")}`)
}
const css = [...initial].filter(path => path.endsWith(".css")).map(path => assets.get(path)).join("\n")
for (const [selector, value] of [[".chg-count", "inline-flex"], [".chg-add", "var(--done)"], [".chg-del", "var(--bright)"]] as const) {
  const rule = css.split(selector)[1]?.trimStart().split("}")[0]
  if (!rule?.includes(value)) throw new Error(`Missing initial ${selector} style with ${value}`)
}
