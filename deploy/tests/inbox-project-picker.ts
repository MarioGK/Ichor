/** Static contract for the Inbox project picker. */
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

assert.ok(existsSync(new URL("../../src/web/game/inbox-project-picker.tsx", import.meta.url)),
  "Inbox project picker is missing")
const { InboxProjectPicker } = await import("../../src/web/game/inbox-project-picker.tsx")

const longName = ("Long project name with spaces " + "VeryLongSegment").repeat(8)
const options = [
  { id: "r&d", name: "Beta & <Team>", count: 0 },
  { id: "", name: "All projects", count: 7 },
  { id: "alpha", name: 'Alpha <script>alert("x")</script> "Quoted" & Co', count: 3 },
  { id: "long", name: longName, count: 12 },
] as const

const sent: string[] = []
const built = InboxProjectPicker({ options, value: "r&d", onChange: id => sent.push(id) }) as unknown as {
  type: unknown
  props: {
    className: string
    "aria-label": string
    value: string
    onChange: (event: { currentTarget: { value: string } }) => void
  }
}
assert.equal(built.type, "select")
assert.equal(built.props.className, "ib-project")
assert.equal(built.props["aria-label"], "Project")
assert.equal(built.props.value, "r&d")
built.props.onChange({ currentTarget: { value: "alpha" } })
assert.deepEqual(sent, ["alpha"])

function decode(text: string) {
  const entities: Record<string, string> = {
    "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#x27;": "'", "&#39;": "'",
  }
  return text.replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, entity => entities[entity]!)
}

function parse(html: string) {
  const opening = /^<select\b([^>]*)>/.exec(html)
  assert.ok(opening, "renders a native select")
  const attrs = opening[1]!
  assert.match(attrs, /\bclass="ib-project"/)
  assert.match(attrs, /\baria-label="Project"/)
  assert.doesNotMatch(attrs, /\bmultiple\b/)
  assert.doesNotMatch(attrs, /<option|<button|<div/i)
  const items = [...html.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)].map(match => {
    const optionAttrs = match[1]!
    const value = /\bvalue="([^"]*)"/.exec(optionAttrs)
    assert.ok(value, `option has a value attribute: ${match[0]}`)
    return {
      value: decode(value[1]!),
      selected: /\bselected(?:="[^"]*")?(?=\s|$)/.test(optionAttrs),
      text: decode(match[2]!),
    }
  })
  return items
}

function render(value: string) {
  return renderToStaticMarkup(createElement(InboxProjectPicker, { options, value, onChange() {} }))
}

const html = render("r&d")
const items = parse(html)
assert.deepEqual(items.map(item => item.value), ["", "r&d", "alpha", "long"])
assert.deepEqual(items.map(item => item.text), [
  "All projects (7)",
  "Beta & <Team> (0)",
  'Alpha <script>alert("x")</script> "Quoted" & Co (3)',
  `${longName} (12)`,
])
assert.deepEqual(items.filter(item => item.selected).map(item => item.value), ["r&d"])
assert.ok(html.includes('value="r&amp;d"'), "option values are escaped")
assert.ok(html.includes("Beta &amp; &lt;Team&gt; (0)"), "names are escaped")
assert.ok(!html.includes("<script>") && !html.includes("<Team>"), "names never become markup")
assert.ok(html.includes(`${longName} (12)`), "long names stay complete in the option")

for (const [value, selected] of [["", ""], ["alpha", "alpha"], ["long", "long"]] as const) {
  const found = parse(render(value)).filter(item => item.selected)
  assert.deepEqual(found.map(item => item.value), [selected], `controlled value selects ${JSON.stringify(value)}`)
  assert.equal(found[0]!.text, items.find(item => item.value === selected)!.text)
}

const css = readFileSync(new URL("../../src/web/game/inbox.css", import.meta.url), "utf8")
const block = /\.ib-project\s*\{([^}]*)\}/.exec(css)?.[1] ?? ""
assert.match(block, /min-height:\s*var\(--tap\)/)
assert.match(block, /max-width:\s*100%/)
assert.match(block, /background:\s*var\(--plate-2\)/)
assert.match(block, /font:\s*400 var\(--size-4\)/)
assert.match(css, /\.ib-project:focus\s*\{[^}]*outline:[^;]*var\(--gold\)/)
assert.doesNotMatch(css, /\.ib-project[^{]*\{[^}]*(?:#[0-9a-f]{3,8}|rgba?\()/i)

console.log("Inbox project picker: native controlled select, Project label, All projects first, supplied order, counts, escaping, long names and focus tokens passed")
