const rejection = 'unsupported tool output part type "input_image"; tool messages carry text only'

export function flashImageFailure(look: { diagnostic?: string; why?: string }): boolean {
  return !!(look.diagnostic?.includes(rejection) || look.why?.includes(rejection))
}

// Follow provider error envelopes only. Request bodies, prompts and tool results
// can quote the very error the Angel is investigating.
function rejected(value: unknown, run: string | null | undefined, depth = 0): boolean {
  if (depth > 12 || !value) return false
  if (typeof value === "string") {
    if (/^\s*(?:\{|\[|")/.test(value)) {
      try { return rejected(JSON.parse(value), run, depth + 1) } catch {}
    }
    return flashImageFailure({ diagnostic: value })
  }
  if (Array.isArray(value)) return value.some(item => rejected(item, run, depth + 1))
  if (typeof value !== "object") return false
  const entry = value as Record<string, unknown>
  if (entry.runId && entry.runId !== run) return false
  if (entry.role === "user" || entry.role === "assistant" || entry.role === "tool") return false
  return ["error", "errors", "message", "cause", "data", "detail", "details", "providerError", "response", "body", "responseBody", "text"]
    .some(key => rejected(entry[key], run, depth + 1))
}

export type ErrorActivity = { type?: string; runId?: string; text?: unknown; error?: unknown }

/** thread show projects the latest run's last error activity into error.
 * For activity supplied directly, require the same attribution as the CLI. */
export function flashImageDiagnostic(shown: {
  thread: { latestRunId?: string | null }
  error?: unknown
  items?: ErrorActivity[]
  activity?: ErrorActivity[]
}): string | undefined {
  const run = shown.thread.latestRunId
  if (rejected(shown.error, run)) return rejection
  const items = shown.items ?? shown.activity
  if (!run || !Array.isArray(items)) return
  const last = items.findLast(item => item?.type === "error" && item.runId === run)
  if (last && rejected(last, run)) return rejection
}
