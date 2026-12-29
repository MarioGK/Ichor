/** Bryta #108, #109, #114. Real Git and proof store, split with the production planner.
 * Distinct compiler errors may request one merge repair. They can never move the branch. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Proof, ProofRun, Prove } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "compile-conflict-")), origin = join(home, "origin")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: origin })
  assert.equal(r.exitCode, 0, args.join(" ") + r.stderr)
  return r.stdout.toString().trim()
}
const lists = "src/UI/Lists.cs", book = "src/Core/CustomerCreditBook.cs", journey = "tests/Bryta.Journey/Program.cs"
const tree = (id: string) => git("rev-parse", id + "^{tree}")
function version(base: string, changes: Record<string, string | null>, link = false) {
  if (base) git("checkout", "-q", "--detach", base)
  for (const [path, text] of Object.entries(changes)) {
    const file = join(origin, path)
    mkdirSync(join(file, ".."), { recursive: true })
    rmSync(file, { force: true })
    if (link && path === lists) symlinkSync("Lists2.cs", file)
    else if (text !== null) writeFileSync(file, text)
  }
  git("add", "-A")
  git("commit", "-qm", "fixture")
  return git("rev-parse", "HEAD")
}

try {
  mkdirSync(origin)
  git("init", "-q", "-b", "main")
  git("config", "user.name", "Fixture")
  git("config", "user.email", "test@example.invalid")
  const base = version("", { [lists]: "old lists", [book]: "old credit", [journey]: "old journey" })
  const changes = { [book]: "quest credit", [journey]: "quest journey" }
  const updated = { [lists]: "fixed lists", [book]: "main credit" }
  const head = version(base, changes), main = version(base, updated)
  const { save, get } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  await import("../../src/quests.ts")
  const { ownRun, sharedChecks } = await import("../../src/shared-checks.ts")
  const { keep } = await import("../../src/media.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { joinMainAfterInherited } = await import("../../src/engine/inherited-failure.ts")
  const url = "git@github.com:Bryta-Tech/Bryta.git"
  const p = save("project", { id: "bryta", name: "Bryta", url, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "god", leader: "leader", party: "party", judge: "angel", helper: "helper" } } as never)
  save("server", { id: "delta", on: true, ssh: "delta", load: { at: Date.now(), online: true, cores: 16, load1: 0, freeGb: 20, totalGb: 32, diskGb: 100 } } as never)
  let probes = 0, n = 0, during: (() => void) | undefined, reply: ((out: string) => string) | undefined
  byAgent.run = async (_, script, env) => {
    assert.equal(env.URL, url)
    assert(!env.JOINED && !/git (push|commit-tree)\b/.test(script))
    probes++
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, URL: origin, HOME: home } })
    assert.equal(r.exitCode, 0, r.stderr.toString())
    during?.()
    const out = r.stdout.toString()
    return { ok: true, out: reply?.(out) ?? out, err: "" }
  }
  const limited = ".agents/skills/bryta-build/scripts/limited.sh"
  const check = (name: string): Prove => ({ run: `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --${name}`, before: true, files: [journey] })
  const many = [check("sale-cancellation core"), check("sale-cancellation tenders"),
    { run: `${limited} dotnet build Bryta.slnx -c Release` }, { run: ".agents/skills/bryta-debugging/scripts/host-startup.sh --release" }]
  const wt = "/home/node/ichor/proofs/wt-14277-wX26ny/"
  const current = `${wt}${lists}(104,162): error CS1573: Parameter 'InfiniteScroll' has no matching param tag in the XML comment for 'ListSettings.ListSettings(string?, int, bool, TextRef?, string?, string?, bool)' (but other parameters do) [${wt}src/UI/UI.csproj]`
  const previous = `${wt}${book}(179,27): error CS0103: The name 'TakeAsync' does not exist in the current context [${wt}src/Core/Core.csproj]`
  const compile = (line: string) => `  ${line.slice(0, 200)}\n  ${line.slice(6)}\n  Build FAILED.\n  ${line}\n      0 Warning(s)\n      1 Error(s)\n  Time Elapsed 00:03:49.36`
  type Options = { wants?: Prove[]; head?: string; main?: string; base?: string; source?: string; rewrite?: (log: string, old: boolean, index: number) => string }
  async function receipts(x: Options): Promise<Proof[]> {
    const wants = x.wants ?? many, comparison = x.base ?? base, commit = x.head ?? head
    const plan = sharedChecks(p, wants, wants.map(() => comparison))!
    const proofs: Proof[] = wants.map((what, i) => ({ id: "P" + (i + 1), n: i + 1, what: { ...what }, state: "bad" }))
    for (const unit of plan) {
      const old = unit.role === "before", at = old ? comparison : commit
      const codes = new Map(unit.parts.map(part => [part.name, 1]))
      const body = unit.parts.map(({ name }) => old ? `== ${name} exit 1, 0s\n${compile(previous)}` :
        name === "build" ? `== build exit 1, 231s, failure 69e1787446258aef\n${compile(x.source ?? current)}` :
          `== ${name} exit 1, 0s\n  Not run: the build failed.`).join("\n")
      const parent: ProofRun = { key: "literal-" + (old ? "e" : "a").repeat(64), at: Date.now(), server: old ? "delta" : "husk",
        comparisonMain: comparison, commit: at, requested: at, tree: tree(at), code: 1, ms: 232_000, last: "parent",
        ...(old && { from: commit, files: [{ path: journey, blob: git("rev-parse", commit + ":" + journey) }], reused: true, cache: "server" as const }) }
      for (const c of unit.checks) {
        const { run, text, lost } = ownRun(unit, c, codes, parent, body)
        assert(!lost)
        const log = `$ ${c.what.run}\nexit 1 · ${(run.ms / 1000).toFixed(1)}s · ${run.server} · ${at.slice(0, 8)}\n\n${text}\n`
        run.out = (await keep(new TextEncoder().encode(x.rewrite?.(log, old, c.at) ?? log), { name: "proof.txt", by: "ichor", project: p.id, type: "text/plain" })).id
        proofs[c.at]![unit.role] = run
      }
    }
    return proofs
  }
  const tasks = (q: Kept) => tasksOf(q) as KeptTask[]
  const now = (q: Kept) => get("quest", q.id) as Kept
  const prior = (q: Kept, state = "done", commit?: string, base?: string) => save("task", {
    id: q.id + "-1", quest: q.id, n: 1, title: "Earlier merge", brief: "", role: "repair", state, merge: {}, tries: 1, after: [], commit, base,
  } as KeptTask)
  const original = await receipts({})
  async function candidate(x: Options = {}) {
    const commit = x.head ?? head
    git("update-ref", "refs/heads/main", x.main ?? main)
    git("update-ref", "refs/heads/ichor/q" + ++n, commit)
    const q = save("quest", { id: "q" + n, n, project: p.id, state: "judging", title: "Conflict", goal: "Conflict",
      commit, round: 4, testRounds: 3, at: Date.now(), joinedMain: true } as Kept) as Kept
    probes = 0; during = undefined; reply = undefined
    const proofs = Object.keys(x).length ? await receipts(x) : structuredClone(original)
    const run = async () => {
      const handled = await joinMainAfterInherited(p, q, proofs, () => true)
      assert.equal(git("rev-parse", "refs/heads/ichor/q" + q.n), commit)
      assert.equal(now(q).provedCommit, undefined)
      return handled
    }
    return { q, proofs, run }
  }
  for (const [label, x] of [
    ["three tasks with a completed earlier merge", { main: version(base, { ...updated, [journey]: "main journey" }), source: current.replace("CS1573", "CS0117") }],
    ["one comparison on its own", { wants: [check("seller-commission")] }],
    ["comparison and non-comparison siblings", {}],
  ] as [string, Options][]) {
    const { q, proofs, run } = await candidate(x)
    if (x.main) prior(q, "done", base)
    assert.equal(await run(), true, label)
    assert.deepEqual([now(q).state, now(q).round, now(q).testRounds, now(q).commit, now(q).merges], ["working", 4, 3, head, 1])
    const pending = tasks(q).filter(t => t.merge && t.state === "waiting")
    assert.equal(pending.length, 1)
    assert.deepEqual(pending[0]!.files, x.main ? [book, journey] : [book])
    const receipt = now(q).mainRefresh![0]!
    assert.deepEqual([receipt.commit, receipt.main, receipt.joined], [head, x.main ?? main, undefined])
    assert.deepEqual(receipt.failed.map(f => [f.id, f.now, f.before]), proofs.map(pr => [pr.id, pr.now!.out, pr.before?.out]))
    assert(await run(), "stale callback")
    assert.equal(probes, 1)
    assert.equal(tasks(q).filter(t => t.merge && t.state === "waiting").length, 1)
    console.log("ok   ", label, "one merge, no push, no credit")
  }
  type Setup = (proofs: Proof[], q: Kept) => void
  const reject = async (label: string, x: Options = {}, change?: Setup) => {
    const { q, proofs, run } = await candidate(x)
    change?.(proofs, q)
    const before = tasks(q).length
    const handled = await run()
    if (tasks(q).some(t => t.state !== "done")) assert(handled, "an active merge also suppresses ordinary repair")
    assert.equal(tasks(q).length, before, label)
    assert.equal(now(q).mainRefresh, undefined, label)
    console.log("ok   ", label)
  }
  for (const [label, change] of [
    ["no old comparison", a => { for (const v of a) { delete v.before; delete v.what.before; delete v.what.files } }],
    ["one old comparison missing", a => { delete a[1]!.before }],
    ["missing log", a => { delete a[0]!.before!.out }],
    ["old from another commit", a => { a[0]!.before!.from = main }],
    ["wrong old tree", a => { for (const v of a) if (v.before) v.before.tree = tree(main) }],
    ["wrong candidate tree", a => { for (const v of a) v.now!.tree = tree(main) }],
    ["different comparison", a => { a[0]!.before!.comparisonMain = main }],
    ["wrong copied file", a => { for (const v of a) if (v.before) v.before.files![0]!.blob = base }],
    ["extra red command", a => { a.push({ ...a[0]!, id: "P9", what: { run: "bun test" } }) }],
    ["exit expected", a => { a[0]!.what.exit = 1 }],
    ["other shared build", a => { a[2]!.now!.key = a[2]!.now!.key.replace("literal-a", "literal-e") }],
    ["sibling key", a => { a[2]!.now!.key = a[0]!.now!.key }],
    ["sibling checkout", a => { a[2]!.now!.commit = main }],
    ["sibling attempt", a => { a[2]!.now!.at++ }],
    ["sibling server", a => { a[2]!.now!.server = "other" }],
    ["sibling late", a => { a[2]!.now!.late = true }],
    ["old infrastructure", a => { a[1]!.before!.error = "unavailable" }],
    ["merge running", (_, q) => { prior(q, "running") }],
    ["merge waiting", (_, q) => { prior(q, "waiting") }],
    ["merge ended on this version", (_, q) => { prior(q, "done", head) }],
    ["merge already started on this version", (_, q) => { prior(q, "done", main, head) }],
    ["pause during probe", (_, q) => { during = () => { save("quest", { ...q, state: "paused" }) } }],
    ["owner decision during probe", (_, q) => { during = () => { save("quest", { ...q, wait: { key: "decision", n: 1, owner: true, at: Date.now() } } as Kept) } }],
    ["join instead of conflict", () => { reply = out => out.replace("@conflict " + main, "@join " + main + " " + head) }],
    ["conflict lost old path", () => { reply = out => out.replace("@file " + book, "@file " + journey) }],
  ] as [string, Setup][]) await reject(label, {}, change)
  for (const [label, x] of [
    ["candidate changed the new diagnostic path", { head: version(base, { ...changes, [lists]: "quest lists" }) }],
    ["main left the new source alone", { main: version(base, { [book]: "main credit" }) }],
    ["main deleted the new source", { main: version(base, { ...updated, [lists]: null }) }],
    ["main replaced the source with a symlink", { main: version(base, updated, true) }],
    ["candidate did not change old diagnostic source", { head: version(base, { [journey]: "quest journey" }) }],
    ["main did not change old diagnostic source", { main: version(base, { [lists]: "fixed lists" }) }],
    ["unrelated conflict only", { main: version(base, { ...updated, [book]: changes[book], [journey]: "main journey" }) }],
    ["clean merge only", { main: version(base, { ...updated, [book]: changes[book] }) }],
    ["wrong merge base", { base: main }],
    ["source traversal", { source: current.replace("src/UI", "src/UI/../UI") }],
    ["foreign checkout", { source: current.replaceAll(wt, "/tmp/other/") }],
    ["edited sibling failure", { rewrite: (s, old, i) => !old && i === 2 ? s.replaceAll("CS1573", "CS1002") : s }],
    ["another failing test", { rewrite: s => s.replace("Not run: the build failed.", "FAIL checkout") }],
    ["no total", { rewrite: s => s.replace("1 Error(s)", "") }],
    ["uncounted failure", { rewrite: s => s.replace("1 Error(s)", "2 Error(s)") }],
    ["two source errors", { rewrite: s => s.replace("1 Error(s)", "2 Error(s)").replace("Build FAILED.", "Build FAILED.\n  src/UI/Lists.cs(1,1): error CA1254: Other error") }],
    ["repeated total", { rewrite: s => s.replace("1 Error(s)", "1 Error(s)\n  1 Error(s)") }],
    ["duplicate section", { rewrite: s => s + "== build exit 1, 0s\n" }],
    ["torn old section", { rewrite: (s, old) => old ? s.slice(0, -30) : s }],
    ["infrastructure next to source", { rewrite: s => s.replace("Build FAILED.", "Build FAILED.\n  Out of memory") }],
  ] as [string, Options][]) await reject(label, x)
  const race = await candidate()
  during = () => { prior(race.q, "waiting") }
  assert.equal(await race.run(), true)
  assert.equal(tasks(race.q).length, 1)
  assert.equal(now(race.q).mainRefresh, undefined)
  console.log("ok    merge assigned during Git probe")
  const seen = await candidate()
  const saved = save("quest", { ...seen.q, mainRefresh: [{ commit: base, main, at: 1, failed: [] }] } as Kept)
  assert.equal(await joinMainAfterInherited(p, saved, seen.proofs, () => true), false)
  assert.equal(tasks(saved).length, 0)
  assert.equal(probes, 0)
  console.log("ok    prior unjoined conflict cannot repeat on another tip")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
