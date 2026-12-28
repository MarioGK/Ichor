/** Step 3: finished quests are joined, compiled and tested once, and each fault goes to whom it belongs. */
import { proveAcross } from "./proof-workers.ts"
import { usable } from "../startup-memory.ts"
import { angelProofMinutes, overdueAngelProof } from "../angel-proof-minutes.ts"
import { checkKey, coveredChecks, mergedPlan } from "../merged-checks.ts"
import { ichorRepo, repoKey } from "../suggest.ts"
import { ICHOR_TSC_ID, needsIchorTypecheck, runIchorTypecheck, sameGitObjectFormat, validIchorTypecheck } from "../ichor-typecheck.ts"
import { isLeftover } from "../leftovers.ts"
import { comparisonMain } from "./comparison-main.ts"
import { git } from "../git.ts"
import { cleanPath } from "../leaders.ts"
import type { Wait } from "../models.ts"
import { checksAll, collectQuestProofs, lightServers, mergeQuestProofs, OLD_MAIN, planProveAll, proofText, proveKey } from "../proving.ts"
import { required } from "../proof-scope.ts"
import { began, hot, shopOpen, shopServers, shopSpare, shopWait, takeShop, waits as shopWaits } from "../shop.ts"
import { WAIT_SHOP } from "../status.ts"
import { all, get, save } from "../store.ts"
import { blame, bestOwner, halves, JOIN_ALL, OWN, readJoin, type Joined, type Owner } from "../together.ts"
import type { Project, Proof, Server } from "../types.ts"
import { ROUNDS, type Kept, type KeptTask, tasksOf, branchOf, fresh, parseFiles } from "./kept.ts"
import { TEST_MOST, repair } from "./repair.ts"
import { move, closeWait } from "./record.ts"
import { stuck, numbers } from "./say.ts"
import { wait, gitWait } from "./waits.ts"
import { clashed, riding, leaveTrain } from "./turn.ts"
import { proofWas, applyFindings } from "./findings.ts"
import { fails, once } from "../quests.ts"

/** So many finished quests are compiled and tested together at most: more would make it hard to find the guilty one. */
export const TOGETHER_MOST = 6

export async function changedFiles(p: Project, q: Kept, B: string): Promise<string[]> {
  const g = await git(p, `git diff --name-only "origin/$MAIN...$REF" 2>/dev/null | sed 's/^/@file /' || true`, { REF: q.commit || `origin/${B}` })
  if (g.ready && g.ok) {
    const files = parseFiles(g.out)
    if (files.length) return files
  }
  return (q.files ?? []).slice(0, 40)
}

/** What was changed by each finished part, as its commit says. */
export async function partFiles(p: Project, q: Kept): Promise<Map<number, string[]>> {
  const done = (tasksOf(q) as KeptTask[]).filter(t => t.state === "done" && t.role !== "scout" && t.run)
  const out = new Map(done.map(t => [t.n, (t.files ?? []).map(cleanPath).filter(f => f && f !== ".")]))
  const list = done.filter(t => t.commit && t.base).map(t => `${t.n} ${t.base} ${t.commit}`)
  if (!list.length) return out
  const g = await git(p, `while read -r n b c; do git diff --name-only "$b" "$c" 2>/dev/null | head -300 | sed "s/^/@file $n /" || true; done <<< "$LIST"`, { LIST: list.join("\n") })
  if (g.ready && g.ok) for (const t of done) {
    const files = [...g.out.matchAll(new RegExp(`^@file ${t.n} (.+)$`, "gm"))].map(m => m[1]!.trim())
    if (files.length) out.set(t.n, files)
  }
  return out
}

export type Fix = { problems: string[]; files?: string[]; owner?: KeptTask }

