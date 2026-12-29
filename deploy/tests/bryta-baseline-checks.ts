/** Exact Bryta host-startup seed/upgrade pairs share one Release build and a private baseline directory outside the
 * checkout while preserving individual proof IDs, commands, exit codes and logs. Real Git, shell and engine, no .NET. */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { baselinePairs, parseBaseline, safeBaselinePath } from "../../src/bryta-baseline-checks.ts"
import type { Kept } from "../../src/engine/kept.ts"
import { plannedBuild } from "../../src/proof-build.ts"
import { collectQuestProofs } from "../../src/proof-comparison.ts"
import { proofShell } from "../../src/proof-shell.ts"
import { nativeRelease } from "../../src/release-checks.ts"
import { again, ownRun, sharedChecks, stepCodes } from "../../src/shared-checks.ts"
import type { Project, ProofRun, Prove, Task } from "../../src/types.ts"

const repo = { url: "https://github.com/bryta-tech/bryta" }
const url = "git@github.com:Bryta-Tech/Bryta.git"
const L = ".agents/skills/bryta-build/scripts/limited.sh"
const R = ".agents/skills/bryta-review/scripts/review-diff.sh"
const S = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const build = `${L} dotnet build Bryta.slnx -c Release`
const loja = `${L} dotnet run --project tests/Bryta.Journey -c Release -- --app loja --no-build`
const seed = (rel = ".q112-baseline", extra = "") => `${S}${extra} --release --no-build --seed-baseline "$PWD/${rel}"`
const upgrade = (rel = ".q112-baseline", extra = "") => `${S}${extra} --release --no-build --upgrade-from "$PWD/${rel}"`
const q112: Prove[] = [{ run: R }, { run: build }, { run: seed() }, { run: upgrade() }, { run: loja }]

// --- 1. Grammar, path safety and pair invalidation ---
assert.deepEqual(parseBaseline(seed()), { kind: "seed", rel: ".q112-baseline", seconds: 180 })
assert.deepEqual(parseBaseline(upgrade()), { kind: "upgrade", rel: ".q112-baseline", seconds: 180 })
assert.deepEqual(parseBaseline(`${L} ${seed(".tmp/base-1", " 300")}`), { kind: "seed", rel: ".tmp/base-1", seconds: 300 })
assert.deepEqual(parseBaseline(`bash ${upgrade("upgrade-baseline", " 180")}`), { kind: "upgrade", rel: "upgrade-baseline", seconds: 180 })

const unsafePaths = [
  "", ".", "..", "../outside", "a/../b", "..hidden", "/tmp/x", "a//b", "a/b/",
  ".git", ".git/hooks", "a/.git/b", "node_modules", "node_modules/x", "artifacts",
  "src/base", "tests/base", "docs/base", ".agents/base", "-flag", "a b",
  "a;id", "$(id)", "`id`", "$OTHER", "a'b", 'a"b', "a\nb", "a*b",
]
for (const bad of unsafePaths) {
  assert.equal(safeBaselinePath(bad), false, `should reject path: ${JSON.stringify(bad)}`)
  assert.equal(parseBaseline(seed(bad)), undefined, `should reject seed path: ${JSON.stringify(bad)}`)
  assert.equal(parseBaseline(upgrade(bad)), undefined, `should reject upgrade path: ${JSON.stringify(bad)}`)
}
assert.equal(safeBaselinePath("artifacts/q112-baseline"), true)
assert.equal(safeBaselinePath(".q112-baseline"), true)

const nearMisses = [
  seed() + " ", " " + seed(), seed() + " --debug", seed() + " && true", seed() + "; true",
  seed().replace("--release --no-build", "--no-build --release"),
  seed().replace(" --no-build", ""),
  seed().replace("--release", "--debug"),
  seed("x", " 90"),
  seed("x", " 301"),
  `X=1 ${seed()}`,
  seed().replace('"$PWD/.q112-baseline"', "$PWD/.q112-baseline"),
  seed().replace('"$PWD/.q112-baseline"', "'$PWD/.q112-baseline'"),
  seed().replace('"$PWD/.q112-baseline"', '"/tmp/.q112-baseline"'),
  `${build} && ${seed()}`,
]
for (const bad of nearMisses) assert.equal(parseBaseline(bad), undefined, `should reject cmd: ${bad}`)

