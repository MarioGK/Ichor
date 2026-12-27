import { createHash } from "node:crypto"
import { WAY_IDS } from "../src/eta/types.ts"
import { asOf } from "../src/eta.ts"
import type { EtaBoundary, EtaReceipt } from "../src/eta-release.ts"
import type { FirstEta } from "../src/first-eta.ts"
import { bodyRef } from "../src/report-preview.ts"
import type { Happened, Quest, Task } from "../src/types.ts"
import { questFacts, type Evidence, type PromiseEvidence } from "./eta-evidence.ts"

export type RealInput = { evidence: Evidence, versions: Record<string, string>, boundaries: EtaBoundary[] }

function neutral(kind: string, key: string) {
  return kind + createHash("sha256").update(kind + "\0" + key).digest("hex").slice(0, 24)
}

function version(value: string) {
  // Version labels are public estimator metadata. Never pass arbitrary private text through.
  const [base, way, ...rest] = value.split(":")
  return /^eta-\d+$/.test(base!) && !rest.length && (way === undefined || WAY_IDS.some(id => id === way))
    ? value : neutral("v", value)
}

function timeline(q: Quest, cutoff: number): Happened[] {
  return (q.events ?? []).filter(e => e.at >= q.at && e.at <= cutoff).map(e => {
    const { at, what, n, who, step, cause, from } = e
    if (!Number.isSafeInteger(at) || !["posted", "taken", "planned", "go", "added", "leader", "begun",
      "check", "done", "again", "lost", "judge", "back", "passed", "pushing", "delivered", "stuck",
      "paused", "resumed", "stopped", "waits", "on", "step", "asks", "answered", "large"].includes(what))
      throw new Error("Invalid ETA timeline")
    return {
      at, what,
      ...(Number.isSafeInteger(n) && { n }),
      ...(who && ["leader", "judge", "task", "check"].includes(who) && { who }),
      ...(step && ["branch", "start", "join", "test", "send", "cut"].includes(step) && { step }),
      ...(cause && ["fault", "merge", "limit", "server", "answer", "room", "quest", "owner", "git",
        "plans", "rounds", "send", "live", "error"].includes(cause) && { cause }),
      ...(from && ["task", "quest", "other", "clean"].includes(from) && { from }),
    }
  }).sort((a, b) => a.at - b.at)
}

function trigger(q: Quest, events: Happened[], first: FirstEta, end: number) {
  if (first.start === "shown") return
  const later = events.filter(e => e.at > first.at && e.at <= end)
  if (first.start === "go") {
    const next = later.find(e => ["go", "planned", "begun", "stopped"].includes(e.what))
    return next?.what === "go" ? next.at : undefined
  }

  // A pass and automatic push share a batch. Only a pass already awaiting
  // approval at issuance can be resolved by the subsequent push action.
  const last = events.findLast(e => e.at <= first.at &&
    ["passed", "pushing", "back", "judge", "resumed", "stopped"].includes(e.what))
  if (last?.what === "passed") {
    const next = later.find(e => ["pushing", "passed", "back", "judge", "resumed", "stopped"].includes(e.what))
    return next?.what === "pushing" ? next.at : undefined
  }
  // An automatic repeat answer, a closed wait or a new question is not
  // evidence that the owner answered the question outstanding at issuance.
  return later.find(e => e.what === "answered" && q.questions?.some(x =>
    x.at <= first.at && x.by === "owner" && x.state === "answered" && x.ended === e.at &&
    x.who === e.who && x.task === e.n))?.at
}

// land.ts publishes the report body with the terminal write. live.ts saves
// page probes and a workspace baseline tied to the exact checked commit.
// A push alone, current workspace settings and the promised target prove none of these.
function legacy(q: Quest): EtaReceipt[] {
  const at = q.ended
  if (q.state !== "delivered" || at === undefined || at < q.at) return []
  if (q.report) {
    const ref = q.report.ref || bodyRef(q.report.text)
    return ref ? [{ quest: q.id, at, kind: "report", ref }] : []
  }
  const ref = q.commit
  if (!ref || q.pushed === undefined || q.pushed < q.at || q.pushed > at) return []
  const pages = q.proofs?.filter(p => p.what.page) ?? []
  const receipts: EtaReceipt[] = []
  if (pages.some(p => p.state === "ok" && p.status !== undefined && p.status >= 200 && p.status < 300)
    || ("recoveredRelease" in q && q.recoveredRelease === ref && q.events?.some(e =>
      e.at >= q.pushed! && e.at <= at && e.what === "resumed" &&
      /^(?:Verified in live release [a-f0-9]{40,64}|The running release [a-f0-9]{40,64} contains this quest)\.$/.test(e.why ?? ""))))
    receipts.push({ quest: q.id, at, kind: "live", ref })
  if (pages.some(p => p.state === "none" && p.why === "The workspace has no live address."))
    receipts.push({ quest: q.id, at, kind: "repository", ref })
  return receipts
}

