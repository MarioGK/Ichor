/** Platform-wide and .NET speed checks: 4c/16GB rentals, warm incremental .NET build slots,
 * universal pre-Angel before-proof reuse at landing, candidate/pressure backoff, and high-core owned workshops. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-platform-speed-"))
Object.assign(process.env, {
  HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
})
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { MORE, defaults } = await import("../../src/rent-sizes.ts")
  const { usesWarmDotnet } = await import("../../src/dotnet-build-cache.ts")
  const { hasVerifiedBefore } = await import("../../src/before-proof-reuse.ts")
  const { candidateCooling, candidateTiming, pressureCooling } = await import("../../src/engine/candidate-backoff.ts")
  const { releaseGroup } = await import("../../src/engine/release-order.ts")
  const { planProveAll } = await import("../../src/proof-comparison.ts")
  const { save, remove } = await import("../../src/store.ts")
  const { takeShop, began } = await import("../../src/shop.ts")
  const { proveAll, testTick, testing } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { busy } = await import("../../src/quests.ts")

  // 1. Rentals default and overflow to 4c / 16 GB / 40 GB VM.
  assert.deepEqual({ type: defaults.type, cpu: defaults.cpu, memory_gb: defaults.memory_gb, disk_gb: defaults.disk_gb },
    { type: "vm", cpu: 4, memory_gb: 16, disk_gb: 40 })
  assert.deepEqual(MORE, { type: "vm", cpu: 4, memory_gb: 16, disk_gb: 40 })

  // 2. Warm .NET slot gating applies to dotnet build commands and excludes --no-build runs.
  assert.equal(usesWarmDotnet("dotnet build App.slnx -c Release"), true)
  assert.equal(usesWarmDotnet("./scripts/limited.sh dotnet build App.Api.slnx -c Release"), true)
  assert.equal(usesWarmDotnet("dotnet run --project tests/App.Tests --no-build"), false)
  assert.equal(usesWarmDotnet("./scripts/startup.sh --release --no-build"), false)

  // 3. High-core owned worker (56c / 47 GB) admits 3 concurrent workshops; 16c worker stays at 1.
  const now = Date.now()
  began.from = now - 120_000
  const app: Project = save("project", {
    id: "dotnet-app", name: "DotnetApp", url: "https://github.com/example/dotnet-app.git", branch: "main",
    rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  const husk: Server = save("server", {
    id: "husk", ssh: null, on: true,
    load: { at: now, online: true, cores: 56, load1: 10, freeGb: 28, totalGb: 47, diskGb: 200 },
  })
  const delta: Server = save("server", {
    id: "delta", ssh: null, on: true,
    load: { at: now, online: true, cores: 16, load1: 0, freeGb: 24, totalGb: 32, diskGb: 200 },
  })
  const taken = []
  for (let i = 0; i < 6; i++) {
    const shop = takeShop(app, `Job ${i + 1}`)
    if (shop) taken.push(shop)
  }
  assert.equal(taken.filter(s => s.server.id === "husk").length, 3, "56-core owned server should take 3 concurrent workshops")
  assert.equal(taken.filter(s => s.server.id === "delta").length, 1, "16-core owned server should stay at 1 workshop")
  for (const s of taken) s.leave()

  // 4. Candidate and pressure backoff prevent thrashing and avoid starving healthy pushing peers.
  const hotWait: Kept = {
    id: "q114", project: app.id, n: 114, state: "pushing", title: "Compiling", goal: "g", at: now - 60_000, round: 1,
    commit: "a".repeat(40),
    wait: { n: 1, key: "workshop:candidate", cause: "room", group: "workshop:candidate", at: now - 5_000 },
  }
  const pressureWait: Kept = {
    ...hotWait, id: "q115", n: 115,
    wait: { n: 1, key: "workshop:pressure", cause: "room", group: "workshop:pressure", at: now - 3_000 },
  }
  const healthy: Kept = {
    id: "q113", project: app.id, n: 113, state: "pushing", title: "Ready", goal: "g", at: now - 10_000, round: 1,
    commit: "b".repeat(40),
  }
  assert.equal(candidateCooling(hotWait, now), true)
  assert.equal(candidateCooling(hotWait, now + candidateTiming.pollMs), false)
  assert.equal(pressureCooling(pressureWait, now), true)
  assert.equal(pressureCooling(pressureWait, now + candidateTiming.pressureMs), false)
  assert.deepEqual(releaseGroup([hotWait, pressureWait, healthy], () => false, 3, now).map(q => q.n), [113],
    "cooling candidate/pressure waits must not starve healthy pushing quests")

  let huskCalls = 0
  byAgent.run = async (s) => { if (s.id === "husk") huskCalls++; return { ok: false, out: "", err: "offline" } }
  save("quest", {
    ...hotWait, id: "q106", n: 106, state: "judging",
    proofs: [{ id: "P1", state: "runs", what: { run: "dotnet build App.slnx -c Release" } }],
  })
  save("task", { id: "t106", quest: "q106", n: 1, title: "Build", role: "builder", brief: "b", state: "done", tries: 1, after: [], prove: [{ run: "dotnet build App.slnx -c Release" }] })
  for (let i = 0; i < 5; i++) {
    testTick(app)
    for (let w = 0; w < 20 && (testing.size || busy.size); w++) await Bun.sleep(2)
  }
  assert.equal(huskCalls, 0, "cooling workshop:candidate quest must not grab husk on every tick")
  remove("quest", "q106"); remove("task", "t106"); remove("server", delta.id)

  // 5. Real Git repo: warm .NET build slot reuse, build-graph invalidation, --no-build isolation, and universal before-proof reuse at landing.
  const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls"), bin = join(home, "bin")
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env: process.env, encoding: "utf8" }).trim()
  const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
  mkdirSync(work); mkdirSync(bin)
  writeFileSync(join(bin, "dotnet"), `#!/bin/bash
if [ "$1" = build ]; then
  warm=cold
  [ -f artifacts/obj/warm.stamp ] && [ -f src/App/obj/local.stamp ] && warm=warm
  mkdir -p artifacts/obj src/App/obj artifacts/tmp
  touch artifacts/obj/warm.stamp src/App/obj/local.stamp artifacts/tmp/scratch.txt
  echo "BUILD $2 $warm" >> ${calls}
  exit 0
fi
if [ "$1" = test ]; then
  if [ -f artifacts/obj/warm.stamp ]; then echo "TEST stale" >> ${calls}; exit 1; fi
  echo "TEST clean $ROLE" >> ${calls}
  [ "$ROLE" = before ] && exit 1 || exit 0
fi`, { mode: 0o755 })
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "artifacts/\n**/obj/\n**/bin/\n")
  write("App.slnx", "<Solution/>\n")
  write("src/App/App.csproj", "<Project/>\n")
  write("src/App/Program.cs", "class Program {}")
  git("add", "."); git("commit", "-qm", "base"); const base = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "main")

  git("switch", "-qc", "edit-1", base)
  write("src/App/Program.cs", "class Program { int a = 1; }")
  git("add", "."); git("commit", "-qm", "edit 1"); const head1 = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "edit-1")

  git("switch", "-qc", "edit-2", head1)
  write("src/App/Program.cs", "class Program { int a = 2; }")
  git("add", "."); git("commit", "-qm", "edit 2"); const head2 = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "edit-2")

  git("switch", "-qc", "csproj-change", head2)
  write("src/App/App.csproj", "<Project><!-- bumped --></Project>\n")
  git("add", "."); git("commit", "-qm", "csproj change"); const head3 = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "csproj-change")

  byAgent.run = async (_on, script, vars) => {
    if (vars.URL === app.url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }

  const runProof = async (n: number, head: string, prove: Prove[], landing: boolean, priorBefore = false) => {
    writeFileSync(calls, "")
    const id = `q${n}`
    const beforeRun = priorBefore ? {
      key: "prior-before", commit: base, requested: base, tree: git("rev-parse", `${base}^{tree}`),
      from: head, files: [{ path: "src/App/Program.cs", blob: git("rev-parse", `${head}:src/App/Program.cs`) }],
      code: 1, reused: false, cache: "fresh" as const, ms: 500, at: now, server: "husk", last: "FAIL", out: "m1",
    } : undefined
    save("task", { id: `t${n}`, quest: id, n: 1, title: id, brief: id, state: "done", role: "builder", after: [], tries: 1, base, commit: head, prove })
    const q = save("quest", {
      id, project: app.id, n, title: id, goal: id, state: landing ? "pushing" : "judging", round: 1, at: now, commit: head,
      ...(priorBefore && { proofs: [{ id: "P1", n: 1, what: prove[0]!, state: "ok" as const, before: beforeRun }] }),
    } as Kept) as Kept
    const j = { head, main: base, tree: git("rev-parse", `${head}^{tree}`), subject: id, newer: true, in: [n], there: [], later: [], clash: new Map(), files: new Map() }
    const res = await proveAll(app, husk, [q], j, () => true, landing)
    assert(!("wait" in res), "proveAll returned wait: " + ("wait" in res ? res.wait : ""))
    const proofs = res.get(id)!
    assert(proofs.every(pr => pr.state === "ok"), JSON.stringify(proofs))
    const lines = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
    remove("quest", id); remove("task", `t${n}`)
    return { lines, proofs }
  }

  const first = await runProof(501, head1, [{ run: "dotnet build App.slnx -c Release" }], true)
  assert.deepEqual(first.lines, ["BUILD App.slnx cold"], "first build populates warm .NET slot")

  const second = await runProof(502, head2, [{ run: "dotnet build App.slnx -c Release" }], true)
  assert.deepEqual(second.lines, ["BUILD App.slnx warm"], "second source-only build reuses artifacts/obj and local obj/")

  const third = await runProof(503, head3, [{ run: "dotnet build App.slnx -c Release" }], true)
  assert.deepEqual(third.lines, ["BUILD App.slnx cold"], "changing .csproj invalidates warm .NET slot")

  const noBuild = await runProof(504, head2, [{ run: "dotnet test --no-build" }], false)
  assert.deepEqual(noBuild.lines, ["TEST clean now"], "standalone --no-build check must stay isolated from warm slots")

  // Universal landing before-proof reuse (works for any language/command, even when main moved and merged is set).
  const beforeProve: Prove = { run: "dotnet test --no-build", before: true, files: ["src/App/Program.cs"] }
  const prior = {
    id: "P1", n: 1, what: beforeProve, state: "ok" as const,
    before: {
      key: "prior-before", commit: base, requested: base, tree: git("rev-parse", `${base}^{tree}`),
      from: head2, files: [{ path: "src/App/Program.cs", blob: git("rev-parse", `${head2}:src/App/Program.cs`) }],
      code: 1, reused: false, cache: "fresh" as const, ms: 500, at: now, server: "husk", last: "FAIL", out: "m1",
    },
  }
  assert.equal(hasVerifiedBefore([], beforeProve, base, 1), false)
  assert.equal(hasVerifiedBefore([prior], beforeProve, base, 1), true)
  const mergedPlan = planProveAll([{
    id: "q-land",
    tasks: [{ id: "t-land", quest: "q-land", n: 1, title: "t", brief: "t", state: "done", role: "builder", after: [], tries: 1, base, commit: head2, prove: [beforeProve] }],
    proofs: [prior],
  }], { main: base, landing: true, merged: { plan: p => p, key: w => w.run ?? "", covered: new Map() } })
  assert.equal(mergedPlan.wants[0]!.before, undefined, "verified pre-Angel before proof must not rerun old code during merged landing")

  const landed = await runProof(505, head3, [beforeProve], true, true)
  assert.deepEqual(landed.lines, ["TEST clean now"], "landing reuses verified pre-Angel before proof without rerunning old code")
  assert.equal(landed.proofs[0]!.before?.out, "m1", "landed proof preserves prior verified before evidence")

  console.log("Verified 4c/16GB rentals, generic .NET warm slots, universal before-proof reuse, candidate/pressure backoff, and 56c owned concurrency.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
