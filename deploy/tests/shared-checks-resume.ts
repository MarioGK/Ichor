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
  const { proofText } = await import("../../src/proving.ts")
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
  let stop = "", worker = home
  byAgent.run = async (_, script, vars) => {
    if (stop === "prep" && vars.COMMIT) return { ok: false, out: "", err: "Worker unavailable" }
    if ((stop === "before" && vars.ROLE === "before") ||
        (stop === "now" && vars.ROLE === "now" && vars.CMD?.includes("!= now ]")) ||
        (stop === "custom" && vars.CMD?.includes("test -e src/core"))) {
      return { ok: true, out: "@busy\n", err: "" }
    }
    if (vars.URL === url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, HOME: worker, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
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
  const run = async (q: Kept, wait = "", landing = false, merged = false) => {
    stop = wait
    worker = join(home, "worker-" + ++attempt)
    mkdirSync(worker)
    // Restore the saved record and use an empty worker cache for each attempt.
    const current = save("quest", JSON.parse(JSON.stringify(fresh(q)))) as Kept
    const j: Joined = { head: current.commit!, main: base, tree: git("rev-parse", current.commit! + "^{tree}"),
      subject: q.id, newer: merged, in: [q.n], there: [], later: [], clash: new Map(), files: new Map() }
    const start = performance.now()
    const result = await proveAll(p, server, [current], j, () => true, landing)
    const ms = Math.round(performance.now() - start)
    if (wait) {
      assert("wait" in result && result.cause === "room", JSON.stringify(result))
      assert(!fresh(q).provedCommit && !fresh(q).tested)
    } else {
      assert(!("wait" in result), JSON.stringify(result))
      const proofs = result.get(q.id)!
      assert(proofs.length && proofs.every(pr => pr.state === "ok"), JSON.stringify(proofs.map(pr => [pr.id, pr.why])))
      if (!landing) {
        const regression = proofs.find(pr => pr.what.run === suite("core"))!
        assert.equal(regression.now?.code, 0)
        assert.equal(regression.before?.code, 2)
        assert.deepEqual(regression.before?.files?.map(f => f.path), ["src/another"])
        assert.match(await proofText(regression, 4000), /Unknown suite core/)
      }
    }
    return ms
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