function snapshot(raw: Quest, cutoff: number) {
  const events = timeline(raw, cutoff)
  const terminal = (raw.state === "delivered" || raw.state === "stopped") &&
    (raw.ended === undefined || raw.ended <= cutoff)
  const q: Quest = { ...raw, events, state: terminal ? raw.state : "posted", ended: terminal ? raw.ended : undefined }
  if (q.report?.text && !q.report.ref) q.report = { ...q.report, ref: bodyRef(q.report.text) }
  return q
}

function select(rows: Quest[]) {
  // Require an append-only history and one consistent terminal identity.
  const sorted = rows.sort((a, b) => b.events!.length - a.events!.length ||
    Number(b.state !== "posted") - Number(a.state !== "posted"))
  const q = sorted[0]!
  if (sorted.some(o => o.project !== q.project || o.at !== q.at || o.n !== q.n ||
    o.events!.some((e, i) => JSON.stringify(e) !== JSON.stringify(q.events![i])) ||
    (o.state !== "posted" && (o.state !== q.state || o.ended !== q.ended ||
      o.commit !== q.commit || o.report?.ref !== q.report?.ref)))) return
  return q
}

export function collectReal(quests: Quest[], tasks: Task[], observations: FirstEta[], receipts: EtaReceipt[],
  boundaries: EtaBoundary[], cutoff: number): RealInput {
  if (!Number.isSafeInteger(cutoff)) throw new Error("Invalid ETA cutoff")
  const evidence: Evidence = { source: "persistent-store", cutoff, quests: [], tasks: [], facts: {}, gaps: [], repairs: [] }
  const versions: Record<string, string> = {}
  if (quests.some(q => !q.id || !q.project || !Number.isSafeInteger(q.at))) throw new Error("Incomplete quest record")
  const groups = Map.groupBy(quests.filter(q => q.at <= cutoff), q => q.id)
  const seen = Map.groupBy(observations.filter(o => o.at <= cutoff), o => o.quest)
  const finishes = Map.groupBy(receipts.filter(r => r.at <= cutoff), r => r.quest)
  const work = Map.groupBy(tasks, t => t.quest)
  let missing = 0, conflicts = 0, unverified = 0
  for (const key of [...groups.keys()].sort()) {
    const raw = groups.get(key)!
    const rows = raw.map(q => snapshot(q, cutoff))
    const q = select(rows)
    if (!q) { conflicts++; continue }
    const id = neutral("q", key)
    const events = q.events!
    const project = neutral("p", q.project)
    const n = parseInt(id.slice(1, 13), 16)
    // Mutable plans, runs and task states have no capture clock. Rebuild
    // only the numbered work evidenced in the timeline by this cutoff.
    const numbers = new Set(events.filter(e => ["begun", "check", "done", "again", "lost"].includes(e.what)).map(e => e.n))
    const visible = new Set((work.get(key) ?? []).filter(t => numbers.has(t.n)).map(t => t.n))
    const seed: Quest = { id, project, n, at: q.at, title: "", goal: "", round: 1, state: "posted", events }
    const snap = asOf(seed, [...visible].sort((a, b) => a - b).map(n => ({
      id: id + "-t-" + n, quest: id, n, title: "", brief: "", after: [], state: "waiting", tries: 0,
    })), cutoff)
    const clean = snap.quest
    // A pushing event records intent. Only a timestamp on the saved quest
    // records actual inclusion. Omit disputed timestamps regardless of input order.
    for (const field of ["ready", "pushed"] as const) {
      const times = new Set(rows.map(o => o[field]).filter(t => t !== undefined && t >= q.at && t <= cutoff))
      delete clean[field]
      if (times.size === 1) clean[field] = [...times][0]
    }
    if (q.state !== "posted") {
      clean.state = q.state
      clean.ended = q.ended
    }
    evidence.quests.push(clean)
    evidence.tasks.push(...snap.tasks.map(t => ({ ...t, title: "" })))

    const prior = raw.flatMap(o => o.ended !== undefined && o.ended <= cutoff ? legacy(o) : [])
    const fact = questFacts(q, [], [...(finishes.get(key) ?? []), ...prior])
    evidence.facts[id] = fact
    if (q.state === "delivered" && (!fact.finish || fact.finish.kind === "unknown")) unverified++
    const candidates = seen.get(key) ?? []
    const first = candidates[0]
    const signature = (o: FirstEta) => JSON.stringify([o.at, o.middleMin, o.upperMin, o.start, o.target, o.version])
    if (!first || candidates.some(o => signature(o) !== signature(first))) {
      if (first) fact.gaps.push("Conflicting first estimates")
      missing++
      continue
    }
    const starts = new Set(rows.map(o => trigger(o, events, first, q.ended ?? cutoff)).filter(t => t !== undefined))
    const triggerAt = starts.size === 1 ? [...starts][0] : undefined
    const promise: PromiseEvidence = {
      kind: "observed", at: first.at, condition: first.start === "shown" ? "none" : first.start, target: first.target,
      ...(first.middleMin !== undefined && { midMin: first.middleMin }),
      ...(first.upperMin !== undefined && { highMin: first.upperMin }),
      ...(triggerAt !== undefined && { triggerAt }),
    }
    fact.first = promise
    fact.gaps = fact.gaps.filter(g => g !== "Original display unavailable")
    if (promise.condition !== "none" && triggerAt === undefined) fact.gaps.push("Trigger unverified")
    versions[id] = version(first.version)
  }
  if (missing) evidence.gaps.push(`Missing or conflicting first observations (${missing})`)
  if (conflicts) evidence.gaps.push(`Excluded conflicting quest histories (${conflicts})`)
  if (unverified) evidence.gaps.push(`Missing or conflicting delivery receipts (${unverified})`)
  const releases = boundaries.filter(b => b.at <= cutoff).map(b => ({
    version: version(b.version), at: b.at, ref: neutral("r", b.ref),
  }))
  return { evidence, versions, boundaries: [...new Map(releases.map(b => [JSON.stringify(b), b])).values()]
    .sort((a, b) => a.at - b.at || a.version.localeCompare(b.version) || a.ref.localeCompare(b.ref)) }
}