assert.equal(baselinePairs([{ run: seed() }]).length, 0, "seed alone")
assert.equal(baselinePairs([{ run: upgrade() }]).length, 0, "upgrade alone")
assert.equal(baselinePairs([{ run: seed(".a") }, { run: upgrade(".b") }]).length, 0, "mismatched paths")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade() }, { run: seed(".q112-baseline", " 300") }]).length, 0, "conflicting seed")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade() }, { run: upgrade(".q112-baseline", " 300") }]).length, 0, "conflicting upgrade")
assert.equal(baselinePairs([{ run: seed(), before: true }, { run: upgrade() }]).length, 0, "before on seed")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade(), before: true }]).length, 0, "before on upgrade")
assert.equal(baselinePairs([{ run: seed(), exit: 1 }, { run: upgrade() }]).length, 0, "nonzero seed")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade(), files: ["a"] }]).length, 0, "files overlay")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade() }, { run: "test -d .q112-baseline" }]).length, 0, "other command references path")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade() }, { run: seed() + " --extra" }]).length, 0, "extra variant references path")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade() }, { run: upgrade(), before: true }]).length, 0, "comparison references path")
assert.equal(baselinePairs([{ run: seed() }, { run: upgrade() }, { run: seed(".q112-baseline2") }]).length, 1, "sibling prefix path must not collide")

const [now, ...olds] = sharedChecks(repo, q112, [])!
assert.equal(olds.length, 0)
assert.deepEqual(now!.checks.map(c => c.at), [1, 2, 3, 4], "P5 review stays independent, P6-P9 share build")
const seedPart = now!.parts.find(p => p.name.startsWith("seed-"))!
const upgradePart = now!.parts.find(p => p.name.startsWith("upgrade-"))!
assert(seedPart && upgradePart)
assert(now!.parts.indexOf(now!.parts.find(p => p.name === "build")!) < now!.parts.indexOf(seedPart))
assert(now!.parts.indexOf(seedPart) < now!.parts.indexOf(upgradePart))
assert.equal(plannedBuild(now!.what.run!), "bryta-startup")
assert.equal(sharedChecks({ url: "https://github.com/other/bryta" }, q112, []), undefined)
assert.equal(sharedChecks(repo, [{ run: seed() }], []), undefined)
assert.equal(sharedChecks(repo, [{ run: upgrade() }], []), undefined)
assert.equal(sharedChecks(repo, [{ run: seed() }, { run: upgrade() }], [])![0]!.checks.length, 2)

// `again` keeps the paired seed/upgrade together and keeps the requested check at index 0.
const seedRetry = again(repo, now!, [2])
assert.deepEqual(seedRetry.checks.map(c => c.at), [0])
assert.deepEqual(seedRetry.checks[0]!.parts, ["build", seedPart.name])
const upgradeRetry = again(repo, now!, [3])
assert.deepEqual(upgradeRetry.checks.map(c => c.at), [0])
assert.deepEqual(upgradeRetry.checks[0]!.parts, ["build", upgradePart.name])
assert.deepEqual(upgradeRetry.checks[0]!.needs, [seedPart.name])

// `nativeRelease` folds the valid pair and always runs seed+upgrade, while keeping invalid/partial checks separate.
const relPlan = collectQuestProofs([{ id: "t", quest: "q", n: 1, title: "", brief: "", state: "done", after: [], tries: 1, prove: q112 } satisfies Task])
const rel = nativeRelease(repo, relPlan.runWants)!
assert.equal(rel.plan(relPlan).runWants.length, 1)
assert(rel.what.run.includes("--seed-baseline") && rel.what.run.includes("--upgrade-from"))
assert(rel.what.run.includes("'.q112-baseline' run_startup "))
const halfPlan = collectQuestProofs([{ id: "t", quest: "q", n: 1, title: "", brief: "", state: "done", after: [], tries: 1, prove: [{ run: build }, { run: upgrade() }] } satisfies Task])
assert.deepEqual(nativeRelease(repo, halfPlan.runWants)!.plan(halfPlan).runWants.map(w => w.run).filter(r => r === upgrade()), [upgrade()])
console.log("Parser, path safety, invalidation, again(), and nativeRelease planning hold.")

