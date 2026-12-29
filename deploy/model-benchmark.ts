/**
 * Offline model benchmark. No store, credentials, HTTP, logs or provider calls.
 *
 * In the process already holding an owner snapshot, call modelBenchmarkInput(state, memberQuota).
 * Pipe ONLY that anonymous object into bun deploy/model-benchmark.ts --stdin.
 * The optional quota argument is the existing account-free MemberQuota projection.
 * The standalone module can also be appended to a Bun stdin script and called directly.
 */
type ObjectRow = Record<string, unknown>
const row = (v: unknown): v is ObjectRow => !!v && typeof v === "object" && !Array.isArray(v)
const rows = (v: unknown) => Array.isArray(v) ? v.filter(row) : []
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const stamp = (v: unknown): v is number => integer(v) && v > 0
const roles = ["leader", "builder", "scout", "tester", "repair", "check", "Angel", "short", "god", "unknown"] as const
const types = ["small", "standard", "review", "conversation"] as const
const states = ["done", "failed", "lost", "stopped", "running", "unknown"] as const
const providers = ["claude", "codex", "antigravity", "xai", "zai"] as const
const includes = <T extends string>(set: readonly T[], v: unknown): v is T => set.some(item => v === item)
type Role = typeof roles[number]
type State = typeof states[number]
type Sample = {
  workspace: number
  model: string | null
  role: Role
  work: typeof types[number]
  state: State
  ms: number | null
  retry: boolean
  limit: boolean
}
type Reading = { provider: typeof providers[number]; now: number | null; week: number | null }
const counters = () => ({
  workspaces: 0, quests: 0, noAgentHistory: 0, cappedAgentHistories: 0, cappedEvents: 0, cappedGodHistories: 0,
  duplicateRecords: 0, conflictingRecords: 0, missingIdentity: 0, excessTaskStarts: 0, spanningTaskRecords: 0, limitWaits: 0,
})
type Input = {
  version: 1
  coverage: ReturnType<typeof counters>
  samples: Sample[]
  quota: { ageMs: number | null; providers: Reading[] }
}

// Only canonical public labels may leave the process. Account paths, arbitrary
// model aliases and unknown providers stay distinct behind per-report numbers.
const route = /^(?:codex|openai|claudeAgent|antigravity|opencode)(?:\/(?:cliproxy|cliproxyapi|opencode-go|zai-coding-plan)){0,2}\/(?:gpt-\d{1,2}(?:\.\d{1,2})?(?:-(?:astra|sol|terra|luna|mini|codex))?|claude-(?:opus|sonnet|haiku|fable)(?:-\d{1,2}){0,2}|gemini-(?:\d{1,2}-)?(?:helium|neon|hydrogen)(?:-(?:low|medium|high))?|deepseek(?:-v\d{1,2}(?:\.\d{1,2})?)?(?:-(?:flash|pro))?|glm-\d{1,2}(?:\.\d{1,2})?(?:-(?:fast|flash|flashx))?)(?::(?:none|minimal|low|medium|high|xhigh|max|persistent|adaptive|auto))?$/
const pct = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100

function quotaAt(quota: unknown, now: number): Input["quota"] {
  const ageMs = row(quota) && stamp(quota.at) && quota.at <= now ? now - quota.at : null
  const out: Reading[] = []
  if (row(quota) && ageMs !== null && ageMs <= 60_000) {
    const readings = rows(quota.models)
    const remaining = (v: unknown) => row(v) && pct(v.left) ? v.left : null
    for (const provider of providers) {
      const matches = readings.filter(r => r.id === provider)
      if (matches.length !== 1) continue
      const r = matches[0]!
      out.push({ provider, now: remaining(r.now), week: remaining(r.week) })
    }
  }
  return { ageMs, providers: out }
}

function slot(a: ObjectRow, role: Role): string | undefined {
  if (role === "Angel" || role === "short") return stamp(a.round) ? role + ":" + a.round : undefined
  if (role === "leader" || role === "god" || !stamp(a.n) || role === "unknown") return
  return role + ":" + a.n
}

// Match structured failures to the same agent, task and time window. A quota
// wait for an entire project cannot be charged to the next model that ran.
function failure(a: ObjectRow, role: Role, events: ObjectRow[]) {
  if (!stamp(a.started) || !stamp(a.ended) || a.ended < a.started || role === "god" || role === "unknown") return
  const who = role === "Angel" || role === "short" ? "judge" : role === "leader" || role === "check" ? role : "task"
  const start = a.started, end = a.ended
  return events.findLast(e => stamp(e.at) && e.at >= start && e.at <= end &&
    (e.what === "lost" && e.who === who || e.what === "again" && who === "task" && (!e.who || e.who === "task")) &&
    e.n === a.n && (!e.server || e.server === a.server) && (!e.model || e.model === a.model))
}

/** Workspace numbers follow active projects in the input. No names, thread
 * references, per-agent timestamps, text, account data or raw identifiers leave. */
