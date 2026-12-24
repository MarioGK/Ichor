/** The text of agents and people: paragraphs, lists, bold, code and links. It becomes elements, never HTML. */
import { memo, type ReactNode } from "react"

const INLINE = /`([^`\n]+)`|\*\*([^\n]+?)\*\*|\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*])|(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])/g
const link = (href: string, text: ReactNode, key: number) => <a key={key} href={href} target="_blank" rel="noopener noreferrer">{text}</a>
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

function plain(text: string, names: string[], key: string): ReactNode {
  if (!names.length || !text.includes("@")) return text
  const parts = text.split(new RegExp(`(@(?:${names.map(escape).join("|")}))(?![\\p{L}\\p{N}])`, "giu"))
  return parts.map((p, i) => i % 2 ? <b key={`${key}-${i}`} className="mention">{p}</b> : p)
}
function inline(text: string, names: string[], depth = 0): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0, k = 0
  for (const m of text.matchAll(INLINE)) {
    out.push(plain(text.slice(last, m.index), names, `${k}`))
    const [all, code, bold, label, href, url, soft] = m
    k++
    out.push(code !== undefined ? <code key={k}>{code}</code>
      : bold !== undefined ? <strong key={k}>{depth < 2 ? inline(bold, names, depth + 1) : bold}</strong>
      : href !== undefined ? link(href, label, k)
      : url !== undefined ? link(url, url.replace(/^https?:\/\//, ""), k)
      : <em key={k}>{soft}</em>)
    last = m.index + all.length
  }
  out.push(plain(text.slice(last), names, "end"))
  return out
}

const ITEM = /^\s*(?:[-*•]|(\d{1,3})[.)])\s+(.*)$/

export const Markdown = memo(function Markdown({ text, names = [] }: { text: string; names?: string[] }) {
  const out: ReactNode[] = [], lines = text.replace(/\r/g, "").split("\n")
  for (let i = 0; i < lines.length;) {
    const l = lines[i]!
    if (l.startsWith("```")) {
      const code: string[] = []
      for (i++; i < lines.length && !lines[i]!.startsWith("```"); i++) code.push(lines[i]!)
      i++
      out.push(<pre key={out.length} tabIndex={0}><code>{code.join("\n")}</code></pre>)
    } else if (!l.trim()) i++
    else if (ITEM.test(l)) {
      const items: string[] = [], first = ITEM.exec(l)![1], ordered = first !== undefined
      for (; i < lines.length; i++) {
        const m = ITEM.exec(lines[i]!)
        if (m && (m[1] !== undefined) === ordered) items.push(m[2]!)
        else if (!m && /^\s{2,}\S/.test(lines[i]!)) items[items.length - 1] += `\n${lines[i]!.trim()}`
        else break
      }
      const list = items.map((x, n) => <li key={n}>{inline(x, names)}</li>)
      out.push(ordered ? <ol key={out.length} start={Number(first)}>{list}</ol> : <ul key={out.length}>{list}</ul>)
    } else if (/^#{1,6}\s/.test(l)) { out.push(<p key={out.length}><strong>{inline(l.replace(/^#+\s+/, ""), names)}</strong></p>); i++ }
    else {
      const para: string[] = []
      for (; i < lines.length && lines[i]!.trim() && !ITEM.test(lines[i]!) && !lines[i]!.startsWith("```") && !/^#{1,6}\s/.test(lines[i]!); i++) para.push(lines[i]!)
      out.push(<p key={out.length}>{inline(para.join("\n"), names)}</p>)
    }
  }
  return <div className="md">{out}</div>
})
