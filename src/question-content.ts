import { Marked } from "marked"

// This is a display tree only. Never derive an answer value from its text.
const tags = ["p", "strong", "em", "del", "code", "pre", "blockquote", "ul", "ol", "li", "br"] as const
type Tag = typeof tags[number]
export type QuestionNode = string | { tag: Tag; children: QuestionNode[] }

const allowed = new Map<string, Tag>(tags.map(tag => [tag, tag]))
allowed.set("b", "strong")
allowed.set("i", "em")
const discard = new Set([
  "script", "style", "template", "noscript", "iframe", "object", "svg", "math", "audio", "video",
  "canvas", "picture", "form", "button", "select", "textarea", "option", "datalist", "dialog", "title",
])

// Private instances keep ordinary chat's configuration independent. HTML blocks
// normally bypass inline Markdown, including **words** inside a paragraph.
const inline = new Marked({ gfm: true, breaks: true })
const markdown = new Marked<string, string>({
  gfm: true, breaks: true,
  tokenizer: { table: () => undefined },
  renderer: {
    html(token) {
      return token.block && !("pre" in token && token.pre)
        ? inline.parseInline(token.text, { async: false })
        : token.text
    },
    image: () => "",
    checkbox: () => "",
    link({ tokens }) { return this.parser.parseInline(tokens) },
  },
})

const entities = new Map([
  ["lt", "<"], ["gt", ">"], ["amp", "&"], ["quot", '"'], ["apos", "'"], ["nbsp", "\u00a0"],
])

// Decode once, only at a text leaf. An encoded '<' can never become a tag.
function literal(text: string) {
  return text.replace(/&(lt|gt|amp|quot|apos|nbsp|#\d{1,8}|#x[\da-fA-F]{1,6});/g, (whole, name: string) => {
    if (!name.startsWith("#")) return entities.get(name) ?? whole
    const n = name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : "�"
  }).replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
}

// Scan strings only. Even a detached document can start resource requests.
// Quoted '>' characters stay inside discarded attributes.
function readTree(source: string): QuestionNode[] {
  const root: QuestionNode[] = []
  const stack: { tag: Tag; children: QuestionNode[] }[] = []
  const hidden: string[] = []
  const tagAt = /<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/iy
  let count = 0
  for (let pos = 0; pos < source.length;) {
    const children = stack.at(-1)?.children ?? root
    if (count >= 1024) { children.push("…"); break }
    if (source.startsWith("<!--", pos)) {
      const end = source.indexOf("-->", pos + 4)
      if (end < 0) break
      pos = end + 3
      continue
    }
    tagAt.lastIndex = pos
    const match = tagAt.exec(source)
    if (!match) {
      const next = source.indexOf("<", pos + 1)
      const end = next < 0 ? source.length : next
      if (!hidden.length) {
        children.push(literal(source.slice(pos, end)))
        count++
      }
      pos = end
      continue
    }
    pos = tagAt.lastIndex
    const name = match[2]!.toLowerCase()
    const closing = !!match[1]
    if (discard.has(name)) {
      if (closing) {
        if (hidden.at(-1) === name) hidden.pop()
      } else if (!match[0].endsWith("/>")) hidden.push(name)
      continue
    }
    if (hidden.length) continue
    const tag = allowed.get(name)
    if (!tag) continue
    if (closing) {
      const index = stack.findLastIndex(node => node.tag === tag)
      if (index >= 0) stack.length = index
    } else if (stack.length < 16) {
      const node = { tag, children: [] as QuestionNode[] }
      children.push(node)
      count++
      if (tag !== "br" && !match[0].endsWith("/>")) stack.push(node)
    }
  }
  return root
}

export function parseQuestionContent(text: string): QuestionNode[] {
  const source = text.length > 16_384 ? text.slice(0, 16_384) + "…" : text
  // Bound recursive Markdown work before lexing, including on a short but
  // deeply nested input. The fallback still filters HTML through the same tree.
  if ((source.match(/[\n*_~`<>\[\]\\]/g)?.length ?? 0) > 512) return readTree(source)
  try {
    return readTree(markdown.parse(source, { async: false }))
  } catch {
    return readTree(source)
  }
}