export function modelBenchmarkInput(source: unknown, quota?: unknown, now = Date.now()): Input {
  if (!row(source) || !Array.isArray(source.projects) || !Array.isArray(source.quests)) throw new Error("Expected a state snapshot.")
  const coverage = counters(), samples: Sample[] = []
  const projects = new Map<string, number>(), unknown = new Map<string, string>()
  const modelOf = (v: unknown) => {
    if (typeof v !== "string" || !v.trim()) return null
    if (route.test(v)) return v
    if (!unknown.has(v)) unknown.set(v, "other-" + (unknown.size + 1))
    return unknown.get(v)!
  }

  function record(workspace: number, agents: ObjectRow[], work: Sample["work"], events: ObjectRow[] = [], largeAt?: unknown) {
    // A room is a private conversation. Only workspace God turns are sampled.
    const byAttempt = new Map<string, ObjectRow | null>()
    for (const a of agents) {
      if (work === "conversation" && "room" in a) continue
      if (typeof a.thread !== "string" || !a.thread || !stamp(a.started)) {
        coverage.missingIdentity++
        continue
      }
      const id = JSON.stringify([a.thread, a.started])
      const prior = byAttempt.get(id)
      if (prior === undefined) byAttempt.set(id, a)
      else if (prior && ["role", "n", "round", "model", "state", "ended", "server"].some(k => a[k] !== prior[k])) {
        byAttempt.set(id, null)
        coverage.conflictingRecords++
      } else coverage.duplicateRecords++
    }
    const retained = [...byAttempt.values()].filter(row).sort((a, b) => Number(a.started) - Number(b.started))
    const previous = new Map<string, { end: number; state: State }>()
    const reset = stamp(largeAt) ? largeAt : events.findLast(e => e.what === "large")?.at
    const starts = new Map<number, Set<number>>()
    for (const e of events) if (e.what === "begun" && stamp(e.n) && stamp(e.at)) {
      if (!starts.has(e.n)) starts.set(e.n, new Set())
      starts.get(e.n)!.add(e.at)
    }
    let taskStarts = 0
    for (const a of retained) {
      const role = work === "conversation" ? "god" : a.role === "judge" ? "Angel"
        : includes(roles, a.role) && a.role !== "god" ? a.role : "unknown"
      let state: State = includes(states, a.state) ? a.state : "unknown"
      const task = ["builder", "scout", "tester", "repair"].includes(role)
      if (task) taskStarts++
      // A reused thread retains its first start but can inherit a later model.
      // Its elapsed time and failures cannot be credited to either attempt.
      const spanning = task && stamp(a.n) && stamp(a.ended) && [...(starts.get(a.n) ?? [])]
        .filter(at => at >= Number(a.started) && at <= Number(a.ended)).length > 1
      if (spanning) { coverage.spanningTaskRecords++; state = "unknown" }
      const failed = state === "failed" || state === "done" ? failure(a, role, events) : undefined
      if (state === "done" && failed) state = failed.cause === "server" ? "lost" : "failed"
      const ms = !spanning && stamp(a.ended) && stamp(a.started) && a.ended > a.started && a.ended <= now ? a.ended - a.started : null
      // Only a distinct, later attempt after an observed failure is a retry.
      // A new Angel round or renumbered task after leaving the fast lane isn't.
      const key = slot(a, role)
      const early = stamp(reset) && Number(a.started) < reset
      const id = key && (early ? "old:" + key : key)
      const prior = id ? previous.get(id) : undefined
      const retry = !!prior && prior.end <= Number(a.started) && (prior.state === "failed" || prior.state === "lost")
      if (id) previous.set(id, { end: ms !== null ? Number(a.ended) : Infinity, state })
      samples.push({ workspace, model: modelOf(a.model), role, work: early ? "small" : work, state, ms, retry, limit: failed?.cause === "limit" })
    }
    coverage.excessTaskStarts += Math.max(0, [...starts.values()].reduce((sum, set) => sum + set.size, 0) - taskStarts)
  }

  for (const p of rows(source.projects)) {
    if (p.archived || typeof p.id !== "string" || !p.id || projects.has(p.id)) continue
    projects.set(p.id, ++coverage.workspaces)
    const turns = rows(p.godTurns)
    if (turns.length >= 40) coverage.cappedGodHistories++
    record(coverage.workspaces, turns, "conversation")
  }
  const seen = new Set<string>()
  for (const q of rows(source.quests)) {
    const workspace = typeof q.project === "string" && projects.get(q.project)
    if (!workspace || typeof q.id !== "string" || !q.id || seen.has(q.id)) continue
    seen.add(q.id)
    coverage.quests++
    const agents = rows(q.agents), events = rows(q.events)
    if (!agents.length) coverage.noAgentHistory++
    if (agents.length >= 120) coverage.cappedAgentHistories++
    if (events.length >= 400) coverage.cappedEvents++
    coverage.limitWaits += events.filter(e => e.what === "waits" && e.cause === "limit").length
    record(workspace, agents, q.reviewOnly || q.report ? "review" : q.small && !q.large ? "small" : "standard",
      events, row(q.large) ? q.large.at : undefined)
  }
  return { version: 1, coverage, samples, quota: quotaAt(quota, now) }
}

