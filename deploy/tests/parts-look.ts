import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement as h } from "react"
import { renderToStaticMarkup as render } from "react-dom/server"

const { Dialog, Field } = await import("../../src/web/game/kit.tsx")
assert.equal(typeof Dialog, "function", "The shared kit must provide Dialog")
assert.equal(typeof Field, "function", "The shared kit must provide Field")

for (const tag of ["input", "select", "textarea"]) {
  const field = (error?: string) => render(h(Field, {
    label: "Model",
    hint: "Choose one",
    error,
    children: h(tag, tag === "input" ? { id: "model", "aria-describedby": "extra" } : {}),
  }))
  for (const error of [undefined, "Required"]) {
    const html = field(error)
    const id = html.match(/<label for="([^"]+)">Model<\/label>/)?.[1]
    const control = html.match(new RegExp(`<${tag}\\b[^>]*>`))?.[0]
    const message = html.match(/<span id="([^"]+)"[^>]*>([^<]+)<\/span>/)
    assert(id && control && message, html)
    assert(control.includes(`id="${id}"`), html)
    if (tag === "input") assert.equal(id, "model")
    const describedBy = (tag === "input" ? "extra " : "") + message[1]
    assert(control.includes(`aria-describedby="${describedBy}"`), html)
    assert.equal(message[2], error || "Choose one")
    assert.equal(html.includes("Choose one"), !error)
    assert.equal(control.includes('aria-invalid="true"'), !!error)
    assert.equal(message[0].includes('role="alert"'), !!error)
  }
}

const dialog = (open: boolean) => render(h(Dialog, {
  open, onClose() {}, title: "Save this rule?", children: "For every project", footer: h("button", null, "Save"),
}))
assert.equal(dialog(false), "")
const html = dialog(true)
const title = html.match(/aria-labelledby="([^"]+)"/)?.[1]
assert(title && html.includes(`<h2 id="${title}"`), html)
assert.match(html, /role="dialog" aria-modal="true"/)
assert.match(html, /Save this rule\?<\/h2>.*For every project.*<footer[^>]*><button>Save<\/button>/)

const web = join(import.meta.dir, "../../src/web")
const css = readFileSync(join(web, "game/kit.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
assert.doesNotMatch(css, /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/i)
assert.doesNotMatch(css, /\bfont(?:-size)?\s*:[^;}]*\dpx/i)
for (const [, value] of css.matchAll(/(?:^|[;{])\s*(?:color|background(?:-color)?|border(?:-\w+)?|outline|box-shadow|--[\w-]+)\s*:\s*([^;}]+)/gm)) {
  const words = value!.replace(/var\(--[\w-]+/g, "").match(/\b[a-z][-a-z]*\b/gi) ?? []
  for (const word of words) {
    assert.match(word, /^(?:transparent|currentColor|solid|dashed|none|inset|color-mix|in|srgb|auto)$/i, value)
  }
}

const phone = css.match(/@media\s*\(max-width:\s*(?:600|760)px\)[^{]*\{\s*([^{}]*\.gk-btn[^{}]*)\{([^{}]*)\}/)
assert(phone && /min-height:\s*(?:44px|var\(--tap\))/.test(phone[2]!), "Missing phone tap height")
for (const selector of [".gk-btn", '.gk-btn[data-size="sm"]', ".gk-tab", ".gk-tip-btn", ".gk-toast-close",
  ".gk-sheet-close", ".gk-done-toggle", ".gk-stat", ".gk-line", ".gk-now-row"]) {
  assert(phone[1]!.split(",").map(s => s.trim()).includes(selector), `Missing phone target ${selector}`)
}

const rules = new Set<string>()
for (const [, selectors] of css.matchAll(/([^{}]+)\{/g)) {
  for (const [, name] of selectors!.matchAll(/\.(gk-[\w-]+)/g)) rules.add(name!)
}
for (const file of new Bun.Glob("**/*.{ts,tsx,css,html,js,jsx}").scanSync({ cwd: web })) {
  if (file === "game/kit.css") continue
  const source = readFileSync(join(web, file), "utf8")
  for (const [name] of source.matchAll(/(?<![\w-])gk-[\w-]+/g)) {
    assert(rules.has(name), `${file} uses .${name} without a kit.css rule`)
  }
}
console.log("PASS War Table fields, dialog, colours, type, phone targets and shared class rules")
