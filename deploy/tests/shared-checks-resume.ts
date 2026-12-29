/** A held workshop can change between attempts. Real Git and shell with a counted .NET stand-in. */
import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { tmpdir } from "node:os"
import type { Joined } from "../../src/together.ts"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "proof-resume-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const suite = (name: string) => `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --sale-cancellation ${name}`
const env = {
  HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1", PATH: process.env.PATH!, GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
const commit = (label: string) => { git("add", "."); git("commit", "-qm", label); return git("rev-parse", "HEAD") }
const log = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
const count = (part: string) => log().filter(line => line.includes(part)).length
try {
  Object.assign(process.env, env)
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { proveAll } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { proofText, timing } = await import("../../src/proving.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "built\n")
  write(review, `#!/bin/bash\necho review >> ${calls}`)
  write(startup, `#!/bin/bash\necho "startup $*" >> ${calls}\ntest -f built || touch built\necho Healthy`)
  // A suite passes when its file is there and does not say "fails". Main has neither core nor tenders.
  write(limited, `#!/bin/bash
echo "$ROLE $*" >> ${calls}
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ] || [[ "$*" != *" --no-build -- "* ]]; then
  echo "$ROLE BUILD" >> ${calls}
  if [ -f src/rental-only ] && [ "\${ICHOR_RENTED:-}" = 1 ]; then echo "FAIL Required chromium not found"; exit 1; fi
  if [ -f src/broken ]; then echo "src/A.cs(4,9): error CS0103: missing symbol"; exit 1; fi
  sleep 0.12
  touch built
fi
[ "$2" = run ] || exit 0
test -f built || exit 9
name="\${!#}"
if [ ! -f "src/$name" ]; then echo "Unknown suite $name"; exit 2; fi
if grep -q fails "src/$name"; then echo "FAIL $name: total was wrong"; exit 1; fi
echo "PASS $name: 12 checks passed."`)
  write("src/shared", "fails on main too")
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const load = { at: Date.now(), online: true, cores: 12, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 }
  const server = save("server", { id: "own", ssh: null, on: true, load })
  const project = (id: string, address = url) => save("project", {
    id, name: "Any name", url: address, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  }) as Project
  let stop = "", worker = home, probes = 0, launches = 0
  const disk = new Map<string, string>()
  let assignments: string[] | undefined
  byAgent.run = async (on, script, vars) => {
    if (assignments && vars.ICHOR_BUILD_CPUS) assignments.push(on.id + (vars.CHECKOUT === base ? "/main" : vars.AGAIN ? "/fresh" : "/new"))
    const here = assignments ? join(home, "pool", on.id) : worker
    if (assignments) mkdirSync(here, { recursive: true })
    if (vars.READ_PROOF) probes++
    if (vars.ICHOR_BUILD_CPUS) launches++
    if (stop === "prep" && vars.COMMIT) return { ok: false, out: "", err: "Worker unavailable" }
    if ((stop === "before" && vars.ROLE === "before") ||
        (stop === "now" && vars.ROLE === "now" && vars.CMD?.includes("!= now ]")) ||
        (stop === "custom" && vars.CMD?.includes("test -e src/core"))) {
      return { ok: true, out: "@busy\n", err: "" }
    }
    if (vars.URL === url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, HOME: here, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (stop === "lost" && vars.ICHOR_BUILD_CPUS) {
      assert(code === 0 && out.includes("@proof-done"))
      disk.set(vars.ROLE!, join(here, "ichor/proofs/done", vars.KEY! + (vars.ROLE === "now" ? out.includes("@code 1\n") ? ".e1" : ".e0" : "")))
      return { ok: false, out: "", err: "Connection dropped after the check finished" }
    }
    return { ok: code === 0, out, err }
  }
  const quest = (p: Project, n: number, files: Record<string, string>, prove: Prove[]) => {
    const id = "q" + n
    git("switch", "-qc", id, base)
    for (const [file, body] of Object.entries(files)) write(file, body)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", role: "repair", after: [], tries: 1, base, commit: tip, prove })
    return save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip }) as Kept
  }
  const p = project("bryta")
  const make = (n: number) => quest(p, n, { "src/core": "ok", "src/tenders": "ok", "src/another": String(n) }, [
    { run: suite("core"), before: true, files: ["src/another"] }, { run: build }, { run: "test -e src/core && echo custom" },
  ])
  const fresh = (q: Kept) => get("quest", q.id) as Kept
  let attempt = 0
  const run = async (q: Kept, wait = "", landing = false, merged = false, sameWorker = false) => {
    stop = wait
    if (!sameWorker) {
      worker = join(home, "worker-" + ++attempt)
      mkdirSync(worker)
    }
    // Restore the saved record. A replacement worker starts with an empty cache.
    const current = save("quest", JSON.parse(JSON.stringify(fresh(q)))) as Kept
    const j: Joined = { head: current.commit!, main: base, tree: git("rev-parse", current.commit! + "^{tree}"),
      subject: q.id, newer: merged, in: [q.n], there: [], later: [], clash: new Map(), files: new Map() }
    const start = performance.now()
    const result = await proveAll(p, server, [current], j, () => true, landing)
    const ms = Math.round(performance.now() - start)
    if (sameWorker) console.log("Worker receipt", { wait, probes, launches, ms, reply: "wait" in result ? result.wait : "proofs" })
    if (wait) {
      assert("wait" in result && result.cause === "room", JSON.stringify(result))
      assert(!fresh(q).provedCommit && !fresh(q).tested)
    } else {
      assert(!("wait" in result), JSON.stringify(result))
      const proofs = result.get(q.id)!
      assert(proofs.length && proofs.every(pr => pr.state === "ok"), JSON.stringify(proofs.map(pr => [pr.id, pr.why])))
      if (!landing) {
        const regression = proofs.find(pr => pr.what.run === suite("core"))!
        if (sameWorker) {
          assert.equal(regression.now?.cache, "server")
          assert.equal(regression.before?.cache, "server")
        }
        assert.equal(regression.now?.code, 0)
        assert.equal(regression.before?.code, 2)
        assert.deepEqual(regression.before?.files?.map(f => f.path), ["src/another"])
        assert.match(await proofText(regression, 4000), /Unknown suite core/)
      }
    }
    return ms
  }
  if (!process.argv.includes("--benchmark")) {
    const results = []
    for (const n of [81, 82, 83]) {
      const q = make(n)
      writeFileSync(calls, "")
      save("quest", { ...fresh(q), reviewTask: 2 } as Kept)
      await run(q, "custom")
      const ms = await run(q)
      results.push([count("now BUILD"), count("before BUILD")])
      console.log("Revised review retry", n, results.at(-1), ms, "ms")
    }
    assert.deepEqual(results, [[1,1],[1,1],[1,1]])
    const changed = make(84)
    writeFileSync(calls, "")
    save("quest", { ...fresh(changed), reviewTask: 2 } as Kept)
    await run(changed, "custom")
    save("quest", { ...fresh(changed), reviewTask: 3 } as Kept)
    await run(changed)
    assert.deepEqual([count("now BUILD"), count("before BUILD")], [2, 2])
    console.log("A second revision required both fresh builds.")
    const { sift } = await import("../../src/engine/together.ts")
    const { remove } = await import("../../src/store.ts")
    const { takeOwnShop } = await import("../../src/shop.ts")
    const rental = save("server", { id: "rental", ssh: null, on: true, load: { ...load, at: Date.now() },
      rented: { instance: "test", from: "gold", state: "awake", made: Date.now() - 10_000, project: p.id, shop: true } })
    for (const [i, mode] of ["broken", "tools", "busy", "restricted"].entries()) {
      const tools = mode === "tools", own = tools || mode === "broken"
      const q = quest(p, 56 + i, { [tools ? "src/rental-only" : "src/broken"]: String(i) }, [{ run: build }])
      assignments = []
      writeFileSync(calls, "")
      stop = "lost"
      await sift(p, rental, [fresh(q)])
      assert.equal(fresh(q).trying?.server, rental.id)
      const active = mode === "restricted" ? save("project", { ...p, rule: "only", servers: [rental.id] }) : p
      save("server", { ...server, load: { ...load, at: Date.now() } })
      const held = mode === "busy" ? takeOwnShop(p, "Other release") : undefined
      if (mode === "busy") assert(held)
      stop = ""
      try { await sift(active, rental, [fresh(q)]) } finally { held?.leave() }
      const proof = fresh(q).proofs?.[0]
      console.log("Rental confirmation", { mode, assignments, state: fresh(q).state, checked: proof?.now?.server })
      assert.equal(fresh(q).state, tools ? "judging" : "working")
      assert.equal(fresh(q).provedCommit, tools ? q.commit : undefined)
      assert.equal(proof?.state, tools ? "ok" : "bad")
      assert.equal(proof?.now?.code, tools ? 0 : 1)
      assert.equal(proof?.now?.cache, "fresh")
      assert.equal(proof?.now?.server, own ? server.id : rental.id)
      assert.deepEqual(assignments.filter(a => !a.endsWith("/main")), ["rental/new", (own ? "own" : "rental") + "/fresh"])
      assignments = undefined
    }
    save("project", p)
    remove("server", rental.id)
  }
  if (!process.argv.includes("--benchmark")) {
    // Drop only the reply. The worker already wrote its complete failure.
    const q = quest(p, 55, { "src/broken": "compiler fault" }, [{ run: build }])
    const { sift } = await import("../../src/engine/together.ts")
    writeFileSync(calls, "")
    disk.clear()
    launches = probes = 0
    worker = join(home, "failed")
    mkdirSync(worker)
    stop = "lost"
    await sift(p, server, [fresh(q)])
    const interrupted = structuredClone(fresh(q))
    assert(interrupted.trying?.server === server.id && interrupted.proofs?.[0]?.state === "runs")
    assert.equal(count("now BUILD"), 1)
    assert.equal(launches, 1)
    stop = ""
    await sift(p, server, [fresh(q)])
    console.log("Recovered failed build", { probes, launches, state: fresh(q).state, result: fresh(q).proofs?.[0]?.state,
      code: fresh(q).proofs?.[0]?.now?.code, cache: fresh(q).proofs?.[0]?.now?.cache })
    assert.equal(fresh(q).state, "working")
    assert.equal(fresh(q).provedCommit, undefined)
    assert.equal(fresh(q).proofs?.[0]?.state, "bad")
    assert.equal(fresh(q).proofs?.[0]?.now?.code, 1)
    assert.equal(fresh(q).proofs?.[0]?.now?.cache, "server")
    assert.match(await proofText(fresh(q).proofs![0]!, 4000), /error CS0103/)
    assert.equal(launches, 2, "Only the comparison on main may start after the lost reply")
  }
  if (!process.argv.includes("--benchmark")) {
    const normalWait = timing.shopWaitMs
    const update = (freeGb: number) => save("server", { ...server, load: { ...load, at: Date.now(), freeGb } })
    for (const [i, mode] of ["intact", "wrong-blob", "truncated", "fresh"].entries()) {
      const q = make(31 + i)
      writeFileSync(calls, "")
      probes = launches = 0
      disk.clear()
      update(8)
      await run(q, "lost")
      assert.equal(disk.size, 2)
      assert.equal(fresh(q).sharedProgress, undefined)
      assert.equal(launches, 2)
      assert.equal(probes, 0)
      const old = disk.get("before")!
      const receipt = readFileSync(old, "utf8")
      assert.match(receipt, /^@copied [a-f0-9]+ src\/another$/m)
      if (mode === "wrong-blob") writeFileSync(old, receipt.replace(/^@copied [a-f0-9]+/m, "@copied " + base))
      if (mode === "truncated") writeFileSync(old, receipt.replace(/@proof-done\n$/, ""))
      if (mode === "fresh") save("quest", { ...fresh(q), reviewTask: 1 } as Kept)
      update(2.27)
      timing.shopWaitMs = 500
      await run(q, mode === "intact" ? "" : mode, false, false, true)
      timing.shopWaitMs = normalWait
      assert.equal(probes, mode === "fresh" ? 0 : 2)
      assert.equal(launches, 2)
      assert.equal(count("BUILD"), 2)
      if (mode !== "intact") assert(!fresh(q).sharedProgress?.some(row => row.index === 1))
    }
    update(8)
  }
  const trials = [
    ["before", 1, 1], ["now", 1, 1], ["custom", 1, 1], ["release", 1, 0], ["merged", 1, 1],
  ] as const
  const observed: number[][] = []
  for (const [i, [pause]] of trials.entries()) {
    const q = make(i + 1)
    writeFileSync(calls, "")
    const merged = pause === "merged", landing = pause === "release" || merged
    await run(q, landing ? "custom" : pause, landing, merged)
    const earlier = [count("now BUILD"), count("before BUILD")]
    await run(q, "prep", landing, merged)
    const ms = await run(q, "", landing, merged)
    const totals = [count("now BUILD"), count("before BUILD")]
    observed.push(totals)
    console.log(JSON.stringify({ pause, earlier, totals, resumeMs: ms }))
  }
  assert.deepEqual(observed, trials.map(([, n, b]) => [n, b]), "only the unfinished side may build on a new worker")

  if (!process.argv.includes("--benchmark")) {
    const media = await import("../../src/media.ts")
    const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
    for (const landing of [false, true]) {
      const q = make(landing ? 7 : 6)
      writeFileSync(calls, "")
      await run(q, "custom", landing)
      const snapshot = structuredClone(fresh(q))
      if (!landing) {
        assert.equal(snapshot.sharedProgress?.length, 2)
        assert(!snapshot.proofs?.some(pr => pr.state === "ok"), "a raw receipt became a verdict")
        assert(!("sharedProgress" in forOwner("quest", snapshot)))
        assert(!("sharedProgress" in forOwnerApi("quest", snapshot)))
      }
      const unavailable = spyOn(media, "read").mockRejectedValue(new Error("Storage is briefly unavailable"))
      try { await run(q, "cold", landing) } finally { unavailable.mockRestore() }
      assert.deepEqual(fresh(q).sharedProgress, snapshot.sharedProgress)
      assert.deepEqual(fresh(q).proofs, snapshot.proofs)
      assert.equal(count("BUILD"), landing ? 1 : 2)
      // A missing log cannot restore the candidate. A changed blob must also
      // invalidate the old side even when the raw script digest matches.
      if (landing) snapshot.proofs!.find(pr => pr.state === "ok" && pr.now!.last.startsWith("Verified Bryta"))!.now!.out = "missing"
      else {
        snapshot.sharedProgress!.find(e => e.index === 0)!.run.out = "missing"
        snapshot.sharedProgress!.find(e => e.index === 1)!.run.files![0]!.blob = base
      }
      save("quest", snapshot)
      await run(q, "", landing)
      assert.equal(count("now BUILD"), 2)
      assert.equal(count("before BUILD"), landing ? 0 : 2)
      assert.equal(fresh(q).sharedProgress, undefined)
    }
    const revised = make(8)
    writeFileSync(calls, "")
    await run(revised, "custom")
    save("quest", { ...fresh(revised), reviewTask: 1 } as Kept)
    await run(revised)
    assert.deepEqual([count("now BUILD"), count("before BUILD")], [2, 2])
    console.log("Storage waits preserve raw evidence. Missing logs, changed blobs and a fresh review require new runs.")
  }
} finally { rmSync(home, { recursive: true, force: true }) }
