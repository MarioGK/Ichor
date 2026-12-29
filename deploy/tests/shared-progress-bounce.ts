/** A verified compile failure survives a temporary bounce to another worker tier or rental
 * without letting that other worker reuse it, while stale or replaced receipts still fail closed. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "shared-bounce-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const core = `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --sale-cancellation core`
const env = {
  HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1", PATH: process.env.PATH!, GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
const commit = (label: string) => { git("add", "."); git("commit", "-qm", label); return git("rev-parse", "HEAD") }
const count = (part: string) => readFileSync(calls, "utf8").split("\n").filter(line => line.includes(part)).length

try {
  Object.assign(process.env, env)
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { sift } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { sharedProgress } = await import("../../src/engine/shared-progress.ts")
  const { sharedChecks } = await import("../../src/shared-checks.ts")

  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "built\n")
  write(limited, `#!/bin/bash
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ] || [[ "$*" != *" --no-build -- "* ]]; then
  echo "$ROLE BUILD $(git rev-parse HEAD)" >> ${calls}
  if [ -f src/broken ]; then cat src/broken; exit 1; fi
  touch built
fi
[ "$2" = run ] || exit 0
test -f built || exit 9
name="\${!#}"
if [ ! -f "src/$name" ]; then echo "Unknown suite $name"; exit 2; fi
echo "PASS $name: 12 checks passed."`)
  write("src/A.cs", "class A {\n  void Test() {\n    int i =\n        missing;\n  }\n}")
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const load = { online: true, cores: 12, load1: 0, freeGb: 12, totalGb: 16, diskGb: 100 }
  const measured = (s: Server) => save("server", { ...s, load: { ...load, at: Date.now() } })
  const own1: Server = { id: "own1", ssh: null, on: true }
  const own2: Server = { id: "own2", ssh: null, on: true }
  const rentalA: Server = { id: "rentalA", ssh: null, on: true,
    rented: { instance: "a", from: "gold", state: "awake", made: Date.now() - 60_000, project: "bryta", shop: true } }
  const rentalB: Server = { id: "rentalB", ssh: null, on: true,
    rented: { instance: "b", from: "gold", state: "awake", made: Date.now() - 60_000, project: "bryta", shop: true } }
  const p = save("project", { id: "bryta", name: "Any name", url, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } }) as Project
  let stop = "", place = ""
  const launched: string[] = []
  byAgent.run = async (on, script, vars) => {
    if (stop === "before" && vars.ROLE === "before") return { ok: true, out: "@busy\n", err: "" }
    if (stop === "lock" && vars.READ_PROOF) return { ok: true, out: "@running " + vars.READ_PROOF + "\n", err: "" }
    if (vars.URL === url) vars.URL = bare
    if (vars.ICHOR_BUILD_CPUS) launched.push(`${on.id}/${vars.ROLE}`)
    const here = join(home, place, on.id)
    mkdirSync(here, { recursive: true })
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, HOME: here, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }
  const fresh = (q: Kept) => get("quest", q.id) as Kept
  const error = "src/A.cs(4,9): error CS0103: missing symbol"
  const broken = `${error}\nBuild FAILED.\n${error}\n    0 Warning(s)\n    1 Error(s)\n`
  const makeQuest = (n: number) => {
    const id = "q" + n
    git("switch", "-qc", id, base)
    write("src/core", "ok"); write("src/another", id); write("src/broken", broken)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", role: "repair", after: [], tries: 1, base, commit: tip,
      prove: [{ run: core, before: true, files: ["src/another"] }, { run: build }] })
    place = id
    launched.length = 0
    writeFileSync(calls, "")
    return save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip }) as Kept
  }

  // Case 1: owned (own1) records verified compile failure -> bounce to rentalB (blocked on before) -> own2 resumes.
  const q1 = makeQuest(108)
  measured(own1); measured(own2); measured(rentalA); measured(rentalB)
  stop = "before"
  await sift(p, get("server", own1.id)!, [q1])
  assert.equal(fresh(q1).sharedProgress?.filter(r => r.index === 0 && r.failure).length, 1, "own1 should save verified compile failure")
  assert.equal(count(`now BUILD ${q1.commit}`), 1)
  // Bounce to rentalB while own1's before lock is active.
  place = "q108-bounce"
  stop = "lock"
  await sift(p, get("server", rentalB.id)!, [fresh(q1)])
  const afterBounce1 = fresh(q1)
  assert.equal(afterBounce1.state, "judging")
  assert.equal(afterBounce1.provedCommit, undefined)
  const keptAfterBounce1 = afterBounce1.sharedProgress?.filter(r => r.index === 0 && r.failure).length ?? 0
  // Resume on own2 with empty disk cache.
  place = "q108-own2"
  stop = ""
  await sift(p, get("server", own2.id)!, [fresh(q1)])
  const builds1 = count(`now BUILD ${q1.commit}`)
  console.log(JSON.stringify({ case: "owned->rental->owned", keptAfterBounce1, candidateBuilds: builds1, state: fresh(q1).state }))

  // Case 2: rentalA records verified compile failure -> bounce to rentalB (follows lock back to rentalA) -> rentalA resumes.
  const q2 = makeQuest(109)
  stop = "before"
  await sift(p, get("server", rentalA.id)!, [q2])
  assert.equal(fresh(q2).sharedProgress?.filter(r => r.index === 0 && r.failure).length, 1, "rentalA should save verified compile failure")
  assert.equal(count(`now BUILD ${q2.commit}`), 1)
  place = "q109-bounce"
  stop = "lock"
  await sift(p, get("server", rentalB.id)!, [fresh(q2)])
  const afterBounce2 = fresh(q2)
  assert.equal(afterBounce2.trying?.server, rentalA.id, "rentalB should follow rentalA's active lock")
  const keptAfterBounce2 = afterBounce2.sharedProgress?.filter(r => r.index === 0 && r.failure).length ?? 0
  place = "q109-rentalA"
  stop = ""
  await sift(p, get("server", rentalA.id)!, [fresh(q2)])
  const builds2 = count(`now BUILD ${q2.commit}`)
  console.log(JSON.stringify({ case: "rentalA->rentalB->rentalA", keptAfterBounce2, candidateBuilds: builds2, state: fresh(q2).state }))

  // Case 3: direct sharedProgress check — rentalB must NOT put own1's failure in prior (cannot reuse it),
  // AND invalid/stale storedOrigin must drop the entry.
  const q3 = makeQuest(110)
  stop = "before"
  await sift(p, get("server", own1.id)!, [q3])
  const saved = fresh(q3).sharedProgress!
  const units = sharedChecks(p, [{ run: core, before: true, files: ["src/another"] }, { run: build }], [base])!
  const tree = git("rev-parse", q3.commit! + "^{tree}")
  const { read } = await import("../../src/media.ts")
  const logOf = async (r: any) => { const m = r.out && await read(r.out); return m ? new TextDecoder().decode(m.bytes) : "" }
  const started = fresh(q3).events!.find(e => e.what === "step" && e.step === "test" && e.server === own1.id)!.at
  const validOwn = { quest: q3.id, round: q3.round, started, ssh: null }
  let persisted: Kept["sharedProgress"]
  const receipts = () => persisted
  const res = await sharedProgress(units, { head: q3.commit!, tree, main: base }, logOf, {
    previous: saved,
    origin: () => undefined,
    storedOrigin: s => s === own1.id ? validOwn : undefined,
    save: r => { persisted = r },
  }, false)
  assert(!("wait" in res))
  assert.equal(res.sourceFailure?.previous(), undefined, "other-worker failure must not become reusable prior")
  assert.equal(res.proofs.length, 0, "other-worker failure must not become reusable proof")
  assert.equal(receipts(), undefined, "valid other-worker failure must not be erased")

  // A sibling completing without a new candidate run must keep the preserved failure.
  const beforeUnit = units[1]!
  const validBefore = {
    key: "k-before", commit: base, requested: base, from: q3.commit!, tree: git("rev-parse", base + "^{tree}"),
    comparisonMain: base, code: 1, ms: 50, at: Date.now(), server: rentalB.id, out: "before-out",
    last: `Bryta checks ${beforeUnit.digest}: ${beforeUnit.parts.map(() => "1").join(" ")}`,
  }
  res.onUpdate([{ id: "shared-0", what: units[0]!.what, state: "runs" }, { id: "shared-1", what: beforeUnit.what, state: "runs", before: validBefore }])
  assert.equal(receipts()?.filter(r => r.index === 0 && r.run.out === saved[0]!.run.out).length, 1, "sibling update must keep preserved failure")
  assert.equal(receipts()?.filter(r => r.index === 1 && r.run.out === "before-out").length, 1, "sibling update must save completed before run")

  // A new candidate run replacing index 0 must drop the preserved failure.
  res.onUpdate([{ id: "shared-0", what: units[0]!.what, state: "runs", now: { ...saved[0]!.run, out: "new-now-out", cache: "fresh", reused: false } }])
  assert.equal(receipts()?.filter(r => r.index === 0).length, 0, "new candidate run must drop preserved failure")

  let dropped: any = "unchanged"
  await sharedProgress(units, { head: q3.commit!, tree, main: base }, logOf, {
    previous: saved,
    origin: () => undefined,
    storedOrigin: () => undefined,
    save: r => { dropped = r },
  }, false)
  assert.deepEqual(dropped, [], "invalid/stale receipt must be dropped")

  let freshDropped: any = "unchanged"
  await sharedProgress(units, { head: q3.commit!, tree, main: base }, logOf, {
    previous: saved,
    origin: () => undefined,
    storedOrigin: () => validOwn,
    save: r => { freshDropped = r },
  }, true)
  assert.deepEqual(freshDropped, [], "fresh review must drop preserved failure")

  assert.equal(keptAfterBounce1, 1, "owned failure was erased during rental bounce")
  assert.equal(builds1, 1, "owned worker compiled twice after rental bounce")
  assert.equal(keptAfterBounce2, 1, "rental failure was erased during lock-follow bounce")
  assert.equal(builds2, 1, "original rental compiled twice after lock-follow bounce")
  assert.equal(fresh(q1).state, "working")
  assert.equal(fresh(q2).state, "working")
  assert.equal(fresh(q1).provedCommit, undefined)
  assert.equal(fresh(q2).provedCommit, undefined)
  console.log("Verified compile failures survived temporary bounces without cross-tier reuse or stale retention.")
} finally { rmSync(home, { recursive: true, force: true }) }
