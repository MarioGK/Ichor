/** Check production assets without requiring a browser or a running server. */
import { bundleWeb } from "../../src/bundle.ts"

const files = await bundleWeb()
const html = await files.get("/")!.body.text()
// Same direct script, stylesheet and icon references as measureFirstPageWeight in deploy/phone.ts.
const initial = new Set(["/"])
for (const match of html.matchAll(/<(?:script[^>]+src|link[^>]+rel="(?:stylesheet|icon)"[^>]+href)="([^"]+)"/gi)) {
  if (match[1]!.startsWith("/")) initial.add(match[1]!)
}
if (![...initial].some(path => path.endsWith(".js"))) throw new Error("Missing first-page script")

const markers = [
  "::highlight(ichor-cite)", ".cite-float:focus-visible", ".cite-chip-jump", ".cite-card-main",
  "Remove citation from ", "Comment on citation from ", "Close citation bar",
  "Close cited passage notice", "outbox-cite-where", "cite-card-passage", "cite-touch-preview",
]
const deferred = new Set<string>()
for (const [path, file] of files) {
  if (!initial.has(path) && !path.endsWith(".js") && !path.endsWith(".css")) continue
  const text = file.lazyChunk ?? await file.body.text()
  for (const marker of markers) {
    if (!text.includes(marker)) continue
    if (initial.has(path)) throw new Error(`${marker} loaded on the first page in ${path}`)
    if (path.endsWith(".js")) deferred.add(marker)
  }
}
for (const marker of markers) {
  if (!deferred.has(marker)) throw new Error(`Missing deferred citation asset for ${marker}`)
}
console.log(`Citation styles and controls deferred (${deferred.size} markers absent from ${initial.size} initial assets).`)
