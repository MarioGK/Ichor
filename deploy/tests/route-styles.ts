/** Check deferred page styles and first-page weight even on browserless hosts. */
import assert from "node:assert/strict"
import ts from "typescript"
import { bundleWeb } from "../../src/bundle.ts"
import { budgetSummary, checkBudget, type BudgetSpec } from "../phone-weight.ts"

const files = await bundleWeb()
async function readAsset(path: string) {
  const file = files.get(path)
  if (!file) throw new Error(`Missing first-page asset ${path}`)
  return new Uint8Array(await file.body.arrayBuffer())
}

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
  const bytes = await readAsset(path)
  rawBytes += bytes.byteLength
  gzipBytes += Bun.gzipSync(bytes).byteLength
}
const measured = { rawBytes, gzipBytes }
const spec: BudgetSpec = await Bun.file(new URL("../phone-budget.json", import.meta.url)).json()
const { limitRaw, limitGzip } = budgetSummary(measured, spec)
console.log(`First page raw ${rawBytes} B (limit ${limitRaw} B), gzip ${gzipBytes} B (limit ${limitGzip} B)`)
const faults = checkBudget(measured, spec)
if (faults.length) throw new Error(faults.map(f => f.detail).join("\n"))

// Static imports also load immediately, even though the phone budget counts only direct assets.
const initial = new Set(direct)
if (![...initial].some(path => path.endsWith(".js"))) throw new Error("Missing first-page script")
const js = new Bun.Transpiler({ loader: "js" })
for (const path of initial) {
  if (!path.endsWith(".js")) continue
  for (const dep of js.scanImports(await files.get(path)!.body.text())) {
    if (dep.kind === "import-statement") initial.add(new URL(dep.path, "http://ichor" + path).pathname)
  }
}

const selectors = [".ghist-column", ".jf-qsigil", ".gq-missing-wrap", ".gq-victory-shell", ".folder-column", ".sk-shell"]

// Route motion also looks up these classes. Only CSS rules count, both when
// rejecting an eager style and when proving a lazy chunk still contains it.
function styleClasses(path: string, text: string) {
  const classes = new Set<string>()
  function collect(css: string) {
    if (!css.includes("{")) return
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, "")
    for (const [, header] of rules.matchAll(/(?:^|[{};])([^{};]+)(?=\{)/g)) {
      for (const [name] of header!.matchAll(/\.[\w-]+/g)) classes.add(name)
    }
  }
  if (!path.endsWith(".js")) collect(text)
  else if (selectors.some(selector => text.includes(selector))) {
    // Bun emits CSS imported as text in string or template literals.
    function visit(node: ts.Node): void {
      if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) collect(node.text)
      else ts.forEachChild(node, visit)
    }
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS))
  }
  return classes
}

assert(!styleClasses("route.js", 'if (el.matches(".ghist-column")) { move(el) }').has(".ghist-column"))
assert(!styleClasses("route.css", '/* .ghist-column {} */ .ghist-column-old{display:grid}').has(".ghist-column"))
assert(styleClasses("route.js", 'const css = "@media (width < 600px){.other,\\n.ghist-column{display:grid}}"').has(".ghist-column"))
assert(styleClasses("route.js", 'const css = `.ghist-column [role="tab"] { display: grid }`').has(".ghist-column"))

const deferred = new Set<string>()
const initialCss = new Set<string>()
for (const [path, file] of files) {
  if (!initial.has(path) && !path.endsWith(".css") && !path.endsWith(".js")) continue
  const text = file.lazyChunk ?? await file.body.text()
  const classes = styleClasses(path, text)
  if (initial.has(path) && path.endsWith(".css")) for (const name of classes) initialCss.add(name)
  for (const selector of selectors) {
    if (!classes.has(selector)) continue
    if (initial.has(path)) throw new Error(`${selector} loaded on the first page in ${path}`)
    if (path.endsWith(".js")) deferred.add(selector)
  }
}
for (const selector of selectors) {
  if (!deferred.has(selector)) throw new Error(`Missing deferred styles for ${selector}`)
}
for (const selector of [".report-fold", ".gchat-qrow", ".gk-later"]) {
  if (!initialCss.has(selector)) throw new Error(`Missing shared first-page style ${selector}`)
}
console.log("History, quest, Angel fight, folder and Skills styles load with their pages.")
