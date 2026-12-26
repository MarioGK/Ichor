/** Check deferred page styles even on browserless hosts. */
import { bundleWeb } from "../../src/bundle.ts"

const files = await bundleWeb()
const html = await files.get("/")!.body.text()
const selectors = [".ghist-column", ".jf-qsigil", ".folder-column", ".sk-shell"]
const deferred = new Set<string>()
for (const [path, file] of files) {
  if (!path.endsWith(".css") && !path.endsWith(".js")) continue
  const text = file.lazyChunk ?? await file.body.text()
  for (const selector of selectors) {
    if (!text.includes(selector)) continue
    if (html.includes(`"${path}"`)) throw new Error(`${selector} loaded on the first page`)
    if (path.endsWith(".js")) deferred.add(selector)
  }
}
for (const selector of selectors) {
  if (!deferred.has(selector)) throw new Error(`Missing deferred styles for ${selector}`)
}
console.log("History, Angel fight, folder and Skills styles load with their pages.")
