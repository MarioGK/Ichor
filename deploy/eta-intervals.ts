import type { Happened } from "../src/types.ts"

export type Cause = "owner" | "dependency" | "capacity" | "retry" | "check" | "angel" | "deployment" | "work" | "unknown"
export type Interval = { from: number, to: number, cause: Cause }

type Span = Interval & { key: string }
function actor(e: Happened) {
  if (e.who === "leader" || e.who === "judge") return e.who
  if (e.n === undefined) return ""
  return (e.who === "check" ? "check:" : "task:") + e.n
}

function waitCause(e: Happened): Cause {
  switch (e.cause) {
    case "owner": return "owner"
    case "quest": return "dependency"
    case "room": case "limit": return "capacity"
    default: return "unknown"
  }
}

// A global pause suspends everything. Otherwise prefer ordinary work over
// concurrent retries and checks. Only charge waits when no productive run
// remains. These are elapsed labels, never estimates of removable time.
function classify(active: Map<string, Cause>): Cause {
  if (active.has("pause")) return active.get("pause")!
  const causes = new Set<Cause>()
  for (const [key, cause] of active) {
    if (active.has("ask:" + key) || active.has("wait:" + key)) continue
    causes.add(cause)
  }
  return (["work", "retry", "check", "angel", "deployment", "unknown", "owner", "dependency", "capacity"] as const)
    .find(c => causes.has(c)) ?? "unknown"
}

/** Use the whole supplied record to find closing boundaries, then clip to [from,to).
 * A cutoff alone does not prove that an unpaired start lasted until then. */
export function intervals(events: readonly Happened[], from: number, to: number): Interval[] {
  if (!(from < to)) return []
  const spans: Span[] = []
  const open = new Map<string, Span>()
  const retries = new Set<string>()
  let repairing = false
  let terminal = false
  let at = 0
  function close(key: string, supported = true) {
    const span = open.get(key)
    if (!span) return
    open.delete(key)
    if (key === "approval" && !supported) return
    if (span.from < at) spans.push({ ...span, to: at, cause: supported ? span.cause : "unknown" })
  }
  function start(key: string, cause: Cause) {
    close(key)
    open.set(key, { key, cause, from: at, to: at })
  }
  function finish(key: string) {
    close(key)
    close("ask:" + key)
    close("wait:" + key)
  }
  function finishTask(n: number) {
    finish("task:" + n)
    finish("check:" + n)
  }
  function endBuilding() {
    // A missing task end cannot establish work throughout the gap to review.
    for (const key of open.keys()) {
      if (key.startsWith("task:") || key.startsWith("check:")) {
        close(key, false)
        finish(key)
      }
    }
  }
  function reset() {
    for (const key of open.keys()) close(key, key !== "approval")
    retries.clear()
    repairing = false
  }

  // Stable ties preserve the writer's order within a single saved event batch.
  for (const e of events.filter(e => Number.isFinite(e.at)).sort((a, b) => a.at - b.at)) {
    at = e.at
    if (terminal && e.what !== "resumed" && e.what !== "posted") continue
    const key = actor(e)
    switch (e.what) {
      case "posted": case "large": case "stuck": case "stopped": case "delivered":
        reset()
        terminal = e.what === "stopped" || e.what === "delivered"
        break
      case "paused": start("pause", "owner"); break
      case "resumed":
        terminal = false
        close("pause")
        break
      case "asks": start("ask:" + key, "owner"); break
      case "answered": close("ask:" + key); break
      // The engine replaces the current unscoped wait when its reason changes.
      case "waits": start("wait:" + key, waitCause(e)); break
      case "on": close("wait:" + key); break
      case "leader":
        close("approval", false)
        start("leader", retries.has("leader") ? "retry" : "work")
        break
      case "planned":
        finish("leader")
        retries.clear()
        repairing = false
        close("approval", false)
        start("approval", "owner")
        break
      case "go": close("approval"); break
      case "begun": case "check":
        close("approval", false)
        if (e.n !== undefined) {
          const task = "task:" + e.n
          if (open.has(task) || open.has("check:" + e.n)) finishTask(e.n)
          if (e.what === "check") start("check:" + e.n, "check")
          else start(task, repairing || retries.has(task) ? "retry" : "work")
        }
        break
      case "done":
        if (e.n !== undefined) {
          finishTask(e.n)
          retries.delete("task:" + e.n)
        }
        break
      case "again": case "lost":
        if (key === "judge") {
          finish(key)
          close("release")
          close("proof")
        } else if (key === "leader") {
          finish(key)
          retries.add(key)
        } else if (e.n !== undefined) {
          finishTask(e.n)
          retries.add("task:" + e.n)
        }
        break
      case "step":
        if (e.step === "cut") break
        close("approval", false)
        if (e.n === undefined) {
          close("proof")
          if (e.step === "test") start("proof", "check")
          if (e.step === "send") start("release", "deployment")
          else close("release")
        }
        break
      case "judge":
        endBuilding()
        close("approval", false)
        close("proof")
        close("release")
        repairing = false
        start("judge", "angel")
        break
      case "back": case "passed":
        finish("judge")
        close("proof")
        close("release")
        // back.n identifies a round, not the repair task. Only count actual runs.
        repairing = e.what === "back"
        break
      case "pushing":
        endBuilding()
        finish("judge")
        close("proof")
        start("release", "deployment")
        break
    }
  }
  at = to
  for (const key of open.keys()) close(key, false)

  const starts = new Map<number, Span[]>()
  const ends = new Map<number, string[]>()
  const points = new Set([from, to])
  for (const span of spans) {
    const a = Math.max(from, span.from), b = Math.min(to, span.to)
    if (a >= b) continue
    points.add(a)
    points.add(b)
    if (!starts.has(a)) starts.set(a, [])
    if (!ends.has(b)) ends.set(b, [])
    starts.get(a)!.push(span)
    ends.get(b)!.push(span.key)
  }
  const active = new Map<string, Cause>()
  const result: Interval[] = []
  let cursor = from
  for (const point of [...points].sort((a, b) => a - b)) {
    if (cursor < point) {
      const cause = classify(active)
      const last = result.at(-1)
      if (last?.cause === cause) last.to = point
      else result.push({ from: cursor, to: point, cause })
    }
    for (const key of ends.get(point) ?? []) active.delete(key)
    for (const span of starts.get(point) ?? []) active.set(span.key, span.cause)
    cursor = point
  }
  return result
}
