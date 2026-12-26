import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { WayPreview } from "../../src/web/way.tsx"

function render(done_means: string, expanded = false, summary?: string) {
  return renderToStaticMarkup(createElement(WayPreview, {
    task: { done_means, summary }, expanded, toggle: () => {},
  }))
}

function hint(html: string) {
  return html.match(/<b>Done means:<\/b> ([\s\S]*?)<\/p>/)?.[1]
}

for (const short of ["**Plain text**", "x".repeat(260), "1\n2\n3\n4\n5"]) {
  const html = render(short)
  assert.equal(hint(html), short)
  assert.doesNotMatch(html, /<button/)
}

function checkToggle(original: string, preview: string) {
  const collapsed = render(original, false, "")
  assert.equal(hint(collapsed), preview)
  assert.match(collapsed, /aria-expanded="false"[^>]*><span class="gk-btn-label">Show all<\/span><\/button>/)
  const expanded = render(original, true, "")
  assert.equal(hint(expanded), original)
  assert.match(expanded, /aria-expanded="true"[^>]*><span class="gk-btn-label">Show less<\/span><\/button>/)
  assert.equal(render(original, false, ""), collapsed)
}

checkToggle("1\n2\n3\n4\n5\n6", "1\n2\n3\n4\n5\n6…")
checkToggle("a".repeat(261), "a".repeat(240) + "…")
const original = "x".repeat(238) + "  " + "y".repeat(49755) + "END-1"
assert.equal(original.length, 50000)
checkToggle(original, "x".repeat(238) + "…")

const summary = render(original, false, "**Ready**")
assert.match(summary, /<strong>Ready<\/strong>/)
assert.doesNotMatch(summary, /Done means|END-1|<button/)
assert.equal(render(""), "")
console.log("Way previews: plain text, thresholds, 50,000 characters, expansion, collapse and Markdown precedence")
