/** A checkpoint identifies work that may be recompiled. It is never a compiler receipt. */
import { createHash } from "node:crypto"
import { ICHOR_TSC_ID, needsIchorTypecheck, sameGitObjectFormat, validIchorTypecheck } from "../ichor-typecheck.ts"
import { read } from "../media.ts"
import { checksAll, collectQuestProofs, OLD_MAIN, proveKey } from "../proof-comparison.ts"
import { canReuseCachedRun, verdict } from "../proof-evidence.ts"
import { required } from "../proof-scope.ts"
import { proofCachePrefix, proofShell } from "../proof-shell.ts"
import { isMultiRepoQuest } from "../repos.ts"
import { all, get, lookupMedia } from "../store.ts"
import type { Media, Project, Proof, ProofRun } from "../types.ts"
import { fresh, tasksOf, type Kept } from "./kept.ts"

// Object field order can change in storage. Array order (especially the join order) matters.
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex")
}

export function requirements(p: Project, q: Kept) {
  const tasks = tasksOf(q)
  return digest([
    p.id, p.url, p.branch, p.repos, p.after?.run, q.project, q.id, q.n, q.round, q.reviewTask,
    q.reviewAddition, q.goal, q.wish, q.better, q.plan, q.small, q.smallChecked, q.commit, q.tip, q.base, q.joinedMain,
    q.turn?.with, q.turn?.before, q.ride, q.ride ? q.passed : undefined, q.mainProofRetry, q.onto,
    q.repos && Object.entries(q.repos).sort(([a], [b]) => a.localeCompare(b)).map(([id, r]) => [id, r.commit, r.base, r.tip]),
    q.scope?.planned, q.scope?.retired, q.scope?.tasks,
    tasks.map(t => [t.id, t.n, t.role, t.title, t.brief, t.done_means, t.state, t.repo, t.base, t.commit, t.repos,
      required(q.scope, t.n, t.prove ?? []), required(q.scope, t.n, t.proofs?.map(pr => pr.what) ?? [])]),
  ])
}

type Tested = NonNullable<Kept["tested"]>
const ordinary = (q: Kept) => q.proofs?.filter(pr => pr.id !== ICHOR_TSC_ID) ?? []
const compiler = (q: Kept) => q.proofs?.filter(pr => pr.id === ICHOR_TSC_ID) ?? []

function reusable(pr: Proof, t: Tested) {
  const { what, now, before } = pr
  if (pr.state === "bad" || pr.state === "runs") return false
  if (!what.run) return what.picture ? !!pr.shot : !!what.page && pr.status !== undefined && pr.status >= 200 && pr.status < 300
  // startFirst explicitly defers the full suite to after delivery.
  if (pr.state === "waits") return checksAll(what.run) && !now && !before && pr.why === "It runs as soon as this is live."
  if (pr.state !== "ok" || !now || verdict(what, now, before).state !== "ok") return false
  const prefix = proofCachePrefix(proofShell(what.run))
  const valid = (run: ProofRun) => run.out && run.key && run.key.startsWith(prefix) && run.comparisonMain === t.base &&
    run.requested === run.commit && sameGitObjectFormat(t.commit, run.commit, run.tree)
  if (!valid(now) || now.commit !== t.commit || !canReuseCachedRun(now, {
    role: "now", tree: t.tree, files: [], expectedExit: what.exit,
  })) return false
  if (!before) return !what.before
  return !!what.before && valid(before) && before.from === t.commit && before.commit !== t.commit &&
    canReuseCachedRun(before, { role: "before", tree: before.tree, files: before.files ?? [], expectedExit: what.exit }) &&
    before.files!.every(f => sameGitObjectFormat(t.commit, f.blob))
}

