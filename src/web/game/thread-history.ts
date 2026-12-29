import { useEffect, useRef, useState } from "react"
import type { FullThreadPage } from "../../full-thread.ts"
import { type LiveStore, useLiveStore } from "../live.ts"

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

/** The reader stays mounted when a later turn reuses the same thread. */
function watchResumption(url: string, wake: () => void) {
  const [, , kind, key, ref] = new URL(url, location.origin).pathname.split("/")
  if (!key || !ref) return
  const id = decodeURIComponent(key), thread = decodeURIComponent(ref)
  const questRun = (state: LiveStore) => {
    const q = state.quest.find(q => q.id === id)
    for (const r of [q?.leader, q?.judge, q?.short?.by]) if (r?.thread === thread) return r
    for (const t of state.tasksByQuest.get(id) ?? []) {
      if (t.run?.thread === thread) return t.run
      if (t.check?.thread === thread) return t.check
    }
  }
  return useLiveStore.subscribe((next, prev) => {
    if (next.hellos !== prev.hellos) return wake()
    if (kind === "god") {
      // The URL identifies the original turn by its start time. A later turn
      // on that thread has another start time and the same workspace.
      const p = next.projectById.get(id), old = prev.projectById.get(id)
      if (p?.god !== old?.god || p?.memberGod !== old?.memberGod) wake()
    } else if (kind === "quest" && (next.quest !== prev.quest ||
        next.tasksByQuest.get(id) !== prev.tasksByQuest.get(id)) && questRun(next) !== questRun(prev)) wake()
  })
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
    if (running === undefined || loading || error) return
    // Idle readers also recover from missed events and child-only activity.
    const interval = running ? 2000 : 30_000
    let delay = interval, queued = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let active: AbortController | undefined

    const schedule = (ms: number) => {
      clearTimeout(timer)
      if (document.visibilityState === "hidden") return
      timer = setTimeout(poll, ms)
    }
    async function poll() {
      if (!current.current || active || document.hidden) return
      queued = false
      const controller = active = new AbortController()
      try {
        const next = await updates(url, tools, current.current, controller.signal)
        if (controller.signal.aborted) return
        setDisconnected(false)
        delay = interval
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
          schedule(queued ? 400 : delay)
        }
      }
    }
    function resume() {
      active?.abort()
      active = undefined
      schedule(0)
    }
    const off = running ? undefined : watchResumption(url, () => {
      if (queued || document.hidden) return
      queued = true
      if (!active) schedule(400)
    })
    schedule(delay)
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("online", resume)
    return () => {
      clearTimeout(timer)
      active?.abort()
      off?.()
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
