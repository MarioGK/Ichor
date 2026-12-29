/** Bounded diagnostic labels for repeated failures. Never include titles, goals,
 * questions, task names, branches, servers, raw errors or other private text. */
import type { StuckCause } from "../types.ts"

export type RepeatCause = { cause: string; detail: string }

const CAUSES = new Set<StuckCause>(["plans", "rounds", "merge", "send", "live", "answer", "error"])
const STEPS = new Set(["leader", "judge", "task", "check", "plan", "quest", "build", "repair", "prepare"])
const CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "ECONNREFUSED"])

export function repeatCauseOf(cause: StuckCause | undefined, key = cause ?? "unknown"): RepeatCause {
  if (key.startsWith("twice:") || key.startsWith("slow:")) {
    const [kind, step] = key.split(":")
    return { cause: kind!, detail: STEPS.has(step ?? "") ? step! : "step" }
  }
  if (key.startsWith("transport:")) {
    const parts = key.split(":")
    const step = STEPS.has(parts[1] ?? "") ? parts[1]! : "step"
    const code = (parts.at(-1) ?? "").toUpperCase()
    return { cause: "transport", detail: `${step}:${CODES.has(code) ? code : "other"}` }
  }
  if (key.startsWith("root:dispatch:message-size") || key === "dispatch:message-size") return { cause: "dispatch", detail: "message-size" }
  if (key.startsWith("root:dispatch:agent-list") || key === "dispatch:agent-list") return { cause: "dispatch", detail: "agent-list" }
  if (key.startsWith("root:dispatch:call:") || key.startsWith("dispatch:call")) return { cause: "dispatch", detail: "engine-call" }
  if (key.startsWith("root:check:") || key.startsWith("check:") || key === "recurring-check") return { cause: "recurring-check", detail: "same-check" }
  if (key.startsWith("rounds")) return { cause: "rounds", detail: key.includes(":") ? "open-findings" : "rounds" }
  if (key.startsWith("plans")) return { cause: "plans", detail: key === "plans:leader" ? "leader" : "tasks" }
  if (CAUSES.has(key as StuckCause)) return { cause: key, detail: key }
  if (cause && CAUSES.has(cause)) return { cause, detail: cause }
  return { cause: "unknown", detail: "unknown" }
}

export function logRepeatCause(info: {
  project: string
  n: number
  source: "technical-recovery" | "fallback-ask" | "root-diagnosis"
  cause?: StuckCause
  key?: string
  attempts?: number
  total?: number
  missed?: number
  outcome: "retry" | "capped" | "ask" | "repair" | "continue"
}) {
  const label = repeatCauseOf(info.cause, info.key)
  console.info("Quest repeat cause", {
    project: info.project,
    n: info.n,
    source: info.source,
    cause: label.cause,
    detail: label.detail,
    ...(info.attempts !== undefined && { attempts: info.attempts }),
    ...(info.total !== undefined && { total: info.total }),
    ...(info.missed !== undefined && { missed: info.missed }),
    outcome: info.outcome,
  })
}
