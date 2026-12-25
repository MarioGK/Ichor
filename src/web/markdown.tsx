/** The text of agents and people: paragraphs, lists, bold, code, diff blocks and safe links. It becomes elements, never HTML. */
import { Component, memo, useEffect, useRef, useState, type ReactNode } from "react"
import { DiffBlock } from "./diff-lazy.tsx"
import { isT3Link, type PlaceFn } from "./places.ts"

export type { PlaceFn }

const DIFF_FOLD_LINES = 2_000

const INLINE =
  /`([^`\n]+)`|\*\*([^\n]+?)\*\*|\[([^\]\n]{1,300})\]\(([^\s)\n]{1,2000})\)|((?:https?|file):\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*]|(?<![\w.-])(?:t3code|t3):(?:\/\/)?[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*])|((?<![\w/.-])\/(?:home|Users|tmp|var|srv|opt|root|workspace|workspaces)\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*])|(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])/g

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

function safeHref(href?: string): { href: string; internal: boolean } | undefined {
  if (!href) return undefined
  const s = href.trim()
  if (s.startsWith("#")) return { href: s, internal: true }
  if (/^https?:\/\//i.test(s) && !isT3Link(s)) return { href: s, internal: false }
  return undefined
}

function renderLink(href: string, text: ReactNode, key: number, internal = false) {
  return internal
    ? <a key={key} href={href}>{text}</a>
    : <a key={key} href={href} target="_blank" rel="noopener noreferrer">{text}</a>
}

function plain(text: string, names: string[], key: string): ReactNode {
  if (!names.length || !text.includes("@")) return text
  const parts = text.split(new RegExp(`(@(?:${names.map(escape).join("|")}))(?![\\p{L}\\p{N}])`, "giu"))
  return parts.map((p, i) => i % 2 ? <b key={`${key}-${i}`} className="mention">{p}</b> : p)
}

function resolveLinkToken(
  target: string,
  label: string | undefined,
  place: PlaceFn | undefined,
  key: number,
): ReactNode {
  if (place) {
    const resolved = place(target, label)
    if (resolved) {
      const safe = safeHref(resolved.href)
      if (safe) return renderLink(safe.href, resolved.text, key, safe.internal)
      return resolved.text
    }
  }
  const safe = safeHref(target)
  if (safe) {
    const text = label ?? target.replace(/^https?:\/\//i, "")
    return renderLink(safe.href, text, key, safe.internal)
  }
  if (label !== undefined) return label
  if (isT3Link(target)) return "agent"
  return target
}

function inline(text: string, names: string[], place?: PlaceFn, depth = 0): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0, k = 0
  for (const m of text.matchAll(INLINE)) {
    out.push(plain(text.slice(last, m.index), names, `${k}`))
    const [all, code, bold, label, target, bareUrl, barePath, soft] = m
    k++
    if (code !== undefined) {
      out.push(<code key={k}>{code}</code>)
    } else if (bold !== undefined) {
      out.push(<strong key={k}>{depth < 2 ? inline(bold, names, place, depth + 1) : bold}</strong>)
    } else if (target !== undefined) {
      out.push(resolveLinkToken(target, label, place, k))
    } else if (bareUrl !== undefined) {
      out.push(resolveLinkToken(bareUrl, undefined, place, k))
    } else if (barePath !== undefined) {
      if (place) {
        const resolved = place(barePath)
        if (resolved) {
          const safe = safeHref(resolved.href)
          out.push(safe ? renderLink(safe.href, resolved.text, k, safe.internal) : resolved.text)
        } else {
          out.push(barePath)
        }
      } else {
        out.push(barePath)
      }
    } else {
      out.push(<em key={k}>{soft}</em>)
    }
    last = m.index + all.length
  }
  out.push(plain(text.slice(last), names, "end"))
  return out
}

class DiffFenceBoundary extends Component<{ code: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (this.state.failed) return <pre tabIndex={0}><code>{this.props.code}</code></pre>
    return this.props.children
  }
}

/**
 * Renders a ```diff or ```patch block via @pierre/diffs (DiffBlock) only once it comes into view.
 * Shows plain code until then and whenever loading fails. Blocks over 2,000 lines start folded.
 */
function LazyDiffFence({ code, lang }: { code: string; lang?: string }) {
  const lineCount = code ? code.split("\n").length : 0
  const huge = lineCount > DIFF_FOLD_LINES
  const [open, setOpen] = useState(!huge)
  const [inView, setInView] = useState(false)
  const [alertVisible, setAlertVisible] = useState(false)
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || inView) return
    const el = hostRef.current
    if (!el) return
    if (typeof IntersectionObserver === "undefined") return
    const io = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          setInView(true)
          io.disconnect()
        }
      },
      { rootMargin: "200px 0px" },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [open, inView])

  useEffect(() => {
    if (!inView || !open) return
    const el = hostRef.current
    if (!el || typeof MutationObserver === "undefined") return
    const sync = () => setAlertVisible(Boolean(el.querySelector('[role="alert"]')))
    sync()
    const mo = new MutationObserver(sync)
    mo.observe(el, { childList: true, subtree: true })
    return () => mo.disconnect()
  }, [inView, open])

  if (!open) {
    return (
      <div className="md-diff md-diff-folded" data-diff-folded="">
        <button type="button" className="quiet md-diff-toggle" aria-expanded={false} onClick={() => setOpen(true)}>
          Show diff ({lineCount.toLocaleString()} lines)
        </button>
      </div>
    )
  }

  return (
    <div ref={hostRef} className="md-diff" data-diff-block="">
      {huge && (
        <div className="md-diff-bar">
          <small>{lineCount.toLocaleString()} lines</small>
          <button type="button" className="quiet md-diff-toggle" aria-expanded={true} onClick={() => setOpen(false)}>
            Hide diff
          </button>
        </div>
      )}
      {inView ? (
        <DiffFenceBoundary code={code}>
          <DiffBlock text={code} lang={lang} />
          {alertVisible && <pre tabIndex={0}><code>{code}</code></pre>}
        </DiffFenceBoundary>
      ) : (
        <pre tabIndex={0}><code>{code}</code></pre>
      )}
    </div>
  )
}

const ITEM = /^\s*(?:[-*•]|(\d{1,3})[.)])\s+(.*)$/

export const Markdown = memo(function Markdown({
  text,
  names = [],
  place,
}: {
  text: string
  names?: string[]
  place?: PlaceFn
}) {
  const out: ReactNode[] = [], lines = text.replace(/\r/g, "").split("\n")
  for (let i = 0; i < lines.length;) {
    const l = lines[i]!
    if (l.startsWith("```")) {
      const info = l.slice(3).trim()
      const parts = info.split(/\s+/)
      const lang = (parts[0] ?? "").toLowerCase()
      const code: string[] = []
      for (i++; i < lines.length && !lines[i]!.startsWith("```"); i++) code.push(lines[i]!)
      i++
      const body = code.join("\n")
      if (lang === "diff" || lang === "patch") {
        out.push(<LazyDiffFence key={out.length} code={body} lang={parts[1] || undefined} />)
      } else {
        out.push(<pre key={out.length} tabIndex={0}><code>{body}</code></pre>)
      }
    } else if (!l.trim()) i++
    else if (ITEM.test(l)) {
      const items: string[] = [], first = ITEM.exec(l)![1], ordered = first !== undefined
      for (; i < lines.length; i++) {
        const m = ITEM.exec(lines[i]!)
        if (m && (m[1] !== undefined) === ordered) items.push(m[2]!)
        else if (!m && /^\s{2,}\S/.test(lines[i]!)) items[items.length - 1] += `\n${lines[i]!.trim()}`
        else break
      }
      const list = items.map((x, n) => <li key={n}>{inline(x, names, place)}</li>)
      out.push(ordered ? <ol key={out.length} start={Number(first)}>{list}</ol> : <ul key={out.length}>{list}</ul>)
    } else if (/^#{1,6}\s/.test(l)) {
      out.push(<p key={out.length}><strong>{inline(l.replace(/^#+\s+/, ""), names, place)}</strong></p>)
      i++
    } else {
      const para: string[] = []
      for (; i < lines.length && lines[i]!.trim() && !ITEM.test(lines[i]!) && !lines[i]!.startsWith("```") && !/^#{1,6}\s/.test(lines[i]!); i++) para.push(lines[i]!)
      out.push(<p key={out.length}>{inline(para.join("\n"), names, place)}</p>)
    }
  }
  return <div className="md">{out}</div>
})
