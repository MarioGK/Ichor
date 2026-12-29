/** Step 3: finished quests are joined, compiled and tested once, and each fault goes to whom it belongs. */
import { isDeepStrictEqual } from "node:util"
import { available, checkpoints, currentGroup, discoverGroup, prepareEvidence, replaceCompiler, requirements, stillWaiting, type Prepared, type Refresh } from "./review-checkpoint.ts"
import { soloConflict } from "./solo-conflict.ts"
import { joinMainAfterInherited } from "./inherited-failure.ts"
import { releaseDate, overdueWorkshop } from "./release-order.ts"
import { candidateCooling } from "./candidate-backoff.ts"
import { releaseHandoff } from "./release-handoff.ts"
import { keepProgress, keepReleaseProgress, proofLogs, releaseEvidence } from "./proof-progress.ts"
import { proofHandoff } from "../proof-handoff.ts"
import { earlierBuilds, interruptedBuild, interruptedStarts } from "./build-attempt.ts"
import { retryBuild, spareCompiler } from "./build-workers.ts"
import { proveAcross, type ReleaseWorkshop } from "./proof-workers.ts"
import { usable } from "../startup-memory.ts"
import { angelProofMinutes, overdueAngelProof } from "../angel-proof-minutes.ts"
import { joinedChecks, validAdminCoverage } from "../merged-checks.ts"
import { missingReleaseChecks, nativeRelease, needsNativeRelease } from "../release-checks.ts"
import { sharedChecks } from "../shared-checks.ts"
import { proveShared } from "./shared-checks.ts"
import { ICHOR_TSC_ID, needsIchorTypecheck, runIchorTypecheck, sameGitObjectFormat, validIchorTypecheck } from "../ichor-typecheck.ts"
import { isLeftover } from "../leftovers.ts"
import { comparisonMain } from "./comparison-main.ts"
import { git } from "../git.ts"
import { cleanPath } from "../leaders.ts"
import { isMultiRepoQuest, primaryRepo, questTouchedRepos, scopedFile, taskRepo, type WorkspaceRepo } from "../repos.ts"
import type { Wait } from "../models.ts"
import { repairAssignments, type RepairItem } from "./shared-build-repairs.ts"
import { collectQuestProofs, lightServers, mergeQuestProofs, OLD_MAIN, planProveAll, proofText, proveKey } from "../proving.ts"
import { required } from "../proof-scope.ts"
import { wakeEngine } from "../hear.ts"
import { type Shop, began, freeForTest, hot, landWaits, questsWait, shopServers, shopWait, shopWaiting, resumeShop, takeShop, waits as shopWaits } from "../shop.ts"
import { takes } from "../servers.ts"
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
import { combineRepoProofs, repoStateOf, withRepoState } from "./quest-repos.ts"
import { recordFailedChecks } from "../angel-blockers.ts"
import { proofWas, applyFindings } from "./findings.ts"
import { busy, fails, once, rerunQuestIfBusy } from "../quests.ts"

/** Wakes the scheduler when a released workshop can serve queued judging or release work. */
export function wakeShopWaiters() {
  if (landWaits.size > 0 || questsWait() || shopWaiting().length > 0) wakeEngine()
}

/** So many finished quests are compiled and tested together at most: more would make it hard to find the guilty one. */
export const TOGETHER_MOST = 6

export async function changedFiles(p: Project, q: Kept, B: string, repo?: WorkspaceRepo): Promise<string[]> {
  if (!repo && isMultiRepoQuest(p, tasksOf(q), q)) {
    const out: string[] = []
    for (const r of questTouchedRepos(p, tasksOf(q), q)) {
      const ref = repoStateOf(q, r).commit || `origin/${B}`
      const g = await git(p, `git diff --name-only "origin/$MAIN...$REF" 2>/dev/null | sed 's/^/@file /' || true`, { REF: ref }, false, r)
      if (g.ready && g.ok) for (const f of parseFiles(g.out)) out.push(scopedFile(r, f, true))
    }
    if (out.length) return out
    return (q.files ?? []).slice(0, 40)
  }
  const ref = (repo ? repoStateOf(q, repo).commit : q.commit) || `origin/${B}`
  const g = await git(p, `git diff --name-only "origin/$MAIN...$REF" 2>/dev/null | sed 's/^/@file /' || true`, { REF: ref }, false, repo)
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
  const byRepo = new Map<string, { repo: WorkspaceRepo; tasks: KeptTask[] }>()
  for (const t of done) {
    if (!t.commit || !t.base) continue
    const r = taskRepo(p, t)
    const entry = byRepo.get(r.id) ?? { repo: r, tasks: [] }
    entry.tasks.push(t)
    byRepo.set(r.id, entry)
  }
  for (const { repo, tasks: repoTasks } of byRepo.values()) {
    const list = repoTasks.map(t => `${t.n} ${t.base} ${t.commit}`)
    const g = await git(p, `while read -r n b c; do git diff --name-only "$b" "$c" 2>/dev/null | head -300 | sed "s/^/@file $n /" || true; done <<< "$LIST"`, { LIST: list.join("\n") }, false, repo)
    if (g.ready && g.ok) for (const t of repoTasks) {
      const files = [...g.out.matchAll(new RegExp(`^@file ${t.n} (.+)$`, "gm"))].map(m => m[1]!.trim())
      if (files.length) out.set(t.n, files)
    }
  }
  return out
}

