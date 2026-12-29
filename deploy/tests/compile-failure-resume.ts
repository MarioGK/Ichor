/** A compile error seen before a hold is not compiled again by the same attempt. Everything less certain is. Real Git and shell, counted builds. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove } from "../../src/types.ts"

// The default checks each path once. `--all` runs every invalidation
// through the real shell. Each quarter has its own isolated Git repository.
const all = process.argv.includes("--all")
const only = process.argv.find(a => a.startsWith("--part="))?.slice(7)
if (!only) {
  const codes = await Promise.all([1, 2, 3, 4].map(n => Bun.spawn([process.execPath, import.meta.path, `--part=${n}/4`, ...(all ? ["--all"] : [])], { stdout: "inherit", stderr: "inherit" }).exited))
  process.exit(codes.some(code => code !== 0) ? 1 : 0)
}

const home = mkdtempSync(join(tmpdir(), "compile-failure-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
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
  const { sift } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { proofText } = await import("../../src/proving.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "built\n")
  write(limited, `#!/bin/bash
echo "$ROLE $*" >> ${calls}
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ] || [[ "$*" != *" --no-build -- "* ]]; then
  echo "$ROLE BUILD $(git rev-parse HEAD)" >> ${calls}
  if [ -f src/dirty ]; then touch src/untracked; fi
  if [ -f src/absolute ]; then sed "s|src/A.cs|$PWD/src/A.cs|g" src/broken; exit 1; fi
  if [ -f src/broken ]; then cat src/broken; exit 1; fi
  sleep 0.12
  touch built
fi
[ "$2" = run ] || exit 0
test -f built || exit 9
name="\${!#}"
if [ ! -f "src/$name" ]; then echo "Unknown suite $name"; exit 2; fi
if grep -q fails "src/$name"; then echo "FAIL $name: total was wrong"; exit 1; fi
echo "PASS $name: 12 checks passed."`)
  write("src/A.cs", "class A {\n  void Test() {\n    int i =\n        missing;\n  }\n}")
  write("src/B.cs", "class B {\n  void Test() {\n    int i =\n        missing;\n  }\n}")
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const load = { at: Date.now(), online: true, cores: 12, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 }
  const server = save("server", { id: "own", ssh: null, on: true, load })
  const measured = (s: typeof server) => save("server", { ...s, load: { ...load, at: Date.now() } })
  const project = (id: string, address = url) => save("project", {
    id, name: "Any name", url: address, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  }) as Project
  const independent = `test -f src/A.cs && echo independent >> ${calls}`
  let stop = "", worker = home, transport = "", owner = ""
  let mainKey = "", mainReads = 0
  byAgent.run = async (on, script, vars) => {
    if (stop === "main" && vars.ROLE === "now" && vars.CHECKOUT === base && on.id === server.id) {
      mainKey = vars.KEY!
      return { ok: true, out: "@busy\n", err: "" }
    }
    if (stop === "main" && mainKey && vars.READ_PROOF === mainKey && on.id === server.id) {
      assert.equal(vars.ROLE, "now")
      assert.equal(vars.SAME_ATTEMPT, "0", "Main cannot inherit the candidate's failed receipt")
      assert.equal(vars.READ_RELEASE, "lock", "An owned worker can report a lock, never certify main")
      mainReads++
      return { ok: true, out: "@running " + mainKey + "\n", err: "" }
    }
    if (owner && !stop && vars.COMMIT) {
      const q = get("quest", owner)!
      save("quest", { ...q, wait: { owner: true, cause: "owner", at: Date.now(), n: 3, key: "owner:deployment" } })
      owner = ""
    }
    if (stop === "before" && (vars.ROLE === "before" || vars.CMD?.includes("echo independent"))) return { ok: true, out: "@busy\n", err: "" }
    if (vars.URL === url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, HOME: worker, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (stop && out.startsWith("@clean-build ")) {
      if (transport === "legacy") return { ok: true, out: out.slice(out.indexOf("\n") + 1), err }
      if (transport === "lost") return { ok: true, out, err, lost: true }
      if (transport === "size") return { ok: true, out: out.replace(/@size \d+/, "@size 10"), err }
    }
    return { ok: code === 0, out, err }
  }
  const quest = (p: Project, n: number, files: Record<string, string>, prove: Prove[]) => {
    const id = "q" + n
    git("switch", "-qc", id, base)
    for (const [file, body] of Object.entries(files)) write(file, body)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    for (const [i, what] of prove.entries()) save("task", {
      id: `task-${id}-${i}`, quest: id, n: i + 1, title: id, brief: id, state: "done", after: [], tries: 1, base, commit: tip, prove: [what],
    })
    return save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip }) as Kept
  }
  const p = project("bryta")
  const spare = save("server", { id: "spare", ssh: null, on: false, load })
  const fresh = (q: Kept) => get("quest", q.id) as Kept
  const error = "src/A.cs(4,9): error CS0103: missing symbol"
  const broken = (line: string, n = 1) => `${line}\nBuild FAILED.\n${line}\n    0 Warning(s)\n    ${n} Error(s)\n`
  type Case = { name: string; now: number; output?: string; files?: Record<string, string>; hold?: (q: Kept) => void
    on?: typeof server; transport?: string; independent?: boolean; twice?: boolean; owner?: boolean; quick?: boolean; main?: boolean }
  const receipt = (q: Kept) => fresh(q).sharedProgress!.find(r => r.index === 0)!.run
  const edit = (change: (run: ReturnType<typeof receipt>) => void) => (q: Kept) => {
    const next = structuredClone(fresh(q)) as Kept
    change(next.sharedProgress!.find(r => r.index === 0)!.run)
    save("quest", next)
  }
  const change = (edit: (q: Kept) => void) => (q: Kept) => {
    const next = structuredClone(fresh(q)) as Kept
    edit(next)
    save("quest", next)
  }
  const cases: Case[] = [
    { name: "source error", quick: true, now: 1 },
    { name: "source error, another own worker", quick: true, now: 1, on: spare },
    { name: "second interruption, independent sibling", quick: true, now: 1, on: spare, independent: true, twice: true },
    { name: "same diagnostic in two source files", now: 1, output: broken(error + "\n" + error.replace("A.cs", "B.cs"), 2) },
    { name: "compiler killed", now: 2, output: broken(`/sdk/Csc.targets(84,5): error MSB6006: "csc" exited with code 137.`) },
    { name: "restore outage", now: 2, output: broken("src/A.csproj : error NU1301: Unable to load the service index.") },
    { name: "disk full", now: 2, output: `CSC : error CS0016: Could not write to output file: No space left on device\n${broken(error)}` },
    { name: "hidden second error", now: 2, output: broken(error, 2) },
    { name: "torn compiler output", now: 2, output: error + "\n" },
    { name: "failing suite", now: 2, files: { "src/core": "fails" } },
    { name: "paused and resumed", quick: true, now: 2, hold: q => { const now = fresh(q)
      save("quest", { ...now, events: [...now.events ?? [], { what: "paused", at: Date.now() }] } as Kept) } },
    { name: "fresh review", now: 2, hold: q => { save("quest", { ...fresh(q), reviewTask: 1 } as Kept) } },
    { name: "from before this attempt", now: 2, hold: edit(run => { run.at -= 3_600_000 }) },
    { name: "another execution key", now: 2, hold: edit(run => { run.key = "0".repeat(64) }) },
    { name: "another tree", now: 2, hold: edit(run => { run.tree = "0".repeat(40) }) },
    { name: "another main", now: 2, hold: edit(run => { run.comparisonMain = "0".repeat(40) }) },
    { name: "log is gone", now: 2, hold: edit(run => { run.out = "missing" }) },
    { name: "from a rental", now: 2, hold: edit(run => { run.server = "rental" }) },
    { name: "another commit", now: 2, hold: edit(run => { run.commit = "0".repeat(40) }) },
    { name: "another requested commit", now: 2, hold: edit(run => { run.requested = "0".repeat(40) }) },
    { name: "copied from another checkout", now: 2, hold: edit(run => { run.files = [] }) },
    { name: "another worker registered", now: 2, on: spare, hold: () => { save("server", { ...server, ssh: "test-invalid" }) } },
    { name: "unknown worker", now: 2, hold: edit(run => { run.server = "unknown" }) },
    { name: "new round", now: 2, hold: change(q => { q.round++ }) },
    { name: "another dispatch", now: 2, hold: change(q => {
      for (const e of q.events ?? []) if (e.what === "step" && e.step === "test") e.at--
    }) },
    { name: "future receipt", now: 2, hold: edit(run => { run.at += 3_600_000 }) },
    { name: "negative duration", now: 2, hold: edit(run => { run.ms = -1 }) },
    { name: "cached answer", now: 2, hold: edit(run => { run.cache = "server"; run.reused = true }) },
    { name: "missing observation", now: 2, hold: change(q => { delete q.sharedProgress![0]!.failure }) },
    { name: "duplicate failure", now: 2, hold: change(q => { q.sharedProgress!.push({ ...q.sharedProgress![0]! }) }) },
    { name: "untracked file created", quick: true, now: 2, files: { "src/broken": broken(error), "src/dirty": "" } },
    { name: "untracked source named", now: 2, output: broken(error.replace("A.cs", "Generated.cs")) },
    { name: "legacy worker", now: 2, transport: "legacy" },
    { name: "lost transport", now: 2, transport: "lost" },
    { name: "inconsistent payload size", now: 2, transport: "size" },
    { name: "tool outage hidden by clipping", quick: true, now: 2, output: `${error}\nUnhandled exception\n${" .\n".repeat(3_000)}${broken(error)}` },
    { name: "duplicated error count", now: 2, output: broken(error) + "    1 Error(s)\n" },
    { name: "unrelated tool diagnostic", now: 2, output: broken(error.replace("A.cs", "A.targets")) },
    { name: "owner intervenes during preparation", quick: true, now: 1, on: spare, owner: true },
    { name: "absolute source path and clipped preview", quick: true, now: 1, files: {
      "src/absolute": "", "src/broken": "restore info\n".repeat(300) + broken(error + " in method".repeat(20)),
    } },
    { name: "truncated file list", now: 2, output: broken(error + "\n" + error.replace("A.cs", "B.cs"), 1) },
    { name: "main still running on original worker", quick: true, now: 1, on: spare, main: true },
  ]
  save("server", { id: "rental", ssh: null, on: false, load, rented: { instance: "r", state: "awake", made: 1, project: p.id } })
  const wrong: string[] = []
  const [part, parts] = only.split("/").map(Number)
  for (const [i, c] of cases.entries()) {
    if ((!all && !c.quick) || i % parts! !== part! - 1) continue
    measured(server)
    transport = c.transport ?? ""
    writeFileSync(calls, "")
    worker = join(home, `first-${i}`); mkdirSync(worker)
    const files = c.files ?? { "src/core": "ok", "src/broken": c.output ?? broken(error) }
    const q = quest(p, i + 1, { ...files, "src/another": String(i) }, [{ run: suite("core"), before: true, files: ["src/another"] }, { run: build }, ...(c.independent ? [{ run: independent }] : [])])
    stop = c.main ? "main" : "before"
    await sift(p, server, [fresh(q)])
    assert(fresh(q).wait && fresh(q).state === "judging" && !fresh(q).provedCommit, c.name)
    assert(!fresh(q).proofs?.some(pr => pr.state === "ok"), "A kept failure became a verdict")
    const candidate = `now BUILD ${q.commit}`
    assert.equal(count(candidate), 1, c.name)
    c.hold?.(q)
    // The next worker starts empty, so its own disk cannot answer.
    worker = join(home, `second-${i}`); mkdirSync(worker)
    if (c.on) measured({ ...c.on, on: true })
    else measured(server)
    if (c.main) {
      assert(mainKey)
      await sift(p, spare, [fresh(q)])
      const held = fresh(q)
      console.log(JSON.stringify({ case: c.name, mainReads, mainBuilds: count("now BUILD " + base), state: held.state, wait: held.wait?.key }))
      assert.equal(count("now BUILD " + base), 0, "Main was already running on the first worker")
      assert.equal(mainReads, 1)
      assert.equal(held.state, "judging")
      assert.equal(held.trying?.server, server.id)
      assert.equal(held.wait?.key, "workshop:candidate")
      assert.equal(held.provedCommit, undefined)
      assert.equal(count(candidate), 1)
      assert.equal(count("before BUILD"), 1)
    }
    if (c.twice) {
      await sift(p, c.on ?? server, [fresh(q)])
      assert(fresh(q).wait && !fresh(q).provedCommit)
      assert.equal(count(candidate), 1, c.name)
      worker = join(home, `again-${i}`); mkdirSync(worker)
    }
    if (c.owner) owner = q.id
    stop = ""
    const start = performance.now()
    await sift(p, c.on ?? server, [fresh(q)])
    const ms = Math.round(performance.now() - start)
    if (c.on) save("server", c.on)
    const now = fresh(q), builds = [count(candidate), count("before BUILD")]
    console.log(JSON.stringify({ case: c.name, candidateBuilds: builds[0], oldBuilds: builds[1], resumeMs: ms, state: now.state }))
    if (c.main) assert.equal(count("now BUILD " + base), 1, "The independent main comparison is still required")
    if (builds[0] !== c.now) wrong.push(`${c.name}: ${builds[0]} candidate builds, expected ${c.now}`)
    if (c.owner) {
      assert.equal(now.wait?.owner, true)
      assert.equal(now.wait?.key, "owner:deployment")
      assert.equal(now.provedCommit, undefined)
      assert.equal(builds[1], 0)
      continue
    }
    // Both task checks keep their own logs. The old side has run.
    assert.equal(now.state, "working", c.name)
    assert.equal(now.provedCommit, undefined)
    assert.equal(builds[1], 1, c.name)
    const first = now.proofs!.find(pr => pr.what.run === suite("core"))!
    assert.equal(first.state, "bad", c.name)
    assert.equal(first.before?.code, 2, c.name)
    assert.equal(now.sharedProgress, undefined)
    if (c.independent) {
      assert.equal(count("independent"), 1)
      assert.equal(now.proofs!.find(pr => pr.what.run === independent)?.state, "ok")
    }
    if (c.now === 1) {
      const whole = now.proofs!.find(pr => pr.what.run === build)!
      assert.equal(whole.state, "bad")
      assert.notEqual(whole.id, first.id)
      assert.notEqual(whole.now?.out, first.now?.out)
      assert.equal(whole.now?.code, 1)
      assert.equal(first.now?.code, 1)
      assert.equal(whole.now?.cache, "store")
      assert.equal(whole.now?.cacheFrom, `quest:${q.id}:shared-0`)
      assert.equal(whole.now?.commit, q.commit)
      assert.match(await proofText(whole, 4000), /error CS0103/)
      // The next test of the same version is a new attempt.
      save("quest", { ...now, state: "judging", proofs: undefined, trying: undefined } as Kept)
      worker = join(home, `third-${i}`); mkdirSync(worker)
      await sift(p, measured(server), [fresh(q)])
      assert.equal(count(candidate), 2, "A later attempt reused the failure")
      assert.equal(fresh(q).provedCommit, undefined)
    }
  }
  assert.deepEqual(wrong, [])
  console.log("The recorded failure stayed red. Old versions, independent checks and owner decisions were respected.")
} finally { rmSync(home, { recursive: true, force: true }) }
