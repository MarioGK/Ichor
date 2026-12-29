/** The exact POS checks of Bryta share one Release build and keep their own profile, exit code and log. What only looks
 * like them runs by itself. The scripts run in a real shell, with stand-ins for .NET and the POS. */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { plannedBuild } from "../../src/proof-build.ts"
import { collectQuestProofs } from "../../src/proof-comparison.ts"
import { proofShell } from "../../src/proof-shell.ts"
import { nativeRelease } from "../../src/release-checks.ts"
import { again, ownRun, sharedChecks, stepCodes, type SharedRun } from "../../src/shared-checks.ts"
import type { ProofRun, Prove, Task } from "../../src/types.ts"

const repo = { url: "https://github.com/bryta-tech/bryta" }
const L = ".agents/skills/bryta-build/scripts/limited.sh"
const S = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const J = ".agents/skills/bryta-journey/scripts/pos-conditional-proof.sh"
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
// As quest 106 planned them.
const zero = `bash -c '${L} dotnet build Bryta.slnx -c Release > /tmp/bryta-release-proof-$$.log 2>&1; st=$?; tail -n 60 /tmp/bryta-release-proof-$$.log; if [ $st -ne 0 ]; then exit $st; fi; if grep -Eq "warning [A-Z]{2,}[0-9]+|error [A-Z]{2,}[0-9]+" /tmp/bryta-release-proof-$$.log; then echo "build reported warnings or errors"; exit 1; fi; echo "release build: 0 warnings, 0 errors"'`
const start = `${L} dotnet build src/Bryta.Host -c Release && ${S} 300 --release --no-build && echo "host-startup: healthy, no BUI/fail/crit"`
const pos = (profile: string) => `${L} dotnet build src/Bryta.Host -c Release && ${L} dotnet build src/Bryta.Pos -c Release && ${J} ${profile}`
const five = [zero, start, pos("enabled"), pos("disabled"), pos("prerequisite")]
const build = `${L} dotnet build Bryta.slnx -c Release`
const share = (runs: (string | Prove)[], bases: (string | undefined)[] = []) => sharedChecks(repo, runs.map(r => typeof r === "string" ? { run: r } : r), bases)

const [now, ...olds] = share(five)!
assert.deepEqual(now!.parts.map(p => p.name), ["build", "warnings", "startup", "pos-disabled", "pos-enabled", "pos-prerequisite"])
assert.deepEqual(now!.checks.map(c => c.parts), [["build", "warnings"], ["build", "startup"], ["build", "pos-enabled"], ["build", "pos-disabled"], ["build", "pos-prerequisite"]])
assert.equal(olds.length, 0)
assert.equal(now!.parts.find(p => p.name === "startup")!.run, `${L} ${S} 300 --release --no-build`, "The startup lost its 300 seconds")
assert.equal(plannedBuild(now!.what.run!), "bryta-startup", "The shared run does not take the startup lock")
assert.equal(plannedBuild(share([pos("enabled"), pos("disabled")])![0]!.what.run!), "dotnet")
assert.equal(now!.what.minutes, 30)
assert.deepEqual(share([start, `${S} --release`])![0]!.parts.map(p => p.run.match(/ (\d+) --release/)?.[1]).filter(Boolean), ["180", "300"])

// One other character, and the command is a stranger.
const near = [
  ...five.map(run => run + " "), ...five.map(run => " " + run), ...five.map(run => `${run} || true`), ...five.map(run => `${run}; true`), ...five.map(run => `${run} | tail -5`),
  pos("enabled").replace(" && ", "  && "), pos("enabled").replaceAll(" && ", "; "), pos("enabled").replace(" && ", " || "), pos("enabled").replace("Release", "Debug"),
  pos("other"), pos("Enabled"), pos("enabled disabled"), pos("enabled /tmp/out"), pos("$P"), pos("enabled").replace("Bryta.Pos ", "Bryta.PosAgent "),
  pos("enabled").replaceAll(L + " ", ""), `X=1 ${pos("enabled")}`, `${J} enabled`, `${L} dotnet build src/Bryta.Host -c Release && ${J} enabled`,
  `${L} dotnet build src/Bryta.Pos -c Release && ${L} dotnet build src/Bryta.Host -c Release && ${J} enabled`,
  start.replace("300", "301"), start.replace("300", "30"), start.replace(" --no-build", ""), start.replace("healthy", "fine"), start.replace(" && echo", "; echo"), `${S} 300 --release --no-build`,
  zero.replace("exit $st", "exit 0"), zero.replace("warning [A-Z]", "warn [A-Z]"), zero.replace("exit 1", "exit 0"), zero.replace("-c Release", "-c Release -nowarn:CS0618"), zero.replaceAll("-$$.log", ".log"), zero.replace("bash -c", "sh -c"),
]
for (const run of near) {
  assert.deepEqual(share([run, build, pos("disabled")])![0]!.checks.map(c => c.at), [1, 2], run)
  const plan = collectQuestProofs([{ id: "t", quest: "q", n: 1, title: "", brief: "", state: "done", after: [], tries: 1, prove: [{ run }] } satisfies Task])
  assert(nativeRelease(repo, plan.runWants)!.plan(plan).runWants.some(w => w.run === run), `The release dropped ${run}`)
}
for (const run of five) {
  assert.equal(share([run]), undefined, "One check alone compiles more than it asked for")
  for (const what of [{ run, exit: 1 }, { run, before: true }, { run, before: true, files: ["a"] }, { run, files: ["a"] }]) {
    assert.deepEqual(share([what, build], ["o", undefined])!.map(s => [s.role, s.checks.map(c => c.at)]), [["now", [1]]], JSON.stringify(what))
  }
  assert.equal(sharedChecks({ url: "https://github.com/other/bryta" }, five.map(run => ({ run })), []), undefined)
  const place = five.indexOf(run)
  assert.deepEqual(again(repo, now!, [place]).checks.map(c => c.parts), [now!.checks[place]!.parts], "A single failure cannot be compared with main")
}
console.log(`Five exact checks share. ${near.length} near misses, single checks, comparisons and other repositories do not.`)

