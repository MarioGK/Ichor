import { useLayoutEffect, useReducer, useState } from "react"
import { change } from "../live.ts"

type Priorities = Record<string, 1 | 2>
type Priority = 0 | 1 | 2
type Save = {
  pending: ReadonlySet<string>
  errors: ReadonlyMap<string, string>
  choose: (project: string, priority: Priority) => void
}
type Request = { priority: Priority; cancelWait?: () => void }

const offline = "No connection. Reconnect and try again."
function waitForLive(expire: () => void) {
  const timer = setTimeout(expire, 8_000)
  return () => clearTimeout(timer)
}

export function inboxPrioritySave(
  priorities: Priorities, connected: boolean, redraw: () => void,
  send: typeof change = change, wait = waitForLive,
) {
  const requests = new Map<string, Request>()
  const errors = new Map<string, string>()
  const saved = (project: string) => Object.hasOwn(priorities, project) ? priorities[project] : 0

  function finish(project: string, request: Request, error?: string) {
    if (requests.get(project) !== request) return
    request.cancelWait?.()
    requests.delete(project)
    if (error && saved(project) !== request.priority) errors.set(project, error)
    redraw()
  }

  async function submit(project: string, request: Request) {
    try {
      const answer = await send("inbox.priority", { project, priority: request.priority })
      if (requests.get(project) !== request) return
      if (!answer.ok) return finish(project, request, answer.why)
      if (saved(project) === request.priority) return finish(project, request)
      // change bounds the reply wait. The live user document can arrive separately.
      request.cancelWait = wait(() => finish(project, request, "Priority not confirmed. Try again."))
    } catch {
      finish(project, request, "Could not save priority. Try again.")
    }
  }

  function choose(project: string, priority: Priority) {
    if (requests.has(project)) return
    errors.delete(project)
    if (saved(project) !== priority) {
      if (!connected) errors.set(project, offline)
      else {
        const request = { priority }
        requests.set(project, request)
        void submit(project, request)
      }
    }
    redraw()
  }

  function sync(next: Priorities, online: boolean) {
    const previous = priorities
    priorities = next
    connected = online
    for (const project of errors.keys()) {
      if ((previous[project] ?? 0) !== saved(project)) {
        errors.delete(project)
        redraw()
      }
    }
    for (const [project, request] of requests) {
      if (!online) finish(project, request, offline)
      else if (request.cancelWait && saved(project) === request.priority) finish(project, request)
    }
  }

  function dispose() {
    for (const request of requests.values()) request.cancelWait?.()
    requests.clear()
  }

  return { choose, sync, dispose, snapshot: () => ({ pending: new Set(requests.keys()), errors: new Map(errors) }) }
}

// Mount in the Inbox or its persistent trigger, outside the collapsible list.
export function useInboxPrioritySave(priorities: Priorities, connected: boolean): Save {
  const [, redraw] = useReducer(n => n + 1, 0)
  const [save] = useState(() => inboxPrioritySave(priorities, connected, redraw))
  useLayoutEffect(() => save.sync(priorities, connected), [save, priorities, connected])
  useLayoutEffect(() => save.dispose, [save])
  return { ...save.snapshot(), choose: save.choose }
}
