/** Build a static srcdoc. The input is parsed only in an inert template, never
 * inserted into the page. Rebuild from known tags, escaped text and a small
 * set of presentation attributes. The opaque sandbox and CSP are independent
 * of the filter, including for CSS resource loads. */
const tags = new Set((
  "article aside main header footer section div span p h1 h2 h3 h4 h5 h6 " +
  "br hr wbr b strong i em del s u small sup sub mark code pre kbd samp blockquote q time " +
  "ul ol li dl dt dd table caption thead tbody tfoot tr th td colgroup col " +
  "figure figcaption meter progress"
).split(" "))
const shapes = new Set("path rect circle ellipse line polyline polygon".split(" "))
const drawing = new Set(["svg", "g", "text", "tspan", ...shapes])
const attributes = new Set("id class dir lang title colspan rowspan scope start value max min".split(" "))
const vectors = new Set((
  "viewBox width height x y cx cy r rx ry x1 y1 x2 y2 d points transform " +
  "fill fill-rule opacity fill-opacity stroke stroke-width stroke-opacity stroke-linecap " +
  "stroke-linejoin stroke-dasharray text-anchor dominant-baseline font-size font-weight"
).split(" "))
const voidTags = new Set(["br", "wbr", "hr", "col"])
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

// No URL-valued CSS, escaped identifiers or external sheets, even before CSP.
// Keep ordinary inline styles and responsive @media rules.
function presentation(css: string) {
  const value = css.replace(/\/\*[\s\S]*?\*\//g, "")
  return /[<\\]|@(?!media\b)|(?:url|src|image|image-set|cross-fade|paint|expression)\s*\(/i.test(value) ? "" : value
}

const policy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
const base = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<style>
:root{color-scheme:dark;font:1rem/1.45 system-ui,sans-serif;overflow-wrap:anywhere}
*{box-sizing:border-box}
body{margin:.75rem}
body>:first-child{margin-top:0}
body>:last-child{margin-bottom:0}
h1,h2,h3,h4,h5,h6{line-height:1.2}
table{border-collapse:collapse;max-width:100%;font-variant-numeric:tabular-nums}
td,th{padding:.375rem .5rem;border-bottom:1px solid GrayText;text-align:start}
svg{max-width:100%;height:auto}
pre{white-space:pre-wrap}
</style>`

export function staticDocument(source: string): string | undefined {
  const template = document.implementation.createHTMLDocument("").createElement("template")
  template.innerHTML = source
  let count = 0
  let visible = false
  let overflow = false
  let styles = ""
  function read(node: Node, depth: number): string {
    if (overflow || ++count > 3000 || depth > 48) { overflow = true; return "" }
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? ""
      if (text.trim()) visible = true
      return escape(text)
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return ""
    const el = node as Element
    const name = el.localName
    if (name === "style") {
      const css = presentation(el.textContent ?? "")
      if (css) styles += "<style>" + css + "</style>"
      return ""
    }
    const svg = el.namespaceURI === "http://www.w3.org/2000/svg"
    const tag = name === "a" && !svg ? "span" : name
    if (!(svg ? drawing : tags).has(tag)) return ""
    let open = "<" + tag
    for (const attr of el.attributes) {
      const key = attr.name
      if (attr.namespaceURI || !(attributes.has(key) || key === "style" || (svg && vectors.has(key)))) continue
      const value = key === "style" || svg ? presentation(attr.value) : attr.value
      if (value) open += " " + key + '="' + escape(value) + '"'
    }
    if (shapes.has(tag) || tag === "meter" || tag === "progress") visible = true
    if (voidTags.has(tag)) return open + ">"
    return open + ">" + Array.from(el.childNodes, child => read(child, depth + 1)).join("") + "</" + tag + ">"
  }
  const body = Array.from(template.content.childNodes, node => read(node, 0)).join("")
  if (!visible || overflow) return
  return base + styles + "<style>*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body>" + body + "</body></html>"
}
