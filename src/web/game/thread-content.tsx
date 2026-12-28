import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { FullThreadEntry } from "../../full-thread.ts"
import { DIFF_LANG_LOOKUP } from "../diff-langs.ts"
import { highlightFence } from "../diff-lazy.tsx"
import { Icon } from "../icons.tsx"
import { Markdown } from "../markdown.tsx"
import { isLocalFileRef, type PlaceFn } from "../places.ts"
import { copyToClipboard } from "../reply.tsx"
import { injectStyleOnce } from "../style-once.ts"
import { Button } from "./kit.tsx"
import { exportThread } from "./thread-export.ts"
import css from "./thread-content.css" with { type: "text" }

injectStyleOnce("thread-content", css)

function Fence({ code, lang }: { code: string; lang: string }) {
  const ref = useRef<HTMLPreElement>(null)
  const [tokens, setTokens] = useState<ReactNode>()
  useEffect(() => {
    setTokens(undefined)
    if (!ref.current || code.length > 50_000 || typeof IntersectionObserver === "undefined") return
    let disposed = false
    const observer = new IntersectionObserver(rows => {
      if (!rows.some(row => row.isIntersecting)) return
      observer.disconnect()
      highlightFence(code, lang).then(lines => {
        if (disposed) return
        setTokens(lines.map((line, i) => <Fragment key={i}>
          {i > 0 ? "\n" : null}
          {line.map((token, j) => <span key={j} style={{ color: token.color }}>{token.content}</span>)}
        </Fragment>))
      }).catch(() => { /* The source remains readable when a grammar is unavailable. */ })
    }, { rootMargin: "200px" })
    observer.observe(ref.current)
    return () => { disposed = true; observer.disconnect() }
  }, [code, lang])
  return <pre ref={ref} tabIndex={0}><code data-language={lang}>{tokens ?? code}</code></pre>
}

function renderFence(raw: string, code: string, key: string) {
  const lang = DIFF_LANG_LOOKUP.get(raw.split(/\s+/, 1)[0]!.toLowerCase())
  return lang && lang !== "diff" ? <Fence key={key} lang={lang} code={code} /> : undefined
}

function threadPlaces(place: PlaceFn) {
  const file: PlaceFn = (path, label) => {
    if (isLocalFileRef(path)) return place(path, label)
    if (!/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*(?::\d+|#L\d+)?$/.test(path) || !path.includes(".")) return
    const link = place("file:///" + path.replace(/^\.\//, ""), label)
    return link?.href ? link : undefined
  }
  return Object.assign((path: string, label?: string) => file(path, label) ?? place(path, label), { file })
}

export const ThreadText = memo(function ThreadText({ text, place }: { text: string; place?: PlaceFn }) {
  const resolver = useMemo(() => place && threadPlaces(place), [place])
  return <div className="thread-text" dir="auto">
    {text.length > 120_000 ? text : <Markdown text={text} place={resolver} renderFence={renderFence} />}
  </div>
})

function Copy({ text, selection = false }: { text: string; selection?: boolean }) {
  const [result, setResult] = useState<boolean>()
  useEffect(() => {
    if (result === undefined) return
    const timer = setTimeout(() => setResult(undefined), 2200)
    return () => clearTimeout(timer)
  }, [result])
  const label = result === true ? "Copied" : result === false ? "Copy failed" : selection ? "Copy selection" : "Copy message"
  return <Button data-thread-copy={selection ? "selection" : "entry"} aria-label={label} title={label}
    icon={<Icon name={result ? "check" : "copy"} size={16} />}
    onMouseDown={e => e.preventDefault()}
    onClick={() => void copyToClipboard(text).then(setResult)}>
    {selection || result === false ? label : null}
  </Button>
}

export function ThreadCopy({ entry }: { entry: FullThreadEntry }) {
  return <Copy text={entry.text} />
}

export function ThreadExport({ url, title, tools }: { url: string; title: string; tools: boolean }) {
  const [selection, setSelection] = useState("")
  const [status, setStatus] = useState<"working" | "failed">()
  const controller = useRef<AbortController | null>(null)
  const action = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const changed = () => {
      const selected = window.getSelection()
      const region = action.current?.closest(".gk-sheet")?.querySelector(".full-thread")
      setSelection(selected && !selected.isCollapsed && region?.contains(selected.anchorNode) && region.contains(selected.focusNode)
        ? selected.toString() : "")
    }
    document.addEventListener("selectionchange", changed)
    return () => {
      document.removeEventListener("selectionchange", changed)
      controller.current?.abort()
    }
  }, [url])
  async function save() {
    const task = controller.current = new AbortController()
    setStatus("working")
    try {
      const blob = await exportThread(url, title, tools, task.signal)
      if (task.signal.aborted) return
      const a = document.createElement("a")
      a.href = URL.createObjectURL(blob)
      a.download = "thread-" + (title.replace(/[^a-z0-9]+/gi, "-").slice(0, 80) || "ichor") + (tools ? "-with-tools" : "") + ".md"
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
      setStatus(undefined)
    } catch {
      if (!task.signal.aborted) setStatus("failed")
    }
  }
  const label = "Export Markdown " + (tools ? "with tool calls" : "without tool calls")
  return <div className="thread-export" ref={action}>
    {selection ? <Copy text={selection} selection /> :
      <Button data-thread-export="" title={label} aria-label={status === "failed" ? "Export failed. Try again" : label}
        loading={status === "working"} onClick={save}>
        {status === "failed" ? "Retry export" : "Export"}
      </Button>}
  </div>
}
