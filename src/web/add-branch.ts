import { useEffect, useState } from "react"
import type { Look, SeeReply } from "../add.ts"

type Result = {
  look: Look
  branch: string
  state: "missing" | "error" | "ready"
  preview?: SeeReply
}

// A new lookup (even for the same URL) or branch retires both requests.
export function useAddBranch(look: Look | undefined, branch: string, delay: number) {
  const [result, setResult] = useState<Result>()
  const [attempt, setAttempt] = useState(0)
  const override = branch !== (look?.branch ?? "main")
  const current = result?.look === look && result?.branch === branch ? result : undefined

  useEffect(() => {
    setResult(undefined)
    if (!look?.url) return
    const ac = new AbortController()
    const options = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: look.url, branch }),
      signal: ac.signal,
    }
    const load = async () => {
      if (override) {
        try {
          const response = await fetch("/add/branch", options)
          const body = await response.json() as { exists?: boolean; wrong?: string }
          if (ac.signal.aborted) return
          if (!response.ok || body.wrong || typeof body.exists !== "boolean") throw new Error()
          if (!body.exists) {
            setResult({ look, branch, state: "missing" })
            return
          }
          setResult({ look, branch, state: "ready" })
        } catch {
          if (!ac.signal.aborted) setResult({ look, branch, state: "error" })
          return
        }
      }
      // The optional preview never gates adding a confirmed or detected branch.
      try {
        const response = await fetch("/add/see", options)
        if (!response.ok || ac.signal.aborted) return
        const preview = await response.json() as SeeReply
        if (!ac.signal.aborted) setResult({ look, branch, state: "ready", preview })
      } catch {}
    }
    const timer = override ? setTimeout(load, delay) : undefined
    if (!override) void load()
    return () => {
      clearTimeout(timer)
      ac.abort()
    }
  }, [look, branch, override, delay, attempt])

  return {
    ready: !override || current?.state === "ready",
    preview: current?.preview,
    message: !look || !override || current?.state === "ready" ? ""
      : current?.state === "missing" ? "That branch does not exist."
      : current?.state === "error" ? "Ichor could not check this branch. Try again or use the detected branch."
      : "Checking branch…",
    invalid: current?.state === "missing" || current?.state === "error",
    retry: current?.state === "error" ? () => setAttempt(n => n + 1) : undefined,
  }
}