/** Gives each failure to the one who wrote that part. They all repair at the same time. After two rounds new eyes look at it. */
export function shareOut(q: Kept, items: { text: string; n?: number; output?: boolean; sharedCompiler?: boolean }[], parts: Map<number, string[]>): Fix[] {
  const done = (tasksOf(q) as KeptTask[]).filter(t => t.state === "done" && t.role !== "scout" && t.run && !t.merge)
  // One thread may have written several parts: its newest one stands for all.
  const newest = new Map<string, KeptTask>(), files = new Map<string, Set<string>>()
  for (const t of done) {
    newest.set(t.run!.thread, t)
    const set = files.get(t.run!.thread) ?? new Set<string>()
    for (const f of parts.get(t.n) ?? []) set.add(f)
    files.set(t.run!.thread, set)
  }
  if (!newest.size) return []
  const owners: Owner[] = [...newest.values()].map(t => ({ n: t.n, files: [...files.get(t.run!.thread)!] }))
  const biggest = [...owners].sort((a, b) => b.files.length - a.files.length)[0]!
  const problems = new Map<number, string[]>()
  const give = (n: number, text: string) => problems.set(n, [...(problems.get(n) ?? []), text])
  for (const x of items) {
    const by = x.n === undefined ? undefined : done.find(t => t.n === x.n)
    if (by) { give(newest.get(by.run!.thread)!.n, x.text); continue }
    if (!x.output) { give((bestOwner(x.text, owners) ?? biggest).n, x.text); continue }
    const lines = blame(x.text, owners)
    const named = [...lines.keys()].filter(n => n)
    // A compiler error outside every task's files needs a fresh repair, not the largest task's thread.
    if (!named.length && x.sharedCompiler) { give(0, x.text); continue }
    if (named.length < 2) { give(named[0] ?? biggest.n, x.text); continue }
    const head = x.text.split("\n", 1)[0]!
    const rest = lines.get(0) ?? []
    for (const n of named) give(n, [head, ...lines.get(n)!, ...(n === named[0] ? rest : [])].join("\n"))
  }
  const again = q.round < ROUNDS || (q.testRounds ?? 0) % 3 !== 2
  // Keep every owner in the repair round. Dispatch still enforces worker limits.
  return [...problems].map(([n, list]) => ({
    problems: list, files: owners.find(o => o.n === n)?.files.slice(0, 40),
    ...(again && { owner: done.find(t => t.n === n) }),
  }))
}

// --- Tested once, together ---

export const testing = new Set<string>()
/** A landing waits for a workshop, so no new test takes the next one. */
export const landWaits = new Map<string, number>()

function proofParts(group: Kept[]) {
  const parts = group.flatMap(q => [q, ...riding(q)]).flatMap(tasksOf)
    .flatMap(t => t.state === "done" && t.role !== "repair" && t.base && t.commit && t.base !== t.commit ? [t.commit] : [])
  return [...new Set(parts)].join(" ")
}

export async function joinAll(p: Project, group: Kept[]): Promise<Joined | Wait> {
  const list = group.map(q => {
    const pending = q.state === "pushing" && q.landing && q.landing.tip === q.commit ? q.landing : undefined
    return `${q.n} ${q.commit}` + (pending ? ` ${pending.head} ${pending.base}` : "")
  })
  const g = await git(p, JOIN_ALL, { PROOF_PARTS: proofParts(group), LIST: list.join("\n"), LEAD: String(group[0]!.n) })
  if (!g.ready) return gitWait(g.err)
  const j = g.ok ? readJoin(g.out) : undefined
  // Kept with the quest while the test runs, so without the long lists of files.
  if (j) j.said = [
    ...g.out.split("\n").filter(l => /^@(?!file |package |manager |check )/.test(l)),
    ...(j.checks ?? []).map(run => `@check ${run}`),
    ...(j.checkScript ? [`@check-script ${j.checkScript}`] : []),
  ].join("\n")
  if (!j) throw new Error(`The finished quests could not be put together: ${g.err}`)
  return j
}

/** The quest as it is, without what others brought to main since: it is tried like this while it waits for its turn. */
export async function ownVersion(p: Project, q: Kept): Promise<Joined | Wait> {
  const g = await git(p, OWN, { PROOF_PARTS: proofParts([q]), N: String(q.n), COMMIT: q.commit! })
  if (!g.ready) return gitWait(g.err)
  const j = g.ok ? readJoin(g.out) : undefined
  if (!j) throw new Error(`The quest's own version could not be read: ${g.err}`)
  j.said = g.out
  return j
}