export type Fix = { problems: string[]; files?: string[]; repo?: string; owner?: KeptTask }

/** Gives each failure to the one who wrote that part. They all repair at the same time. After two rounds new eyes look at it. */
export function shareOut(q: Kept, items: RepairItem[], parts: Map<number, string[]>): Fix[] {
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
  const allOwners = [...newest.values()].map(t => ({ n: t.n, repo: t.repo, files: [...files.get(t.run!.thread)!] }))
  const biggestOf = (list: typeof allOwners) => [...list].sort((a, b) => b.files.length - a.files.length)[0]!
  const problems = new Map<number, string[]>()
  const give = (n: number, text: string) => problems.set(n, [...(problems.get(n) ?? []), text])
  for (const x of items) {
    const by = x.n === undefined ? undefined : done.find(t => t.n === x.n)
    if (by) { give(newest.get(by.run!.thread)!.n, x.text); continue }
    const tagMatch = /^\[([a-z0-9][a-z0-9._-]{0,63})\]/i.exec(x.text.trim())?.[1]?.toLowerCase()
    const repoFilter = x.repo?.toLowerCase() ?? tagMatch
    const scoped = repoFilter ? allOwners.filter(o => (o.repo ?? "").toLowerCase() === repoFilter) : []
    const owners: Owner[] = scoped.length ? scoped : allOwners
    const biggest = biggestOf(scoped.length ? scoped : allOwners)
    if (!x.output) { give((bestOwner(x.text, owners) ?? biggest).n, x.text); continue }
    // Complete source diagnostics can exceed the general excerpt limits. Use
    // their paths directly so a long line or a CA/RZ error keeps its owner.
    const lines = x.diagnostics ? new Map<number, string[]>() : blame(x.text, owners)
    for (const line of x.diagnostics ?? []) {
      const who = bestOwner(line.slice(0, line.indexOf("(")), owners)?.n ?? 0
      lines.set(who, [...lines.get(who) ?? [], line])
    }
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
  return [...problems].map(([n, list]) => {
    const owner = done.find(t => t.n === n)
    return {
      problems: list, files: allOwners.find(o => o.n === n)?.files.slice(0, 40),
      ...(owner?.repo && { repo: owner.repo }),
      ...(again && { owner }),
    }
  })
}

// --- Tested once, together ---

export const testing = new Set<string>()
export { landWaits }

function proofParts(p: Project, group: Kept[], repo?: WorkspaceRepo) {
  const parts = group.flatMap(q => [q, ...riding(q)]).flatMap(tasksOf)
    .flatMap(t => (!repo || taskRepo(p, t).id === repo.id) && t.state === "done" && t.role !== "repair" && t.base && t.commit && t.base !== t.commit ? [t.commit] : [])
  return [...new Set(parts)].join(" ")
}

export async function joinAll(p: Project, group: Kept[], repo?: WorkspaceRepo): Promise<Joined | Wait> {
  const list = group.map(q => {
    const st = repo ? repoStateOf(q, repo) : undefined
    const commit = st?.commit ?? q.commit
    const land = st?.landing ?? q.landing
    const pending = q.state === "pushing" && land && land.tip === commit ? land : undefined
    return `${q.n} ${commit}` + (pending ? ` ${pending.head} ${pending.base}` : "")
  })
  const date = releaseDate(group)
  const g = await git(p, JOIN_ALL, {
    PROOF_PARTS: proofParts(p, group, repo), LIST: list.join("\n"), LEAD: String(group[0]!.n),
    ...(date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
  }, false, repo)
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
export async function ownVersion(p: Project, q: Kept, repo?: WorkspaceRepo): Promise<Joined | Wait> {
  const commit = (repo ? repoStateOf(q, repo).commit : q.commit)!
  const g = await git(p, OWN, { PROOF_PARTS: proofParts(p, [q], repo), N: String(q.n), COMMIT: commit }, false, repo)
  if (!g.ready) return gitWait(g.err)
  const j = g.ok ? readJoin(g.out) : undefined
  if (!j) throw new Error(`The quest's own version could not be read: ${g.err}`)
  j.said = g.out
  return j
}

/** Resolve the same requirements when planning a release and when validating its receipt immediately before push. */
export function requiredRelease(p: Project, group: Kept[], repo?: WorkspaceRepo) {
  if (!needsNativeRelease(repo ?? p)) return
  const requested = group.flatMap(q => [q, ...riding(q)]).flatMap(q => {
    const current = fresh(q) ?? q
    const tasks = tasksOf(current).filter(t => !repo || taskRepo(p, t).id === repo.id)
    return collectQuestProofs(tasks, current.proofs, current.scope).runWants
  })
  return nativeRelease(repo ?? p, requested)
}

/** Compiles and tests exactly this version, with the proofs of every quest in it. What two quests prove alike runs once. */
export async function proveAll(p: Project, on: Server | undefined, group: Kept[], j: Joined, live: (q: Kept) => boolean, landing = false, repo?: WorkspaceRepo, release?: ReleaseWorkshop): Promise<Wait | Map<string, Proof[]>> {
  const typecheck = (!repo || repo.primary) && needsIchorTypecheck(p)
  if (typecheck && !sameGitObjectFormat(j.head, j.tree, j.main, ...group.map(q => q.commit ?? (q.ride ? q.passed : undefined)))) {
    return { wait: "Waiting for matching Git object IDs for TypeScript verification." }
  }
  const revised = new Set(group.filter(q => !landing && q.reviewTask !== undefined && !q.provedCommit).map(q => q.id))
  const merged = j.newer || group.some(q => q.joinedMain && !q.clash)
  const primId = primaryRepo(p).id
  const quests = await Promise.all(group.map(async q => {
    const now = fresh(q) ?? q
    const allTasks = tasksOf(now)
    const tasks = repo ? allTasks.filter(t => taskRepo(p, t).id === repo.id) : allTasks
    // The independent run must never lend its ID or coverage to a planned command.
    const rawProofs = repo ? now.proofs?.filter(pr => (pr.repo ?? primId) === repo.id) : now.proofs
    const proofs = typecheck ? rawProofs?.filter(pr => pr.id !== ICHOR_TSC_ID) : rawProofs
    const plan = collectQuestProofs(tasks, proofs, now.scope)
    const compare = (!landing || merged) && plan.runWants.some((w, i) => w.before && plan.runBases[i] === OLD_MAIN)
    return { id: q.id, tasks, proofs, scope: now.scope,
      comparisonMain: compare && (!repo || repo.primary) ? await comparisonMain(p, now, tasks, j) : undefined }
  }))
  const native = landing ? requiredRelease(p, group, repo) : undefined
  const checks = joinedChecks(p, !repo || repo.primary, j, !!merged, landing, revised.size ? [] : quests.flatMap(q => q.proofs ?? []))
  const combined = checks.merged
  const batch = planProveAll(quests, {
    forks: j.forks, included: j.included, main: j.main, starts: j.starts, older: j.older, landing,
    mandatory: native ?? checks.mandatory,
    merged: native && combined ? { ...combined, plan: (plan, prior) => native.plan(combined.plan(plan), prior) } : combined,
  })
  const { plans, wants, bases, first, news } = batch
  const byId = new Map(group.map(q => [q.id, q]))
  const share = (proofs?: Proof[]) => new Map(plans.map(({ id, plan, where, had }) => {
    const results = where.map((k, i): Proof => {
      const entry = { id: plan.runIds[i]!, ...(repo && !repo.primary ? { repo: repo.id } : {}), what: plan.runWants[i]! }
      if (typeof k !== "number") return { ...entry, state: k.state, now: k.now }
      return proofs?.[k] ?? { ...entry, state: "runs" }
    })
    return [id, mergeQuestProofs(plan, results, had)] as const
  }))
  let latest: Proof[] = []
  const show = (proofs?: Proof[]) => {
    if (proofs) latest = proofs
    if (repo) return
    const all_ = share(proofs)
    for (const { id, plan, where } of plans) {
      const q = byId.get(id)!
      if (!live(q)) continue
      const current = fresh(q)!
      const progress = all_.get(id)!.map(pr => {
        const index = where[plan.runIds.indexOf(pr.id)]
        if (typeof index !== "number" || revised.has(id) || pr.what.run === freshRun) return pr
        if (native?.timed(pr.what)) return freshChecks.has(index) ? pr : keepReleaseProgress(pr, current.proofs, j, bases[index], native)
        return keepProgress(pr, current.proofs?.find(old => old.id === pr.id), j, bases[index])
      })
      if (retained) progress.push(retained)
      // Other checks in a merged release publish progress independently.
      // Persist each changed member immediately, without saving its unchanged peers.
      if (!isDeepStrictEqual(current.proofs, progress)) save("quest", { ...current, proofs: progress } as Kept)
    }
  }
  const fullMinutes = angelProofMinutes(group, landing)
  const retry = !landing && group.length === 1 ? group[0]?.mainProofRetry : undefined
  const freshRun = retry?.commit === j.head ? retry.run : undefined
  const freshChecks = new Set(plans.flatMap(({ id, where }) => revised.has(id) ? where.filter((i): i is number => typeof i === "number") : []))
  if (native) {
    for (const w of wants) if (w.run && native.timed(w)) fullMinutes.add(w.run)
    const ready = await releaseEvidence(p.id, native, quests, j)
    if (typeof ready !== "boolean") return ready
    if (!ready) {
      for (const [i, what] of wants.entries()) if (native.key(what)) freshChecks.add(i)
    }
  }
  // A missing sibling check still runs. Only a verified solo compiler receipt
  // on this owned workshop can serve the exact release a second time.
  const prior = group[0]!
  const signed = typecheck && landing && !repo && on && !on.rented && group.length === 1 &&
    prior.tested?.commit === j.head && prior.tested.tree === j.tree && prior.tested.base === j.main &&
    validIchorTypecheck(prior.proofs, j.head, j.tree) ? prior.proofs?.find(pr => pr.id === ICHOR_TSC_ID) : undefined
  const retained = signed?.now && signed.now.server === on?.id && await proofLogs(p.id)(signed.now) ? signed : undefined
  show()
  const current = () => group.every(live)
  const dispatch = native && !repo ? releaseHandoff(p, group, j, native, current) : undefined
  const firstQuest = group[0]!
  const staleAlternate = !landing && !repo && on && group.length === 1 && !firstQuest.trying &&
    !firstQuest.turn?.with?.length && !firstQuest.proofs?.some(pr => pr.state === "runs") && !revised.size && !retry
    ? () => spareCompiler(p) : undefined
  const request = { guard: { current, dispatch, staleAlternate }, resumed: quests, comparisons: native?.comparisons, freshChecks, freshRun, quest: group[0]!.id, ...(repo && { repo }), commit: j.head,
    wants, bases, first, previous: quests.flatMap(q => q.proofs ?? []), ...(on && { on }),
    ...(!native && (!on || (!merged && group.every(q => q.small))) && { light: true }),
    most: TEST_MOST.seconds, fullMinutes, ...(j.main && { main: j.main, news }), onUpdate: show }
  // Before the Angel only what was asked for runs. Landing has its own release check.
  const sharing = landing ? undefined : sharedChecks(repo ?? p, wants, bases)
  const solo = sharing && !repo && group.length === 1
  const validOrigin = (server: string, target?: Server) => {
    const q = fresh(firstQuest), s = get("server", server), project = get("project", p.id)
    if (!current() || !q || !project || project.archived || !s?.on || !takes(project, s)) return
    // A rental answers only for itself, and only while it is still the same machine.
    if (target && (target.rented ? server !== target.id || s.rented?.instance !== target.rented.instance : s.rented)) return
    const started = interruptedStarts(q, j)?.get(server)
    if (!started) return
    if (!s.rented) return { quest: q.id, round: q.round, started, ssh: s.ssh }
    const { instance, state, made, from: image } = s.rented
    if (!instance || state !== "awake" || !image || image === "agent37-base" ||
        !Number.isSafeInteger(made) || made <= 0 || made > started ||
        (target?.rented && (made !== target.rented.made || image !== target.rented.from || s.ssh !== target.ssh || s.rented.key !== target.rented.key))) return
    return { quest: q.id, round: q.round, started, ssh: s.ssh, rental: { instance, made, image } }
  }
  const revision = solo && on && !on.rented && !freshRun && revised.has(firstQuest.id)
    ? JSON.stringify([p.id, firstQuest.id, firstQuest.reviewTask, firstQuest.round, j.head, j.tree, j.main,
      on.id, on.ssh, on.agent?.joined, on.agent?.version]) : undefined
  const checkpoint = sharing && !repo ? {
    origin: solo && on ? (server: string) => validOrigin(server, on) : undefined,
    storedOrigin: solo && on ? (server: string) => validOrigin(server) : undefined,
    revision, previous: fresh(firstQuest)?.sharedProgress,
    save: (receipts?: Kept["sharedProgress"]) => {
      const q = fresh(firstQuest)
      if (!q || !group.every(live) || (!q.sharedProgress && !receipts?.length)) return
      save("quest", { ...q, sharedProgress: receipts?.length ? receipts : undefined } as Kept)
    },
  } : undefined
  // A resumed check can already be running remotely. Only its first
  // submission may give back an unstarted command for low memory.
  const alternate = sharing && on?.rented ? staleAlternate : undefined
  const attempt = solo ? interruptedBuild(firstQuest, j, on) : undefined
  const earlier = solo ? earlierBuilds(firstQuest, j, id => get("server", id)) : []
  const sameCheckout = () => {
    if (!current()) return false
    if (!earlier.length) return true
    const now = fresh(firstQuest)
    if (!now || now.trying?.join !== firstQuest.trying?.join) return false
    const starts = interruptedStarts(now, j)
    return !!starts && earlier.every(({ on, started }) => (starts.get(on.id) ?? Infinity) <= started)
  }
  const follow = (server: string) => {
    const now = fresh(firstQuest)
    if (!sameCheckout() || !now?.trying || now.trying.server === server) return
    // Keep the active rental awake and ask that worker first on the next tick.
    move(now, { trying: { ...now.trying, server } }, { what: "step", step: "test", server })
  }
  const guard = { current: sameCheckout, alternate, staleAlternate, attempt, earlier, follow }
  const planned = () => (sharing ? proveShared(p, { ...request, guard }, sharing, j, landWaits.size > 0 && !freeForTest(p), checkpoint)
    : proveAcross(p, request, landWaits.size > 0 && !freeForTest(p), release)).finally(wakeShopWaiters)
  // Both paths use isolated checkouts of this exact commit and the same
  // bounded command queue. Keep the workshop until both have settled.
  const worker = on && (get("server", on.id) ?? on)
  const load = worker?.load
  const overlap = typecheck && worker && load && usable(load, Date.now())
    && load.cores >= 4 && load.freeGb >= 8 && !hot(worker)
    && wants.some(w => w.run?.trim())
  const [result, compiler] = await Promise.allSettled([
    planned(), retained ?? (overlap ? runIchorTypecheck(p, worker!, j.head, j.tree) : undefined),
  ])
  if (result.status === "rejected") throw result.reason
  let res = result.value
  // A workshop cutoff is inconclusive. Retry only the missing commands once, on this same
  // candidate. Never convert a completed check failure into a timeout or excuse a required check.
  if (landing && (!("wait" in res) || res.executionTimeout) && group.every(live)) {
    const got = "wait" in res ? latest : res.proofs
    const indices = missingReleaseChecks(batch, j, native, got, "wait" in res)
    if (indices.length) {
      const replace = (proofs: Proof[]) => {
        const next = got.slice()
        for (const [i, k] of indices.entries()) next[k] = proofs[i]!
        return next
      }
      const again = await proveAcross(p, { ...request, guard: { current }, ...(release && { on: release.current.server }), wants: indices.map(k => wants[k]!), bases: indices.map(k => bases[k]),
        first: [], news: indices.flatMap((k, i) => news.includes(k) ? [i] : []), freshChecks: new Set(indices.keys()),
        onUpdate: proofs => show(replace(proofs)) }, landWaits.size > 0 && !freeForTest(p)).finally(wakeShopWaiters)
      if ("wait" in again && !again.executionTimeout) return again
      const final = "wait" in again ? latest : replace(again.proofs)
      const incomplete = missingReleaseChecks(batch, j, native, final, "wait" in again)
      if (incomplete.length) {
        const reason = "The release check did not finish after two attempts. The reviewed work is safe. Check the workshop before retrying."
        const shared = share(final)
        for (const { id, where } of plans) if (where.some(k => typeof k === "number" && incomplete.includes(k))) {
          const q = byId.get(id)!
          if (live(q)) stuck(fresh(q)!, reason, "send", { tested: undefined, ...(!repo && { proofs: shared.get(id) }) })
        }
        return { wait: reason }
      }
      res = { proofs: final }
    }
  }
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
    for (const proofs of shared.values()) {
      if (!proofs.some(pr => pr.state === "bad") && !validAdminCoverage(proofs, j)) {
        return { wait: "Waiting for administration coverage on the combined commit." }
      }
      proofs.push(check)
    }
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

export async function testFailed(p: Project, q: Kept, proofs: Proof[], landing: boolean, newer = false, current = () => true, repo?: WorkspaceRepo) {
  const bad = proofs.filter(pr => pr.state === "bad")
  const { texts: texts_, items } = await repairAssignments(p, q.commit, bad, repo && !repo.primary ? repo.id : undefined)
  const [parts, files] = await Promise.all([partFiles(p, q), changedFiles(p, q, branchOf(q), repo)])
  const now = fresh(q)
  if (!current() || get("project", p.id)?.archived || now?.state !== q.state || now.reviewTask !== q.reviewTask || now.commit !== q.commit || (!landing && now.judge && needsIchorTypecheck(p))) return
  tellParts(now, proofs)
  const kept = save("quest", { ...now, proofs, ...(newer && { joinedMain: true }) } as Kept) as Kept
  const applied = applyFindings(kept.findings, texts_.map(text => ({ text, weight: "must" as const, was: proofWas(text, kept.findings) })), kept.round, new Set(), !landing)
  if (!repo) recordFailedChecks(applied.findings, bad, texts_, kept.round)
  repair(kept, texts_, undefined, false, {
    files,
    ...(repo && !repo.primary && { repo: repo.id }),
    roundBump: !landing,
    title: landing ? "Repair what broke together with the newest version" : "Repair failing proof",
    findings: applied.findings,
    findingNums: applied.musts.map(m => m.n),
    allNew: applied.musts.every(m => m.isNew),
    tested: true,
    fixes: shareOut(kept, items, parts),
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

async function siftMultiRepo(p: Project, on: Server, q: Kept): Promise<void> {
  const same = (x: Kept) => { const now = fresh(x); return !get("project", p.id)?.archived && now?.state === "judging" && !now.judge && now.reviewTask === x.reviewTask && now.commit === x.commit }
  if (!same(q)) return
  const touched = questTouchedRepos(p, tasksOf(q), q)
  const collected: { repo: WorkspaceRepo; proofs: Proof[] }[] = []
  let nextRepos = { ...(fresh(q)?.repos ?? {}) }
  let primaryTested: Kept["tested"]
  move(fresh(q)!, { why: undefined }, ...closeWait(fresh(q)!), { what: "step", step: "test", server: on.id })
  for (const r of touched) {
    const cur = fresh(q)
    if (!cur || !same(q)) return
    const j = await ownVersion(p, cur, r)
    if (!same(q)) return
    if ("wait" in j) { wait(fresh(q), j); return }
    if (j.clash.has(q.n)) { clashed(p, cur, j, r.id); return }
    const proofs = await proveAll(p, on, [cur], j, same, false, r)
    if (!same(q)) return
    if ("wait" in proofs) { wait(fresh(q), proofs); return }
    const got = proofs.get(q.id) ?? []
    if (got.some(pr => pr.state === "bad")) {
      await testFailed(p, fresh(q)!, got, false, j.newer, () => same(q), r)
      return
    }
    const tested = { commit: j.head, base: j.main, tree: j.tree, ...(j.ref && { ref: j.ref }), with: [q.n] }
    nextRepos = withRepoState(nextRepos, r, { provedCommit: repoStateOf(cur, r).commit, tested })
    if (r.primary || !primaryTested) primaryTested = tested
    collected.push({ repo: r, proofs: got })
  }
  const latest = fresh(q)
  if (!latest || !same(q)) return
  const allProofs = combineRepoProofs(collected)
  tellParts(latest, allProofs)
  if (move(latest, { proofs: allProofs, provedCommit: latest.commit, reviewCheckpoint: undefined, repos: nextRepos, trying: undefined, ...(primaryTested && { tested: primaryTested }), why: undefined }, { what: "step", step: "start" })) rerunQuestIfBusy(latest.id)
}

/** Tests these quests together in a workshop that is held. When it fails, the guilty one is found by files or by halving, and only that one goes back. */
export async function sift(p: Project, on: Server, group: Kept[], quick = false): Promise<void> {
  if (group.length === 1 && isMultiRepoQuest(p, tasksOf(group[0]!), group[0]!)) {
    return siftMultiRepo(p, on, group[0]!)
  }
  const same = (q: Kept) => {
    const now = fresh(q)
    // A reply from a former worker cannot replace a new owner decision with a room wait.
    return !get("project", p.id)?.archived && now?.state === "judging" && !now.judge && now.reviewTask === q.reviewTask &&
      now.commit === q.commit && (!now.wait?.owner || (!!q.wait?.owner && now.wait.n === q.wait.n && now.wait.key === q.wait.key))
  }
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
  const revisions = new Map((typecheck ? [...ready, ...train] : []).map(q => [q.id, requirements(p, q)]))
  const unchanged = (lead: Kept) => {
    const project = get("project", p.id)
    if (!project || requirements(project, fresh(lead)!) !== revisions.get(lead.id)) return false
    const cars = riding(lead)
    return cars.length === train.length && cars.length === (fresh(lead)?.turn?.with?.length ?? 0)
      && train.every(q => cars.some(o => o.id === q.id && o.commit === q.commit && o.passed === q.passed && requirements(project, o) === revisions.get(o.id)))
  }
  const commits = ready.map(q => `${q.n} ${q.commit}`).join("\n")
  // Each quest is verified independently on its own branch before Angel review;
  // land() merges with main and checks the combined release commit before push.
  const soloOwn = ready.length === 1 && !train.length
  const savedJoin = soloOwn
    ? (ready[0]!.trying?.commits === commits ? readJoin(ready[0]!.trying!.join) : undefined)
    : (!train.length && ready.every(q => q.trying?.commits === commits && q.trying.join === ready[0]!.trying?.join) ? readJoin(ready[0]!.trying!.join) : undefined)
  const was = soloOwn ? (savedJoin && savedJoin.head === ready[0]!.commit && !savedJoin.ref ? savedJoin : undefined) : savedJoin
  const j = was ?? (soloOwn ? await ownVersion(p, ready[0]!) : await joinAll(p, ready))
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
    move(now, { why: undefined, ...(typecheck && { provedCommit: undefined, tested: undefined, reviewCheckpoint: undefined }) }, ...closeWait(now), { what: "step", step: "test", server: on.id, ...(others.length && { why: `Together with ${numbers(others)}.` }) })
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
    const tested = { commit: j.head, base: j.main, tree: j.tree, ...(j.ref && { ref: j.ref }), with: nums }
    const verified = inside.filter(same).map(q => {
      const got = proofs.get(q.id)!
      tellParts(q, got)
      return { ...fresh(q)!, proofs: got, provedCommit: q.commit, trying: undefined, tested }
    })
    const order = lead?.turn?.with ?? []
    const riders = typecheck ? cars.map(o => fresh(o)!).sort((a, b) => order.indexOf(a.n) - order.indexOf(b.n)) : []
    const saved = typecheck ? checkpoints(p, verified, riders) : undefined
    for (const q of verified) {
      if (move(q, { proofs: q.proofs, provedCommit: q.commit, trying: undefined, tested,
        reviewCheckpoint: saved?.get(q.id), why: undefined }, { what: "step", step: "start" })) rerunQuestIfBusy(q.id)
    }
    return
  }
  if (lead && !cars.length && same(lead) && await joinMainAfterInherited(p, fresh(lead)!, proofs.get(lead.id)!, () => same(lead) && current())) return
  if (inside.length === 1) { if (same(inside[0]!)) await testFailed(p, fresh(inside[0]!)!, proofs.get(inside[0]!.id)!, false, j.newer, current); return }
  const [likely, others] = halves(inside, await suspectsOf(proofs, inside, j.files))
  if (!current()) return
  // What they said together says nothing about each one yet.
  for (const q of inside) if (same(q)) save("quest", { ...fresh(q)!, proofs: q.proofs, trying: undefined } as Kept)
  await sift(p, on, others, quick)
  await sift(p, on, likely, quick)
}

async function refresh(p: Project, on: Server, batch: Refresh, prepared: Prepared) {
  const { commit, tree } = batch.tested
  const current = () => prepared.work === batch.work && prepared.intact() &&
    batch.inside.every(o => testing.has(o.id)) && !batch.riders.some(o => testing.has(o.id)) ? stillWaiting(batch) : undefined
  const invalidate = () => {
    for (const q of current()?.inside ?? []) move(q, { tested: undefined, provedCommit: undefined, reviewCheckpoint: undefined })
  }
  if (!current()) return
  const check = await runIchorTypecheck(p, on, commit, tree)
  if (!current()) return
  if ("wait" in check) {
    if (check.missingCandidate) return invalidate()
    for (const q of current()?.inside ?? []) if (!q.wait) wait(q, check)
    return
  }
  if (check.now?.requested !== commit || check.now.commit !== commit || check.now.tree !== tree) return
  const retained = await available(batch)
  if (!retained) return retained === false ? invalidate() : undefined
  const latest = current()
  if (!latest) return
  const { inside, riders } = latest
  if (check.state === "bad") {
    const members = [...inside, ...riders]
    const proofs = new Map(members.map(q => [q.id, replaceCompiler(q, check).proofs]))
    const lead = inside[0]!
    if (members.length > 1) {
      const suspects = await suspectsOf(proofs, members, new Map())
      if (!current()) return
      const out = riders.filter(q => suspects.includes(q)).map(q => q.n)
      if (out.length) return leaveTrain(lead, out, `The shared test failed over ${numbers(out)}, which left the train.`)
      if (inside.length > 1) {
        const [likely, others] = halves(inside, suspects)
        invalidate()
        await sift(p, on, others)
        await sift(p, on, likely)
        return
      }
    }
    return testFailed(p, lead, proofs.get(lead.id)!, false, false, () => !!current())
  }
  if (!validIchorTypecheck([check], commit, tree)) return
  for (const q of [...inside, ...riders]) if (move(q, replaceCompiler(q, check))) rerunQuestIfBusy(q.id)
}

// Fetch before taking a workshop. On completion run the same priority and
// capacity checks again, including any intervening release reservations.
function prepareRefresh(batch: Refresh) {
  const key = `review proof ${batch.work}`
  if (busy.has(key)) return
  once(key, async () => {
    let ready: Prepared | undefined
    try {
      const result = await prepareEvidence(batch)
      const latest = currentGroup(batch, false, true)
      if (!latest || !latest.inside.every(o => testing.has(o.id) && !o.judge && !o.resuming) ||
          latest.riders.some(o => testing.has(o.id))) return
      if (result.status === "invalid" && result.intact()) {
        for (const q of latest.inside) move(q, { tested: undefined, provedCommit: undefined, reviewCheckpoint: undefined })
        return
      }
      if (result.status === "ready" && result.intact() && stillWaiting(batch)) ready = result
    } finally {
      for (const q of batch.inside) testing.delete(q.id)
    }
    const project = get("project", batch.inside[0]!.project)
    if (ready && project && !project.archived) schedule(project, ready)
    else wakeShopWaiters()
  }, () => {})
  if (busy.has(key)) for (const q of batch.inside) testing.add(q.id)
}

/** Gives free workshops to built quests in `judging`, one quest per branch so unrelated quests and main deploys never hold each other up. */
export function testTick(p: Project) {
  const project = get("project", p.id)
  if (project && !project.archived) schedule(project)
}

function schedule(p: Project, prepared?: Prepared) {
  const now = Date.now()
  const typecheck = needsIchorTypecheck(p)
  const refreshes = new Map<string, Refresh>()
  const needsRefresh = (q: Kept) => {
    if (!typecheck || !q.reviewCheckpoint || isMultiRepoQuest(p, tasksOf(q), q) || validIchorTypecheck(q.proofs, q.tested?.commit, q.tested?.tree)) return false
    const batch = discoverGroup(q, false)
    if (!batch) return false
    refreshes.set(q.id, batch)
    return true
  }
  const ready = (all("quest") as Kept[]).filter(q =>
    q.project === p.id && q.state === "judging" && !q.judge && !q.short && !!q.commit && (!q.small || q.smallChecked === q.commit) && !(q.clash && q.passed)
    && !soloConflict(p, q) && (q.provedCommit !== q.commit || (typecheck && (!sameGitObjectFormat(q.commit, q.tested?.commit, q.tested?.tree)
      || !validIchorTypecheck(q.proofs, q.tested?.commit, q.tested?.tree))))
    && !testing.has(q.id) && (fails.get(`test ${q.id}`)?.until ?? 0) <= now && (typecheck || collectQuestProofs(tasksOf(q), q.proofs, q.scope).runWants.length > 0))
    // Overdue workshop waits come first, then small changes and later review rounds.
    .sort((a, b) => overdueWorkshop(a, now) - overdueWorkshop(b, now) || Number(!!b.small) - Number(!!a.small) || Number(isLeftover(a)) - Number(isLeftover(b)) || (b.turn?.with?.length ?? 0) - (a.turn?.with?.length ?? 0) || Number(!!b.passed) - Number(!!a.passed) || b.round - a.round || a.at - b.at)
  if (!ready.length) return
  for (const q of ready) needsRefresh(q)
  // A quest waiting for its original worker must not stall other workshops.
  const holding = new Set<string>()
  const started = new Set<string>()
  const early = now - began.from < began.ms
  let restartWait = false
  const batches: Kept[][] = ready.filter(q => !refreshes.has(q.id)).map(q => [q])
  const rank = new Map(ready.map((q, i) => [q.id, i]))
  const seen = new Set<string>()
  for (const q of ready) {
    const batch = refreshes.get(q.id)
    if (!batch || seen.has(batch.checkpoint.group) || !batch.inside.every(o => refreshes.has(o.id))) continue
    seen.add(batch.checkpoint.group)
    const index = batches.findIndex(group => (!group[0]!.trying || overdueWorkshop(q, now) < overdueWorkshop(group[0]!, now)) &&
      group.every(o => (rank.get(o.id) ?? -1) > rank.get(q.id)!))
    batches.splice(index < 0 ? batches.length : index, 0, batch.inside)
  }
  for (const group of batches) {
    const lead = group[0]!
    const soloCommits = `${lead.n} ${lead.commit}`
    const previous = group.length === 1 && lead.trying?.commits === soloCommits ? lead.trying.server : undefined
    // Give an overdue Angel retry up to two minutes for an owned workshop.
    const preferOwned = previous && get("server", previous)?.rented && !lead.turn?.with?.length
      && overdueAngelProof(group, now) && now - (lead.wait?.at ?? now) < 120_000
      && (early || shopServers(p).some(s => !s.rented))
    const batch = refreshes.get(lead.id)
    if (batch && batch.work !== prepared?.work && freeForTest(p)) {
      if (!prepared && !batch.riders.some(o => testing.has(o.id))) prepareRefresh(batch)
      for (const q of group) holding.add(q.id)
      continue
    }
    const label = `Test of ${numbers(group.map(q => q.n))}`
    const retry = previous && !preferOwned && !lead.turn?.with?.length && !batch ? retryBuild(p, lead, previous, label) : undefined
    // An explicit lock report can outlive the initial controller grace.
    // Keep waiting for that result without blocking independent quests.
    const locked = previous && !preferOwned && !batch && !lead.turn?.with?.length &&
      proofHandoff(lead, get("server", previous), now, began) === "locked"
    if (!locked && group.length === 1 && candidateCooling(lead, now)) { holding.add(lead.id); continue }
    const shop = locked ? resumeShop(p, label, previous) : retry ?? takeShop(p, label, preferOwned ? "own" : undefined, preferOwned ? undefined : previous)
    if (shop) {
      for (const q of group) started.add(q.id)
      startBatch(p, group, shop, batch, prepared)
      continue
    }
    if (locked) { holding.add(lead.id); continue }
    if (preferOwned) {
      holding.add(lead.id)
      wait(lead, { wait: WAIT_SHOP, cause: "room" })
    } else if (!early) {
      // With no restart preference left, the same workshops serve every quest.
      break
    } else if (previous && all("server").some(s => s.id === previous && s.on && takes(p, s) && (!s.rented || s.rented.state === "awake"))) {
      restartWait = true
    }
  }
  const reason: Wait = restartWait ? { wait: WAIT_SHOP, cause: "room" } : shopWait(p)
  for (const q of ready) if (!started.has(q.id) && !holding.has(q.id)) {
    shopWaits(p, `Test of quest ${q.n}`)
    if (!refreshes.has(q.id) || !q.wait) wait(q, reason)
  }
}

function startBatch(p: Project, group: Kept[], shop: Shop, batch?: Refresh, prepared?: Prepared) {
  const lead = group[0]!
  const key = `test ${lead.id}`
  if (busy.has(key)) { shop.leave(); return }
  once(key, async () => {
    try {
      if (!batch) await sift(p, shop.server, group)
      else if (prepared) await refresh(p, shop.server, batch, prepared)
    } finally {
      shop.leave()
      for (const q of group) testing.delete(q.id)
      wakeShopWaiters()
    }
  }, (why, n) => {
    if (batch && !stillWaiting(batch)) return
    if (n < 6) wait(fresh(lead), why)
    else stuck(fresh(lead) ?? lead, why, "error")
  })
  if (!busy.has(key)) { shop.leave(); return }
  for (const q of group) {
    testing.add(q.id)
    const cur = fresh(q)
    if (!batch && cur && (cur.wait || cur.why)) move(cur, { why: undefined }, ...closeWait(cur))
  }
}
