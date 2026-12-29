/** Which planned Bryta commands share the one built checkout of a release, run for real against stand-ins for .NET. */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { collectQuestProofs, planProveAll } from "../../src/proof-comparison.ts"
import { proofShell } from "../../src/proof-shell.ts"
import { nativeRelease } from "../../src/release-checks.ts"
import type { Prove, Task } from "../../src/types.ts"

const repo = { url: "git@github.com:bryta-tech/bryta.git" }
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const trap = "trap '.agents/skills/bryta-efficient-dev/scripts/mine.sh --stop' EXIT; "
const vouchers = "tests/Bryta.Journey/Chapters/LojaJourney.Vouchers.cs"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const journey = `${limited} dotnet run --project tests/Bryta.Journey -c Release`
const sale = (suite: string) => `${journey} -- --sale-cancellation ${suite}`
const voucher = (name: string) => `BRYTA_JOURNEY_VOUCHERS=${name} ${journey} -- --app loja`
const task = (n: number, prove: Prove[]) => ({ id: `t${n}`, quest: "q", n, title: "", brief: "", state: "done", after: [], tries: 1, prove }) as unknown as Task
const planned = (tasks: Task[]) => {
  const native = nativeRelease(repo, collectQuestProofs(tasks).runWants)!
  return { native, plan: native.plan(collectQuestProofs(tasks)) }
}

// Every form folds, or keeps its own check. Nothing is dropped.
const folds = [
  review, `bash ${review}`, build, `${build} -p:RestoreLockedMode=true`, `${startup} --release`, `${limited} ${startup} --release`,
  `${trap}${startup} --release --no-build`, `${journey} -- --app loja`, `${journey} --no-build -- --app loja --no-build`,
  `${journey} -- --receivable-selection`, sale("core"), voucher("ledger"),
  `set -eu; L=${limited}; "$L" dotnet build Bryta.slnx -c Release && "$L" dotnet run --project tests/Bryta.Journey -c Release --no-build -- --pos-cart-removal`,
  `set -e; ${trap}${review}; ${build}; ${startup} --release --no-build; ${journey} --no-build -- --app loja --no-build`,
]
const own = [
  `${build}; ${sale("core")}`, `set -e; ${build} && ${review}; ${startup} --release`, `${build} || true`, `${sale("core")} | tail -5`,
  `${sale("core")} $(id)`, `${sale("core")} > out`, `${journey} --`, `${journey} -- --help`, voucher("other"),
  `BRYTA_JOURNEY_VOUCHERS=ledger ${build}`, `BRYTA_JOURNEY_VOUCHERS=ledger ${sale("core")}`, `X=1 ${build}`, `${journey} -c Debug -- --app loja`,
  `set -e; L=./other.sh; "$L" dotnet build Bryta.slnx -c Release`, `trap 'exit 0' EXIT; ${build}`, "dotnet test",
]
for (const run of folds) assert.equal(planned([task(1, [{ run }])]).plan.runWants.length, 1, run)
for (const run of own) assert.deepEqual(planned([task(1, [{ run }])]).plan.runWants.map(w => w.run).filter(r => r === run), [run], run)
for (const what of [{ run: build, exit: 1 }, { run: review, before: true }]) {
  assert.equal(planned([task(1, [what])]).plan.runWants.length, 2, JSON.stringify(what))
}
console.log(`${folds.length} known forms share the build. ${own.length + 2} others keep their own check.`)

