/** Regression checks for Bryta speed fixes: 4c/16GB rentals, split .slnx selection, warm .NET build slots, pre-Angel before reuse, candidate poll backoff, Bryta batch cap and high-core owned workshops. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-bryta-speed-"))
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
  const { parseBrytaBuild, selectSharedSolution } = await import("../../src/bryta-solutions.ts")
  const { usesWarmDotnet } = await import("../../src/bryta-build-cache.ts")
  const { hasVerifiedBefore } = await import("../../src/bryta-before-reuse.ts")
  const { candidateCooling, candidateTiming } = await import("../../src/engine/candidate-backoff.ts")
  const { releaseGroup } = await import("../../src/engine/release-order.ts")
  const { save, remove } = await import("../../src/store.ts")
  const { takeShop, began } = await import("../../src/shop.ts")
  const { proveAll, testTick, testing } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { busy } = await import("../../src/quests.ts")

  // 1. Rentals default and overflow to 4c / 16 GB / 40 GB VM.
  assert.deepEqual({ type: defaults.type, cpu: defaults.cpu, memory_gb: defaults.memory_gb, disk_gb: defaults.disk_gb },
    { type: "vm", cpu: 4, memory_gb: 16, disk_gb: 40 })
  assert.deepEqual(MORE, { type: "vm", cpu: 4, memory_gb: 16, disk_gb: 40 })

  // 2. Scoped solution parsing and selection.
  const limited = ".agents/skills/bryta-build/scripts/limited.sh"
  assert.deepEqual(parseBrytaBuild(`${limited} dotnet build Bryta.Pos.slnx -c Release`, limited), { solution: "pos" })
  assert.deepEqual(parseBrytaBuild(`${limited} dotnet build Bryta.Backend.slnx -c Release -p:RestoreLockedMode=true`, limited), { solution: "backend", locked: true })
  assert.deepEqual(parseBrytaBuild(`${limited} dotnet build Bryta.Mobile.slnx -c Release`, limited), { solution: "mobile" })
  assert.equal(selectSharedSolution([{ build: true, solution: "pos" }]), "pos")
  assert.equal(selectSharedSolution([{ build: true, solution: "backend" }, { startup: true }]), "backend")
  assert.equal(selectSharedSolution([{ build: true, solution: "pos" }, { startup: true }]), "full")
  assert.equal(usesWarmDotnet(`${limited} dotnet build Bryta.Pos.slnx -c Release`), true)
  assert.equal(usesWarmDotnet(`.agents/skills/bryta-debugging/scripts/host-startup.sh --release --no-build --seed-baseline "$PWD/.a"`), false)
  assert.equal(usesWarmDotnet(`${limited} dotnet run --project tests/Bryta.Journey --no-build`), false)

  // 3. High-core owned server (husk 56c / 47 GB) admits 3 concurrent workshops; 16c delta stays at 1.
  const now = Date.now()
  began.from = now - 120_000
  const bryta: Project = save("project", {
    id: "bryta", name: "Bryta", url: "git@github.com:Bryta-Tech/Bryta.git", branch: "main",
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
    const shop = takeShop(bryta, `Job ${i + 1}`)
    if (shop) taken.push(shop)
  }
  assert.equal(taken.filter(s => s.server.id === "husk").length, 3, "56-core husk should take 3 concurrent workshops")
  assert.equal(taken.filter(s => s.server.id === "delta").length, 1, "16-core delta should stay at 1 workshop")
  for (const s of taken) s.leave()

  // Loaded 56-core host (load1=36): each young owned build reserves 8 cores, so at most 2 start at once (36+16>=47.6).
  save("server", { ...husk, load: { ...husk.load!, load1: 36, at: now } })
  const loadedTaken = []
  for (let i = 0; i < 4; i++) {
    const shop = takeShop(bryta, `Loaded ${i + 1}`)
    if (shop) loadedTaken.push(shop)
  }
  assert.equal(loadedTaken.filter(s => s.server.id === "husk").length, 2, "loaded 56-core husk must reserve 8 cores per young workshop")
  for (const s of loadedTaken) s.leave()
  save("server", { ...husk, load: { ...husk.load!, load1: 10, at: now } })

  // 4. Candidate poll backoff prevents thrashing husk and lets healthy pushing siblings run.
  const hotWait: Kept = {
    id: "q114", project: bryta.id, n: 114, state: "pushing", title: "Compiling", goal: "g", at: now - 60_000, round: 1,
    commit: "a".repeat(40),
    wait: { n: 1, key: "workshop:candidate", cause: "room", group: "workshop:candidate", at: now - 5_000 },
  }
  const healthy: Kept = {
    id: "q113", project: bryta.id, n: 113, state: "pushing", title: "Ready", goal: "g", at: now - 10_000, round: 1,
    commit: "b".repeat(40),
  }
  assert.equal(candidateCooling(hotWait, now), true)
  assert.equal(candidateCooling(hotWait, now + candidateTiming.pollMs), false)
  assert.deepEqual(releaseGroup([hotWait, healthy], () => false, 3, now).map(q => q.n), [113],
    "a cooling candidate wait must not starve a healthy pushing quest")

  // Verify testTick skips a quest cooling on workshop:candidate without taking husk.
  let huskCalls = 0
  byAgent.run = async (s) => { if (s.id === "husk") huskCalls++; return { ok: false, out: "", err: "offline" } }
  save("quest", {
    ...hotWait, id: "q106", n: 106, state: "judging",
    proofs: [{ id: "P1", state: "runs", what: { run: `${limited} dotnet build Bryta.slnx -c Release` } }],
  })
  save("task", { id: "t106", quest: "q106", n: 1, title: "Build", role: "builder", brief: "b", state: "done", tries: 1, after: [], prove: [{ run: `${limited} dotnet build Bryta.slnx -c Release` }] })
  for (let i = 0; i < 5; i++) {
    testTick(bryta)
    for (let w = 0; w < 20 && (testing.size || busy.size); w++) await Bun.sleep(2)
  }
  assert.equal(huskCalls, 0, "cooling workshop:candidate quest must not grab husk on every tick")
  remove("quest", "q106"); remove("task", "t106"); remove("server", delta.id)

  // 5. Split .slnx selection, warm incremental build slot, and pre-Angel before reuse in a real Git repo.
  const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env: process.env, encoding: "utf8" }).trim()
  const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "artifacts/\n")
  for (const slnx of ["Bryta.slnx", "Bryta.Pos.slnx", "Bryta.Backend.slnx", "Bryta.Mobile.slnx"]) write(slnx, "<Solution/>\n")
  write("src/Bryta.Pos/Bryta.Pos.csproj", "<Project/>\n")
  write("src/Bryta.Modules/Bryta.Modules.csproj", "<Project/>\n")
  write(".agents/skills/bryta-review/scripts/review-diff.sh", `#!/bin/bash\necho review >> ${calls}`)
  write(".agents/skills/bryta-debugging/scripts/host-startup.sh", `#!/bin/bash\necho "startup $*" >> ${calls}\necho Healthy`)
  write(limited, `#!/bin/bash
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ]; then
  warm=cold
  [ -f artifacts/obj/warm.stamp ] && warm=warm
  mkdir -p artifacts/obj
  touch artifacts/obj/warm.stamp
  echo "BUILD $3 $warm" >> ${calls}
  exit 0
fi
if [ "$2" = run ]; then [ "$ROLE" = before ] && exit 1 || exit 0; fi`)
  write("src/Bryta.Pos/Cart.cs", "class Cart {}")
  write("src/Bryta.Modules/Sales.cs", "class Sales {}")
  git("add", "."); git("commit", "-qm", "base"); const base = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "main")

  git("switch", "-qc", "pos-only", base)
  write("src/Bryta.Pos/Cart.cs", "class Cart { int a = 1; }")
  git("add", "."); git("commit", "-qm", "pos change"); const posHead = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "pos-only")

  git("switch", "-qc", "backend-only", base)
  write("src/Bryta.Modules/Sales.cs", "class Sales { int b = 1; }")
  git("add", "."); git("commit", "-qm", "backend change"); const backendHead = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "backend-only")

  git("switch", "-qc", "backend-only-2", backendHead)
  write("src/Bryta.Modules/Sales.cs", "class Sales { int b = 2; }")
  git("add", "."); git("commit", "-qm", "backend change 2"); const backendHead2 = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "backend-only-2")

  byAgent.run = async (_on, script, vars) => {
    if (vars.URL === bryta.url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...process.env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }

  const runLanding = async (n: number, head: string, prove: Prove[], priorBefore = false) => {
    writeFileSync(calls, "")
    const id = `q${n}`
    const beforeRun = priorBefore ? {
      key: "prior-before", commit: base, requested: base, tree: git("rev-parse", `${base}^{tree}`),
      from: head, files: [{ path: "src/Bryta.Modules/Sales.cs", blob: git("rev-parse", `${head}:src/Bryta.Modules/Sales.cs`) }],
      code: 1, reused: false, cache: "fresh" as const, ms: 1000, at: now, server: "husk", last: "FAIL", out: "m1",
    } : undefined
    save("task", { id: `t${n}`, quest: id, n: 1, title: id, brief: id, state: "done", role: "builder", after: [], tries: 1, base, commit: head, prove })
    const q = save("quest", {
      id, project: bryta.id, n, title: id, goal: id, state: "pushing", round: 1, at: now, commit: head,
      ...(priorBefore && { proofs: [{ id: "P1", n: 1, what: prove[0]!, state: "ok" as const, before: beforeRun }] }),
    } as Kept) as Kept
    const j = { head, main: base, tree: git("rev-parse", `${head}^{tree}`), subject: id, newer: true, in: [n], there: [], later: [], clash: new Map(), files: new Map() }
    const res = await proveAll(bryta, husk, [q], j, () => true, true)
    assert(!("wait" in res), "landing returned wait: " + ("wait" in res ? res.wait : ""))
    assert(res.get(id)!.every(pr => pr.state === "ok"))
    const lines = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
    remove("quest", id); remove("task", `t${n}`)
    return { builds: lines.filter(l => l.startsWith("BUILD ")), startups: lines.filter(l => l.startsWith("startup ")).length }
  }

  const posRes = await runLanding(501, posHead, [{ run: `${limited} dotnet build Bryta.Pos.slnx -c Release` }])
  assert.deepEqual(posRes.builds, ["BUILD Bryta.Pos.slnx cold"], "POS-only landing must build only Bryta.Pos.slnx once")
  assert.equal(posRes.startups, 0, "POS-only landing must skip host-startup.sh")

  const backendRes = await runLanding(502, backendHead, [{ run: `${limited} dotnet build Bryta.Backend.slnx -c Release` }])
  assert.deepEqual(backendRes.builds, ["BUILD Bryta.Backend.slnx warm"], "second build in warm slot must reuse artifacts/obj")
  assert.equal(backendRes.startups, 1, "Backend landing must run host-startup.sh")

  const beforeProve: Prove = {
    run: `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --receivable-selection`,
    before: true, files: ["src/Bryta.Modules/Sales.cs"],
  }
  assert.equal(hasVerifiedBefore([], beforeProve, base, 1), false)
  const reuseRes = await runLanding(503, backendHead2, [beforeProve], true)
  assert.deepEqual(reuseRes.builds, ["BUILD Bryta.Backend.slnx warm"], "verified pre-Angel before proof must not trigger a second old-code build at landing")
  assert.equal(reuseRes.startups, 1)

  console.log("Verified 4c/16GB rentals, scoped .slnx builds, warm .NET slots, pre-Angel before reuse, candidate backoff, and 56c owned concurrency.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
