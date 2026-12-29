import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import type { Task } from "../types.ts"
import { Button } from "./game/kit.tsx"
import { Icon } from "./icons.tsx"
import { liveSnapshot, onLive } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import type { PlaceFn } from "./places.ts"

type Location = { source: "answer" } | { source: "part"; index: number }
type Body = { quest: string; ref: string } & (Location | { source: "task"; task: string })
type Read = Body | { quest: string; source: "cite"; text: string }
type Match = Location & { text: string; ref: string }
type Result = { status: "loading" | "retry" | "unavailable" } | { status: "ready"; text: string; match?: Match }
export type ReportFolds = Map<string, (match: Match, rendered: () => void) => boolean>
export const foldKey = (where: Location) => where.source === "answer" ? "answer" : String(where.index)

export function reportAccess(read: Read, s = liveSnapshot()) {
  if (s.state !== "open") return
  const q = s.quest.find(q => q.id === read.quest)
  if (!q || !s.project.some(p => p.id === q.project)) return
  const ref = read.source === "task" ? s.task.find(t => t.id === read.task && t.quest === q.id)?.summaryRef
    : read.source === "answer" ? q.report?.ref
    : read.source === "part" ? q.report?.parts?.[read.index]?.ref
    : undefined
  if (read.source !== "cite" && ref !== read.ref) return
  return JSON.stringify([s.hellos, s.me?.id, s.me?.role, q.project, q.may])
}

const live = { access: reportAccess, subscribe: onLive, post: (init: RequestInit) => fetch("/report", init) }

// One lifetime per open control. Even after success, forget its text on loss of access.
export function readBody(read: Read, show: (result: Result) => void, io = live, match?: Match) {
  const session = io.access(read)
  const controller = new AbortController()
  const { signal } = controller
  const stop = () => {
    controller.abort()
    unsubscribe()
  }
  const unavailable = () => {
    stop()
    show({ status: "unavailable" })
  }
  const current = () => {
    if (signal.aborted) return false
    if (session && session === io.access(read)) return true
    unavailable()
    return false
  }
  const unsubscribe = io.subscribe(current)

  async function load() {
    if (!current()) return
    show({ status: "loading" })
    try {
      const response = await io.post({
        method: "POST", cache: "no-store", credentials: "same-origin", signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(read),
      })
      if (!current()) return
      if ([401, 403, 404, 409].includes(response.status)) return unavailable()
      if (!response.ok) throw new Error()
      const data = await response.json() as Match
      if (!current()) return
      if (typeof data?.text !== "string" || !data.ref || typeof data.ref !== "string") return unavailable()
      if (read.source === "cite") {
        if (data.source !== "answer" && !(data.source === "part" && Number.isInteger(data.index) && data.index >= 0)) return unavailable()
        show({ status: "ready", text: data.text, match: data })
      } else if (read.ref === data.ref) show({ status: "ready", text: data.text })
      else unavailable()
    } catch {
      if (current()) show({ status: "retry" })
    }
  }
  if (!match) void load()
  else if (read.source === "cite" || read.source === "task" || read.ref !== match.ref || foldKey(read) !== foldKey(match)) unavailable()
  else if (current()) show({ status: "ready", text: match.text })
  return stop
}

function useBody(read: Body) {
  const [result, setResult] = useState<Result>()
  const stop = useRef<() => void>(undefined)
  const clear = () => {
    stop.current?.()
    stop.current = undefined
    setResult(undefined)
  }
  const open = (match?: Match) => {
    stop.current?.()
    stop.current = readBody(read, setResult, live, match)
  }
  useLayoutEffect(() => () => stop.current?.(), [])
  return { result, open, clear, active: stop }
}

function Content({ body, place }: { body: ReturnType<typeof useBody>; place?: PlaceFn }) {
  const r = body.result
  if (!r) return null
  return <div className="report-body" data-read={r.status}>
    {r.status === "ready" ? <Markdown output text={r.text} place={place} />
      : r.status === "retry" ? <div role="alert">Could not load this report. <Button onClick={() => body.open()}>Retry</Button></div>
      : <p role="status">{r.status === "loading" ? "Loading report…" : "This report is no longer available."}</p>}
  </div>
}

// The caller keys this control by quest, position and revision.
export function ReportFold({ read, folds, children }: {
  read: Body & Location
  folds?: ReportFolds
  children: ReactNode
}) {
  const details = useRef<HTMLDetailsElement>(null)
  const resume = useRef<() => void>(undefined)
  const body = useBody(read)
  useLayoutEffect(() => {
    if (!folds) return
    const key = foldKey(read)
    folds.set(key, (match, rendered) => {
      if (!details.current || match.ref !== read.ref) return false
      resume.current = rendered
      details.current.open = true
      body.open(match)
      return true
    })
    return () => { folds.delete(key) }
  })
  useLayoutEffect(() => {
    const rendered = resume.current
    resume.current = undefined
    rendered?.()
  }, [body.result])
  return <details ref={details} className="report-fold" onToggle={e => {
    if (!e.currentTarget.open) body.clear()
    else if (!body.active.current) body.open()
  }}>
    <summary><Icon name="down" size={16} />{children}</summary>
    <Content body={body} />
  </details>
}

function TaskBody({ read, place }: { read: Body; place?: PlaceFn }) {
  const body = useBody(read)
  useLayoutEffect(() => { body.open() }, [])
  return <Content body={body} place={place} />
}

export function ScoutNote({ task, place }: { task: Task; place?: PlaceFn }) {
  if (task.summary) return <Markdown output text={task.summary} place={place} />
  if (!task.summaryRef) return null
  const read: Body = { quest: task.quest, source: "task", task: task.id, ref: task.summaryRef }
  return <TaskBody key={JSON.stringify(read)} read={read} place={place} />
}