/** Compiles and tests exactly this version, with the proofs of every quest in it. What two quests prove alike runs once. */
export async function proveAll(p: Project, on: Server | undefined, group: Kept[], j: Joined, live: (q: Kept) => boolean, landing = false): Promise<Wait | Map<string, Proof[]>> {
  const typecheck = needsIchorTypecheck(p)
  if (typecheck && !sameGitObjectFormat(j.head, j.tree, j.main, ...group.map(q => q.commit ?? (q.ride ? q.passed : undefined)))) {
    return { wait: "Waiting for matching Git object IDs for TypeScript verification." }
  }
  const revised = new Set(group.filter(q => !landing && q.reviewTask !== undefined && !q.provedCommit).map(q => q.id))
  const merged = j.newer || group.some(q => q.joinedMain && !q.clash)
  const quests = await Promise.all(group.map(async q => {
    const now = fresh(q) ?? q
    const tasks = tasksOf(now)
    // The independent run must never lend its ID or coverage to a planned command.
    const proofs = typecheck ? now.proofs?.filter(pr => pr.id !== ICHOR_TSC_ID) : now.proofs
    const plan = collectQuestProofs(tasks, proofs, now.scope)
    const compare = (!landing || merged) && plan.runWants.some((w, i) => w.before && plan.runBases[i] === OLD_MAIN)
    return { id: q.id, tasks, proofs, scope: now.scope,
      comparisonMain: compare ? await comparisonMain(p, now, tasks, j) : undefined }
  }))
  const { plans, wants, bases, first, news } = planProveAll(quests, {
    forks: j.forks, included: j.included, main: j.main, starts: j.starts, older: j.older, landing,
    merged: merged ? {
      plan: collected => mergedPlan(collected, j.starts, landing, j.checks ?? [], p.after?.run, j.checkScript, repoKey(p.url) === repoKey(ichorRepo())),
      key: what => checkKey(what, j),
      covered: revised.size ? new Map<string, Proof>() : coveredChecks(j.tree, quests.flatMap(q => q.proofs ?? []), j),
    } : undefined,
  })
  const byId = new Map(group.map(q => [q.id, q]))
  const share = (proofs?: Proof[]) => new Map(plans.map(({ id, plan, where, had }) => {
    const results = where.map((k, i): Proof => {
      const entry = { id: plan.runIds[i]!, what: plan.runWants[i]! }
      if (typeof k !== "number") return { ...entry, state: k.state, now: k.now }
      return proofs?.[k] ?? { ...entry, state: "runs" }
    })
    return [id, mergeQuestProofs(plan, results, had)] as const
  }))
  const show = (proofs?: Proof[]) => {
    const all_ = share(proofs)
    for (const { id } of plans) {
      const q = byId.get(id)!
      if (live(q)) save("quest", { ...fresh(q)!, proofs: all_.get(id) } as Kept)
    }
  }
  const fullMinutes = angelProofMinutes(group, landing)
  show()
  const retry = !landing && group.length === 1 ? group[0]?.mainProofRetry : undefined
  const freshRun = retry?.commit === j.head ? retry.run : undefined
  const freshChecks = new Set(plans.flatMap(({ id, where }) => revised.has(id) ? where.filter((i): i is number => typeof i === "number") : []))
  const planned = () => proveAcross(p, { resumed: quests, freshChecks, freshRun, quest: group[0]!.id, commit: j.head, wants, bases, first, previous: quests.flatMap(q => q.proofs ?? []), ...(on && { on }), ...((!on || (!merged && group.every(q => q.small))) && { light: true }), most: TEST_MOST.seconds, fullMinutes, ...(j.main && { main: j.main, news }), onUpdate: show }, landWaits.size > 0)
  // Both paths use isolated checkouts of this exact commit and the same
  // bounded command queue. Keep the workshop until both have settled.
  const worker = on && (get("server", on.id) ?? on)
  const load = worker?.load
  const overlap = typecheck && worker && load && usable(load, Date.now())
    && load.cores >= 4 && load.freeGb >= 8 && !hot(worker)
    && wants.some(w => w.run?.trim())
  const [result, compiler] = await Promise.allSettled([
    planned(), overlap ? runIchorTypecheck(p, worker!, j.head, j.tree) : undefined,
  ])
  if (result.status === "rejected") throw result.reason
  const res = result.value
  if ("wait" in res) return res
  const shared = share(res.proofs)
  if (typecheck) {
    show(res.proofs)
    if (!on) return shopWait(p)
    if (compiler.status === "rejected") throw compiler.reason
    const check = compiler.value ?? await runIchorTypecheck(p, on, j.head, j.tree)
    if ("wait" in check) return check
    if (check.now?.requested !== j.head || check.now.commit !== j.head || check.now.tree !== j.tree || (check.state !== "bad" && !validIchorTypecheck([check], j.head, j.tree))) {
      return { wait: "Waiting for TypeScript evidence from the combined commit." }
    }
    for (const proofs of shared.values()) proofs.push(check)
  }
  return shared
}

