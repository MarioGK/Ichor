import { makerOf, MODEL_SPEC_RE, splitModel, type ModelList } from "./model-list.ts"
import type { Happened, Quest, Run, Task } from "./types.ts"

export type DeepSeekWork = {
  server: string
  model: string
  ended: number
  elapsedMs: number
  tries: number
  result: "done"
}

export type OwnerModelList = ModelList & { deepseekWork?: DeepSeekWork[] }

// Party writes begun after starting the run, and done after accepting its answer
// (sometimes after a merge). A manual finish also ends runs but adds no task done.
function completed(events: readonly Happened[], n: number, run: Run, ended: number) {
  let begun: Happened | undefined
  let done: Happened | undefined
  for (const e of events) {
    if (e.what === "stopped" || e.what === "large") {
      if (!done) begun = undefined
      continue
    }
    if (e.n !== n || (e.who && e.who !== "task")) continue
    if (e.what === "again" || e.what === "lost") {
      begun = done = undefined
    } else if (e.what === "begun") {
      if (begun && !done && begun.at >= run.started) return false
      begun = e
      done = undefined
    } else if (e.what === "done") {
      if (done && done.at >= run.started) return false
      done = e
    }
  }
  if (!begun || !done || begun.server !== run.server || done.server !== run.server) return false
  if (!(run.started <= begun.at && begun.at <= ended && ended <= done.at && Number.isFinite(done.at))) return false
  const key = splitModel(run.model).key
  return !!begun.model && splitModel(begun.model).key === key && (!done.model || splitModel(done.model).key === key)
}

/** Historical evidence is independent of today's catalog, limits and permissions. */
export function deepSeekWork(tasks: readonly Task[], quests: readonly Quest[]): DeepSeekWork[] {
  const history = new Map(quests.map(q => [q.id, q.events]))
  const latest = new Map<string, DeepSeekWork>()
  for (const { state, run, tries, quest, n, summary } of tasks) {
    if (state !== "done" || !run || !Number.isSafeInteger(tries) || tries <= 0) continue
    if (summary === "Finished by hand, together with the rest.") continue
    const { server, model, started, ended } = run
    if (!server?.trim() || !MODEL_SPEC_RE.test(model)) continue
    if (!Number.isSafeInteger(started) || started <= 0 || ended === undefined || !Number.isSafeInteger(ended) || ended <= started) continue
    const { key, provider, id } = splitModel(model)
    if (makerOf(provider, id).toLowerCase() !== "deepseek") continue
    const events = history.get(quest)
    if (!events || !completed(events, n, run, ended)) continue
    const pair = JSON.stringify([server, key])
    if ((latest.get(pair)?.ended ?? 0) < ended)
      latest.set(pair, { server, model, ended, elapsedMs: ended - started, tries, result: "done" })
  }
  return [...latest.values()].sort((a, b) => b.ended - a.ended)
}
