/** Isolate the engine's queue, batch splitting and repair threads from real workspaces. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Proof } from "../../src/types.ts"

// Separate stores, module mocks, shop queues and compiler receipts for each format.
const width = Number(process.argv[2])
if (width !== 40 && width !== 64) {
  for (const n of [40, 64]) {
    const run = Bun.spawnSync([process.execPath, import.meta.path, String(n)], { stdout: "inherit", stderr: "inherit" })
    assert.equal(run.exitCode, 0, `batch with ${n}-digit IDs`)
  }
  process.exit(0)
}
const foreign = "a".repeat(width === 40 ? 64 : 40)
const home = mkdtempSync("/tmp/ichor-tsc-batch-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
process.env.ICHOR_EMPTY = process.env.ICHOR_TEST = "1"
process.env.ICHOR_REPO = "https://example.invalid/ichor.git"

try {
  writeFileSync(home + "/automation-paused", "")
  const file = "deploy/tests/contract.ts"
  mkdirSync(home + "/deploy/tests", { recursive: true })
  mkdirSync(home + "/src")
  symlinkSync(resolve(import.meta.dir, "../../node_modules"), home + "/node_modules", "dir")
  writeFileSync(home + "/tsconfig.json", JSON.stringify({
    compilerOptions: { types: [], skipLibCheck: true }, include: ["src", "deploy"],
  }))
  writeFileSync(home + "/src/contract.ts", "export const value = 1\n")
  function compile(type: string) {
    writeFileSync(home + "/" + file, `import { value } from "../../src/contract"\nconst expected: ${type} = value\n`)
    return Bun.spawnSync([process.execPath, "x", "tsc", "--noEmit"], { cwd: home })
  }
  const broken = compile("string")
  assert.notEqual(broken.exitCode, 0, broken.stderr.toString())
  const diagnostic = broken.stdout.toString().trim()
  assert.match(diagnostic, /^deploy\/tests\/contract\.ts\(2,7\): error TS2322: Type 'number' is not assignable to type 'string'\.$/)
  assert.equal(compile("number").exitCode, 0)
  writeFileSync(home + "/tsconfig.json", JSON.stringify({ compilerOptions: { invalidIchorOption: true, types: [] } }))
  const invalid = compile("number")
  assert.notEqual(invalid.exitCode, 0)
  const config = invalid.stdout.toString().split("\n").find(line => line.includes("TS5023"))!
  assert.match(config, /tsconfig.json.*invalidIchorOption/)
  console.log(width, diagnostic, config)

  const { save, get, all } = await import("../../src/store.ts")
  const server = save("server", { id: "local", on: true, ssh: null,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 32, totalGb: 64, diskGb: 100 } })
  const p = save("project", { id: "ichor", name: "Ichor", branch: "main", url: process.env.ICHOR_REPO,
    rule: "any", servers: [], push: "alone", models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
  const other = save("project", { ...p, id: "other", url: "https://example.invalid/other.git" })
  const sha = (n: number) => n.toString(16).padStart(width, "0")
  const tree = (head: string) => "f" + head.slice(1)
  const now = (n: number) => get("quest", "q" + n) as Kept
  const put = (q: Kept) => save("quest", q) as Kept
  const quest = (n: number, fields: Partial<Kept> = {}) => put({
    id: "q" + n, n, project: p.id, title: "Quest " + n, goal: "Check", state: "judging",
    commit: sha(n), round: 1, at: n, files: ["src/part" + n + ".ts"], ...fields,
  })
  const gitModule = await import("../../src/git.ts")
  const members = new Map<string, number[]>()
  let mixedTree = false
  const git: typeof gitModule.git = async (_, script, env) => {
    const lines: string[] = []
    if (env?.N && env.COMMIT) {
      const q = now(Number(env.N))
      const head = env.COMMIT
      members.set(head, [q.n])
      lines.push(`@main ${sha(0)}`, `@head ${head} ${mixedTree ? foreign : tree(head)}`, `@in ${q.n}`)
    } else if (env?.LEAD && env.LIST) {
      const group = env.LIST.split("\n").map(line => now(Number(line.split(" ")[0])))
      const head = group.length === 1 && group[0]!.commit !== foreign ? group[0]!.commit! : sha(100 + members.size)
      members.set(head, group.map(q => q.n))
      lines.push(`@main ${sha(0)}`, `@head ${head} ${mixedTree ? foreign : tree(head)}`)
      for (const q of group) lines.push(`@in ${q.n}`, ...q.files!.map(f => `@file ${q.n} ${f}`))
    } else assert(script.includes("git diff --name-only"))
    return { ok: true, ready: true, out: lines.join("\n"), err: "" }
  }
  mock.module("../../src/git.ts", () => ({ ...gitModule, git }))

  const proving = await import("../../src/proving.ts")
  const { shopBusy, takeShop } = await import("../../src/shop.ts")
  const calls: string[] = []
  let offline = true, stale = false, changeRider = false
  const order: string[] = []
  const prove = proving.prove
  const planned: typeof proving.prove = async (project, x) => {
    if (!x.wants.length) return prove(project, x)
    if (x.commit === sha(14) || x.commit === sha(16)) {
      order.push("plan")
      await Bun.sleep(30)
      order.push("plan finished")
    }
    assert(!x.previous?.some(pr => pr.id === "ichor-tsc"))
    return { proofs: x.wants.map(what => ({ id: "planned", what, state: "ok" as const, why: "planned only",
      now: { key: "planned", requested: x.commit, commit: x.commit, tree: tree(x.commit), comparisonMain: x.main,
        code: 0, last: "", server: server.id, ms: 1, at: Date.now() } })) }
  }
  const independentTypecheck: typeof proving.independentTypecheck = async (_, on, commit, actualTree, command) => {
    assert.equal(command, "bun x tsc --noEmit")
    assert(shopBusy(on.id))
    assert.equal(actualTree, tree(commit))
    if (commit === sha(14) || commit === sha(16)) order.push("compiler")
    calls.push(commit)
    if (offline) return { wait: "Compiler worker offline", cause: "room" }
    if (stale) put({ ...now(7), commit: sha(77) })
    if (changeRider) put({ ...now(10), commit: sha(110), passed: sha(110) })
    const bad = members.get(commit)!.some(n => (n === 2 && now(n).commit === sha(2)) || n === 5)
    const failure = bad ? diagnostic : members.get(commit)!.includes(11) ? config : undefined
    console.log("checked", members.get(commit), commit, actualTree, failure ?? "ok")
    return { failure,
      run: { key: commit, requested: commit, commit, tree: actualTree, code: bad ? broken.exitCode : failure ? invalid.exitCode : 0, out: "log" + commit, reused: false,
        last: failure ?? "", server: on.id, ms: 10, at: Date.now(), cache: "fresh" } }
  }
  mock.module("../../src/proving.ts", () => ({ ...proving, prove: planned, independentTypecheck }))
  const { testTick, testing } = await import("../../src/engine/together.ts")
  const { busy } = await import("../../src/quests.ts")
  async function tick(...expected: number[]) {
    const start = calls.length
    testTick(p)
    assert.deepEqual([...testing].sort(), expected.map(n => "q" + n).sort())
    for (let i = 0; i < 500 && (testing.size || busy.size); i++) await Bun.sleep(5)
    assert.equal(testing.size + busy.size, 0)
    assert(!shopBusy(server.id))
    return calls.slice(start).map(head => members.get(head))
  }
  function passed(n: number) {
    const q = now(n)
    assert.equal(q.provedCommit, q.commit)
    assert.equal(q.commit?.length, width)
    assert.equal(q.tested?.tree, tree(q.tested!.commit))
    assert(q.tested!.with.includes(n))
    console.log("passed", n, q.commit, q.tested!.commit, q.tested!.tree)
    assert(checks.validIchorTypecheck(q.proofs, q.tested?.commit, q.tested?.tree), JSON.stringify(q.proofs))
    assert.equal(q.proofs!.filter(pr => pr.id === ICHOR_TSC_ID).length, 1)
    return q.proofs!.find(pr => pr.id === ICHOR_TSC_ID)!
  }

  quest(9, { project: other.id })
  testTick(other)
  assert.equal(testing.size, 0)
  assert.equal(now(9).why, undefined)
  quest(1, { small: true, smallChecked: sha(1), provedCommit: sha(1) })
  const held = takeShop(p, "Occupied")!
  testTick(p)
  assert.equal(testing.size, 0)
  assert(now(1).wait, "A small Ichor quest without compiler proof must wait for the occupied workshop")
  held.leave()
  // Exercise the old scheduler before loading the receipt validator introduced with this gate.
  const checks = await import("../../src/ichor-typecheck.ts")
  const { ICHOR_TSC_ID } = checks
  assert.deepEqual(await tick(1), [[1]])
  assert(now(1).wait && now(1).why?.includes("TypeScript"))
  assert.equal(now(1).provedCommit, undefined)
  assert.equal(now(1).tested, undefined)
  assert.equal(now(1).round, 1)
  assert.equal(now(1).testRounds, undefined)
  assert.equal(now(1).findings, undefined)
  assert.equal(all("task").length, 0)
  console.log("retry", now(1).why, "round", now(1).round)
  offline = false
  assert.deepEqual(await tick(1), [[1]])
  const original = passed(1)
  assert.equal(now(1).findings, undefined)
  assert.equal(now(1).round, 1)
  assert.deepEqual(await tick(), [])

  quest(2, { files: [file] })
  quest(3)
  for (const [i, files] of [["src/a.ts", "src/b.ts"], [file]].entries()) {
    const thread = "builder-" + i
    save("task", { id: "q2-" + (i + 1), quest: "q2", n: i + 1, title: thread, brief: thread, files,
      role: "builder", state: "done", tries: 1, after: [], run: { thread, server: server.id, model: "m", link: "", started: 1, ended: 2 } })
  }
  assert.deepEqual(await tick(2), [[2]])
  assert.equal(now(2).state, "working")
  assert.equal(now(2).provedCommit, undefined)
  assert.equal(now(2).tested, undefined)
  const repair = all("task").find(t => t.role === "repair")!
  assert.equal(repair.run?.thread, "builder-1")
  assert(repair.brief.includes(diagnostic))
  assert(now(2).findings?.some(f => f.text.includes(diagnostic)))
  console.log("repair", repair.run?.thread, repair.brief)
  assert.deepEqual(await tick(3), [[3]])
  passed(3)
  assert.equal(now(3).tested!.commit, now(3).commit)
  save("task", { ...repair, state: "done" })
  put({ ...now(2), state: "judging", commit: sha(22) })
  assert.deepEqual(await tick(2), [[2]])
  assert.equal(passed(2).now?.commit, sha(22))
  assert(now(2).findings?.some(f => f.text.includes(diagnostic)))

  // Unrelated quests run independently on their own branches so one failure never drags down another.
  quest(4)
  quest(5)
  save("task", { id: "q5-1", quest: "q5", n: 1, title: "Unrelated", brief: "Other files", files: now(5).files,
    role: "builder", state: "done", tries: 1, after: [], run: { thread: "unrelated", server: server.id, model: "m", link: "", started: 1, ended: 2 } })
  assert.deepEqual(await tick(4), [[4]])
  passed(4)
  assert.deepEqual(await tick(5), [[5]])
  assert.equal(now(5).state, "working")
  assert.equal(now(5).testRounds, 1)
  assert.equal(all("task").find(t => t.quest === "q5" && t.role === "repair")!.run, undefined)

  const old: Proof = { ...original, now: { ...original.now!, tree: tree(sha(66)) } }
  quest(6, { provedCommit: sha(6), tested: { commit: sha(1), tree: tree(sha(1)), with: [6] }, proofs: [old] })
  quest(7)
  assert.deepEqual(await tick(6), [[6]])
  passed(6)
  stale = true
  assert.deepEqual(await tick(7), [[7]])
  assert.equal(now(7).tested, undefined)
  assert.equal(now(7).provedCommit, undefined)
  stale = false
  assert.deepEqual(await tick(7), [[7]])
  passed(7)
  assert.equal(now(7).tested!.commit, now(7).commit)
  quest(8, { turn: { at: Date.now(), files: [], with: [10] } })
  quest(10, { ride: 8, passed: sha(10), clash: { files: [] } })
  changeRider = true
  assert.deepEqual(await tick(8), [[8]])
  assert.equal(now(8).provedCommit, undefined)
  assert.equal(now(8).tested, undefined)
  assert(!now(10).proofs?.some(pr => pr.id === ICHOR_TSC_ID))
  changeRider = false
  put({ ...now(10), commit: undefined })
  assert.deepEqual(await tick(8), [[8]])
  const compiler8 = passed(8)
  assert.equal(now(8).proofs![0]!.what.run, "bun deploy/tests/admin-coverage.ts")
  assert.deepEqual(now(10).proofs, [now(8).proofs![0]!, compiler8])
  quest(11, { files: ["tsconfig.json"] })
  quest(12)
  assert.deepEqual(await tick(11), [[11]])
  assert.equal(now(11).state, "working")
  assert.equal(now(11).testRounds, 1)
  assert(now(11).findings?.some(f => f.text.includes(config)))
  const fix = all("task").find(t => t.quest === "q11" && t.role === "repair")!
  assert(fix.brief.includes(config))
  assert.deepEqual(await tick(12), [[12]])
  passed(12)
  assert.equal(now(12).findings, undefined)
  console.log("configuration repair", fix.brief)

  // A genuine receipt for a different Git format cannot satisfy this quest.
  quest(13, { commit: foreign, provedCommit: foreign, proofs: [original], tested: now(1).tested })
  assert.deepEqual(await tick(13), [])
  assert.equal(now(13).provedCommit, undefined)
  assert.equal(now(13).tested, undefined)
  mixedTree = true
  put({ ...now(13), commit: sha(13) })
  assert.deepEqual(await tick(13), [])
  assert.equal(now(13).trying, undefined)
  assert.equal(now(13).testRounds, undefined)
  assert.equal(now(13).findings, undefined)
  console.log("rejected mixed IDs", sha(13), foreign, now(13).why)
  mixedTree = false
  // A resumed join can have a matching head and tree but a base from another Git format.
  put({ ...now(13), trying: {
    commits: `13 ${sha(13)}`, server: server.id,
    join: `@main ${foreign}\n@head ${sha(13)} ${tree(sha(13))}\n@in 13`,
  } })
  assert.deepEqual(await tick(13), [], "a mixed-format saved base must not reach the compiler")
  assert.equal(now(13).trying, undefined)
  assert.equal(now(13).tested, undefined)
  assert.equal(now(13).testRounds, undefined)
  assert.deepEqual(await tick(13), [[13]])
  passed(13)
  assert.equal(now(13).tested?.base, sha(0))

  quest(15, { commit: "b".repeat(41) })
  assert.deepEqual(await tick(15), [])
  assert.equal(now(15).tested, undefined)
  assert.equal(now(15).findings, undefined)
  put({ ...now(15), commit: sha(15) })
  assert.deepEqual(await tick(15), [[15]])
  passed(15)

  quest(14, { proofs: [original] })
  save("task", { id: "q14-1", quest: "q14", n: 1, title: "Plan", brief: "Plan", role: "builder",
    state: "done", tries: 1, after: [], proofs: [{ id: "P1", state: "waits", what: original.what }] })
  assert.deepEqual(await tick(14), [[14]])
  passed(14)
  assert.equal(now(14).proofs?.length, 3)
  assert.equal(now(14).proofs![1]!.what.run, "bun deploy/tests/admin-coverage.ts")
  assert.equal(get("task", "q14-1")?.proofs?.[0]?.why, "planned only")
  console.log("Fresh worker", order)
  assert.deepEqual(order, ["plan", "compiler", "plan finished"])
  order.length = 0
  save("server", { ...server, load: { ...server.load!, freeGb: 6 } })
  quest(16)
  save("task", { ...get("task", "q14-1")!, quest: "q16", id: "q16-1", proofs: [{ id: "P1", state: "waits", what: original.what }] })
  assert.deepEqual(await tick(16), [[16]])
  passed(16)
  console.log("Limited worker", order)
  assert.deepEqual(order, ["plan", "plan finished", "compiler"])
  save("server", { ...server, load: { ...server.load!, at: Date.now() } })
  quest(17)
  save("task", { ...get("task", "q14-1")!, quest: "q17", id: "q17-1", proofs: [{ id: "P1", state: "waits", what: original.what }] })
  offline = true
  assert.deepEqual(await tick(17), [[17]])
  assert.equal(now(17).provedCommit, undefined)
  assert.equal(now(17).tested, undefined)
  assert(now(17).wait && now(17).why?.includes("TypeScript"))
  offline = false
  assert.deepEqual(await tick(17), [[17]])
  passed(17)
  console.log("Planned proof alone could not release the quest while the compiler was offline.")
  console.log("Ichor batch ownership, splitting, retries, stale results and project isolation passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