const home = mkdtempSync(join(tmpdir(), "ichor-pos-checks-")), work = join(home, "work"), calls = join(home, "calls")
const env = { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" }
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
try {
  mkdirSync(work)
  git("init", "-qb", "main")
  write(".gitignore", "artifacts/\n")
  write(review, "#!/bin/bash\n")
  write(L, `#!/bin/bash
echo "$*" >> ${calls}
[ "$1" = dotnet ] || exec "$@"
echo "\${SAYS:-    0 Warning(s)}"
[ -z "\${BROKEN:-}" ] || exit 1
mkdir -p artifacts; touch artifacts/host artifacts/pos`)
  write(S, `#!/bin/bash\necho "startup $*" >> ${calls}\n[ "$*" = "\${WANTS:-300} --release --no-build" ] && [ -f artifacts/host ] && [ -z "\${UNHEALTHY:-}" ] && echo Healthy`)
  write(J, `#!/bin/bash
echo "pos $*" >> ${calls}
[ -f artifacts/host ] && [ -f artifacts/pos ] || { echo "missing Release build"; exit 1; }
if [ "\${FAIL:-}" = "$1" ]; then echo "FAIL $1: wrong total"; exit 1; fi
if [ "\${ONCE:-}" = "$1" ] && [ ! -f artifacts/once ]; then touch artifacts/once; exit 1; fi
echo "pos conditional proof ok: profile=$1"`)
  git("add", "."); git("commit", "-qm", "base")
  const head = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}")
  git("update-ref", "refs/remotes/origin/main", head)
  const sh = (run: string, extra: Record<string, string> = {}) => {
    git("clean", "-qfdx"); writeFileSync(calls, "")
    for (const name of ["build", "warnings", "pos-enabled", "pos-disabled", "pos-prerequisite"]) rmSync(join(home, name + ".log"), { force: true })
    const r = spawnSync("bash", ["-c", proofShell(run)], { cwd: work, encoding: "utf8", env: { ...env, ROLE: "now", CHECKOUT: head, COMPARISON_MAIN: head, MAIN_BRANCH: "main", ...extra } })
    return { code: r.status, out: r.stdout + r.stderr, log: readFileSync(calls, "utf8").trim().split("\n") }
  }
  const results = (shared: SharedRun, extra: Record<string, string> = {}) => {
    const r = sh(shared.what.run!, extra), last = r.out.trimEnd().split("\n").at(-1)!
    const run: ProofRun = { key: "k", commit: head, requested: head, tree, code: r.code, ms: 1, at: 1, server: "s", last }
    const codes = stepCodes(shared, run, { commit: head, tree }, r.out)
    assert(codes, r.out)
    return { ...r, run, own: shared.checks.map(c => ownRun(shared, c, codes, run, r.out)) }
  }
  const good = results(now!)
  assert.deepEqual(good.own.map(o => [o.run.code, o.lost]), five.map(() => [0, false]), good.out)
  assert.deepEqual(good.log.filter(l => l.includes("dotnet build")), ["dotnet build Bryta.slnx -c Release"])
  assert.deepEqual(good.log.filter(l => l.startsWith("pos ")), ["pos disabled", "pos enabled", "pos prerequisite"])
  assert.equal(good.own[0]!.run.last, "release build: 0 warnings, 0 errors")
  for (const [i, profile] of ["enabled", "disabled", "prerequisite"].entries()) {
    assert.equal(good.own[i + 2]!.run.last, `pos conditional proof ok: profile=${profile}`)
    assert.equal(good.own[i + 2]!.text.match(/profile=/g)!.length, 1, "A log holds another profile")
    assert.equal(readFileSync(join(home, `pos-${profile}.log`), "utf8"), `pos conditional proof ok: profile=${profile}\n`)
  }
  // No single exit code can stand in for another one.
  for (const [i, profile] of ["enabled", "disabled", "prerequisite"].entries()) {
    const r = results(now!, { FAIL: profile })
    assert.deepEqual(r.own.map(o => o.run.code), five.map((_, at) => at === i + 2 ? 1 : 0), profile)
    assert.equal(r.code, 1)
  }
  assert.deepEqual(results(now!, { UNHEALTHY: "1" }).own.map(o => o.run.code), [0, 1, 0, 0, 0])
  // The shorter wait answers the longer one only when it was healthy. Each keeps its own log and exit code.
  const both = share([start, `${S} --release`])![0]!, starts = (r: { log: string[] }) => r.log.filter(l => l.startsWith("startup ")).map(l => l.split(" ")[1])
  const quick = results(both, { WANTS: "180" })
  assert.deepEqual(quick.own.map(o => [o.run.code, o.lost]), [[0, false], [0, false]], quick.out)
  assert.deepEqual(starts(quick), ["180"])
  assert.match(quick.own[0]!.text, /Healthy within the shorter wait/)
  const slow = results(both, { WANTS: "300" })
  assert.deepEqual(slow.own.map(o => o.run.code), [0, 1], slow.out)
  assert.deepEqual(starts(slow), ["180", "180", "300"])
  assert.deepEqual(results(both, { UNHEALTHY: "1" }).own.map(o => o.run.code), [1, 1])
  assert.deepEqual(results(both, { BROKEN: "1" }).own.map(o => o.run.code), [1, 1])
  const once = results(now!, { ONCE: "enabled" })
  assert.deepEqual(once.own.map(o => o.run.code), [0, 0, 0, 0, 0])
  assert.equal(once.log.filter(l => l === "pos enabled").length, 2)
  const warn = (text: string) => results(now!, { SAYS: text })
  const a = warn("src/A.cs(4,9): warning CS0168: unused")
  assert.deepEqual(a.own.map(o => o.run.code), [1, 0, 0, 0, 0], a.out)
  assert.match(a.own[0]!.text, /warning CS0168/)
  assert.notEqual(a.own[0]!.fault, warn("src/A.cs(4,9): warning CS0169: unused").own[0]!.fault, "Another warning on main would excuse this one")
  assert.equal(a.own[0]!.fault, warn("src/A.cs(8,1): warning CS0168: unused").own[0]!.fault)
  const broken = results(now!, { BROKEN: "1", SAYS: "src/A.cs(4,9): error CS0103: missing" })
  assert.deepEqual(broken.own.map(o => o.run.code), [1, 1, 1, 1, 1])
  assert.equal(broken.log.filter(l => l.startsWith("pos ")).length, 0)
  // A run that was cut off has no last line with the codes.
  const { run } = good
  for (const change of [{ late: true }, { code: null }, { last: "" }, { last: run.last.slice(0, -2) }]) assert.equal(stepCodes(now!, { ...run, ...change }, { commit: head }), undefined)
  const fn = /^zero_warnings\(\) \{[\s\S]*?^\}/m.exec(now!.what.run!)![0]
  const lost = sh(`rm -f "$HOME/build.log"; ${fn}\nzero_warnings`)
  assert.equal(lost.code, 1, "A missing log counted as zero warnings")
  assert.equal(sh(`mkdir "$HOME/build.log"; ${fn}\nzero_warnings; code=$?; rmdir "$HOME/build.log"; exit $code`).code, 1, "An unreadable log counted as zero warnings")
  console.log("One build, three profiles, five own exit codes and logs. Warnings, a missing log and a cut-off run prove nothing.")

  const plan = collectQuestProofs([{ id: "t", quest: "q", n: 1, title: "", brief: "", state: "done", after: [], tries: 1, prove: five.map(run => ({ run })) } satisfies Task])
  const native = nativeRelease(repo, plan.runWants)!, planned = native.plan(plan)
  assert.equal(planned.runWants.length, 1)
  assert.equal(native.what.minutes, 30)
  const release = (extra: Record<string, string> = {}) => sh(native.what.run, { WANTS: "180", ...extra })
  const ok = release()
  assert.equal(ok.code, 0, ok.out)
  assert.equal(ok.log.filter(l => l.includes("dotnet build")).length, 1)
  assert(ok.log.some(l => l.includes("-warnaserror")))
  for (const profile of ["enabled", "disabled", "prerequisite"]) {
    assert.equal(ok.log.filter(l => l === `pos ${profile}`).length, 1)
    assert.equal(readFileSync(join(home, `pos-${profile}.log`), "utf8"), `pos conditional proof ok: profile=${profile}\n`)
  }
  for (const profile of ["enabled", "disabled", "prerequisite"]) {
    assert.notEqual(release({ FAIL: profile }).code, 0, `The release hid the failure of ${profile}`)
  }
  const failures: Record<string, string>[] = [{ SAYS: "warning NU1603: other version" }, { BROKEN: "1" }, { UNHEALTHY: "1" }]
  for (const extra of failures) {
    const r = release(extra)
    assert.notEqual(r.code, 0, JSON.stringify(extra))
    assert(!r.log.some(l => l.startsWith("pos ")), JSON.stringify(extra))
  }
  assert(!existsSync(join(home, "pos-enabled.log")))
  assert(!nativeRelease(repo, [{ run: build }])!.what.run.includes("zero_warnings"))
  console.log("The release runs the three profiles in its own build, and each failure stops it.")
} finally { rmSync(home, { recursive: true, force: true }) }
