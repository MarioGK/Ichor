/** Two isolated workers, real generated comparison scripts and Git, with a .NET stand-in. */
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "proof-handoff-"))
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
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { sift } = await import("../../src/engine/together.ts")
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
  const server = save("server", { id: "own", ssh: null, on: false, load })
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
  const q = quest(p, 111, { "src/core": "ok", "src/another": "new" }, [
    { run: suite("core"), before: true, files: ["src/another"] }, { run: build }, { run: "test -e src/core && echo custom" },
  ])
  const fresh = () => get("quest", q.id) as Kept
  const prior = save("server", { id: "former", on: true, ssh: null, load,
    rented: { instance: "a", state: "awake", shop: true, made: Date.now() - 60 * 60_000, project: p.id, from: "gold" } })
  let mode = "seed"
  const probes: string[] = [], launches: string[] = []
  byAgent.run = async (on, script, vars) => {
    const root = join(home, on.id === prior.id ? "original" : mode)
    mkdirSync(root, { recursive: true })
    if (vars.URL === url) vars.URL = bare
    if (mode === "seed" && vars.CMD?.includes("test -e src/core")) return { ok: true, out: "@busy\n", err: "" }
    if (vars.ICHOR_BUILD_CPUS) launches.push(on.id + "/" + vars.ROLE)
    if (vars.READ_PROOF && on.id === prior.id) {
      probes.push(vars.READ_PROOF)
      assert.equal(vars.SAME_ATTEMPT, "0")
      if (mode === "owner") save("quest", { ...fresh(), why: "Owner decision required.", wait: { n: 4, at: Date.now(), cause: "owner", owner: true, key: "owner:deployment" } })
      if (mode === "paused") save("quest", { ...fresh(), state: "paused" })
      if (mode === "resumed") save("quest", { ...fresh(), events: [...fresh().events!,
        { what: "paused", at: Date.now() }, { what: "resumed", at: Date.now() }] })
      if (mode === "changed") save("quest", { ...fresh(), commit: base })
      if (mode === "replaced") save("server", { ...prior, rented: { ...prior.rented!, instance: "b" } })
      if (mode === "running" || mode === "expired-lock") {
        // Hold this exact lock, but shorten the production wait for the test.
        const lock = join(root, "ichor/proofs/done", vars.READ_PROOF + ".lock")
        if (mode === "expired-lock") utimesSync(lock, 1, 1)
        script = 'exec 9<"$HOME/ichor/proofs/done/$READ_PROOF.lock"; flock -n 9 || exit 1\n' + script.replace("-w 18", "-w 0.1")
      } else if (mode !== "saved") return { ok: true, out: "@running " + vars.READ_PROOF + (mode === "wrong" ? "0" : "") + "\n", err: "" }
    }
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, HOME: root, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }
  writeFileSync(calls, "")
  const tree = git("rev-parse", q.commit! + "^{tree}")
  save("quest", { ...q, trying: { server: prior.id, commits: `${q.n} ${q.commit}`, join: `@main ${base}\n@head ${q.commit} ${tree}\n@in ${q.n}` } } as Kept)
  await sift(p, prior, [fresh()])
  const original = structuredClone(fresh())
  console.log("seed", original.sharedProgress?.map(pr => [pr.index, pr.run.code, pr.run.server]), launches, original.trying?.server, original.proofs?.map(pr => pr.state))
  assert.equal(original.trying?.server, prior.id)
  assert.equal(original.sharedProgress?.length, 2)
  assert.equal(count("BUILD"), 2)
  const key = original.sharedProgress!.find(r => r.index === 1)!.run.key!
  const active = save("server", { ...server, on: true })
  for (mode of ["owner", "complete", "running", "saved", "wrong", "expired", "expired-lock", "paused", "resumed", "changed", "replaced", "restricted"]) {
    const row = structuredClone(original)
    // A verifier change invalidated only the old comparison, not the candidate.
    if (mode !== "complete") row.sharedProgress!.find(r => r.index === 1)!.run.key = "literal-" + "0".repeat(64)
    if (mode === "expired") for (const event of row.events ?? []) event.at -= 36 * 60_000
    if (mode === "running") row.events!.unshift({ what: "step", step: "test", server: prior.id, at: Date.now() - 40 * 60_000 })
    save("server", prior)
    if (mode === "restricted") save("project", { ...p, rule: "only", servers: [active.id] })
    const current = save("quest", row) as Kept
    probes.length = launches.length = 0
    writeFileSync(calls, "")
    await sift(p, active, [current])
    const result = fresh(), receipt = result.proofs?.find(pr => pr.what.run === suite("core"))
    console.log(JSON.stringify({ mode, launches, probes, builds: count("BUILD"), wait: result.why, state: result.state, checked: receipt?.before?.server, saved: result.trying?.server }))
    if (mode === "running") {
      assert.equal(count("BUILD"), 0, "an exact active comparison must not compile twice")
      assert.equal(result.trying?.server, prior.id)
      assert(!result.provedCommit)
      assert.deepEqual(probes, [key])
    } else if (["owner", "paused", "resumed", "changed"].includes(mode)) {
      assert.deepEqual(probes, [key])
      if (mode === "owner") assert.equal(result.wait?.owner, true, "an interrupted handoff must preserve an owner decision")
      if (mode === "paused") assert.equal(result.state, "paused")
      if (mode === "changed") assert.equal(result.commit, base)
      assert.equal(count("BUILD"), 0)
      assert(!result.provedCommit)
    } else {
      assert.equal(result.provedCommit, q.commit)
      assert.equal(receipt?.state, "ok")
      assert.equal(receipt?.now?.server, prior.id)
      assert.equal(receipt?.now?.code, 0)
      assert.equal(receipt?.before?.code, 2)
      assert.deepEqual(receipt?.before?.files?.map(f => f.path), ["src/another"])
      const reuse = mode === "complete" || mode === "saved"
      assert.deepEqual(probes, ["expired", "restricted", "complete"].includes(mode) ? [] : [key])
      assert.deepEqual(launches, reuse ? [] : ["own/before"])
      assert.equal(receipt.before?.server, reuse ? prior.id : active.id)
    }
  }
} finally { rmSync(home, { recursive: true, force: true }) }