// --- 2. Shell behavior against stand-in mirroring real host-startup.sh ---
const home = mkdtempSync(join(tmpdir(), "ichor-baseline-checks-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const env = {
  HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1", PATH: process.env.PATH!, GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
const commit = (label: string) => { git("add", "."); git("commit", "-qm", label); return git("rev-parse", "HEAD") }
const count = (part: string) => readFileSync(calls, "utf8").split("\n").filter(line => line.includes(part)).length
const startups = (flag: string) => readFileSync(calls, "utf8").split("\n").filter(line => line.startsWith("startup ") && line.includes(flag)).length
try {
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "artifacts/\n")
  write(R, `#!/bin/bash\necho review >> ${calls}\n`)
  write(L, `#!/bin/bash
echo "limited $*" >> ${calls}
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ]; then
  echo "BUILD $*" >> ${calls}
  if [ -f src/broken ]; then echo "src/A.cs(1,1): error CS0103: missing"; exit 1; fi
  mkdir -p artifacts/bin/Bryta.Host/release
  touch artifacts/bin/Bryta.Host/release/Bryta.Host.dll
  exit 0
fi
test -f artifacts/bin/Bryta.Host/release/Bryta.Host.dll || { echo "missing release dll"; exit 9; }
echo "PASS loja: ok"`)
  write(S, `#!/usr/bin/env bash
set -euo pipefail
echo "startup $*" >> ${calls}
config=""; no_build=0; upgrade_from=""; seed_baseline=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --release) config=release; shift ;;
    --no-build) no_build=1; shift ;;
    --upgrade-from) upgrade_from="$2"; shift 2 ;;
    --seed-baseline) seed_baseline="$2"; shift 2 ;;
    ''|*[!0-9]*) exit 2 ;;
    *) shift ;;
  esac
done
root="$(git rev-parse --show-toplevel)"
cd "$root"
if [ -n "$upgrade_from" ] && [ ! -d "$upgrade_from" ]; then
  echo "host-startup: --upgrade-from path is not a directory: $upgrade_from" >&2
  exit 2
fi
dll="$root/artifacts/bin/Bryta.Host/$config/Bryta.Host.dll"
if [ "$no_build" -eq 1 ] && [ ! -f "$dll" ]; then
  echo "host-startup: --no-build was passed but $dll does not exist; build src/Bryta.Host first." >&2
  exit 1
fi
if [ -n "$upgrade_from" ]; then
  test -f "$upgrade_from/seed.ok" || { echo "host-startup: missing seed.ok" >&2; exit 1; }
  if [ -f src/fail-upgrade ]; then echo "FAIL SchemaRefused: $(cat src/fail-upgrade)"; exit 1; fi
  echo "seeded temporary data root from $upgrade_from"
fi
if [ -n "$seed_baseline" ]; then
  if [ "\${PARTIAL_FIRST:-}" = yes ] && [ ! -f "$HOME/first" ]; then
    mkdir -p "$seed_baseline"; touch "$HOME/first" "$seed_baseline/partial"; exit 4
  fi
  if [ "\${LINKED_SEED:-}" = yes ]; then ln -s "$HOME" "$seed_baseline"; exit 0; fi
  if [ -f src/fail-seed ]; then echo "FAIL BUI001: $(cat src/fail-seed)"; exit 1; fi
  if [ ! -f src/no-seed-dir ]; then
    mkdir -p "$seed_baseline"
    echo "ok" > "$seed_baseline/seed.ok"
    echo "host-startup: seeded baseline data root at $seed_baseline"
  fi
fi
echo "readiness: Healthy in 0.1s"
echo "host-startup: started with no errors in 0.1s"`)
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const runDirect = (extra: Record<string, string> = {}) => {
    const head = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}")
    git("update-ref", "refs/remotes/origin/main", head)
    writeFileSync(calls, "")
    const r = spawnSync("bash", ["-c", proofShell(now!.what.run!)], {
      cwd: work, encoding: "utf8", env: { ...env, ROLE: "now", CHECKOUT: head, COMPARISON_MAIN: head, MAIN_BRANCH: "main", ...extra },
    })
    const out = r.stdout + r.stderr, last = out.trimEnd().split("\n").at(-1)!
    const pr: ProofRun = { key: "k", commit: head, requested: head, tree, code: r.status, ms: 1, at: 1, server: "s", last }
    const codes = stepCodes(now!, pr, { commit: head, tree }, out)
    assert(codes, out)
    return { code: r.status, out, log: readFileSync(calls, "utf8").trim().split("\n"), own: now!.checks.map(c => ownRun(now!, c, codes, pr, out)) }
  }
  const key = now!.baselines![0]!.key
  const dir = join(home, `bryta-baseline-${key}`)

  mkdirSync(dir)
  writeFileSync(join(dir, "keep"), "unrelated")
  const scratch = () => readdirSync(home).filter(name => name.startsWith("ichor-baseline-"))
  // Safe pass: one build, seed then upgrade, private dir cleaned up, checkout untouched.
  const good = runDirect()
  assert.equal(good.code, 0, good.out)
  assert.equal(good.log.filter(l => l.startsWith("BUILD ")).length, 1)
  assert.deepEqual(good.own.map(o => [o.run.code, o.lost]), [[0, false], [0, false], [0, false], [0, false]])
  assert.equal(readFileSync(join(dir, "keep"), "utf8"), "unrelated")
  assert.deepEqual(scratch(), [])
  assert(!existsSync(join(work, ".q112-baseline")), "checkout must remain untouched")
  assert(good.own[1]!.text.includes("seeded baseline data root at"))
  assert(!good.own[2]!.text.includes("seeded baseline data root at"), "upgrade log should not include seed output")
  assert(good.own[2]!.text.includes("seeded temporary data root from"))
  assert.equal(new Set(good.own.map(o => o.run.key)).size, 4)

  // Scratch space belongs only to this attempt. A partially written seed must never feed the retry.
  const falsePass: ProofRun = {
    key: "receipt", commit: base, requested: base, tree: git("rev-parse", "HEAD^{tree}"), code: 1, ms: 1, at: 1, server: "s",
    last: "Bryta checks " + now!.digest + ": " + now!.parts.map(p => p === seedPart ? 1 : 0).join(" "),
  }
  assert.equal(stepCodes(now!, falsePass, { commit: base }), undefined, "an upgrade cannot pass when its seed failed")
  const retry = runDirect({ PARTIAL_FIRST: "yes" })
  assert.equal(retry.code, 0, retry.out)
  const seeded = retry.log.filter(l => l.startsWith("startup ") && l.includes("--seed-baseline")).map(l => l.split(" ").at(-1))
  const consumed = retry.log.filter(l => l.startsWith("startup ") && l.includes("--upgrade-from")).map(l => l.split(" ").at(-1))
  assert.equal(seeded.length, 2)
  assert.notEqual(seeded[0], seeded[1])
  assert.deepEqual(consumed, [seeded[1]])
  assert.deepEqual(scratch(), [])
  const unsafeSeed = runDirect({ LINKED_SEED: "yes" })
  assert.deepEqual(unsafeSeed.own.map(o => o.run.code), [0, 1, 2, 0])
  assert.equal(startups("--upgrade-from"), 0)
  assert.equal(readFileSync(join(dir, "keep"), "utf8"), "unrelated")
  assert.deepEqual(scratch(), [])
  console.log("Private retries ignore stale folders, reject linked seed data and leave unrelated files untouched.")

  // Seed returns 0 without creating directory -> seed fails, upgrade does not run.
  write("src/no-seed-dir", "1")
  const noDir = runDirect()
  assert.deepEqual(noDir.own.map(o => o.run.code), [0, 1, 2, 0])
  assert.match(noDir.own[1]!.text, /seed baseline directory was not created/)
  assert.match(noDir.own[2]!.text, /Not run: the seed baseline step failed/)
  assert.equal(noDir.own[2]!.fault, undefined)
  assert(!noDir.log.some(l => l.includes("--upgrade-from")))
  rmSync(join(work, "src/no-seed-dir"))

  // Pre-existing file or symlink in checkout at .q112-baseline -> refused with exit 2.
  write(".q112-baseline/keep", "important")
  const existing = runDirect()
  assert.deepEqual(existing.own.map(o => o.run.code), [0, 2, 2, 0])
  assert.match(existing.own[1]!.text, /refusing existing baseline path/)
  assert.equal(readFileSync(join(work, ".q112-baseline/keep"), "utf8"), "important")
  rmSync(join(work, ".q112-baseline"), { recursive: true, force: true })

  symlinkSync(home, join(work, ".q112-baseline"))
  const linked = runDirect()
  assert.deepEqual(linked.own.map(o => o.run.code), [0, 2, 2, 0])
  assert.match(linked.own[1]!.text, /refusing symlink baseline path/)
  rmSync(join(work, ".q112-baseline"))

  // Build failure -> both seed and upgrade fail with "Not run: the build failed."
  write("src/broken", "1")
  const broken = runDirect()
  assert.deepEqual(broken.own.map(o => o.run.code), [1, 1, 1, 1])
  assert.match(broken.own[2]!.text, /Not run: the build failed/)
  rmSync(join(work, "src/broken"))

  // nativeRelease refuses existing symlink/file at release time and runs seed+upgrade without migration diff.
  const head = git("rev-parse", "HEAD")
  writeFileSync(calls, "")
  const relRun = spawnSync("bash", ["-c", proofShell(rel.what.run)], {
    cwd: work, encoding: "utf8", env: { ...env, ROLE: "now", CHECKOUT: head, COMPARISON_MAIN: head, MAIN_BRANCH: "main" },
  })
  assert.equal(relRun.status, 0, relRun.stdout + relRun.stderr)
  assert.equal(count("BUILD "), 1)
  assert.equal(startups("--seed-baseline"), 1)
  assert.equal(startups("--upgrade-from"), 1)
  write(".q112-baseline/keep", "important")
  const relBlocked = spawnSync("bash", ["-c", proofShell(rel.what.run)], {
    cwd: work, encoding: "utf8", env: { ...env, ROLE: "now", CHECKOUT: head, COMPARISON_MAIN: head, MAIN_BRANCH: "main" },
  })
  assert.equal(relBlocked.status, 2, relBlocked.stdout + relBlocked.stderr)
  assert.match(relBlocked.stdout + relBlocked.stderr, /refusing existing baseline path/)
  assert.equal(readFileSync(join(work, ".q112-baseline/keep"), "utf8"), "important")
  rmSync(join(work, ".q112-baseline"), { recursive: true, force: true })
  const two = [...q112, { run: seed("artifacts/separate", " 300") }, { run: upgrade("artifacts/separate") }]
  const combined = nativeRelease(repo, two)!
  const runTwo = () => {
    writeFileSync(calls, "")
    return spawnSync("bash", ["-c", proofShell(combined.what.run)], {
      cwd: work, encoding: "utf8", env: { ...env, ROLE: "now", CHECKOUT: head, COMPARISON_MAIN: head, MAIN_BRANCH: "main", ICHOR_BRYTA_STARTUP_LOCK: join(home, "startup.lock") },
    })
  }
  const twice = runTwo()
  assert.equal(twice.status, 0, twice.stdout + twice.stderr)
  assert.equal(count("BUILD "), 1)
  const paths = readFileSync(calls, "utf8").split("\n").filter(line => line.startsWith("startup ")).map(line => line.split(" ").at(-1))
  assert.equal(paths.length, 4)
  assert.notEqual(paths[0], paths[2])
  assert.deepEqual(paths, [paths[0], paths[0], paths[2], paths[2]])
  assert.deepEqual(scratch(), [])
  write("src/fail-seed", "release seed failed")
  const refusesSeed = runTwo()
  assert.equal(refusesSeed.status, 1, refusesSeed.stdout + refusesSeed.stderr)
  assert.equal(startups("--upgrade-from"), 0)
  assert.deepEqual(scratch(), [])
  rmSync(join(work, "src/fail-seed"))
  console.log("Two release pairs each used their own fresh data under the startup lock, and a failed seed stopped release.")
  console.log("Shell guards, ordering, cleanup, private directory and nativeRelease execution hold.")

  // --- 3. Real engine (sift) end-to-end ---
  Object.assign(process.env, env)
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { sift } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { proofText, timing } = await import("../../src/proving.ts")
  timing.shopWaitMs = 30_000
  const workshop = () => save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 32, load1: 0, freeGb: 32, totalGb: 32, diskGb: 100 } })
  const p = save("project", { id: "bryta", name: "Bryta", url, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } }) as Project
  byAgent.run = async (_, script, vars) => {
    if (vars.URL === url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }
  let n = 0
  const runQuest = async (files: Record<string, string>, prove = q112, mainFiles: Record<string, string> = {}) => {
    const id = "q" + ++n
    git("switch", "-qc", id, base)
    if (Object.keys(mainFiles).length) {
      for (const [f, b] of Object.entries(mainFiles)) write(f, b)
      const m = commit("main-" + id)
      git("push", "-qf", "origin", `${m}:main`)
    }
    for (const [f, b] of Object.entries({ ["src/z" + n]: id, ...files })) write(f, b)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", after: [], tries: 1, base, commit: tip, prove })
    save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip })
    writeFileSync(calls, "")
    await sift(p, workshop(), [get("quest", id) as Kept])
    git("push", "-qf", "origin", `${base}:main`)
    const q = get("quest", id) as Kept
    return { q, by: q.proofs ?? [], states: (q.proofs ?? []).map(pr => pr.state) }
  }

  // Q112 P5-P9 happy path: one build, seed before upgrade, all 5 pass with preserved commands & distinct logs.
  const ok = await runQuest({})
  assert.deepEqual(ok.states, ["ok", "ok", "ok", "ok", "ok"], JSON.stringify(ok.by))
  assert.equal(ok.q.provedCommit, ok.q.commit)
  assert.equal(count("BUILD "), 1)
  assert.deepEqual(ok.by.map(pr => pr.what.run), q112.map(w => w.run))
  assert.equal(new Set(ok.by.map(pr => pr.now!.out)).size, 5)
  const seedLog = await proofText(ok.by[2]!, 4_000), upgLog = await proofText(ok.by[3]!, 4_000)
  assert(seedLog.startsWith(`$ ${seed()}\n`) && seedLog.includes("seeded baseline data root at"))
  assert(upgLog.startsWith(`$ ${upgrade()}\n`) && upgLog.includes("seeded temporary data root from"))
  assert(!upgLog.includes("seeded baseline data root at"))

  // Upgrade fails on candidate, passes on main -> P7 ok, P8 bad.
  const badUpg = await runQuest({ "src/fail-upgrade": "column missing" })
  assert.deepEqual(badUpg.states, ["ok", "ok", "ok", "bad", "ok"], JSON.stringify(badUpg.by))
  assert.equal(badUpg.q.state, "working")
  assert(!badUpg.q.provedCommit)

  // Upgrade fails the same way on main -> P7 ok, P8 none.
  const sameUpg = await runQuest({}, q112, { "src/fail-upgrade": "column missing" })
  assert.deepEqual(sameUpg.states, ["ok", "ok", "ok", "none", "ok"], JSON.stringify(sameUpg.by))
  assert.match(sameUpg.by[3]!.why!, /same way on the main branch/)

  // Seed fails with different errors on candidate vs main -> P7 bad, P8 bad (NOT falsely marked none!).
  const badSeed = await runQuest({ "src/fail-seed": "candidate error" }, q112, { "src/fail-seed": "main error" })
  assert.deepEqual(badSeed.states, ["ok", "ok", "bad", "bad", "ok"], JSON.stringify(badSeed.by))
  assert.equal(badSeed.by[3]!.now?.code, 2)
  assert(!badSeed.q.provedCommit)

  // Changed path keeps P7 and P8 independent (isolated checkouts fail with exit 1 and 2 just like before).
  const mismatch = await runQuest({}, [{ run: R }, { run: build }, { run: seed(".a") }, { run: upgrade(".b") }, { run: loja }])
  assert.deepEqual(mismatch.states, ["ok", "ok", "bad", "bad", "ok"], JSON.stringify(mismatch.by))
  assert.equal(mismatch.by[2]!.now?.code, 1)
  assert.equal(mismatch.by[3]!.now?.code, 2)
  console.log("Real engine Q112 P5-P9, main comparison, seed failure guard and mismatch invalidation hold.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
