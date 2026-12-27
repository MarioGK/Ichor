import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Happened, Quest, Run, Task } from "../src/types.ts"
import { isDeepStrictEqual } from "node:util"

export type PromiseEvidence = {
  kind: "observed" | "reconstructed"
  at: number
  midMin?: number
  highMin?: number
  condition: "none" | "go" | "decision"
  triggerAt?: number
  target: "live" | "done" | "report" | "unknown"
}
export type Finish = { kind: "live" | "repository" | "report" | "unknown", at: number }
export type Evidence = {
  source: string
  cutoff: number
  gaps: string[]
  quests: Quest[]
  tasks: Task[]
  facts: Record<string, { first?: PromiseEvidence, finish?: Finish, gaps: string[] }>
  repairs: { cause: string, n: number }[]
}

function requireField(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid Ichor ETA evidence")
}

function count(n: number, min = 0) {
  requireField(Number.isSafeInteger(n) && n >= min && n <= 1_000_000)
  return n
}

function epoch(at: number) {
  requireField(Number.isSafeInteger(at) && at >= 1e12 && at < 1e13)
  return at
}

function code<T extends string>(value: T, allowed: string): T {
  requireField(allowed.split(" ").includes(value))
  return value
}

const states = "posted planning asking working judging pushing push? going delivered stopped stuck paused"
const events = "posted taken planned go added leader begun check done again lost judge back passed pushing delivered stuck paused resumed stopped waits on step asks answered large"
const causes = "fault merge limit server answer room quest owner git plans rounds send live error"

function event(e: Happened): Happened {
  return {
    at: epoch(e.at), what: code(e.what, events),
    ...(e.n !== undefined && { n: count(e.n) }),
    ...(e.who !== undefined && { who: code(e.who, "leader task check judge") }),
    ...(e.cause !== undefined && { cause: code(e.cause, causes) }),
    ...(e.step !== undefined && { step: code(e.step, "branch start join test send cut") }),
    ...(e.from !== undefined && { from: code(e.from, "task quest other clean") }),
  }
}

function run(r: Run): Run {
  requireField(r.ended === undefined || epoch(r.ended) >= r.started)
  return { server: "", thread: "", link: "", model: "", started: epoch(r.started), ended: r.ended }
}

const numbers = (values: number[]) => values.map(n => count(n, 1))
const files = (values: string[]) => values.map((_, i) => "f" + (i + 1))

function cleanQuest(q: Quest): Quest {
  requireField(typeof q.project === "string" && /^p[1-9]\d{0,5}$/.test(q.project))
  requireField(q.id === q.project + "-q" + count(q.n, 1))
  requireField(q.ended === undefined || epoch(q.ended) >= q.at)
  const history = (q.events ?? []).map(event).sort((a, b) => a.at - b.at)
  requireField(history.every(e => e.at >= q.at))
  return {
    id: q.id, project: q.project, n: q.n, title: "", goal: "", at: epoch(q.at),
    state: code(q.state, states), round: count(q.round), ended: q.ended, events: history,
    ...(q.before !== undefined && { before: code(q.before, states) }),
    ...(q.ready !== undefined && { ready: epoch(q.ready) }),
    ...(q.pushed !== undefined && { pushed: epoch(q.pushed) }),
    ...(q.merges !== undefined && { merges: count(q.merges) }),
    ...(q.anyway === true && { anyway: true }),
    ...(q.behind && { behind: numbers(q.behind) }),
    ...(q.after && { after: numbers(q.after) }),
    ...(q.files && { files: files(q.files) }),
    ...(q.plan && { plan: { summary: "", risks: [], assumed: [], tests: [],
      ...(q.plan.hard !== undefined && { hard: count(q.plan.hard) }) } }),
    ...(q.leader && { leader: run(q.leader) }),
    ...(q.judge && { judge: run(q.judge) }),
  }
}

function cleanTask(t: Task): Task {
  return {
    id: t.quest + "-t" + count(t.n, 1), n: t.n, quest: t.quest, title: "", brief: "",
    state: code(t.state, "waiting running done stuck"), tries: count(t.tries), after: numbers(t.after),
    ...(t.files && { files: files(t.files) }),
    ...(t.held && { held: t.held.map((h, i) => ({ n: count(h.n, 1), file: "f" + (i + 1) })) }),
    ...(t.run && { run: run(t.run) }),
    ...(t.check && { check: run(t.check) }),
  }
}

