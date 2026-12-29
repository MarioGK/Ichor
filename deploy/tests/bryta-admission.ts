/** Real generated comparison scripts, Git checkouts, worker locks and a .NET stand-in. */
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import type { Joined } from "../../src/together.ts"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "proof-admission-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const suite = (name: string) => `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --${name}`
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
  const { prove } = await import("../../src/proving.ts")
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
  if [ -f src/broken ]; then echo "src/A.cs(4,9): error CS0103: missing symbol"; exit 1; fi
  sleep 0.17
  touch built
fi
[ "$2" = run ] || exit 0
test -f built || exit 9
name="\${!#}"
name="\${name#--}"
if [ ! -f "src/$name" ]; then echo "Unknown suite $name"; exit 2; fi
if grep -q fails "src/$name"; then echo "FAIL $name: total was wrong"; exit 1; fi
echo "PASS $name: 12 checks passed."`)
  write("src/shared", "fails on main too")
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const load = { at: Date.now(), online: true, cores: 56, load1: 0, freeGb: 24, totalGb: 32, diskGb: 100 }
  const server = save("server", { id: "own", ssh: null, on: true, load })
  const project = (id: string, address = url) => save("project", {
    id, name: "Any name", url: address, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  }) as Project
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
  const receivables = ["receivable-selection", "receivable-approval", "receivable-safety"]
  const cart = `set -eu; L=${limited}; "$L" dotnet build Bryta.slnx -c Release && "$L" dotnet run --project tests/Bryta.Journey -c Release --no-build -- --pos-cart-removal`
  const make = (n: number, commands: string[]) => quest(p, n, {
    "src/pos-cart-removal": "ok", "src/another": String(n), ...Object.fromEntries(receivables.map(c => ["src/" + c, "ok"])),
  }, commands.map(run => ({ run, before: true, files: ["src/another"] })))
  let worker = home, blockNow = false, active = 0, peak = 0
  const jobs: string[] = []
  const workers: string[] = []
  let separate = false, pressureAfterBuild = false
  byAgent.run = async (on, script, vars) => {
    if (vars.URL === url) vars.URL = bare
    if (vars.CMD) {
      const stage = vars.ROLE === "before" ? "old" : vars.CMD.includes("!= before ]") ? "check-head" : "candidate"
      jobs.push([stage, vars.ICHOR_BUILD_CPUS ?? "-", vars.ICHOR_BRYTA_STARTUP ?? "-"].join("/"))
      if (blockNow && stage === "check-head") return { ok: true, out: "@busy\n", err: "" }
    }
    if (vars.ICHOR_BUILD_CPUS) peak = Math.max(peak, ++active)
    const root = separate ? join(worker, on.id) : worker
    if (separate) mkdirSync(root, { recursive: true })
    if (vars.ICHOR_BUILD_CPUS) workers.push(on.id + "/" + vars.ROLE)
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, HOME: root, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (vars.ICHOR_BUILD_CPUS) {
      active--
      if (pressureAfterBuild && on.rented) save("server", { ...on, load: { ...on.load!, proofHoldUntil: Date.now() + 5000 } })
    }
    return { ok: code === 0, out, err }
  }
  const lock = async () => {
    const shop = join(worker, "ichor/proofs/shop")
    mkdirSync(shop, { recursive: true })
    const holder = Bun.spawn(["bash", "-c", 'exec 6>"$LOCK"; flock -x 6 && echo held; read -r line'], {
      env: { ...env, LOCK: join(shop, "bryta-startup.lock") }, stdin: "pipe", stdout: "pipe",
    })
    const packet = await holder.stdout.getReader().read()
    assert.equal(new TextDecoder().decode(packet.value).trim(), "held")
    return async () => { holder.stdin.end(); await holder.exited }
  }
  const run = async (q: Kept, label: string, landing = false, locked = false, pressure = false) => {
    peak = 0
    jobs.length = 0
    writeFileSync(calls, "")
    worker = join(home, label)
    mkdirSync(worker)
    const free = locked ? await lock() : undefined
    const at = Date.now()
    const on = save("server", { ...server, load: { ...load, at, ...(label === "release-small" && { cores: 4 }), ...(pressure && { proofHoldUntil: at + 5000 }) } })
    const j: Joined = { head: q.commit!, main: base, tree: git("rev-parse", q.commit! + "^{tree}"),
      subject: q.id, newer: landing, in: [q.n], there: [], later: [], clash: new Map(), files: new Map() }
    try {
      const start = performance.now()
      const result = await proveAll(p, on, [get("quest", q.id) as Kept], j, () => true, landing)
      const state = "wait" in result ? result.wait : result.get(q.id)!.every(pr => pr.state === "ok") ? "ok" : "failed"
      const summary = { label, state, peak, elapsedMs: Math.round(performance.now() - start), jobs: jobs.slice().sort(), builds: count("BUILD"), startups: count("startup ") }
      console.log(JSON.stringify(summary))
      return summary
    } finally { await free?.() }
  }

  const shared = await run(make(103, receivables.map(suite)), "shared-lock", false, true)
  const q = make(105, [cart])
  const old = await run(q, "release-lock", true, true)
  const release = await run(q, "release-resume", true)
  const startupJob = await run(make(111, [`${startup} --release`]), "startup-lock", false, true)
  const open = await run(make(206, [cart]), "release-open", true)
  const small = await run(make(207, [cart]), "release-small", true)
  const partial = make(203, [suite(receivables[0]!)])
  blockNow = true
  const held = await run(partial, "placeholder-missing")
  blockNow = false
  const resumed = await run(partial, "placeholder-retry", false, false, true)
  const pressured = await run(make(205, [cart]), "real-build-pressure", true, false, true)
  const another = await prove(p, { commit: q.commit!, on: server, light: true, noRetry: true,
    wants: [{ run: `echo '!= before ]'; ${build}` }] })
  assert("wait" in another && /pressure/.test(another.wait))
  assert.equal(open.state, "ok")
  assert.equal(small.state, "ok")
  assert.equal(small.peak, 1, "a small workshop has only one compiler slot")
  assert.equal(open.peak, 2, "the release and old checkout can overlap on a capable worker")
  assert.equal(shared.state, "ok")
  assert.equal(shared.builds, 2)
  assert.deepEqual(shared.jobs, ["candidate/8/-", "check-head/-/-", "old/8/-"])
  assert.match(old.state, /startup/)
  assert.equal(old.startups, 0)
  assert.equal(old.builds, 1)
  assert.equal(release.state, "ok")
  assert.equal(release.builds, 1)
  assert.equal(release.startups, 1)
  assert.match(startupJob.state, /startup/)
  assert.equal(startupJob.builds, 0)
  assert.match(held.state, /job/)
  assert.equal(resumed.state, "ok")
  assert.equal(resumed.builds, 0)
  assert.deepEqual(resumed.jobs, ["check-head/-/-"])
  assert.match(pressured.state, /pressure/)
  assert.equal(pressured.builds, 0)
  // A 4-core, 8 GiB rental fits three ordinary commands but just one
  // compiler. Pressure after its first build must not strand the other.
  const { shopJobs, takeShop, landWaits } = await import("../../src/shop.ts")
  const { perServer } = await import("../../src/proving.ts")
  separate = true
  for (const [i, mode] of ["pressure", "hot", "reserved", "low-memory", "wide", "resume"].entries()) {
    const quest = make(300 + i, [suite("receivable-selection")])
    const at = Date.now()
    if (mode === "resume") save("quest", { ...quest, proofs: [{ id: "P1", state: "runs",
      what: { run: suite("receivable-selection"), before: true, files: ["src/another"] } }] })
    const rental = save("server", { id: "rental", on: true, ssh: null,
      rented: { instance: "fixture", state: "awake", project: p.id, shop: true, made: at },
      load: mode === "wide" ? { ...load, at } : { ...load, at, cores: 4, freeGb: 7, totalGb: 8 } })
    save("server", { ...server, load: { ...load, at, load1: mode === "hot" ? load.cores : 0, freeGb: mode === "low-memory" ? 5 : 24 } })
    const held = takeShop(p, "Proof", "rented")!
    assert.equal(held.server.id, rental.id)
    if (mode !== "wide") assert.equal(perServer(rental.id), 3)
    if (mode === "reserved") landWaits.set(p.id, at)
    pressureAfterBuild = mode === "pressure"
    worker = join(home, "split-" + mode)
    workers.length = 0
    writeFileSync(calls, "")
    try {
      const j: Joined = { head: quest.commit!, main: base, tree: git("rev-parse", quest.commit! + "^{tree}"),
        subject: quest.id, in: [quest.n], there: [], later: [], clash: new Map(), files: new Map() }
      const result = await proveAll(p, rental, [quest], j, () => true)
      console.log(mode, workers, "wait" in result ? result.wait : result.get(quest.id)?.[0]?.state)
      assert(!("wait" in result), "an unused workshop left the comparison queued")
      const proof = result.get(quest.id)![0]!
      assert.equal(proof.state, "ok")
      assert.equal(proof.now?.commit, quest.commit)
      assert.equal(proof.now?.code, 0)
      assert.equal(proof.before?.commit, base)
      assert.equal(proof.before?.from, quest.commit)
      assert.equal(proof.before?.code, 2)
      assert.deepEqual(proof.before?.files?.map(f => f.path), ["src/another"])
      assert.deepEqual(workers.sort(), [mode === "pressure" ? "own/before" : "rental/before", "rental/now"])
      assert.equal(count("BUILD"), 2)
      assert.deepEqual(shopJobs().map(j => j.server), [rental.id])
    } finally {
      held.leave()
      landWaits.clear()
    }
  }
  const { busyProof } = await import("../../src/proof-build.ts")
  assert.match(busyProof("own", "@busy-reason candidate\n").wait, /compiling this revision/)
  assert.match(busyProof("own", "@busy-reason preempted\n").wait, /interrupted/)
  assert.equal(busyProof("own", "@busy-reason job\n").reason, "job")
  assert.equal(busyProof("own", "unknown").reason, undefined)
  console.log("Git-only receipt completed under pressure. All real builds kept their budget, and only host starts waited for the startup lock.")
} finally { rmSync(home, { recursive: true, force: true }) }
