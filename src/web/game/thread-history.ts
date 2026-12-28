import { useEffect, useRef, useState } from "react"
import type { FullThreadPage } from "../../full-thread.ts"

type Request = { tools: boolean; before?: number; refresh?: boolean }
type History = FullThreadPage & { calls?: { before?: number; last?: number }; markTools: boolean }

// Calls and prose have different page boundaries. Keep a cursor for each,
// including when a large result occupies a page on its own.
function earlier(a?: number, b?: number) {
  return a === undefined || b === undefined ? undefined : Math.min(a, b)
}

function merge(history: History | undefined, next: FullThreadPage, request: Request): History {
  const prev = request.refresh ? undefined : history
  const byId = new Map(prev?.entries.map(entry => [entry.i, entry]))
  for (const entry of next.entries) {
    const old = byId.get(entry.i)
    if (old && old.text === entry.text && old.at === entry.at && old.status === entry.status &&
      old.title === entry.title && old.kind === entry.kind && old.role === entry.role && old.child === entry.child) continue
    byId.set(entry.i, entry)
  }
  const head = request.before === undefined || !prev
  return {
    ...next,
    entries: [...byId.values()].sort((a, b) => a.i - b.i),
    before: prev ? earlier(prev.before, next.before) : next.before,
    calls: request.tools
      ? {
          before: prev?.calls ? earlier(prev.calls.before, next.before) : next.before,
          last: head ? next.entries.at(-1)?.i : prev.calls?.last,
        }
      : prev?.calls,
    mark: head ? next.mark : prev.mark,
    markTools: head ? request.tools : prev.markTools,
    running: head ? next.running : prev.running,
  }
}

async function read(url: string, request: Request, signal: AbortSignal, have?: string) {
  const query = new URLSearchParams({ full: "1", tools: request.tools ? "1" : "0" })
  if (request.before !== undefined) query.set("before", String(request.before))
  if (have) query.set("have", have)
  const response = await fetch(`${url}${url.includes("?") ? "&" : "?"}${query}`, { cache: "no-store", signal })
  if (!response.ok) throw new Error("Thread unavailable")
  const next = await response.json() as FullThreadPage | { same: true }
  if ("same" in next && have) return
  if (!("entries" in next) || !Array.isArray(next.entries)) throw new Error("Invalid thread")
  return next
}

// Fetch a fresh window only after the preceding read finishes. If a burst
// exceeded one page, walk back to the last known item before applying it.
async function updates(url: string, tools: boolean, prev: History, signal: AbortSignal) {
  const next = await read(url, { tools }, signal, prev.markTools === tools ? prev.mark : undefined)
  // A prose-only poll can advance beyond many hidden calls. Resume from
  // the last window that actually included them, not the latest prose.
  const last = tools ? prev.calls?.last : prev.entries.findLast(entry => entry.role !== "tool")?.i
  if (!next || last === undefined) return next
  while (next.before !== undefined && next.before > last) {
    const older = await read(url, { tools, before: next.before }, signal)
    if (!older || (older.before !== undefined && older.before >= next.before)) throw new Error("Invalid cursor")
    next.entries.unshift(...older.entries)
    next.before = older.before
  }
  return next
}

export function useThreadHistory(url: string, remember: (live?: boolean) => void) {
  const [request, setRequest] = useState<Request>({ tools: false })
  const [tools, setTools] = useState(false)
  const [page, setPage] = useState<History>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [disconnected, setDisconnected] = useState(false)
  const current = useRef(page)
  current.current = page
  const position = useRef(remember)
  position.current = remember

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(false)
    const pending = request.tools && current.current?.calls && request.before === undefined && !request.refresh
      ? updates(url, true, current.current, controller.signal)
      : read(url, request, controller.signal)
    pending.then(next => {
      if (!next || controller.signal.aborted) return
      if (!request.refresh) position.current()
      setPage(prev => merge(prev, next, request))
      setTools(request.tools)
      setDisconnected(false)
    }).catch(() => {
      if (!controller.signal.aborted) setError(true)
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [url, request])

  const running = page?.running
  useEffect(() => {
    if (!running || loading || error) return
    let delay = 2000
    let timer: ReturnType<typeof setTimeout> | undefined
    let active: AbortController | undefined

    const schedule = (ms: number) => {
      clearTimeout(timer)
      if (document.visibilityState === "hidden") return
      timer = setTimeout(poll, ms)
    }
    async function poll() {
      if (!current.current || active) return
      const controller = active = new AbortController()
      try {
        const next = await updates(url, tools, current.current, controller.signal)
        if (controller.signal.aborted) return
        setDisconnected(false)
        delay = 2000
        if (next) {
          position.current(true)
          setPage(prev => merge(prev, next, { tools }))
        }
      } catch {
        if (controller.signal.aborted) return
        setDisconnected(true)
        delay = Math.min(30_000, delay * 2)
      } finally {
        if (!controller.signal.aborted) {
          active = undefined
          schedule(delay)
        }
      }
    }
    function resume() {
      active?.abort()
      active = undefined
      schedule(0)
    }
    schedule(delay)
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("online", resume)
    return () => {
      clearTimeout(timer)
      active?.abort()
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("online", resume)
    }
  }, [url, tools, running, loading, error, request])

  const before = tools ? page?.calls?.before : page?.before
  return {
    page, tools, before, loading, error, disconnected,
    earlier: () => setRequest({ tools, before }),
    refresh: () => setRequest({ tools, refresh: true }),
    retry: () => setRequest({ ...request }),
    toggle: () => {
      if (!tools && (!page?.calls || !page.markTools)) return setRequest({ tools: true })
      remember()
      setError(false)
      setTools(!tools)
    },
  }
}

export { read as readThreadPage, merge as mergeThreadHistory, updates as readThreadUpdates }