// A truncated or revised display must never stand in for the original. Only
// transcribe exact, contemporaneous owner displays in the same ID namespace.
type Display = { quest: string, at: number, revision: number, wording: string }
type Receipt = { quest: string, at: number, kind: "live" | "repository" | "report", ref: string }

function minutes(value: string) {
  const [, m, h, rest] = /^(?:([1-9]\d{0,4}) min|([1-9]\d{0,3}) h(?: ([1-9]|[1-5]\d))?)$/.exec(value) ?? []
  return m ? +m : h ? +h * 60 + Number(rest ?? 0) : undefined
}

function original(d: Display): PromiseEvidence | undefined {
  if (typeof d.wording !== "string" || d.wording.length > 160) return
  const match = /^(Live|Done|Report) (in about |about |in at most )([\d min h]+?)(?:, at most ([\d min h]+?))?( after your Go| after you decide)?$/.exec(d.wording)
  if (!match) return
  const [, lead, prefix, value, upper, suffix] = match
  const only = prefix === "in at most "
  const midMin = only ? undefined : minutes(value!)
  const highMin = only ? minutes(value!) : upper ? minutes(upper) : undefined
  if (only && (!highMin || upper)) return
  if (!only && (!midMin || (upper && (!highMin || highMin < midMin)))) return
  return {
    kind: "observed", at: epoch(d.at), target: lead === "Live" ? "live" : lead === "Done" ? "done" : "report",
    condition: suffix === " after your Go" ? "go" : suffix ? "decision" : "none",
    ...(midMin && { midMin }), ...(highMin && { highMin }),
  }
}

// Private capture adapter. Receipts must come from successful verification,
// branch inclusion or published report records, never a current workspace setting.
export function questFacts(q: Quest, displays: Display[] = [], receipts: Receipt[] = []): Evidence["facts"][string] {
  const facts: Evidence["facts"][string] = { gaps: [] }
  const issued = displays.filter(d => d.quest === q.id)
  for (const d of issued) {
    epoch(d.at)
    count(d.revision)
  }
  issued.sort((a, b) => a.at - b.at)
  const first = issued[0]
  if (first && first.revision === 0 && first.at >= q.at && first.at <= (q.ended ?? Infinity)
    && issued.every(d => d.revision > 0 || (d.revision === 0 && d.at === first.at && d.wording === first.wording))) {
    facts.first = original(first)
  }
  if (!facts.first) facts.gaps.push("Original display unavailable")
  else if (facts.first.condition !== "none") facts.gaps.push("Trigger unverified")
  if (!q.events?.some(e => e.what === "posted")) facts.gaps.push("Missing posting event")
  if (q.state === "delivered") {
    const matches = receipts.filter(r => r.quest === q.id && r.at === q.ended && r.ref &&
      (r.kind === "report" ? r.ref === q.report?.ref : !q.report && r.ref === q.commit))
    const kinds = new Set(matches.map(r => code(r.kind, "live repository report")))
    if (q.ended !== undefined) facts.finish = { at: epoch(q.ended), kind: kinds.size === 1 ? matches[0]!.kind : "unknown" }
    if (!facts.finish || facts.finish.kind === "unknown") facts.gaps.push("Delivery type unverified")
  }
  return facts
}

// Only append-only revisions can be ordered without a capture clock. Reject
// conflicting terminal states or diverging histories instead of picking a winner.
function reconcile(a: Quest, b: Quest) {
  if (JSON.stringify(a) === JSON.stringify(b)) return a
  const [older, newer] = a.events!.length < b.events!.length ? [a, b] : [b, a]
  requireField(older.at === newer.at && older.ended === undefined &&
    older.events!.length < newer.events!.length &&
    older.events!.every((e, i) => JSON.stringify(e) === JSON.stringify(newer.events![i])))
  return newer
}

type Snapshot = { version: number, capturedFrom: string, quests: Quest[], tasks: Task[] }

