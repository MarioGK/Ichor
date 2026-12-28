import { useEffect, useRef, useState } from "react"
import type { PolicyCommand, PolicyReply, PolicyView } from "../policy-protocol.ts"
import { sendAdminFrame, watchAdminFrames } from "./admin-socket.ts"

// One in-flight decision per panel. A reconnect can only inspect, never replay.
export function usePolicies(actorId: string, project: string) {
  const [views, setViews] = useState<PolicyView[]>([])
  const [error, setError] = useState("")
  const [connected, setConnected] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reviewId, setReviewId] = useState<string>()
  const channel = useRef<((command: PolicyCommand, success?: () => void) => void) | null>(null)

  useEffect(() => {
    let onSuccess: (() => void) | undefined
    let pending: PolicyCommand | undefined
    let timer: ReturnType<typeof setTimeout>
    function reset(reason: string) {
      clearTimeout(timer)
      pending = undefined
      onSuccess = undefined
      setBusy(false)
      setViews([])
      setConnected(false)
      setReviewId(undefined)
      setError(reason)
    }
    function send(command: PolicyCommand, success?: () => void) {
      if (pending || command.project !== project) return
      onSuccess = success
      pending = command
      setBusy(true)
      setError("")
      setReviewId(undefined)
      const { requestId } = command
      if (!sendAdminFrame({ kind: "policy", project, requestId, command })) {
        reset("Disconnected. Refresh before retrying.")
        return
      }
      timer = setTimeout(() => reset("No reply. Refresh to check the latest state."), 30_000)
    }
    function inspect() {
      send({ action: "inspect", project, requestId: crypto.randomUUID() })
    }
    function receive(command: PolicyCommand, reply: PolicyReply) {
      if (!reply.ok && !reply.views.length) {
        reset(reply.refusal)
        return
      }
      if (reply.views.some(view => view.terms.project !== project)) {
        reset("Workspace changed. Refresh to check your policies.")
        return
      }
      setConnected(true)
      setViews(reply.views)
      if (!reply.ok) {
        setError(reply.refusal)
        return
      }
      onSuccess?.()
      if (command.action === "review") {
        const view = reply.views.find(v => v.id === command.id && v.revision === command.revision)
        if (view?.status === "reviewed" && view.review?.revision === view.revision) setReviewId(view.review.id)
        else setError("Review the latest terms again.")
      }
    }
    const off = watchAdminFrames(event => {
      if (event.kind === "clear") {
        reset("")
        inspect()
        return
      }
      if (!pending || event.actorId !== actorId || event.project !== project || event.requestId !== pending.requestId) return
      if (event.kind === "error") return reset("Could not load policies. Refresh before retrying.")
      if (event.kind !== "policy") return
      clearTimeout(timer)
      const command = pending
      pending = undefined
      setBusy(false)
      receive(command, event.reply)
    })
    channel.current = send
    inspect()
    return () => {
      clearTimeout(timer)
      channel.current = null
      off()
    }
  }, [actorId, project])

  const send = (command: PolicyCommand, success?: () => void) => channel.current?.(command, success)
  const review = reviewId ? views.find(v => v.review?.id === reviewId) : undefined
  return { views, connected, busy, error, send, review, closeReview: () => setReviewId(undefined) }
}