/** The parts show what the shared test said about them. */
export function tellParts(q: Kept, proofs: Proof[]) {
  for (const t of tasksOf(q)) if (t.proofs?.some(pr => pr.what.run)) {
    const next = t.proofs.map(pr => {
      const got = pr.what.run && required(q.scope, t.n, [pr.what]).length ? proofs.find(o => o.id !== ICHOR_TSC_ID && o.what.run && proveKey(o.what) === proveKey(pr.what)) : undefined
      return got ? { ...got, id: pr.id, n: t.n, what: pr.what } : pr
    })
    save("task", { ...t, proofs: next })
  }
}

export async function testFailed(p: Project, q: Kept, proofs: Proof[], landing: boolean, newer = false, current = () => true) {
  const bad = proofs.filter(pr => pr.state === "bad")
  const budget = Math.max(400, Math.floor(6_000 / bad.length))
  const texts_ = await Promise.all(bad.map(async pr => await proofText(pr, pr.id === ICHOR_TSC_ID ? 6_000 : budget) || pr.why || "Proof failed."))
  const [parts, files] = await Promise.all([partFiles(p, q), changedFiles(p, q, branchOf(q))])
  const now = fresh(q)
  if (!current() || get("project", p.id)?.archived || now?.state !== q.state || now.reviewTask !== q.reviewTask || now.commit !== q.commit || (!landing && now.judge && needsIchorTypecheck(p))) return
  tellParts(now, proofs)
  const kept = save("quest", { ...now, proofs, ...(newer && { joinedMain: true }) } as Kept) as Kept
  const applied = applyFindings(kept.findings, texts_.map(text => ({ text, weight: "must" as const, was: proofWas(text, kept.findings) })), kept.round, new Set(), !landing)
  repair(kept, texts_, undefined, false, {
    files,
    roundBump: !landing,
    title: landing ? "Repair what broke together with the newest version" : "Repair failing proof",
    findings: applied.findings,
    findingNums: applied.musts.map(m => m.n),
    allNew: applied.musts.every(m => m.isNew),
    tested: true,
    fixes: shareOut(kept, bad.map((pr, i) => ({
      text: texts_[i]!, output: true, sharedCompiler: pr.id === ICHOR_TSC_ID,
      n: pr.id === ICHOR_TSC_ID || checksAll(pr.what.run ?? "") ? undefined : pr.n,
    })), parts),
  })
}

/** Those of a group that seem to have broken the shared test: by their own proofs, and by the files that the output names. */
export async function suspectsOf(proofs: Map<string, Proof[]>, group: Kept[], files: Map<number, string[]>): Promise<Kept[]> {
  const guilty = new Set<number>()
  const owners = group.map(q => ({ n: q.n, files: files.get(q.n) ?? q.files ?? [] }))
  for (const q of group) for (const pr of proofs.get(q.id) ?? []) if (pr.state === "bad") {
    const alike_ = group.filter(o => proofs.get(o.id)?.some(x => proveKey(x.what) === proveKey(pr.what)))
    if (alike_.length === 1) guilty.add(q.n)
    else for (const n of blame(await proofText(pr, 6_000), owners).keys()) if (n) guilty.add(n)
  }
  return group.filter(q => guilty.has(q.n))
}