function identity(p: Project, q: Kept, t: Tested, discover = false) {
  if (!Array.isArray(q.proofs) || q.proofs.some(pr => !pr?.what)) return
  const tasks = tasksOf(q), proofs = ordinary(q)
  if (q.project !== p.id || isMultiRepoQuest(p, tasks, q) || q.short || q.unjoin || q.trying ||
      !sameGitObjectFormat(t.commit, t.tree, t.base, q.commit ?? q.passed) ||
      new Set(proofs.map(pr => pr.id)).size !== proofs.length || !proofs.every(pr => reusable(pr, t))) return
  for (const pr of proofs) {
    for (const id of [pr.now?.out, pr.before?.out, pr.shot]) {
      if (id === undefined) continue
      if (typeof id !== "string" || !/^\w+$/.test(id)) return
      if (!discover) {
        const doc = get("media", id)
        if (!doc || doc.id !== id || doc.project !== p.id) return
      }
    }
  }
  const plan = collectQuestProofs(tasks, proofs, q.scope)
  for (const e of plan.entries) {
    const got = proofs.find(pr => pr.id === e.id)
    if (!got || proveKey(got.what, got.n) !== proveKey(e.what, e.n) || (e.what.before && !got.what.before)) return
    if (got.before && e.base && e.base !== OLD_MAIN && got.before.commit !== e.base) return
  }
  return digest([requirements(p, q), t, plan.entries, proofs, proofs.map(pr => pr.what.run && proofShell(pr.what.run))])
}

export type ReviewCheckpoint = { version: 1; local: string; group: string; receipt: string }

// Called only by sift, with the actual successful participants, before publishing them.
export function checkpoints(p: Project, inside: Kept[], riders: Kept[]): Map<string, ReviewCheckpoint> {
  const result = new Map<string, ReviewCheckpoint>()
  const t = inside[0]?.tested
  if (!t || !needsIchorTypecheck(p) || digest(t.with) !== digest(inside.map(q => q.n))) return result
  if (inside.some(q => !q.commit || q.commit !== q.provedCommit || digest(q.tested ?? null) !== digest(t)) ||
      digest(inside.flatMap(q => q.turn?.with ?? [])) !== digest(riders.map(q => q.n)) ||
      riders.some(q => !q.passed || q.ride !== inside[0]!.n)) return result
  const members = [...inside, ...riders]
  if (new Set(members.map(q => q.n)).size !== members.length ||
      !members.every(q => validIchorTypecheck(q.proofs, t.commit, t.tree) && digest(compiler(q)) === digest(compiler(inside[0]!)))) return result
  const ids = members.map(q => identity(p, q, t))
  if (ids.some(id => !id)) return result
  const group = digest(ids)
  for (const [i, q] of inside.entries()) result.set(q.id, {
    version: 1, local: ids[i]!, group, receipt: digest(compiler(q)),
  })
  return result
}

function matchesCheckpoint(q: Kept, discover: boolean) {
  const c = q.reviewCheckpoint, p = get("project", q.project)
  return !!p && !p.archived && Array.isArray(q.proofs) && q.proofs.every(pr => !!pr?.what) && !!q.tested && !!q.commit && q.provedCommit === q.commit &&
    c?.version === 1 && !!c.local && c.receipt === digest(compiler(q)) && c.local === identity(p, q, q.tested, discover)
}

/** Resolve immutable membership independently of queue priority. Never reconstruct a
 * checkpoint from a stale receipt or borrow one from a sibling. */
function checkedGroup(q: Kept, reviewing: boolean, discover = false) {
  const t = q.tested, c = q.reviewCheckpoint, p = get("project", q.project)
  if (!p || !needsIchorTypecheck(p) || !matchesCheckpoint(q, discover) || !c || !t || !Array.isArray(t.with) || !t.with.includes(q.n)) return
  const quests = (all("quest") as Kept[]).filter(o => o.project === p.id)
  const inside: Kept[] = [], riders: Kept[] = []
  if (q.turn?.with !== undefined && !Array.isArray(q.turn.with)) return
  const nums = [...t.with, ...(q.turn?.with ?? [])]
  if (new Set(nums).size !== nums.length || (t.with.length > 1 && nums.length !== t.with.length)) return
  for (const n of nums) {
    const found = quests.filter(o => o.n === n)
    const o = found[0]
    if (!o || found.length !== 1) return
    // A sibling that already passed can still corroborate the original checkout,
    // but must never be enlisted in a new worker job.
    if (o.state !== "judging" && !(reviewing && o.passed === o.commit && (o.state === "push?" || o.state === "pushing"))) return
    if (t.with.includes(n)) {
      if (o.ride || !matchesCheckpoint(o, discover) || o.reviewCheckpoint?.group !== c.group ||
          o.reviewCheckpoint.receipt !== c.receipt || digest(o.tested) !== digest(t)) return
      inside.push(o)
    } else {
      if (!Array.isArray(o.proofs) || !o.proofs.every(pr => !!pr?.what) || !o.passed || o.ride !== q.n || o.judge || digest(compiler(o)) !== c.receipt) return
      riders.push(o)
    }
  }
  const ids = [...inside.map(o => o.reviewCheckpoint!.local), ...riders.map(o => identity(p, o, t, discover))]
  if (!inside.some(o => o.id === q.id) || ids.some(id => !id) || digest(ids) !== c.group) return
  // Unlike the persisted group, this identity also binds the live decisions
  // that may change while the store or compiler is answering.
  const work = digest([p.id, p.rule, p.servers, p.models, p.allowed, p.routing, p.teach, p.fallback, p.push,
    c.group, c.receipt, [...inside, ...riders].map(o =>
    [o.id, o.state, o.starts, o.judge, o.passed, o.reviewCheckpoint, o.resuming, o.undo, o.clash, o.words, o.godNote])])
  return { inside, riders, tested: t, checkpoint: c, work }
}

