/** Two isolated workers, real generated comparison scripts and Git, with a .NET stand-in. */
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "release-handoff-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const journey = `${limited} dotnet run --project tests/Bryta.Journey -c Release --no-build -- --app loja --no-build`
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
  const { testLanding } = await import("../../src/engine/land.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(review, `#!/bin/bash\necho review >> ${calls}`)
  write(startup, `#!/bin/bash
# The generated command must own the same lock as an older, pinned host.
exec 9>>"$PORT_LOCK"
if flock -n 9; then echo unlocked >> ${calls}; exit 1; fi
echo "start $ROLE" >> ${calls}
echo Healthy`)
  write(limited, `#!/bin/bash
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ]; then echo "$ROLE BUILD" >> ${calls}; exit 0; fi
if [ ! -f src/feature ]; then echo "FAIL Loja: wrong total"; exit 1; fi
echo "PASS Loja"`)
  commit("base")
  git("switch", "-qc", "q111")
  write("src/feature", "fixed"); write("tests/loja", "test")
  const tip = commit("quest")
  git("switch", "-q", "main"); write("src/other", "other")
  const main = commit("main")
  git("push", "-q", "origin", "main", "q111")
  git("switch", "-qc", "release")
  git("merge", "-q", "--no-edit", tip)
  git("push", "-q", "origin", "release")
  const head = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}")
  const j = { head, main, tree, newer: true, in: [111], there: [], later: [], subject: "merged", clash: new Map(), files: new Map() }
  const p = save("project", { id: "bryta", name: "Test", url, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } }) as Project
  const what = { run: `${build} && ${startup} --release --no-build && ${journey}`, before: true, files: ["tests/loja"], minutes: 24 }
  save("task", { id: "task", quest: "q111", n: 1, role: "repair", title: "Test", brief: "", after: [], tries: 1, state: "done",
    base: main, commit: tip, prove: [what, { run: build }] })
  const fresh = () => get("quest", "q111") as Kept
  const now = Date.now()
  save("quest", { id: "q111", n: 111, project: p.id, title: "Test", goal: "Test", state: "pushing", round: 4,
    commit: tip, passed: tip, at: now, events: [{ what: "pushing", at: now }] } as Kept)
  const load = { at: now, online: true, cores: 56, load1: 0, freeGb: 24, totalGb: 32, diskGb: 100 }
  const original = save("server", { id: "former", on: true, ssh: null, load })
  const probes: string[] = [], launches: string[] = []
  let active = 0, peak = 0
  let mode = "lost"
  const disk = new Map<string, string>()
  byAgent.run = async (on, script, vars) => {
    if (vars.URL === url) vars.URL = bare
    const root = join(home, on.id === original.id ? "source" : mode)
    mkdirSync(root, { recursive: true })
    if (vars.READ_PROOF) {
      probes.push(on.id + "/" + vars.ROLE)
      if (mode === "paused") save("quest", { ...fresh(), state: "paused" })
      if ((mode === "held" && vars.ROLE === "now") || mode === "legacy") {
        script = 'exec 9<"$HOME/ichor/proofs/done/$READ_PROOF.lock"; flock -n 9 || exit 1\n' + script.replace("-w 18", "-w 0.1")
      }
    }
    if (vars.ICHOR_BUILD_CPUS) {
      launches.push(on.id + "/" + vars.ROLE)
      peak = Math.max(peak, ++active)
    }
    const varsOnWorker = { ...env, HOME: root, PORT_LOCK: join(root, "ichor/proofs/shop/bryta-startup.lock"), ...vars }
    const child = Bun.spawn(["bash", "-c", script], { env: varsOnWorker, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (vars.ICHOR_BUILD_CPUS) active--
    if (mode === "lost" && vars.ICHOR_BUILD_CPUS) {
      disk.set(vars.ROLE!, join(root, "ichor/proofs/done", vars.KEY! + (vars.ROLE === "now" ? ".e0" : "")))
      return { ok: false, out: "", err: "Disconnected after the worker published its result." }
    }
    return { ok: code === 0, out, err }
  }
  const tick = async () => {
    const current = save("quest", structuredClone(fresh())) as Kept
    probes.length = launches.length = peak = 0
    writeFileSync(calls, "")
    const ok = await testLanding(p, [current], j, () => fresh().state === "pushing" && fresh().commit === tip)
    const ids = fresh().proofs?.map(pr => pr.id)
    console.log(JSON.stringify({ mode, ok, launches, probes, peak, builds: count("BUILD"), starts: count("start "), ids, wait: fresh().why }))
    return { ok, ids }
  }
  const seed = await tick()
  assert(!seed.ok)
  assert.deepEqual(launches.sort(), ["former/before", "former/now"])
  assert.equal(count("BUILD"), 2)
  assert.equal(peak, 2, "the two release builds should overlap on a capable worker")
  assert.equal(count("start "), 2)
  assert.equal(count("unlocked"), 0)
  const interrupted = structuredClone(fresh())
  const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
  for (const view of [forOwner("quest", interrupted), forOwnerApi("quest", interrupted)]) assert(!("releaseBuilds" in view))
  const files = [...disk.values()].map(path => [path, readFileSync(path, "utf8")] as const)
  assert.equal(files.length, 2)
  save("server", { ...original, load: { ...load, load1: 50 } })
  save("server", { id: "next", on: true, ssh: null, load })
  for (mode of ["resume", "held", "legacy", "paused", "damaged", "old-file", "expired", "another-push", "replaced", "denied"]) {
    for (const [path, content] of files) writeFileSync(path, content)
    const row = structuredClone(interrupted)
    if (mode === "legacy") delete row.releaseBuilds
    if (mode === "damaged") writeFileSync(disk.get("now")!, "partial\n")
    if (mode === "old-file") writeFileSync(disk.get("before")!, readFileSync(disk.get("before")!, "utf8").replace(/@copied [a-f0-9]+/, "@copied " + tip))
    if (mode === "expired") for (const [path] of files) utimesSync(path, 1, 1)
    if (mode === "another-push") row.events!.push({ what: "pushing", at: Date.now() })
    if (mode === "replaced") {
      const path = disk.get("now")!
      writeFileSync(path + ".new", readFileSync(path))
      renameSync(path + ".new", path)
    }
    if (mode === "denied") save("project", { ...p, rule: "only", servers: ["next"] })
    save("quest", row)
    const { ok, ids } = await tick()
    if (mode === "resume") {
      assert.deepEqual(launches, [], "the worker already published both exact release receipts")
      assert.deepEqual(ids, seed.ids, "a retry renumbered unchanged generated proof IDs")
      assert.equal(fresh().tested?.commit, head)
      assert.equal(fresh().proofs?.find(pr => pr.what.before)?.before?.from, head)
    } else if (mode === "held" || mode === "paused" || mode === "legacy") {
      assert(!ok && !fresh().tested)
      assert.deepEqual(launches, [])
      if (mode === "paused") assert.equal(fresh().state, "paused")
      else assert.match(fresh().why ?? "", /compiling/)
      continue
    } else if (mode === "old-file" || mode === "damaged" || mode === "replaced") {
      assert.deepEqual(launches, ["next/" + (mode === "old-file" ? "before" : "now")])
    } else {
      assert.equal(count("BUILD"), 2)
      if (mode === "denied" || mode === "another-push") assert.deepEqual(probes, [])
    }
    assert(ok && fresh().proofs?.every(pr => pr.state === "ok"))
    assert(!fresh().releaseBuilds)
    assert.equal(git("--git-dir", bare, "rev-parse", "main"), main)
  }
} finally { rmSync(home, { recursive: true, force: true }) }
