/** Runs the checks of one candidate that can share a build, and gives each planned check its own result again. */
import { keep } from "../media.ts"
import { verdict } from "../proof-evidence.ts"
import type { prove } from "../proving.ts"
import { interruptedFailures } from "../shared-check-log.ts"
import { repoTarget } from "../repos.ts"
import { again, ownRun, stepCodes, type SharedCheck, type SharedRun } from "../shared-checks.ts"
import type { Project, Proof, ProofRun } from "../types.ts"
import { evidenceWait, proofLogs } from "./proof-progress.ts"
import { sharedProgress, type SharedCheckpoint } from "./shared-progress.ts"
import { proveAcross } from "./proof-workers.ts"

type Request = Parameters<typeof prove>[1]
type Result = Awaited<ReturnType<typeof prove>>
type Candidate = { head: string; tree: string; main: string }

/** Its own log, in the form of every other one: the command, how it ended and what it said. */
async function splitLog(p: Project, shared: SharedRun, check: SharedCheck, codes: Map<string, number>, from: ProofRun, log: string) {
  const { run, text, lost, fault } = ownRun(shared, check, codes, from, log)
  const head = `$ ${check.what.run!.replace(/\r?\n/g, " ")}\nexit ${run.code} · ${(run.ms / 1000).toFixed(1)}s · ${run.server} · ${run.commit.slice(0, 8)}`
  const out = await keep(new TextEncoder().encode(`${head}\n\n${text}\n`), { name: `proof-${run.commit.slice(0, 8)}.txt`, by: "ichor", project: p.id, type: "text/plain" })
    .then(m => m.id, () => from.out)
  return { run: { ...run, out } as ProofRun, lost, fault }
}

