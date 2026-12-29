/** Multiple failed checks on any .NET repository that report the exact same compiler diagnostics
 * group into one compiler repair per responsible source owner without losing individual proof records. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Proof, ProofRun, Prove } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "shared-build-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_EMPTY: "1", ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get } = await import("../../src/store.ts")
  const { keep } = await import("../../src/media.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { testFailed } = await import("../../src/engine/together.ts")
  const p = save("project", { id: "app", name: "App", url: "https://github.com/example/app.git",
    branch: "main", rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const commit = "a".repeat(40), main = "b".repeat(40), tree = "c".repeat(40), at = Date.now()
  const wants: Prove[] = [
    { run: "dotnet test tests/App.Tests -c Release", before: true },
    { run: "dotnet build App.slnx -c Release" },
    { run: "dotnet build src/App.Api -c Release" },
  ]
  const old = "tests/App.Tests/Old.cs", one = "src/App.Core/Billing.cs", two = "src/App.Core/Credit.cs"
  const files = [one, "src/Two.cs", "src/Three.cs", two, "src/Five.cs", "src/Six.cs", "src/Seven.cs"]
  const errors = files.map((file, i) => `  ${file}(${i + 1},22): error ${i === 3 ? "CA1859" : "CS0411"}: diagnostic ${i + 1} [src/App.Core/App.Core.csproj]`)
  const body = [...errors, "  Build FAILED.", ...errors, "      0 Warning(s)", "      7 Error(s)"].join("\n")
  const put = async (text: string, project = p.id) =>
    (await keep(new TextEncoder().encode(text), { name: "proof.txt", project, by: "ichor", type: "text/plain" })).id
  const baseRun: ProofRun = { key: "literal-" + "d".repeat(64), commit, requested: commit, tree, comparisonMain: main,
    server: "husk", code: 1, at, ms: 12_000, last: "Build FAILED.", cache: "fresh", reused: false }
  const previous: ProofRun = { ...baseRun, key: "literal-" + "e".repeat(64), commit: main, requested: main, from: commit,
    tree: "f".repeat(40), out: await put("Old check\nexit 1\n\n" + old + "(17,1): error CS0103: old only"), last: "old only" }
  const logs: string[] = []
  const original: Proof[] = []
  for (const [i, what] of wants.entries()) {
    const log = `$ ${what.run}\nexit 1 · 12.0s · husk · ${commit.slice(0, 8)}\n\n${body}\n`
    logs.push(log)
    original.push({ id: "P" + (i + 1), n: i ? 2 : 1, what, state: "bad", now: { ...baseRun, out: await put(log) },
      ...(what.before && { before: previous }), why: "Exited with 1, expected 0." })
  }
  let seq = 0
  async function check(label: string, count: number, edit?: (proofs: Proof[]) => void | Promise<void>, split = false) {
    const id = "q" + ++seq
    const q = save("quest", { id, project: p.id, n: seq, title: "Build", goal: "Build", state: "judging", at, commit,
      round: 2, files: [one, two] } as Kept) as Kept
    for (const [i, paths] of [[old], [one], split ? [two] : ["src/Other.cs"]].entries()) {
      save("task", { id: id + "-" + i, quest: id, n: i + 1, state: "done", role: "builder", title: "Author", brief: "Write",
        tries: 1, after: [], files: paths, run: { thread: "worker-" + i, link: "", server: "offline", started: at - 50,
          ended: at - 1, branch: "test", model: "fixture" } } as KeptTask)
    }
    const proofs = structuredClone(original)
    await edit?.(proofs)
    const copy = structuredClone(proofs)
    await testFailed(p, q, proofs, false)
    const now = get("quest", id) as Kept
    assert.equal(now.state, "working")
    assert.deepEqual(now.proofs, copy)
    assert.equal(now.provedCommit, undefined)
    assert.equal(now.passed, undefined)
    const repairs = (tasksOf(now) as KeptTask[]).filter(t => t.role === "repair")
    console.log(label, "failed checks", proofs.length, "repairs", repairs.length)
    assert.equal(repairs.length, count, label)
    assert(repairs.every(r => r.state === "waiting" && r.tested))
    return repairs
  }
  const [repair] = await check("one compile, three checks", 1)
  assert.deepEqual(repair!.files, [one])
  assert(!repair!.brief.includes("old only"))
  for (let i = 1; i <= 7; i++) assert.equal(repair!.brief.split("diagnostic " + i).length, 2)
  const split = await check("two source owners", 2, undefined, true)
  assert.deepEqual(split.map(r => r.files?.[0]).sort(), [one, two])
  assert(split.find(r => r.files?.[0] === two)?.brief.includes("CA1859"))
  await check("unrelated failed check", 2, ps => { ps.push({ id: "P19", n: 1, state: "bad", what: { run: "bun tests/local.ts" }, why: "Failed independently" }) })
  for (const [label, change] of Object.entries({
    wrongCommit: { commit: main }, requested: { requested: main }, timedOut: { late: true },
    errored: { error: "lost" }, wrongExit: { code: 2 }, missing: { out: undefined },
  })) await check(label, 2, ps => { Object.assign(ps[0]!.now!, change) })
  await check("other repository", 2, ps => { ps[0]!.repo = "other" })
  await check("different project", 2, async ps => { ps[0]!.now!.out = await put(logs[0]!, "elsewhere") })
  await check("different diagnostics", 2, async ps => { ps[0]!.now!.out = await put(logs[0]!.replace("diagnostic 4", "other error")) })
  console.log(seq, "shared compiler repair cases passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
