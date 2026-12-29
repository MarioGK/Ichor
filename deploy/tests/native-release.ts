/** Exercise the release path against a real Git remote on disk, without a network or an SDK on the orchestrator. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-native-release-")
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const start = startup + " --release"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const journey = `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --app loja --no-build`
const env = {
  HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1", PATH: process.env.PATH!,
  GIT_ALLOW_PROTOCOL: "file", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const main = () => git("--git-dir", bare, "rev-parse", "main")
const write = (file: string, body: string) => {
  mkdirSync(dirname(join(work, file)), { recursive: true })
  writeFileSync(join(work, file), body, { mode: 0o755 })
}
const commit = (label: string) => { git("add", "."); git("commit", "-qm", label); return git("rev-parse", "HEAD") }
const log = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
const clear = () => writeFileSync(calls, "")
try {
  Object.assign(process.env, env)
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { land } = await import("../../src/engine/land.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const savedQuest = (id: string) => get("quest", id) as Kept | undefined
  const { timing } = await import("../../src/proving.ts")
  const { TEST_MOST } = await import("../../src/engine/repair.ts")
  const { nativeRelease, needsNativeRelease, noReleaseResult } = await import("../../src/release-checks.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", bare)
  write(review, `#!/bin/bash
echo "review $*" >> "${calls}"
test "$1" = "$COMPARISON_MAIN" && test ! -f review-failure`)
  write(limited, `#!/bin/bash
set -eu
echo "$*" >> "${calls}"
test "$BRYTA_CPUS" -le "\${ICHOR_BUILD_CPUS:-4}" && test "$BRYTA_HEAVY_SLOTS" = 1 || exit 8
if [ "$1" = dotnet ] && [ "$2" = build ]; then
  if [ -f src/A.cs ] && [ -f src/B.cs ]; then echo 'src/B.cs(4,9): error CS0103: missing symbol'; exit 1; fi
  if [ -f dirty ]; then echo drift >> dirty; fi
  if [ -f wait ]; then sleep 3; fi
  touch compiled
  printf '    0 Warning(s)\\n    0 Error(s)\\n'
elif [ "$1" = dotnet ] && [ "$2" = run ]; then
  test -f compiled || exit 2
  if [[ "$*" == *" --no-build -- --sale-cancellation core" ]]; then test -f src/Suite.cs; exit; fi
  [[ "$*" == *" --no-build -- --app loja --no-build" ]] || exit 2
else
  exec "$@"
fi`)
  write(startup, `#!/bin/bash
test -f compiled && test "$1" = 180 && test "$2" = --release && test "$3" = --no-build && test ! -f startup-failure`)
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const project = (id: string, address = url) => save("project", {
    id, name: "Unrelated display name", url: address, branch: "main", rule: "any", servers: [], push: "alone",
    live: "https://example.invalid", models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  const quest = (p: Project, n: number, file: string, prove: Prove[] = [], from = base) => {
    const id = "q" + n
    git("switch", "-qc", id, from)
    write(file, id)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    const q: Kept = { id, project: p.id, n, title: id, goal: id, state: "pushing", round: 1, at: Date.now(), commit: tip, passed: tip }
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", after: [], tries: 1, prove })
    save("quest", q)
    return q
  }
  save("server", { id: "own", ssh: null, on: true, load: {
    at: Date.now(), online: true, cores: 12, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100,
  } })
  const limits: number[] = []
  let duringProof: (() => void) | undefined
  byAgent.run = async (_, script, vars) => {
    if (vars.URL === url) vars.URL = bare
    if (vars.CMD?.includes("Bryta.slnx")) { limits.push(Number(vars.LIMIT)); duringProof?.() }
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }
  clear()
  const broken = project("broken")
  const one = quest(broken, 101, "src/A.cs")
  const two = quest(broken, 113, "src/B.cs")
  await land(broken)
  assert.equal(main(), base, "An uncompiled combination of independently reviewed quests reached main")
  assert.equal(log().filter(s => s.startsWith("dotnet build ")).length, 1, JSON.stringify(get("quest", one.id)))
  assert.equal(savedQuest(two.id)?.alone, true)
  assert(!savedQuest(one.id)?.tested)
  assert(limits[0]! > TEST_MOST.seconds)
  console.log("The combined-only CS0103 stopped the push after one shared build and isolated Q113.")

  assert(needsNativeRelease({ url: "https://github.com/Bryta-Tech/bryta.git/" }))
  assert(!needsNativeRelease({ url: "https://github.com/other/bryta" }))
  assert(!needsNativeRelease({ url: "https://github.com/bryta-tech/bryta-copy" }))
  clear()
  const good = project("good")
  const first = quest(good, 201, "src/A.cs", [
    { run: `${review} && ${build} && ${start}` }, { run: journey }, { run: "test -e src/A.cs" }, { picture: "A" },
  ])
  const second = quest(good, 202, "src/C.cs", [
    { run: `${review} && ${build} -p:RestoreLockedMode=true` }, { run: `${limited} ${start}` }, { run: journey },
  ])
  await land(good)
  const joined = main(), checked = get("quest", first.id) as Kept
  assert.notEqual(joined, base, JSON.stringify({ checked, log: log() }))
  assert.equal(checked.state, "going")
  assert.equal(get("quest", second.id)?.commit, joined)
  assert.deepEqual(log(), [`review ${base}`, "dotnet build Bryta.slnx -c Release -warnaserror -p:RestoreLockedMode=true",
    `${startup} 180 --release --no-build`, "dotnet run --project tests/Bryta.Journey -c Release --no-build -- --app loja --no-build"])
  assert(checked.proofs?.some(pr => pr.what.run === "test -e src/A.cs" && pr.state === "ok"))
  assert(checked.proofs?.some(pr => pr.what.picture === "A"))
  const receipt = checked.proofs!.find(pr => pr.what.run?.includes("Bryta.slnx"))!
  const gate = nativeRelease(good, [{ run: journey }, { run: build + " -p:RestoreLockedMode=true" }])!
  const candidate = { head: joined, main: base, tree: checked.tested!.tree }
  assert(gate.valid([receipt], candidate))
  for (const change of [{ code: null }, { code: 1 }, { requested: base }, { commit: base }, { tree: base },
    { comparisonMain: joined }, { out: "" }, { key: "" }, { last: "" }, { late: true }, { error: "lost" }]) {
    assert(!gate.valid([{ ...receipt, now: { ...receipt.now!, ...change } }], candidate), JSON.stringify(change))
  }
  assert(!gate.valid([receipt, { ...receipt, state: "bad" }], candidate))
  assert(!nativeRelease(good, [])!.valid([receipt], candidate))
  assert(!noReleaseResult([{ ...receipt, state: "none", now: { ...receipt.now!, code: 1 } }], candidate))
  assert(!noReleaseResult([{ ...receipt, state: "waits", now: undefined }], candidate))
  console.log("Checked exact commit, base, tree, exit, marker and stored output.", joined)
  console.log(log().join("\n"))
  git("fetch", "-q", "origin")
  clear()
  const invalid = project("invalid")
  const bad = quest(invalid, 203, "startup-failure", [{ run: "true" }], joined)
  save("quest", { ...bad, proofs: [receipt], tested: {
    commit: bad.commit!, tree: git("rev-parse", "HEAD^{tree}"), base: joined, with: [bad.n],
  } } as Kept)
  await land(invalid)
  assert.equal(main(), joined)
  assert.equal(get("quest", bad.id)?.state, "working")
  assert(get("quest", bad.id)?.proofs?.some(pr => pr.state === "bad" && pr.what.run?.includes("Bryta.slnx")))
  assert.equal(log().length, 3)
  console.log("A stale receipt, matching tested range and a passing custom check could not mask failed startup.")

  const adrift = project("drift")
  const drift = quest(adrift, 204, "src/Drift.cs", [], joined)
  duringProof = () => save("quest", { ...get("quest", drift.id)!, commit: joined })
  await land(adrift)
  assert.equal(main(), joined)
  assert(!savedQuest(drift.id)?.tested)
  duringProof = undefined
  const moving = project("moving")
  const move = quest(moving, 205, "src/Move.cs", [], joined)
  git("switch", "-qc", "other", joined)
  write("src/Other.cs", "other")
  const newer = commit("another release")
  duringProof = () => git("push", "-q", "origin", "HEAD:main")
  await land(moving)
  assert.equal(main(), newer)
  assert.equal(get("quest", move.id)?.state, "pushing")
  duringProof = undefined
  clear()
  await land(moving)
  assert.equal(get("quest", move.id)?.commit, main())
  assert.deepEqual(log().slice(0, 1), [`review ${newer}`])
  console.log("Replaced quest tip stopped the push. Concurrent main advanced, then a fresh build checked the new merge.")

  git("fetch", "-q", "origin")
  const current = main()
  const multi = save("project", { ...project("multi", bare), repos: [{ id: "api", name: "API", url, branch: "main" }] })
  const other = quest(multi, 206, "review-failure", [], current)
  save("quest", { ...other, repos: { api: { commit: other.commit, base: current } } })
  save("task", { ...get("task", "task-" + other.id)!, repo: "api" })
  clear()
  await land(multi)
  assert.equal(main(), current)
  assert.deepEqual(log(), [`review ${current}`])
  assert.equal(get("quest", other.id)?.state, "working")
  assert(get("quest", other.id)?.proofs?.some(pr => pr.state === "bad" && pr.repo === "api"))
  console.log("The same policy blocked an additional workspace repository on a failed review.")

  const documentation = project("docs")
  const docs = quest(documentation, 207, "docs/guide.md", [], current)
  clear()
  await land(documentation)
  assert.equal(main(), docs.commit)
  assert.deepEqual(log(), [`review ${current}`])
  const schema = project("schema")
  const migration = quest(schema, 208, "src/Migrations/Step.cs", [], main())
  clear()
  await land(schema)
  assert.equal(main(), migration.commit)
  assert(log()[2]?.includes("--no-build --seed-baseline "))
  assert(log()[3]?.includes("--no-build --upgrade-from "))
  console.log("Docs ran review only. A migration used one build and two startup checks.")

  // Main moved on, so the old code is compared again: one build for each side, both with the time a build needs.
  const compared = project("compared")
  const suite = quest(compared, 213, "src/Suite.cs", [
    { run: `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --sale-cancellation core`, before: true, minutes: 5 },
    { run: build },
  ], base)
  clear()
  limits.length = 0
  await land(compared)
  const both = savedQuest(suite.id)?.proofs?.find(pr => pr.what.before)
  assert.equal(savedQuest(suite.id)?.commit, main(), JSON.stringify(savedQuest(suite.id)))
  assert.deepEqual([both?.state, both?.now?.code, both?.before?.code], ["ok", 0, 1], JSON.stringify(both))
  assert.equal(log().filter(s => s.startsWith("dotnet build ")).length, 2)
  assert(limits.length === 3 && limits.every(s => s === 17 * 60), limits.join())
  console.log("A regression check joined with a newer main: the suite passed in the release build and failed on the old code.")
  git("fetch", "-q", "origin")

  const normal = project("ordinary", bare)
  const ordinary = quest(normal, 209, "src/ordinary.cs", [], main())
  clear()
  await land(normal)
  assert.equal(main(), ordinary.commit)
  assert.deepEqual(log(), [])
  const normalBase = main()
  const timed = project("timed", bare)
  const slow = quest(timed, 210, "src/slow", [{ run: `echo slow >> "${calls}"; sleep 3` }, { picture: "Optional" }], normalBase)
  const quick = quest(timed, 211, "src/fast", [{ run: `echo fast >> "${calls}"` }], normalBase)
  timing.seconds = 1
  TEST_MOST.seconds = 1
  await land(timed)
  assert.equal(main(), normalBase)
  assert.equal(log().filter(s => s === "slow").length, 2)
  assert.equal(log().filter(s => s === "fast").length, 1)
  assert.equal(get("quest", slow.id)?.state, "stuck")
  assert(!savedQuest(slow.id)?.tested)
  assert.equal(get("quest", quick.id)?.state, "pushing")
  await land(timed)
  assert.equal(main(), quick.commit)
  console.log("Ordinary release passed. Two inconclusive attempts held only the affected quest, preserving its peer's completed check.")
  const wait = project("wait")
  const pending = quest(wait, 212, "wait", [{ run: "true" }], main())
  clear()
  await land(wait)
  assert.equal(main(), quick.commit)
  assert.equal(log().filter(s => s.startsWith("dotnet build ")).length, 2)
  assert.equal(get("quest", pending.id)?.state, "stuck")
  assert(!savedQuest(pending.id)?.tested)
  console.log("A required timeout held after one fresh retry even with an unrelated success.")
} finally { rmSync(home, { recursive: true, force: true }) }