export async function proveShared(p: Project, x: Request, runs: SharedRun[], j: Candidate, releaseWaiting: boolean, checkpoint?: SharedCheckpoint): Promise<Result> {
  const [now, ...olds] = runs as [SharedRun, ...SharedRun[]]
  // Share the source log only while splitting this candidate. Every check keeps its own receipt.
  const logOf = proofLogs(p.id), { repo } = repoTarget(p, x.repo)
  const taken = new Set(now.checks.map(c => c.at))
  const own = x.wants.flatMap((_, i) => taken.has(i) ? [] : [i])
  const all: Proof[] = []
  const pick = (list?: Iterable<number>) => { const has = new Set(list); return own.flatMap((i, k) => has.has(i) ? [k] : []) }
  const place = (proofs: Proof[]) => { for (const [k, i] of own.entries()) if (proofs[k]) all[i] = proofs[k] }
  const minutes = Math.max(...runs.map(r => r.what.minutes!))
  const { fullMinutes: _full, first: _first, freshRun, guard, ...rest } = x
  // It is stopped at its own limit, counts as not proven then, and is not begun a second time.
  // Each step had its fresh try inside. Only a rented machine is asked again, where an own server can say the same.
  const shared = { ...rest, most: minutes * 60, onUpdate: undefined, ...(x.on && !x.on.rented && { noRetry: true }) }
  const fresh = now.checks.some(c => x.freshChecks?.has(c.at) || c.what.run === freshRun)
  const progress = await sharedProgress(runs, j, logOf, checkpoint, fresh)
  if ("wait" in progress) return progress
  const resumed = progress.proofs.length && x.quest ? [{ id: x.quest, proofs: progress.proofs }, ...x.resumed ?? []] : x.resumed
  const wants = runs.map(r => ({ ...r.what, minutes }))
  // Preserve the existing placement of a pending run across a restart.
  const sharedBuilds = !!olds.length && !progress.proofs.length && !x.previous?.some(pr => pr.state === "runs")
  const comparisons = new Map(olds.map(o => [o.what.run!, o.parts.some(part => part.name === "startup") ? "bryta-startup" : "dotnet"] as const))
  const [others, together] = await Promise.allSettled([
    own.length ? proveAcross(p, { ...x, guard: undefined, wants: own.map(i => x.wants[i]!), ids: own.map(i => x.ids?.[i] ?? `P${i + 1}`), bases: own.map(i => x.bases?.[i]),
      first: pick(x.first), news: pick(x.news), freshChecks: new Set(pick(x.freshChecks)),
      onUpdate: proofs => { place(proofs); x.onUpdate?.(all.slice()) } }, releaseWaiting) : { proofs: [] },
    proveAcross(p, { ...shared, resumed, comparisons, sharedBuilds, guard,
      onUpdate: progress.onUpdate, wants, ids: undefined, bases: runs.map(r => r.base), news: wants.map((_, i) => i),
      freshChecks: new Set(fresh ? wants.keys() : []) }, releaseWaiting),
  ])
  for (const r of [others, together]) if (r.status === "rejected") throw r.reason
  if (others.status !== "fulfilled" || together.status !== "fulfilled") throw new Error("The checks did not settle.")
  if ("wait" in others.value) return others.value
  if ("wait" in together.value) return together.value
  place(others.value.proofs)

  const got = together.value.proofs, current = got[0]!, log = await logOf(current.now)
  if (log === undefined) return evidenceWait
  const codes = stepCodes(now, current.now, { commit: j.head, tree: j.tree, main: j.main }, log)
  const cut = current.now
  const interrupted = cut?.late && cut.commit === j.head && cut.requested === j.head && cut.tree === j.tree && cut.comparisonMain === j.main
    ? interruptedFailures(log, now.digest, now.parts) : undefined
  const failed: { at: number; fault: string }[] = []
  for (const check of now.checks) {
    const { at, what } = check, id = x.ids?.[at] ?? `P${at + 1}`
    const say = (state: Proof["state"], why: string, more: Partial<Proof> = {}) => { all[at] = { id, ...(!repo.primary && { repo: repo.id }), what, state, why, ...more } }
    if (!codes) {
      const failedStep = check.parts.find(part => interrupted?.has(part))
      if (failedStep) say("bad", `${failedStep} failed with exit ${interrupted!.get(failedStep)} before the shared run timed out.`, { now: current.now })
      else if (current.now?.late) say("none", `Not proven: the shared check did not finish in ${minutes} minutes.`, { now: current.now })
      else say("bad", `The shared check gave no complete result${current.why ? `: ${current.why}` : "."}`, current.now && { now: { ...current.now, code: current.now.code || null } })
      continue
    }
    const { run: nowRun, lost, fault } = await splitLog(p, now, check, codes, current.now!, log)
    const k = olds.findIndex(o => o.checks.some(c => c.at === at))
    let before: ProofRun | undefined, lostBefore = false
    if (k >= 0) {
      const old = olds[k]!, run = got[k + 1]!.before, oldLog = await logOf(run)
      if (oldLog === undefined) return evidenceWait
      const oldCodes = stepCodes(old, run, { commit: old.base!, main: j.main, from: j.head }, oldLog)
      const own = run && oldCodes ? await splitLog(p, old, old.checks.find(c => c.at === at)!, oldCodes, run, oldLog) : undefined
      before = own?.run ?? run
      lostBefore = !!own?.lost
      if (nowRun.code === 0 && !oldCodes) {
        if (run?.late) say("none", "Not proven: the workshop stopped the check on the code from before.", { now: nowRun, before })
        else say("bad", (run && verdict(what, nowRun, run).why) || "The code from before gave no complete result.", { now: nowRun, ...(before && { before }) })
        continue
      }
    }
    const v = verdict(what, nowRun, before)
    if (v.state === "ok" && (lost || lostBefore)) {
      say("none", "Not proven: the output of this check is missing.", { now: nowRun, ...(before && { before }) })
      continue
    }
    all[at] = { id, ...(!repo.primary && { repo: repo.id }), what, state: v.state, now: nowRun, ...(before && { before }), ...(v.why && { why: v.why }) }
    // Without a word about what went wrong nothing can be the same on main.
    if (fault && !what.before && !x.news?.includes(at)) failed.push({ at, fault })
  }
  // What fails in the same way on main is no fault of this quest. Main is built only when something failed.
  if (failed.length && x.main && x.main !== x.commit) {
    const retry = again(p.repos?.find(r => r.id === (typeof x.repo === "string" ? x.repo : x.repo?.id)) ?? p, now, failed.map(f => f.at))
    const there = await proveAcross(p, { ...shared, commit: x.main, base: undefined, wants: [{ ...retry.what, minutes }], ids: undefined, bases: [undefined],
      news: [0], freshChecks: undefined, noRetry: true }, releaseWaiting)
    if ("wait" in there) return there
    const run = there.proofs[0]!.now, mainLog = await logOf(run)
    if (mainLog === undefined) return evidenceWait
    const mainCodes = stepCodes(retry, run, { commit: x.main }, mainLog)
    if (run && mainCodes) for (const [k, { at, fault }] of failed.entries()) {
      if (ownRun(retry, retry.checks[k]!, mainCodes, run, mainLog).fault === fault) all[at] = { ...all[at]!, state: "none", why: "Not proven: it fails in the same way on the main branch, so it is no fault of this quest." }
    }
  }
  x.onUpdate?.(all.slice())
  checkpoint?.save()
  return { proofs: all }
}
