import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { QuestionNode } from "../../src/question-content.ts"
import { QuestionCard, type QuestionCardProps } from "../../src/web/game/question.tsx"

// Exercise the same public card on both revisions before loading the new
// renderer. The original card showed literal Markdown and escaped HTML.
const question: QuestionCardProps["question"] = {
  id: "formatting", state: "open", kind: "asked", about: "other",
  parts: [{ text: "Choose **one** <em>format</em>", choices: ["Compact", "Split"] }],
}
const card = renderToStaticMarkup(createElement(QuestionCard, {
  question, owner: true, connected: true, onAnswer: () => true,
}))
assert.ok(card.includes("Choose <strong>one</strong> <em>format</em>"),
  "The ordinary question card must render Markdown and inline HTML as formatting")

const { parseQuestionContent } = await import("../../src/question-content.ts")
const { QuestionContent } = await import("../../src/web/game/question-content.tsx")

// Check the actual React output too, including any automatic resource hints.
function display(text: string) {
  const html = renderToStaticMarkup(createElement(QuestionContent, { text }))
  const rest = html.replace(/<\/?(?:p|strong|em|del|code|pre|blockquote|ul|ol|li)>|<br\s*\/?>/g, "")
  assert.ok(!rest.includes("<"), `Unexpected tag or attribute in ${html.slice(0, 300)}`)
  return html
}

const requests: unknown[] = []
const original = globalThis.fetch
globalThis.fetch = new Proxy(original, {
  apply(_target, _receiver, args) { requests.push(args[0]); throw Error("Unexpected request") },
})
try {
  const mixed = display('<p class="choice">**Speed** or <i>cost</i>?<br>Use <code>1 &lt; 2</code>.</p>')
  assert.match(mixed, /<p><strong>Speed<\/strong> or <em>cost<\/em>\?<br\s*\/?>Use <code>/)
  assert.ok(mixed.includes("1 &lt; 2"))
  const blocks = display("> Keep *both*\n\n- **Fast**\n- `Cheap`\n\n1. Review\n2. Choose\n\n```js\na < b\n```")
  for (const tag of ["blockquote", "ul", "ol", "li", "em", "strong", "code", "pre"])
    assert.ok(blocks.includes(`<${tag}>`), blocks)
  assert.ok(blocks.includes("a &lt; b"))
  assert.ok(display("**A** and <b>B</b>").includes("<strong>A</strong> and <strong>B</strong>"))
  assert.ok(display("<strong>first<em>second</strong>third</em>").includes("third"))
  assert.ok(display("A &amp; B").includes("A &amp; B"))
  assert.ok(display("[Read](javascript:alert(1))").includes("Read"))

  // "Show nine Inbox layouts with a short formatted example for each."
  // The layout supplies only the sample to QuestionContent. Labels stay
  // independent so a stripped preview never removes the answer.
  const gallery = [
    ["Focus", "<blockquote><strong>Review release</strong><br>2 more waiting</blockquote>"],
    ["Compact", "Review release · **now**\nCheck copy · 10m\nPick icon · 1h"],
    ["Split", "<pre>Release | Review changes\nCopy    | 3 files</pre>"],
    ["By project", "**Shop**\nReview release\n**Docs**\nCheck copy"],
    ["Cards", "<p><strong>Review release</strong><br>Shop</p><p><strong>Check copy</strong><br>Docs</p>"],
    ["Priority", "1. **Urgent** Review release\n2. Check copy"],
    ["Timeline", "`09:00` Review release\n`10:00` Check copy"],
    ["Columns", "<pre>New     Waiting\nRelease Copy\nIcon    Logo</pre>"],
    ["Pinned", "**Pinned** · Review release\n\n- Check copy\n- Pick icon"],
  ] as const
  const samples = gallery.map(([, sample]) => display(sample))
  assert.equal(new Set(samples).size, 9)
  for (const sample of samples) {
    assert.match(sample, /<(?:strong|pre|code)>/)
    assert.match(sample, /release/i)
  }
  assert.doesNotMatch(display('<img src="//BAD"><button>BAD</button>'), /BAD/)

  for (const attack of [
    '<script>BAD()</script><STYLE>@import "https://BAD"</STYLE>',
    '<img src="//BAD" srcset="//BAD 1x" onerror="BAD()"><link rel=preload href="//BAD">',
    '<iframe srcdoc="<script>BAD()</script>">BAD</iframe><object data="BAD">BAD</object>',
    '<form action="BAD"><button>BAD</button><input autofocus></form><textarea>BAD</textarea>',
    '<button><strong>BAD</strong></button><select><option>BAD</option></select>',
    '<svg><foreignObject><button>BAD</button></foreignObject></svg><math><mi>BAD</mi></math>',
    '<video autoplay poster="//BAD"><source src="//BAD"></video><audio src="//BAD"></audio>',
    '<a href="javascript:BAD()" ping="//BAD">Words</a><a href="data:text/html,BAD">Text</a>',
    '<b id="BAD" role="button" tabindex="0" style="background:url(//BAD)" onclick="BAD()">Words</b>',
    '<strong title="> BAD" aria-label="BAD" contenteditable>Text</strong>',
    '<meta http-equiv="refresh" content="0;url=//BAD"><base href="//BAD"><embed src="//BAD">',
    '<!-- <strong>BAD</strong> --><template><p>BAD</p></template>',
    '![BAD](https://BAD/pixel) [label](file:///BAD) [other](data:text/html,BAD)',
    '- [x] Read\n- [ ] Write',
  ]) {
    const html = display(attack + "\n\nStill readable")
    assert.doesNotMatch(html, /BAD/)
    assert.ok(html.includes("Still readable"), attack)
  }

  for (const attack of [
    "&lt;button&gt;Fake&lt;/button&gt;", "&#60;img src=x&#62;", "&amp;lt;script&amp;gt;",
    "<scr<script>ipt>broken", "<a href='unterminated><img src=x>", "<svg/onload=alert(1)>",
    "<constructor>words</constructor><__proto__>", "`<input autofocus>`", "&#x110000; &#55296;",
    "<math><style></math><img src=x onerror=alert(1)>", "<style>body{display:none}",
  ]) display(attack)
  assert.ok(display("&lt;b&gt;literal&lt;/b&gt;").includes("&lt;b&gt;literal&lt;/b&gt;"))
  assert.doesNotMatch(display("Left\u202eRight &#x202e;"), /\u202e/)

  function size(nodes: QuestionNode[], depth = 0): number {
    assert.ok(depth <= 16)
    return nodes.reduce<number>((total, node) => total + 1 + (typeof node === "string" ? 0 : size(node.children, depth + 1)), 0)
  }
  for (const repeated of ["<em>", "<br>", "> ", "[", "*", "<x a='", "a"]) {
    const input = repeated.repeat(100_000)
    assert.ok(size(parseQuestionContent(input)) <= 1025)
    assert.ok(display(input).length < 50_000)
  }
  assert.deepEqual(requests, [])
} finally {
  globalThis.fetch = original
}
console.log("Question formatting, inert React output, resource isolation and input bounds passed.")
