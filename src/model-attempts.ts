/** Reconstruct builder turns only. A check ends builder time but leaves the verdict open. */
import { inferCause } from "./history.ts"
import { splitModel } from "./model-words.ts"
import type { Happened, Run, Task } from "./types.ts"

export type Attempt = {
  model: string
  started?: number
  ended?: number
  checked?: boolean
  outcome?: "done" | "fault" | "excused" | "unknown"
  conflict?: boolean
}

export function duration(a: Attempt): number | undefined {
  const { started, ended } = a
  if (started === undefined || ended === undefined || !Number.isFinite(started) || !Number.isFinite(ended)
    || started < 0 || ended < started || a.conflict) return
  return ended - started
}

function identify(a: Attempt, value?: string) {
  const model = splitModel(value).key
  if (!model || a.conflict) return
  if (a.model && a.model !== model) {
    a.model = ""
    a.conflict = true
  } else a.model = model
}

function fromEvents(events: readonly Happened[], n: number): Attempt[] {
  const attempts: Attempt[] = []
  let open: Attempt | undefined
  const seen = new Set<string>()
  for (const e of events.filter(e => e.n === n).sort((a, b) => a.at - b.at)) {
    if (e.what !== "begun" && e.what !== "check" && e.what !== "done" && e.what !== "again" && e.what !== "lost") continue
    if ((e.what === "again" || e.what === "lost") && e.who && e.who !== "task" && e.who !== "check") continue
    if (e.what === "lost" && e.who === "check") continue
    const key = JSON.stringify([e.at, e.what, e.who, e.model, e.cause, e.why])
    if (seen.has(key)) continue
    seen.add(key)

    if (!open || e.what === "begun") {
      open = { model: "" }
      attempts.push(open)
    }
    if (e.what === "begun") {
      open.started = e.at
      identify(open, e.model)
    } else if (e.what === "check") {
      open.ended ??= e.at
      open.checked = true
    } else {
      // Older check rejections carry the helper's model, sometimes without 'who'.
      if (!open.checked && e.who !== "check") identify(open, e.model)
      if (e.who !== "check") open.ended ??= e.at
      const cause = inferCause(e)
      if (e.what === "done") open.outcome = "done"
      else if (e.what === "lost" && !e.cause && cause === "fault") open.outcome = "unknown"
      else open.outcome = cause === "fault" || cause === "answer" ? "fault" : "excused"
      open = undefined
    }
  }
  return attempts
}

// Task.run is the last builder turn. Its timestamps can be more precise than the
// events (recorded after dispatch and after the work is joined).
function reconcile(attempts: Attempt[], run: Run, done: boolean) {
  let last = attempts.at(-1)
  if (!last || (last.outcome && last.outcome !== "done" && last.ended !== undefined && run.started >= last.ended)) {
    last = { model: "" }
    attempts.push(last)
  }
  if ((last.started !== undefined && run.ended !== undefined && run.ended < last.started)
    || (last.ended !== undefined && run.started > last.ended)) {
    last.model = ""
    last.conflict = true
    return
  }
  identify(last, run.model)
  last.started = run.started
  if (run.ended !== undefined) {
    last.ended = last.checked && last.ended !== undefined ? Math.min(run.ended, last.ended) : run.ended
  }
  if (done && !last.outcome) last.outcome = "done"
}

export function taskHistory(t: Task & { conflictingRuns?: boolean }, events: readonly Happened[]) {
  const attempts = t.conflictingRuns ? [] : fromEvents(events, t.n)
  if (t.run && !t.conflictingRuns) reconcile(attempts, t.run, t.state === "done")
  const last = attempts.at(-1)
  // A stored helper start can survive even when its check event is missing.
  const check = t.check?.started
  if (last && check !== undefined && last.started !== undefined && check >= last.started) {
    last.ended = Math.min(last.ended ?? check, check)
  }
  const finished = last?.outcome === "done" ? last.model : ""
  // A surviving final run cannot tell us who made earlier, undocumented tries.
  const missing = t.tries > attempts.length || attempts.slice(0, -1).some(a => a.outcome === "done")
  const origin = missing ? undefined : attempts.find(a => a.outcome !== "excused")
  const quality = origin?.model && (origin.outcome === "done" || origin.outcome === "fault") ? origin : undefined
  const complete = !missing && !!finished && attempts.every(a =>
    a.model && duration(a) !== undefined && (a.outcome === "done" || a.outcome === "fault"))
  return { attempts, finished, quality, complete, missing }
}
