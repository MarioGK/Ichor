/** An unrelated change must exercise the administration contract before it can ship. */
import assert from "node:assert/strict"
import { collectQuestProofs, mergeQuestProofs, planProveAll } from "../../src/proof-comparison.ts"
import type { Project, Proof, Task } from "../../src/types.ts"

const guard = "bun deploy/tests/admin-coverage.ts"
const starts = "bun deploy/starts.ts"
const suite = "bun run check"
const task: Task = { id: "one-1", quest: "one", title: "Readme", brief: "Fix spelling", n: 1,
  state: "done", role: "builder", files: ["README.md"], prove: [], tries: 1, after: [] }
const j = { head: "a".repeat(40), tree: "b".repeat(40), main: "c".repeat(40),
  starts, checks: [suite], checkScript: "bun deploy/check.ts" }
const checks = await import("../../src/merged-checks.ts")
// Keep the historical comparison on the existing planner, before using any new API.
const first = checks.mergedPlan(collectQuestProofs([task]), starts, false, j.checks, undefined, j.checkScript, true)
assert.deepEqual(first.runWants.map(w => w.run), [starts, guard], "missing pre-release administration coverage")

const p = { url: process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor" } as Project
const other = { ...p, url: "https://example.invalid/another.git" }
const now = { key: "run", requested: j.head, commit: j.head, tree: j.tree, comparisonMain: j.main,
  code: 0, last: "", server: "worker", ms: 1, at: 1 }
const good: Proof = { id: "P1", what: { run: guard }, state: "ok", now }
const empty = { id: "one", tasks: [task] }
const explicit = { id: "two", tasks: [{ ...task, prove: [{ run: guard, minutes: 2 }] }] }
for (const landing of [false, true]) for (const merged of [false, true]) {
  const batch = (proofs: Proof[] = [], project = p, primary = true, candidate = j) =>
    planProveAll([{ ...empty, proofs }, explicit], { ...candidate, landing,
      ...checks.joinedChecks(project, primary, candidate, merged, landing, proofs) })
  const plan = batch()
  assert.deepEqual(plan.wants.map(w => w.run), [starts, guard])
  assert.deepEqual(plan.news, [1], "a failure on main cannot excuse a broken guard")
  for (const member of plan.plans) {
    assert.deepEqual(member.where, [0, 1])
    assert.deepEqual(member.plan.entries.filter(e => e.after).map(e => e.what.run), merged ? [suite] : [])
  }
  const single = (project: Project, primary: boolean, startup?: string) => {
    const candidate = { ...j, starts: startup }
    return planProveAll([empty], { ...candidate, landing,
      ...checks.joinedChecks(project, primary, candidate, merged, landing, []) }).wants.map(w => w.run)
  }
  assert.deepEqual(single(p, true, starts), [starts, guard])
  assert.deepEqual(single(p, true), merged ? [guard, suite] : [guard])
  for (const runs of [single(other, true, starts), single(p, false, starts)])
    assert.deepEqual(runs, merged ? [starts, suite] : [starts])
  const special = planProveAll([{ ...empty, tasks: [{ ...task, prove: [
    { run: guard, exit: 1 }, { run: "bun repair.ts", before: true },
    { run: "bun run ./deploy/tests/admin-coverage.ts" },
  ] }] }], { ...j, landing, ...checks.joinedChecks(p, true, j, merged, landing, []) })
  assert.equal(special.wants.filter(w => w.run?.endsWith("admin-coverage.ts") && !w.exit).length, 1)
  if (!landing) assert(special.wants.some(w => w.run === guard && w.exit === 1))
  if (merged || !landing) assert(special.wants.some(w => w.run === "bun repair.ts" && w.before))
  if (!merged) continue
  assert.deepEqual(batch([good]).wants.map(w => w.run), [starts])
  for (const changed of [{ head: j.tree }, { tree: j.main }, { main: j.head }])
    assert.deepEqual(batch([good], p, true, { ...j, ...changed }).wants.map(w => w.run), [starts, guard])
  const invalid: Proof[] = [
    { ...good, state: "bad" }, { ...good, state: "waits" }, { ...good, now: undefined },
    { ...good, repo: "secondary" }, { ...good, what: { run: guard, exit: 1 } },
    ...[{ code: 1 }, { late: true }, { error: "offline" }, { requested: j.main }, { key: "" }]
      .map(change => ({ ...good, now: { ...now, ...change } })),
  ]
  for (const pr of invalid) {
    assert(!checks.validAdminCoverage([pr], j))
    assert.deepEqual(batch([pr]).wants.map(w => w.run), [starts, guard])
  }
  assert(!checks.validAdminCoverage([], j))
  assert(checks.validAdminCoverage([good], j))
  assert.deepEqual(batch([good, invalid[0]!]).wants.map(w => w.run), [starts, guard])
}
console.log("Review and landing require one administration check per Ichor candidate, including unrelated batches.")

const commands = [
  "bun deploy/tests/capability-audit.ts",
  "bun deploy/tests/admin-writers.ts",
  "bun deploy/tests/capability-contract.ts",
  "bun deploy/tests/admin-discovery-counts.ts && bun deploy/tests/god-admin-discovery.ts && bun deploy/tests/ichor-mcp-catalog.ts",
]
const declared = commands.map(run => ({ run }))
const inventory = { id: "inventory", tasks: [{ ...task, prove: [...declared, { run: suite }] }] }
const joined = { ...j, head: "d".repeat(40), tree: "e".repeat(40), main: "f".repeat(40) }
function schedule(candidate: typeof j, landing: boolean, previous: Proof[] = [], merged = landing) {
  return planProveAll([{ ...inventory, proofs: previous }, empty], { ...candidate, landing,
    ...checks.joinedChecks(p, true, candidate, merged, landing, previous) })
}

function completed(candidate: typeof j, landing: boolean, previous: Proof[] = []) {
  const batch = schedule(candidate, landing, previous)
  const member = batch.plans[0]!
  assert.deepEqual(member.plan.runWants.map(w => w.run), [starts, ...commands, guard],
    "landing must restore declared administration checks alongside the guard")
  assert.deepEqual(batch.plans[1]!.plan.runWants.map(w => w.run), [starts, guard])
  assert.deepEqual(member.plan.entries.filter(e => e.after).map(e => e.what.run), [suite])
  assert.deepEqual(batch.wants.map(w => w.run), [starts, ...commands, guard])
  if (landing) assert.deepEqual(batch.news.map(i => batch.wants[i]!.run), [...commands, guard])
  const results = member.where.map((index): Proof => {
    assert(typeof index === "number")
    const what = batch.wants[index]!
    return { id: String(index), what, state: "ok", now: {
      ...now, requested: candidate.head, commit: candidate.head, tree: candidate.tree, comparisonMain: candidate.main,
      key: candidate.head + index, last: candidate.head + " " + what.run,
    } }
  })
  return mergeQuestProofs(member.plan, results, previous)
}
const branchProofs = completed(j, false)
const joinedProofs = completed(joined, true, branchProofs)
for (const [candidate, proofs] of [[j, branchProofs], [joined, joinedProofs]] as const) {
  assert(checks.validAdminCoverage(proofs, candidate, declared))
  for (const run of commands) {
    const result = proofs.find(pr => pr.what.run === run)!.now!
    assert.equal(result.code, 0)
    assert.equal(result.last, candidate.head + " " + run)
  }
  // The exact candidate already has a successful startup receipt too.
  assert.deepEqual(schedule(candidate, true, proofs).wants, [])
}
assert(!checks.validAdminCoverage(branchProofs, joined, declared))
for (const change of [{ head: joined.head }, { tree: joined.tree }, { main: joined.main }]) {
  const batch = schedule({ ...j, ...change }, true, branchProofs)
  assert.deepEqual(batch.wants.map(w => w.run), [starts, ...commands, guard])
}
assert.deepEqual(schedule(joined, true, branchProofs, false).wants.map(w => w.run), [starts, ...commands, guard])
for (const run of commands) {
  const receipt = joinedProofs.find(pr => pr.what.run === run)!
  const rest = joinedProofs.filter(pr => pr !== receipt)
  const failed: Proof = { ...receipt, state: "bad", now: { ...receipt.now!, code: 1 } }
  const incomplete: Proof[][] = [
    rest, [...rest, failed], [...joinedProofs, failed], [failed, ...joinedProofs],
    [...rest, { ...receipt, repo: "secondary" }], [...rest, { ...receipt, now: undefined }],
    ...[{ code: 1 }, { code: null }, { key: "" }, { requested: j.head }, { comparisonMain: undefined },
      { late: true }, { error: "offline" }].map(change => [...rest, { ...receipt, now: { ...receipt.now!, ...change } }]),
  ]
  for (const proofs of incomplete) {
    assert(!checks.validAdminCoverage(proofs, joined, declared))
    assert.deepEqual(schedule(joined, true, proofs).wants.map(w => w.run), [run])
  }
}
console.log("Declared administration proofs require separate successful results for each commit, tree and comparison main.")