/** Tests these quests together in a workshop that is held. When it fails, the guilty one is found by files or by halving, and only that one goes back. */
export async function sift(p: Project, on: Server, group: Kept[], quick = false): Promise<void> {
  const same = (q: Kept) => { const now = fresh(q); return !get("project", p.id)?.archived && now?.state === "judging" && !now.judge && now.reviewTask === q.reviewTask && now.commit === q.commit }
  const typecheck = needsIchorTypecheck(p)
  const waitForIds = (q: Kept) => {
    save("quest", { ...fresh(q)!, trying: undefined, provedCommit: undefined, tested: undefined } as Kept)
    wait(fresh(q), "Waiting for matching Git object IDs for TypeScript verification.")
  }
  const ready = group.filter(q => {
    if (!same(q)) return false
    if (!typecheck || sameGitObjectFormat(q.commit)) return true
    waitForIds(q)
    return false
  })
  if (!ready.length) return
  // A clashing rider can have only its passed tip until the lead rejoins main.
  const train = typecheck && ready.length === 1 ? riding(ready[0]!) : []
  const unchanged = (lead: Kept) => {
    const cars = riding(lead)
    return cars.length === train.length && cars.length === (fresh(lead)?.turn?.with?.length ?? 0)
      && train.every(q => cars.some(o => o.id === q.id && o.commit === q.commit && o.passed === q.passed))
  }
  const commits = ready.map(q => `${q.n} ${q.commit}`).join("\n")
  // What one quest is by itself is read anew each time: it costs nothing, and what Ichor makes of it may have changed.
  // Saved joins record only the lead tip, so refresh them when riders are present.
  const was = !train.length && !(ready.length === 1 && ready[0]!.clash) && ready.every(q => q.trying?.commits === commits && q.trying.join === ready[0]!.trying?.join) ? readJoin(ready[0]!.trying!.join) : undefined
  const j = was ?? (ready.length === 1 && ready[0]!.clash ? await ownVersion(p, ready[0]!) : await joinAll(p, ready))
  if (typecheck && (!ready.every(same) || !ready.every(unchanged))) return
  if ("wait" in j) { for (const q of ready) if (same(q)) wait(q, j); return }
  if (typecheck && !sameGitObjectFormat(j.head, j.tree, j.main, ...ready.map(q => q.commit))) {
    for (const q of ready) waitForIds(q)
    return
  }
  if (!was && j.said) for (const q of ready) if (same(q)) save("quest", { ...fresh(q)!, trying: { join: j.said, commits, server: on.id } } as Kept)
  if (was) for (const q of ready) if (same(q) && fresh(q)!.trying && fresh(q)!.trying!.server !== on.id) save("quest", { ...fresh(q)!, trying: { ...fresh(q)!.trying!, server: on.id } } as Kept)
  // It clashes with the main branch: judging() joins it again and finds the same, so it is solved there.
  for (const q of ready) if (j.clash.has(q.n) && same(q)) clashed(p, q, j)
  const inside = ready.filter(q => (j.in.includes(q.n) || j.there.includes(q.n)) && same(q))
  if (!inside.length || (typecheck && inside.length !== j.in.length + j.there.length)) return
  // The saved join goes through the normal workshop queue on the next tick.
  if (quick && j.newer) return
  const nums = inside.map(q => q.n)
  for (const q of inside) {
    const now = fresh(q)!, others = nums.filter(n => n !== q.n)
    move(now, { why: undefined, ...(typecheck && { provedCommit: undefined, tested: undefined }) }, ...closeWait(now), { what: "step", step: "test", server: on.id, ...(others.length && { why: `Together with ${numbers(others)}.` }) })
  }
  // Who rides with it is tested in the same run.
  const lead = inside.length === 1 ? inside[0]! : undefined, cars = lead ? riding(lead) : []
  const current = () => !typecheck || (inside.every(same) && inside.every(unchanged))
  const there = (q: Kept) => typecheck ? current() : cars.includes(q) ? riding(lead!).some(o => o.id === q.id) : same(q)
  const proofs = await proveAll(p, on, [...inside, ...cars], j, there)
  if (!current()) return
  if ("wait" in proofs) { for (const q of inside) if (same(q)) wait(fresh(q), proofs); return }
  const failed = [...inside, ...cars].some(q => proofs.get(q.id)!.some(pr => pr.state === "bad"))
  if (failed && cars.length && same(lead!)) {
    const files = new Map([...j.files, ...cars.map(o => [o.n, o.files ?? []] as const)])
    const out = (await suspectsOf(proofs, [lead!, ...cars], files)).filter(o => o.id !== lead!.id).map(o => o.n)
    if (!current()) return
    if (out.length) return leaveTrain(lead!, out, `The shared test failed over ${numbers(out)}, which left the train.`)
  }
  for (const o of cars) if (!failed && there(o)) save("quest", { ...fresh(o)!, proofs: proofs.get(o.id) } as Kept)
  if (!failed) {
    for (const q of inside) if (same(q)) {
      const got = proofs.get(q.id)!
      tellParts(q, got)
      move(fresh(q)!, { proofs: got, provedCommit: q.commit, trying: undefined, tested: { commit: j.head, base: j.main, tree: j.tree, ...(j.ref && { ref: j.ref }), with: nums }, why: undefined }, { what: "step", step: "start" })
    }
    return
  }
  if (inside.length === 1) { if (same(inside[0]!)) await testFailed(p, fresh(inside[0]!)!, proofs.get(inside[0]!.id)!, false, j.newer, current); return }
  const [likely, others] = halves(inside, await suspectsOf(proofs, inside, j.files))
  if (!current()) return
  // What they said together says nothing about each one yet.
  for (const q of inside) if (same(q)) save("quest", { ...fresh(q)!, proofs: q.proofs, trying: undefined } as Kept)
  await sift(p, on, others, quick)
  await sift(p, on, likely, quick)
}

