import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { FullThreadEntry, FullThreadPage } from "../../full-thread.ts"
import { Icon } from "../icons.tsx"
import { Button, Sheet, Skeleton } from "./kit.tsx"
import css from "./full-thread.css" with { type: "text" }

const time = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

const Entry = memo(function Entry({ entry }: { entry: FullThreadEntry }) {
  const stamp = entry.at ? <time>{time.format(entry.at)}</time> : null
  if (entry.role === "tool") {
    return (
      <details data-entry-role="tool">
        <summary>
          <Icon name="down" size={14} />
          <strong>{entry.title || "Tool call"}</strong>
          {stamp}
        </summary>
        <pre>{entry.text}</pre>
      </details>
    )
  }

  return (
    <article data-entry-role={entry.role} data-message={entry.i}>
      <header>
        <strong>{entry.role === "user" ? "Prompt" : "Assistant"}</strong>
        {stamp}
      </header>
      <div className="thread-text" dir="auto">{entry.text}</div>
    </article>
  )
})

type Request = { tools: boolean; before?: number; refresh?: boolean }
type History = FullThreadPage & { calls?: { before?: number } }

// The two modes have different page boundaries. Keep a cursor for each, and
// retain previously loaded prose when the first page of calls covers less.
function merge(history: History | undefined, next: FullThreadPage, request: Request): History {
  const prev = request.refresh ? undefined : history
  const byId = new Map(prev?.entries.map(entry => [entry.i, entry]))
  for (const entry of next.entries) byId.set(entry.i, entry)
  return {
    entries: [...byId.values()].sort((a, b) => a.i - b.i),
    before: prev && (prev.before === undefined || (next.before !== undefined && prev.before < next.before))
      ? prev.before : next.before,
    calls: request.tools ? { before: next.before } : prev?.calls,
  }
}

function Reader({ url, title, close }: { url: string; title: string; close: () => void }) {
  const [request, setRequest] = useState<Request>({ tools: false })
  const [tools, setTools] = useState(false)
  const [page, setPage] = useState<History>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [long, setLong] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ id?: string; offset: number; bottom: boolean } | null>(null)
  const before = tools ? page?.calls?.before : page?.before
  const entries = tools ? page?.entries : page?.entries.filter(entry => entry.role !== "tool")

  function remember() {
    const el = scroll.current
    if (!el) return
    const top = el.getBoundingClientRect().top
    const message = [...el.querySelectorAll<HTMLElement>("[data-message]")].find(node => node.getBoundingClientRect().bottom > top)
    anchor.current = {
      id: message?.dataset.message,
      offset: (message?.getBoundingClientRect().top ?? top) - top,
      bottom: el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 2,
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    const query = new URLSearchParams({ full: "1", tools: request.tools ? "1" : "0" })
    if (request.before !== undefined) query.set("before", String(request.before))
    setLoading(true)
    setError("")
    async function load() {
      const response = await fetch(`${url}?${query}`, { cache: "no-store", signal: controller.signal })
      if (!response.ok) throw new Error("Thread unavailable")
      const next = await response.json() as FullThreadPage
      if (!Array.isArray(next.entries)) throw new Error("Invalid thread")
      if (controller.signal.aborted) return
      if (!request.refresh) remember()
      setPage(prev => merge(prev, next, request))
      setTools(request.tools)
    }
    load().catch(() => {
      if (controller.signal.aborted) return
      scroll.current?.scrollTo(0, 0)
      setError("Could not read the full thread from T3 Code. Close this view to return to the agent’s messages.")
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [url, request])

  useLayoutEffect(() => {
    const el = scroll.current
    if (!el || !page) return
    const prev = anchor.current
    anchor.current = null
    const message = prev?.id && el.querySelector<HTMLElement>(`[data-message="${prev.id}"]`)
    if (prev?.bottom) el.scrollTop = el.scrollHeight
    else if (prev && message) el.scrollTop += message.getBoundingClientRect().top - el.getBoundingClientRect().top - prev.offset
    else if (!prev) el.scrollTop = 0
  }, [page, tools])

  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    for (const child of el.children) observer.observe(child)
    return () => observer.disconnect()
  }, [page, tools])

  return (
    <Sheet open onClose={close} title="Full thread" subtitle={title} headerExtra={long && <>
      <Button aria-label="Jump to start of loaded messages" icon={<Icon name="up" />} onClick={() => scroll.current?.scrollTo(0, 0)}>{null}</Button>
      <Button aria-label="Jump to latest" icon={<Icon name="down" />} onClick={() => scroll.current?.scrollTo(0, scroll.current.scrollHeight)}>{null}</Button>
    </>} footer={
      <>
        <Button data-thread-tools="" aria-pressed={tools} aria-label="Tool calls" disabled={loading}
          feelKind="switch" onClick={() => {
            if (!tools && !page?.calls) return setRequest({ tools: true })
            remember()
            setError("")
            setTools(!tools)
          }}>
          Tool calls {tools ? "on" : "off"}
        </Button>
        <Button data-thread-refresh="" disabled={loading} icon={<Icon name="refresh" size={16} />}
          onClick={() => setRequest({ tools, refresh: true })}>Refresh</Button>
      </>
    }>
      <style>{css}</style>
      <div className="full-thread" ref={scroll} role="region" tabIndex={0} aria-label="Thread entries" aria-busy={loading}>
        {error && <div role="alert">
          <p>{error}</p>
          <Button onClick={() => setRequest({ ...request })}>Try again</Button>
        </div>}
        {before !== undefined && (
          <Button data-thread-older="" full disabled={loading} onClick={() => setRequest({ tools, before })}>
            {loading ? "Loading…" : tools && before !== page?.before ? "Load earlier tool calls" : "Load earlier"}
          </Button>
        )}
        {loading && !page && <div role="status">Loading thread…<Skeleton lines={5} /></div>}
        {entries?.length === 0 && <p role="status">{before === undefined ? "No messages in this thread." : "Load earlier messages to see more."}</p>}
        {entries?.map(entry => <Entry key={entry.i} entry={entry} />)}
      </div>
    </Sheet>
  )
}

export function FullThread({ url, title }: { url: string; title: string }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button data-open-thread="" aria-haspopup="dialog" feelKind={false} onClick={() => setOpen(true)}>Full thread</Button>
    {open && <Reader url={url} title={title} close={() => setOpen(false)} />}
  </>
}