/** Standalone, read-only diagnostic. Both store scans stream every page.
 * Keep credentials and SDK diagnostics out of reports, including on partial failure. */
export async function readReal(cutoff: number): Promise<RealInput> {
  try {
    const { readWorkerStore, all, get } = await import("../src/store.ts")
    const { loadPrivate } = await import("../src/private-store.ts")
    const { deletedQuests } = await import("../src/deleted-quests.ts")
    const { firstEta } = await import("../src/first-eta.ts")
    const { etaBoundaries, etaReceipts } = await import("../src/eta-release.ts")
    await readWorkerStore()
    await loadPrivate()
    const quests = all("quest").filter(q => !deletedQuests().has(q.id))
    const observations: FirstEta[] = []
    const receipts: EtaReceipt[] = []
    for (const q of quests) {
      if (q.at > cutoff) continue
      const first = firstEta(q.id)
      if (first) observations.push(first)
      receipts.push(...etaReceipts(q.id))
      const tried = get("project", q.project)?.tried
      if (q.state === "delivered" && q.commit && tried?.commit === q.commit &&
        q.pushed !== undefined && q.pushed >= q.at && q.ended !== undefined && q.ended <= cutoff &&
        tried.at >= q.pushed && tried.at <= q.ended && tried.checks.some(c => c.what === "page" && c.ok)) {
        receipts.push({ quest: q.id, at: q.ended, kind: "live", ref: q.commit })
      }
    }
    return collectReal(quests, all("task"), observations, receipts, etaBoundaries(), cutoff)
  } catch {
    throw new Error("Persistent ETA evidence unavailable or incomplete")
  }
}
