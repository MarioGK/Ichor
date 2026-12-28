import { memo, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { FullThreadEntry } from "../../full-thread.ts"
import { Icon } from "../icons.tsx"
import type { PlaceFn } from "../places.ts"
import { Button, Sheet, Skeleton } from "./kit.tsx"
import { ThreadCopy, ThreadExport, ThreadText } from "./thread-content.tsx"
import { action, Activity, callTitle, failed, groupCalls, Timeline } from "./thread-guide.tsx"
import { useThreadHistory } from "./thread-history.ts"
import css from "./full-thread.css" with { type: "text" }

const time = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

type Target = { url: string; title: string; place?: PlaceFn }
type OpenChild = (id: string, title: string) => void

function Stamp({ entry }: { entry: FullThreadEntry }) {
  return entry.at ? <time>{time.format(entry.at)}</time> : null
}

const Call = memo(function Call({ entry, openChild }: { entry: FullThreadEntry; openChild: OpenChild }) {
  return (
    <details data-entry-role="tool" data-message={entry.i} data-failed={failed(entry) || undefined}>
      <summary>
        <Icon name="down" size={14} />
        <strong>{callTitle(entry)}{entry.status === "running" ? " · Running" : failed(entry) ? " · Failed" : ""}</strong>
        <Stamp entry={entry} />
      </summary>
      <div className="thread-command">
        <span>{entry.status?.replace(/_/g, " ")}</span>
        {entry.child && <Button onClick={() => openChild(entry.child!, "Subagent")}>Open subagent</Button>}
        <ThreadCopy entry={entry} />
      </div>
      <pre>{entry.text}</pre>
    </details>
  )
})

function Calls({ rows, openChild }: { rows: FullThreadEntry[]; openChild: OpenChild }) {
  const first = rows[0]!
  if (rows.length === 1) return <Call entry={first} openChild={openChild} />
  const errors = rows.filter(failed).length
  const active = rows.some(entry => entry.status === "running" || entry.status === "pending")
  return (
    <details data-thread-group="" data-failed={errors > 0 || undefined}>
      <summary>
        <Icon name="down" size={14} />
        <strong>{action(first)} · {rows.length}{errors ? ` · ${errors} failed` : ""}{active ? " · Active" : ""}</strong>
        <Stamp entry={rows.at(-1)!} />
      </summary>
      {rows.map(entry => <Call key={entry.i} entry={entry} openChild={openChild} />)}
    </details>
  )
}

const Message = memo(function Message({ entry, place }: { entry: FullThreadEntry; place?: PlaceFn }) {
  const label = entry.role === "user" ? "Prompt"
    : entry.kind === "todo_list" || entry.kind === "proposed_plan" ? "Plan" : "Assistant"
  return (
    <article data-entry-role={entry.role} data-message={entry.i} tabIndex={-1}>
      <header>
        <strong>{label}</strong>
        <Stamp entry={entry} />
        <ThreadCopy entry={entry} />
      </header>
      <ThreadText text={entry.text} place={place} />
    </article>
  )
})

function ThreadView({ url, title, place, close, openChild, back }: Target & {
  close: () => void; openChild: OpenChild; back?: () => void
}) {
  const [long, setLong] = useState(false)
  const [focus, setFocus] = useState(false)
  const [timeline, setTimeline] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ id?: string; offset: number; bottom: boolean } | null>(null)
  const jump = useRef<number | null>(null)

  function remember(live = false) {
    const el = scroll.current
    if (!el) return
    const top = el.getBoundingClientRect().top
    const selector = live ? "[data-message], [data-thread-group]" : "article[data-message]"
    const message = [...el.querySelectorAll<HTMLElement>(selector)].find(node => node.getBoundingClientRect().bottom > top)
    anchor.current = {
      id: message?.dataset.message ?? message?.querySelector<HTMLElement>("[data-message]")?.dataset.message,
      offset: (message?.getBoundingClientRect().top ?? top) - top,
      bottom: (live || el.scrollTop > 0) && el.scrollHeight - el.scrollTop - el.clientHeight < 2,
    }
  }

  const { page, tools, before, loading, error, disconnected, earlier, refresh, retry, toggle } = useThreadHistory(url, remember)
  const entries = useMemo(() => {
    const all = page?.entries ?? []
    return tools ? all : all.filter(entry => entry.role !== "tool")
  }, [page, tools])
  const rows = useMemo(() => groupCalls(entries), [entries])

  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    const prev = anchor.current
    anchor.current = null
    const node = prev?.id ? el.querySelector<HTMLElement>(`[data-message="${prev.id}"]`) : undefined
    const message = node?.closest("[data-thread-group]") ?? node
    if (error) el.scrollTop = 0
    else if (prev?.bottom) el.scrollTop = el.scrollHeight
    else if (prev && message) el.scrollTop += message.getBoundingClientRect().top - el.getBoundingClientRect().top - prev.offset
    else if (!prev) el.scrollTop = 0
  }, [page, tools, focus, error])

  useLayoutEffect(() => {
    const el = scroll.current
    if (!el || jump.current === null) return
    const target = el.querySelector<HTMLElement>(`[data-message="${jump.current}"]`)
    jump.current = null
    if (!target) return
    const group = target.closest<HTMLDetailsElement>("[data-thread-group]")
    if (group) group.open = true
    if (target instanceof HTMLDetailsElement) target.open = true
    const item = target.querySelector("summary") ?? target
    item.focus({ preventScroll: true })
    target.scrollIntoView({ block: "start" })
  }, [timeline])

  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    for (const child of el.children) observer.observe(child)
    return () => observer.disconnect()
  }, [page, tools])

  const focusButton = <Button data-thread-focus="" aria-pressed={focus} onClick={() => {
    remember()
    setTimeline(false)
    setFocus(!focus)
  }}>{focus ? "Exit focus" : "Focus"}</Button>

  return (
    <Sheet open onClose={close} title="Full thread" subtitle={title} headerExtra={focus ? focusButton : long && <>
      <Button aria-label="Jump to start of loaded messages" icon={<Icon name="up" />} onClick={() => scroll.current?.scrollTo(0, 0)}>{null}</Button>
      <Button aria-label="Jump to latest" icon={<Icon name="down" />} onClick={() => scroll.current?.scrollTo(0, scroll.current.scrollHeight)}>{null}</Button>
    </>} footer={!focus && <>
      <Button data-thread-tools="" aria-pressed={tools} aria-label="Tool calls" disabled={loading}
        feelKind="switch" onClick={toggle}>Tool calls {tools ? "on" : "off"}</Button>
      <Button data-thread-refresh="" disabled={loading} icon={<Icon name="refresh" size={16} />} onClick={refresh}>Refresh</Button>
    </>}>
      <style>{css}</style>
      {!focus && <div className="thread-controls">
        {back && <Button aria-label="Back to parent thread" icon={<Icon name="back" />} onClick={back}>{null}</Button>}
        <Button data-thread-timeline="" aria-expanded={timeline} onClick={() => setTimeline(!timeline)}>Timeline</Button>
        {focusButton}
        <ThreadExport url={url} title={title} tools={tools} />
      </div>}
      {timeline && <Timeline entries={entries} jump={entry => {
        jump.current = entry.i
        setTimeline(false)
      }} />}
      {!timeline && !focus && page?.running && <Activity entries={entries} disconnected={disconnected} />}
      <div className="full-thread" ref={scroll} data-focus={focus || undefined} role="region" tabIndex={0} aria-label="Thread entries" aria-busy={loading}>
        {error && <div role="alert">
          <p>Could not read the full thread from T3 Code. Close this view to return to the agent’s messages.</p>
          <Button onClick={retry}>Try again</Button>
        </div>}
        {before !== undefined && (
          <Button data-thread-older="" full disabled={loading} onClick={earlier}>
            {loading ? "Loading…" : tools && before !== page?.before ? "Load earlier tool calls" : "Load earlier"}
          </Button>
        )}
        {loading && !page && <div role="status">Loading thread…<Skeleton lines={5} /></div>}
        {page && !entries.length && <p role="status">{before === undefined ? "No messages in this thread." : "Load earlier messages to see more."}</p>}
        {rows.map(group => {
          const first = group[0]!
          return first.role === "tool" ? <Calls key={first.i} rows={group} openChild={openChild} />
            : <Message key={first.i} entry={first} place={place} />
        })}
      </div>
    </Sheet>
  )
}

export function Reader({ url, title, place, close }: Target & { close: () => void }) {
  const [children, setChildren] = useState<Target[]>([])
  const current = children.at(-1) ?? { url, title }
  return <ThreadView key={current.url} {...current} place={place} close={close}
    back={children.length ? () => setChildren(prev => prev.slice(0, -1)) : undefined}
    openChild={(child, name) => {
      const target = new URL(url, location.origin)
      target.searchParams.set("child", child)
      setChildren(prev => [...prev, { url: target.pathname + target.search, title: name }])
    }} />
}

export function FullThread({ url, title, place, onOpen }: Target & { onOpen?: () => void }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button data-open-thread="" aria-haspopup="dialog" feelKind={false} onClick={() => { onOpen?.(); setOpen(true) }}>Full thread</Button>
    {open && <Reader url={url} title={title} place={place} close={() => setOpen(false)} />}
  </>
}