// Pure projection for review before pinning a new capture. No supplied facts,
// free-form gap messages or suggested repair numbers cross this boundary.
export function projectHistory(data: Snapshot): Evidence {
  requireField(data.version === 1 && data.capturedFrom === "live-ichor-api")
  requireField(Array.isArray(data.quests) && data.quests.length && Array.isArray(data.tasks))
  const byQuest = new Map<string, Quest>()
  const byTask = new Map<string, Task>()
  for (const raw of data.quests) {
    const q = cleanQuest(raw)
    const prior = byQuest.get(q.id)
    byQuest.set(q.id, prior ? reconcile(prior, q) : q)
  }
  for (const raw of data.tasks) {
    requireField(byQuest.has(raw.quest))
    const t = cleanTask(raw)
    const prior = byTask.get(t.id)
    requireField(!prior || JSON.stringify(prior) === JSON.stringify(t))
    byTask.set(t.id, t)
  }

  const quests = [...byQuest.values()]
  const tasks = [...byTask.values()]
  let cutoff = 0
  function observe(...times: (number | undefined)[]) {
    for (const at of times) if (at !== undefined) cutoff = Math.max(cutoff, at)
  }
  const facts: Evidence["facts"] = {}
  for (const q of quests) {
    observe(q.at, q.ready, q.pushed, q.ended, q.leader?.started, q.leader?.ended, q.judge?.started, q.judge?.ended)
    for (const e of q.events!) observe(e.at)
    facts[q.id] = questFacts(q)
  }
  for (const t of tasks) observe(t.run?.started, t.run?.ended, t.check?.started, t.check?.ended)
  return { source: data.capturedFrom, cutoff, quests, tasks, facts, gaps: ["Last observed timestamp only"], repairs: [] }
}

const gapMessages = new Map([
  ["unauthorized", "State refresh returned HTTP 401. No authorized quest detail or message refresh was available."],
  ["last-observed", "Cutoff is the last observed timestamp, not the capture time. Event histories may be incomplete."],
  ["no-display", "Original displayed estimates, issuance times, conditions and triggers were not retained."],
  ["no-receipts", "Delivery markers lack historical live verification, repository receipts and report records."],
  ["renumbered", "Quest numbers were renumbered. Repair references come independently from Ichor repository history."],
])

// The optional path is a copy of the reviewed supplement or its pinned
// snapshot. A source label alone cannot authenticate an arbitrary upload.
export function readEvidence(path = join(import.meta.dir, "eta-evidence.json")): Evidence {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "eta-evidence.json"), "utf8")) as {
    version: number, source: string, sha256: string, cutoff: number, gaps: string[], repairs: Evidence["repairs"]
  }
  const input = readFileSync(path)
  const metadata = JSON.parse(input.toString("utf8"))
  const supplement = metadata.quests === undefined
  if (supplement) requireField(isDeepStrictEqual(metadata, manifest))
  const bytes = supplement ? readFileSync(join(import.meta.dir, "eta-history.json")) : input
  requireField(createHash("sha256").update(bytes).digest("hex") === manifest.sha256)
  const evidence = projectHistory(JSON.parse(bytes.toString("utf8")))
  requireField(manifest.version === 1 && manifest.source === evidence.source && manifest.cutoff === evidence.cutoff)
  // Independent repair records, never foreign keys into the replay.
  // eeda56728 (builder turns), d3995b84e (dispatch), c6c863b9c (live tracking).
  const verified = new Set(["capacity:17", "retry:19", "deployment:47"])
  for (const { cause, n } of manifest.repairs) {
    requireField(verified.delete(cause + ":" + count(n, 1)))
    evidence.repairs.push({ cause, n })
  }
  evidence.gaps = manifest.gaps.map(key => {
    const message = gapMessages.get(key)
    requireField(message)
    return message
  })
  return evidence
}

/**
 * Refresh only with authorized Ichor access. In a private directory outside
 * the checkout, set umask 077 and use the existing CLI credentials. From the
 * checkout, with PRIVATE pointing to that directory, run
 *   bun run eta WORKSPACE --save "$PRIVATE/export.json" >/dev/null
 *   bun deploy/eta-evidence.ts "$PRIVATE/export.json" > "$PRIVATE/candidate.json"
 * The first command reads /api/state then /api/quest/:id. A keyless fallback
 * fails the second pass's source check. Never publish the intermediate file.
 * Review the candidate, replace the snapshot as a unit, pin its sha256sum
 * and projectHistory cutoff, then revise gap codes and regression counts.
 * A new export renumbers IDs. Review any original displays and receipts with
 * questFacts BEFORE renumbering, never attach by guessed snapshot number.
 */
if (import.meta.main) {
  try {
    const path = process.argv[2]
    requireField(path && process.argv.length === 3)
    const { source, quests, tasks } = projectHistory(JSON.parse(readFileSync(path, "utf8")))
    console.log(JSON.stringify({ version: 1, capturedFrom: source, quests, tasks }))
  } catch {
    console.error("Expected one private live Ichor ETA export")
    process.exitCode = 1
  }
}