const home = mkdtempSync("/tmp/ichor-native-plans-"), work = join(home, "work"), calls = join(home, "calls")
const env = { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" }
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
try {
  mkdirSync(work)
  git("init", "-qb", "main")
  write(review, `#!/bin/bash\necho review >> ${calls}`)
  write(startup, `#!/bin/bash\necho startup >> ${calls}`)
  // FAIL names the checks that fail, STEP is what the Loja chapter prints.
  write(limited, `#!/bin/bash
echo "cpus $BRYTA_CPUS \${BRYTA_JOURNEY_VOUCHERS:+vouchers=$BRYTA_JOURNEY_VOUCHERS }$*" >> ${calls}
if [ "$2" = build ]; then touch ${home}/built; [[ ",\${FAIL:-}," != *,build,* ]]; exit; fi
if [ "$1" != dotnet ]; then exec "$@"; fi
test -f ${home}/built && [[ "$*" == *" --no-build -- "* ]] || exit 9
[[ "$*" == *"--app loja"* ]] && echo "\${STEP-PASS loja / 12 voucher features and isolated register session are prepared (3.10s)}"
[[ ",\${FAIL:-}," != *",\${!#},"* ]]`)
  write(vouchers, "                if (executed.Count != 4)\n")
  git("add", "."); git("commit", "-qm", "main")
  const main = git("rev-parse", "HEAD")
  git("update-ref", "refs/remotes/origin/main", main)
  const execute = (run: string, extra: Record<string, string> = {}) => {
    rmSync(join(home, "built"), { force: true })
    writeFileSync(calls, "")
    const r = spawnSync("bash", ["-c", proofShell(run)], { cwd: work, encoding: "utf8", env: { ...env, ROLE: "now", CHECKOUT: git("rev-parse", "HEAD"), COMPARISON_MAIN: main, MAIN_BRANCH: "main", ...extra } })
    return { code: r.status, out: r.stdout + r.stderr, log: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) }
  }
  const builds = (log: string[]) => log.filter(line => line.includes("dotnet build")).length

  const files = ["tests/Bryta.Journey/Program.cs"]
  const regression = (suite: string): Prove => ({ run: sale(suite), before: true, files, minutes: 5 })
  const suites = ["core", "receivables", "tenders"]
  const tasks = [task(1, [...suites.map(regression), { run: review }, { run: build }, { run: `${startup} --release` }])]
  const { native, plan } = planned(tasks)
  const ok = execute(native.what.run)
  assert.equal(ok.code, 0, ok.out)
  assert.equal(builds(ok.log), 1)
  for (const suite of suites) assert(ok.log.some(line => line.endsWith(`--no-build -- --sale-cancellation ${suite}`)), suite)
  assert.equal(execute(native.what.run, { FAIL: "tenders" }).code, 1, "A failed suite passed the release")
  assert(ok.log[1]!.startsWith("cpus 4 "))
  assert(execute(native.what.run, { ICHOR_BUILD_CPUS: "8", BRYTA_CPUS: "8" }).log[1]!.startsWith("cpus 8 "))
  console.log("Three suites, the build, the startup and the review ran in one built checkout. A failed suite failed it.")

  assert.deepEqual(plan.runWants.map(w => !!w.before), [true, false])
  const old = plan.runWants[0]!
  assert.deepEqual(old.files, files)
  assert.equal(execute(old.run!).code, 0)
  const before = (extra: Record<string, string>) => execute(old.run!, { ROLE: "before", ...extra })
  const allFail = before({ FAIL: suites.join(",") })
  assert.equal(allFail.code, 1, allFail.out)
  assert.equal(builds(allFail.log), 1)
  assert.equal(before({ FAIL: "core,tenders" }).code, 0, "A suite that passes on the old code was hidden by the others")
  assert.equal(before({ FAIL: "build" }).code, 1)
  const release = (landing: boolean, merged: boolean) => planProveAll([{ id: "q", tasks }], {
    main, landing, mandatory: native, ...(merged && { merged: { plan: (p: typeof plan) => native.plan(p), key: (w: Prove) => w.run ?? "", covered: new Map() } }),
  }).wants
  assert.deepEqual(release(true, true).map(w => !!w.before), [true, false])
  assert.deepEqual(release(true, false).map(w => !!w.before), [false, false])
  const parts = planned([task(1, [regression("core")]), task(2, [{ ...regression("tenders"), files: ["other.cs"] }])]).plan
  assert.deepEqual(parts.runWants.map(w => w.files?.[0]), [files[0], "other.cs", undefined], "Files of one part reached the old code of another")
  console.log("The old code is built once for the same files. One suite that passes there is not hidden by those that fail.")

  // A lock fault is inconclusive, even inside a conditional on the old
  // checkout or its fallback when building the whole solution failed.
  for (const run of [`${startup} --release`, `${build} && ${startup} --release`]) {
    const [comparison] = planned([task(1, [{ run, before: true }])]).plan.runWants
    const oldHost = { ROLE: "before", ICHOR_BRYTA_STARTUP_LOCK: home, FAIL: run.startsWith(build) ? "" : "build" }
    assert.equal(execute(comparison!.run!, oldHost).code, 126)
    const locked = execute(comparison!.run!, { ...oldHost, ICHOR_BRYTA_STARTUP_LOCK: join(home, "port.lock") })
    assert.equal(locked.code, 0, locked.out)
    assert(locked.log.includes("startup"))
  }
  console.log("A broken startup lock cannot certify a failure on the old checkout.")

  const loja = planned([task(1, [...["ledger", "recovery"].map(v => ({ run: voucher(v) })), { run: `${journey} -- --app loja` }])]).native.what
  const scenarios = (log: string[]) => log.filter(line => line.includes("vouchers=")).length
  const full = execute(loja.run, { BRYTA_JOURNEY_VOUCHERS: "ledger" })
  assert.equal(full.code, 0, full.out)
  assert.equal(scenarios(full.log), 0, "An inherited selection reached the full chapter")
  assert(full.out.includes("ran the voucher scenarios: ledger, recovery."))
  assert.equal(scenarios(execute(loja.run, { STEP: "PASS loja / 12 something else (1s)" }).log), 2)
  assert.equal(execute(loja.run, { FAIL: "--no-build" }).code, 1)
  write(vouchers, "// no guard\n"); git("commit", "-qam", "without the guard")
  assert.equal(scenarios(execute(loja.run).log), 2)
  assert.equal(scenarios(execute(planned([task(1, [{ run: voucher("ledger") }])]).native.what.run).log), 1)
  console.log("The full Loja chapter covers voucher scenarios only with its guard and its step. Otherwise each one runs.")

  const minutes = (...runs: string[]) => planned([task(1, runs.map(run => ({ run })))]).native.what.minutes
  assert.deepEqual([minutes(build), minutes(sale("core")), minutes(`${journey} -- --app loja`), minutes(...["loja", "crm", "juris"].map(a => `${journey} -- --app ${a}`))], [15, 17, 25, 30])
} finally { rmSync(home, { recursive: true, force: true }) }