/** Gives a free workshop to all quests of a workspace that are built and joined, at most TOGETHER_MOST at once. */
export function testTick(p: Project) {
  const now = Date.now()
  const typecheck = needsIchorTypecheck(p)
  const ready = (all("quest") as Kept[]).filter(q =>
    q.project === p.id && q.state === "judging" && !q.judge && !q.short && !!q.commit && (!q.small || q.smallChecked === q.commit) && (!q.moved || !!q.trying || !!q.clash) && !(q.clash && q.passed)
    && (q.provedCommit !== q.commit || (typecheck && (!sameGitObjectFormat(q.commit, q.tested?.commit, q.tested?.tree)
      || !validIchorTypecheck(q.proofs, q.tested?.commit, q.tested?.tree))))
    && !testing.has(q.id) && (fails.get(`test ${q.id}`)?.until ?? 0) <= now && (typecheck || collectQuestProofs(tasksOf(q), q.proofs, q.scope).runWants.length > 0))
    // Nearest to live first: what the Angel has passed (a train above all), then more rounds, then the oldest.
    .sort((a, b) => Number(!!b.small) - Number(!!a.small) || Number(isLeftover(a)) - Number(isLeftover(b)) || (b.turn?.with?.length ?? 0) - (a.turn?.with?.length ?? 0) || Number(!!b.passed) - Number(!!a.passed) || b.round - a.round || a.at - b.at)
  if (!ready.length) return
  // Spread short proofs over eligible workers so an unrelated check cannot hold up every Angel.
  // With one worker, keep batching so a shared check still runs only once.
  const small = typecheck ? [] : ready.filter(q => q.small && !q.joinedMain && !q.trying && !q.clash && !q.turn?.with?.length).slice(0, TOGETHER_MOST)
  const workers = small.length ? lightServers(p).filter((s, i) => i === 0 || (shopOpen(s) && !hot(s))).slice(0, small.length) : []
  if (workers.length) {
    for (const [i, server] of workers.entries()) {
      const batch = small.filter((_, j) => j % workers.length === i)
      const lead = batch[0]!
      for (const q of batch) testing.add(q.id)
      once(`test ${lead.id}`, async () => {
        try { await sift(p, server, batch, true) } finally { for (const q of batch) testing.delete(q.id) }
      }, (why, n) => { if (n < 6) wait(fresh(lead), why); else stuck(fresh(lead) ?? lead, why, "error") })
    }
    return
  }
  // Ichor was started again in the middle of a test: the same quests go on with the same version.
  const going_ = ready.find(q => q.trying)?.trying?.commits
  const same = going_ === undefined ? [] : ready.filter(q => q.trying?.commits === going_)
  const group = same.length && same.length === going_!.split("\n").length ? same
    : ready[0]!.clash || ready[0]!.turn?.with?.length ? [ready[0]!] : ready.filter(q => !q.clash && !q.turn?.with?.length).slice(0, TOGETHER_MOST)
  // A rental can lose the compiler on each restart before it reports a retryable failure.
  // Let owned machines finish measuring, then give one existing workshop up to two minutes to open.
  const lead = group[0]!, previous = lead.trying?.server
  const preferOwned = previous && get("server", previous)?.rented && !lead.turn?.with?.length
    && overdueAngelProof(group, now) && now - (lead.wait?.at ?? now) < 120_000
    && (now - began.from < began.ms || shopServers(p).some(s => !s.rented))
  const shop = landWaits.size && !shopSpare(p) ? undefined : takeShop(p, `Test of ${numbers(group.map(q => q.n))}`, preferOwned ? "own" : undefined, preferOwned ? undefined : previous)
  if (!shop) {
    for (const q of ready) {
      const holding = preferOwned && q.id === lead.id
      if (!holding) shopWaits(p, `Test of quest ${q.n}`)
      wait(q, holding ? { wait: WAIT_SHOP, cause: "room" } : shopWait(p))
    }
    return
  }
  for (const q of group) {
    testing.add(q.id)
    const cur = fresh(q)
    if (cur && (cur.wait || cur.why)) move(cur, { why: undefined }, ...closeWait(cur))
  }
  // The first of them stands for the group when something goes wrong that is nobody's fault, such as a server that is gone.
  once(`test ${lead.id}`, async () => {
    try { await sift(p, shop.server, group) } finally {
      shop.leave()
      for (const q of group) testing.delete(q.id)
    }
  }, (why, n) => { if (n < 6) wait(fresh(lead), why); else stuck(fresh(lead) ?? lead, why, "error") })
}