// Discovery is only permission to fetch evidence. It never admits a review.
export const discoverGroup = (q: Kept, reviewing: boolean) => checkedGroup(q, reviewing, true)
export const refreshGroup = (q: Kept) => checkedGroup(q, false)
export const matchesReviewGroup = (q: Kept) => !!checkedGroup(q, true)

export type Refresh = NonNullable<ReturnType<typeof refreshGroup>>

export function currentGroup(batch: Refresh, reviewing: boolean, discover = false) {
  const lead = fresh(batch.inside[0]!)
  const current = lead && checkedGroup(lead, reviewing, discover)
  return current?.work === batch.work ? current : undefined
}

export function stillWaiting(batch: Refresh) {
  const current = currentGroup(batch, false)
  return current?.inside.every(o => !o.judge && !o.resuming &&
    !validIchorTypecheck(o.proofs, current.tested.commit, current.tested.tree)) ? current : undefined
}

export type Prepared = { status: "ready"; work: string; intact: () => boolean }
type Preparation = Prepared | { status: "invalid"; intact: () => boolean } | { status: "unavailable" | "stale" }
const preparing = new Map<string, Promise<Preparation>>()

async function loadEvidence(batch: Refresh): Promise<Preparation> {
  const ids = new Set([...batch.inside, ...batch.riders].flatMap(q => ordinary(q).flatMap(pr =>
    [pr.now?.out, pr.before?.out, pr.shot].filter((id): id is string => id !== undefined))))
  const docs = new Map<string, Media>()
  const intact = () => [...docs].every(([id, doc]) => get("media", id) === doc)
  const current = () => intact() && currentGroup(batch, true, true)
  const project = batch.inside[0]!.project
  try {
    for (const id of ids) {
      if (!current()) return { status: "stale" }
      const result = await lookupMedia(id)
      if (!current()) return { status: "stale" }
      if (result.status === "unavailable") return { status: "unavailable" }
      if (result.status !== "found") return { status: "invalid", intact: () => intact() && !get("media", id) }
      const doc = result.doc
      docs.set(id, doc)
      if (!intact()) return { status: "stale" }
      if (doc.id !== id || doc.project !== project || !Number.isSafeInteger(doc.size) || doc.size <= 0 ||
          typeof doc.type !== "string" || !doc.type || typeof doc.name !== "string" || !doc.name ||
          typeof doc.by !== "string" || !Number.isFinite(doc.at)) return { status: "invalid", intact }
      const media = await read(id)
      if (!current()) return { status: "stale" }
      if (!media || media.doc !== doc || media.bytes.length !== doc.size) return { status: "invalid", intact }
    }
  } catch {
    return { status: current() ? "unavailable" : "stale" }
  }
  return currentGroup(batch, true) ? { status: "ready", work: batch.work, intact } : { status: "stale" }
}

export function prepareEvidence(batch: Refresh): Promise<Preparation> {
  const active = preparing.get(batch.work)
  if (active) return active
  const job = loadEvidence(batch).finally(() => preparing.delete(batch.work))
  preparing.set(batch.work, job)
  return job
}

export async function available(batch: Refresh) {
  const result = await prepareEvidence(batch)
  if (result.status === "invalid" && result.intact() && currentGroup(batch, true, true)) return false
  if (result.status === "ready" && result.intact() && currentGroup(batch, true)) return true
  return undefined
}

export function replaceCompiler(q: Kept, check: Proof) {
  return {
    proofs: q.proofs!.map(pr => pr.id === ICHOR_TSC_ID ? check : pr),
    reviewCheckpoint: q.reviewCheckpoint && { ...q.reviewCheckpoint, receipt: digest([check]) },
  }
}
