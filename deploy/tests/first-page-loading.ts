/** Production first-page budget and lazy page styles, without a browser or server. */
import { bundleWeb, DIFF_WORKER_PREFIX } from "../../src/bundle.ts"

const budget = await Bun.file(new URL("../phone-budget.json", import.meta.url)).json()
if (budget.rawBytes !== 1259877 || budget.gzipBytes !== 350136 || budget.maxIncreasePct !== 10) {
  throw new Error("First-page baseline or allowance changed")
}

const files = await bundleWeb()
const html = await files.get("/")!.body.text()
// Match measureFirstPageWeight in deploy/phone.ts, including per-response gzip.
const direct = new Set(["/"])
for (const match of html.matchAll(/<(?:script[^>]+src|link[^>]+rel="(?:stylesheet|icon)"[^>]+href)="([^"]+)"/gi)) {
  if (match[1]!.startsWith("/")) direct.add(match[1]!)
}
let raw = 0
let gzip = 0
for (const path of direct) {
  const file = files.get(path)
  if (!file) throw new Error(`Missing first-page asset ${path}`)
  const bytes = new Uint8Array(await file.body.arrayBuffer())
  raw += bytes.byteLength
  gzip += Bun.gzipSync(bytes).byteLength
}
const factor = 1 + budget.maxIncreasePct / 100
const rawLimit = Math.floor(budget.rawBytes * factor)
const gzipLimit = Math.floor(budget.gzipBytes * factor)
console.log(`First page raw ${raw} B, limit ${rawLimit} B, remaining ${rawLimit - raw} B`)
console.log(`First page gzip ${gzip} B, limit ${gzipLimit} B, remaining ${gzipLimit - gzip} B`)

// Static JS imports count for style placement only. Keep the byte totals above
// identical to the phone audit even when Bun splits out shared modules.
const initial = new Set(direct)
const js = new Bun.Transpiler({ loader: "js" })
for (const path of initial) {
  if (!path.endsWith(".js")) continue
  const source = await files.get(path)!.body.text()
  for (const dep of js.scanImports(source)) {
    if (dep.kind === "import-statement") initial.add(new URL(dep.path, "http://ichor" + path).pathname)
  }
}
if (![...direct].some(path => path.endsWith(".js"))) throw new Error("Missing first-page script")

const markers = [".gb-row-top", ".gb-win-body", ".gq-folded-strip", ".gq-dev-block"]
const deferred = new Set<string>()
let initialCss = ""
for (const [path, file] of files) {
  if (path.startsWith(DIFF_WORKER_PREFIX)) continue
  if (!initial.has(path) && !path.endsWith(".js")) continue
  const source = file.lazyChunk ?? await file.body.text()
  if (initial.has(path) && path.endsWith(".css")) initialCss += source
  for (const marker of markers) {
    if (!source.includes(marker)) continue
    if (initial.has(path)) throw new Error(`First-page asset ${path} includes ${marker}`)
    deferred.add(marker)
  }
}
for (const marker of markers) {
  if (!deferred.has(marker)) throw new Error(`Missing deferred style ${marker}`)
}
for (const marker of [".gb-row-flash", "@keyframes gbFlash", "@keyframes gbLiveIgnite", ".report-short", ".report-fold"]) {
  if (!initialCss.includes(marker)) throw new Error(`Missing shared first-page style ${marker}`)
}
console.log(`Deferred board and quest styles: ${markers.join(", ")}`)
if (raw >= rawLimit || gzip >= gzipLimit) throw new Error("No first-page budget headroom")
