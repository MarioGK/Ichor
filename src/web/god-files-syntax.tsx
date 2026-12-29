/** Colour text without converting any part of the owner's file to HTML. */
import { memo, type ReactNode } from "react"

const languages: Record<string, string> = {
  md: "Markdown", markdown: "Markdown", mdx: "Markdown", ts: "TypeScript", tsx: "TypeScript",
  js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", json: "JSON", jsonc: "JSON",
  yml: "YAML", yaml: "YAML", toml: "TOML", py: "Python", sh: "Shell", bash: "Shell", css: "CSS",
  rs: "Rust", go: "Go", java: "Java", c: "C", cpp: "C++", sql: "SQL", html: "HTML", xml: "XML",
}

export function language(path: string) {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
  return Object.hasOwn(languages, ext) ? languages[ext]! : "Plain text"
}

const code = /(\/\/.*|\/\*.*?\*\/|#.*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`)|(\b(?:as|async|await|break|case|class|const|continue|def|default|else|enum|export|extends|for|from|func|function|if|import|in|interface|let|new|null|of|private|public|return|static|string|switch|throw|true|false|type|typeof|undefined|var|void|while|boolean|number)\b)|(\b\d+(?:\.\d+)?\b)|([\w$]+(?=\())/g
const prose = /(^\s*#{1,6}\s+.*$)|(`[^`]+`)|(\[[^\]]*\]\([^)]+\))|(^\s*(?:[-*+>]|\d+\.)\s+)|(\*\*[^*]+\*\*)/g
const syntax = ["comment", "string", "keyword", "number", "function"]
const markdown = ["heading", "string", "link", "keyword", "heading"]

function paint(text: string, lang: string): ReactNode {
  if (lang === "Plain text" || text.length > 4096) return text
  const md = lang === "Markdown"
  const out: ReactNode[] = []
  let start = 0
  for (const match of text.matchAll(md ? prose : code)) {
    if (match.index > start) out.push(text.slice(start, match.index))
    const type = (md ? markdown : syntax)[match.slice(1).findIndex(Boolean)]
    out.push(<span key={match.index} data-syntax={type}>{match[0]}</span>)
    start = match.index + match[0].length
  }
  return out.length ? [...out, text.slice(start)] : text
}

export const SourceLine = memo(function SourceLine({ text, line, lang, match, length }: {
  text: string; line: number; lang: string; match?: number; length: number
}) {
  return <span data-line={line}><span className="god-file-ink">{match === undefined ? paint(text, lang) :
    <>{paint(text.slice(0, match), lang)}<mark>{text.slice(match, match + length)}</mark>{paint(text.slice(match + length), lang)}</>
  }</span></span>
})