function valid(data: unknown): data is Input {
  if (!row(data) || data.version !== 1 || !Array.isArray(data.samples) || !row(data.coverage) || !row(data.quota)) return false
  const { quota, coverage } = data
  if (Object.keys(counters()).some(k => !integer(coverage[k])) || !integer(coverage.workspaces)) return false
  const count = coverage.workspaces
  if (quota.ageMs !== null && !integer(quota.ageMs) || !Array.isArray(quota.providers)) return false
  if (quota.providers.length && (quota.ageMs === null || quota.ageMs > 60_000)) return false
  if (quota.providers.some(r => !row(r) || !includes(providers, r.provider) ||
      !(r.now === null || pct(r.now)) || !(r.week === null || pct(r.week)))) return false
  if (quota.providers.length !== new Set(quota.providers.map(r => r.provider)).size) return false
  return data.samples.every(a => row(a) && stamp(a.workspace) && a.workspace <= count &&
    (a.model === null || typeof a.model === "string" && (route.test(a.model) || /^other-[1-9]\d{0,7}$/.test(a.model))) &&
    includes(roles, a.role) && includes(types, a.work) && includes(states, a.state) &&
    (a.ms === null || stamp(a.ms)) && typeof a.retry === "boolean" && typeof a.limit === "boolean" &&
    (!a.limit || a.state === "failed"))
}

function measures(list: Sample[]) {
  const count = (state: State) => list.filter(s => s.state === state).length
  const done = count("done"), failed = count("failed"), lost = count("lost")
  const completed = list.flatMap(s => s.state === "done" && s.ms !== null ? [s.ms] : []).sort((a, b) => a - b)
  const n = completed.length, middle = Math.floor(n / 2), resolved = done + failed + lost
  return {
    attempts: list.length, done, failed, lost, running: count("running"), stopped: count("stopped"),
    unknown: count("unknown"), missingModel: list.filter(s => s.model === null).length,
    retries: list.filter(s => s.retry).length, limitFailures: list.filter(s => s.limit).length,
    resolved, completionPct: resolved >= 10 ? Math.round(10_000 * done / resolved) / 100 : null,
    timedDone: n, missingDoneTime: done - n,
    p50Ms: n < 3 ? null : n % 2 ? completed[middle]! : (completed[middle - 1]! + completed[middle]!) / 2,
    p95Ms: n < 20 ? null : completed[Math.ceil(n * 0.95) - 1]!,
  }
}

/** Historical observations only. A finished agent is not a passing Angel or a deployed quest. */
export function modelBenchmark(data: unknown) {
  if (!valid(data)) throw new Error("Invalid sanitized model benchmark input.")
  const { samples, coverage, quota } = data
  // Re-project every output field so extra JSON properties can never reach a report.
  const group = (scope: "model" | "cohort" | "workspace") => {
    const groups = new Map<string, Sample[]>()
    for (const a of samples) {
      const key = JSON.stringify([a.model, ...(scope === "model" ? [] : [a.role, a.work]), ...(scope === "workspace" ? [a.workspace] : [])])
      const bucket = groups.get(key)
      if (bucket) bucket.push(a)
      else groups.set(key, [a])
    }
    return [...groups.keys()].sort().map(key => {
      const bucket = groups.get(key)!, a = bucket[0]!
      return { model: a.model, ...(scope !== "model" && { role: a.role, work: a.work }),
        ...(scope === "workspace" && { workspace: a.workspace }), ...measures(bucket) }
    })
  }
  return {
    version: 1,
    basis: "Retained agent records and workspace God turns. Completion measures finished turns among done, failed and lost. It cannot establish a passing review or deployment.",
    timing: "Completed records with valid elapsed time. Median requires 3 observations, nearest-rank p95 requires 20. Completion percent requires 10 resolved records.",
    limitations: "Retries count distinct later attempts after a retained failure in the same task or Angel round. Reused threads and capped history can hide attempts. Compare like roles and work types.",
    coverage: Object.fromEntries(Object.keys(counters()).map(k => [k, coverage[k as keyof typeof coverage]])),
    quota: { basis: "Provider-wide percentages at extraction. A reading older than 60 seconds is omitted. These numbers cannot establish route capacity or per-run consumption.",
      ageMs: quota.ageMs, providers: quota.providers.map(({ provider, now, week }) => ({ provider, now, week })) },
    all: measures(samples), models: group("model"), cohorts: group("cohort"), workspaces: group("workspace"),
  }
}

if (import.meta.main && Bun.argv.includes("--stdin")) {
  try {
    const source = JSON.parse(await Bun.stdin.text())
    console.log(JSON.stringify(modelBenchmark(source)))
  } catch {
    console.error("Invalid sanitized model benchmark input. See deploy/model-benchmark.ts.")
    process.exitCode = 1
  }
}
