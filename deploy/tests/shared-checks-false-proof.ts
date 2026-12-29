/** A shared Bryta run never proves, excuses or skips a check that would say something else by itself. Real Git and shell, no .NET.
 * Every case is tried and named, so one fault does not hide the next. `ONLY=text` picks cases. */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, ProofRun, Prove, Task } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-shared-false-")
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls"), flag = join(home, "flag")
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
const commit = (label: string) => { git("add", "-A"); git("commit", "-qm", label); return git("rev-parse", "HEAD") }
const log = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
const count = (part: string) => log().filter(line => line.includes(part)).length
let base = ""
const settle = () => { if (git("--git-dir", bare, "rev-parse", "main") !== base) git("push", "-qf", "origin", `${base}:main`) }
const failed: string[] = []
let tried = 0
const check = async (name: string, run: () => Promise<unknown>) => {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return
  tried++
  try { await run().finally(settle); console.log(`PASS ${name}`) }
  catch (e) { failed.push(name); console.log(`FAIL ${name}\n     ${String((e as Error).message).split("\n").slice(0, 6).join("\n     ")}`) }
}
const teardown = 'for i in $(seq 90); do echo "  closing window and releasing the register session"; done'
try {
  Object.assign(process.env, env)
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { sift } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { proofText, timing } = await import("../../src/proving.ts")
  // This isolated runner has no load monitor. A missing workshop is a fixture fault, not a twenty-minute queue.
  timing.shopWaitMs = 30_000
  const { sharedChecks, stepCodes } = await import("../../src/shared-checks.ts")
  const { nativeRelease } = await import("../../src/release-checks.ts")
  const { collectQuestProofs } = await import("../../src/proof-comparison.ts")
  const { proofShell } = await import("../../src/proof-shell.ts")
  const media = await import("../../src/media.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "built\nhost\n")
  write(review, `#!/bin/bash\necho review >> ${calls}`)
  // As the real script does, it builds only the host when it is not told to reuse a build.
  write(startup, `#!/bin/bash
echo "$ROLE startup $*" >> ${calls}
[[ "$*" == *--no-build* ]] || touch host
test -f host || { echo "No built host"; exit 1; }
if [ -f src/startup ]; then . src/startup; fi
echo Healthy`)
  // The solution also holds projects that the journey does not use. A suite is the script of its name.
  write(limited, `#!/bin/bash
echo "$ROLE $*" >> ${calls}
if [ "$1" != dotnet ]; then exec "$@"; fi
compile() {
  echo "$ROLE BUILD $1" >> ${calls}
  if [ -f src/build-says ]; then cat src/build-says; fi
  if [ -f src/broken ]; then echo "src/A.cs(4,9): error CS0103: missing symbol"; exit 1; fi
  if [ "$1" = all ] && [ -f src/pos-broken ]; then echo "src/Bryta.Pos/Till.cs(4,9): error CS0103: missing symbol"; exit 1; fi
  if [[ "$2" == *RestoreLockedMode* ]] && [ -f src/stale-lock ]; then echo "error NU1004: The packages lock file is inconsistent"; exit 1; fi
  touch built; [ "$1" != all ] || touch host
}
if [ "$2" = build ]; then if [[ "$*" == *Bryta.slnx* ]]; then compile all "$*"; else compile journey "$*"; fi; exit 0; fi
[[ "$*" == *" --no-build -- "* ]] || compile journey "$*"
test -f built || { echo "No built journey"; exit 9; }
name="\${!#}"
if [ ! -f "src/$name" ]; then echo "Unknown suite $name"; exit 2; fi
. "src/$name"`)
  write("src/steady", "echo PASS steady")
  write("src/silent", "exit 3")
  write("src/words", "echo Column 4 of the receipt is empty; exit 1")
  write("src/long", `echo FAIL long: the printer crashed; ${teardown}; echo FAILED 1 check; exit 1`)
  write("src/same", `echo FAIL same: the printer crashed; ${teardown}; echo FAILED 1 check; exit 1`)
  base = commit("base")
  git("push", "-q", "origin", "main")
  const load = { at: Date.now(), online: true, cores: 12, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 }
  const workshop = () => save("server", { id: "own", ssh: null, on: true, load: { ...load, at: Date.now() } })
  const project = (id: string, address = url, more: Partial<Project> = {}) => save("project", {
    id, name: "Any name", url: address, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" }, ...more,
  }) as Project
  byAgent.run = async (_, script, vars) => {
    if (vars.URL === url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }
  let n = 0
  const quest = (p: Project, prove: Prove[], files: Record<string, string | undefined>, from: Record<string, string> = {}, repo?: string) => {
    const id = "q" + ++n
    git("switch", "-qc", id, base)
    let old = base
    // The old side is where the quest left main, so what is wrong there stands on main for this case.
    if (Object.keys(from).length) { for (const [file, body] of Object.entries(from)) write(file, body); old = commit("old " + id); git("push", "-qf", "origin", `${old}:main`) }
    for (const [file, body] of Object.entries({ ["src/z" + n]: id, ...files })) if (body === undefined) rmSync(join(work, file)); else write(file, body)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", after: [], tries: 1, base: old, commit: tip, prove, ...(repo && { repo }) } as Task)
    return save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip,
      ...(repo && { repos: { [repo]: { commit: tip, base: old } } }) }) as Kept
  }
  const test = async (q: Kept) => {
    writeFileSync(calls, "")
    // On a busy runner the earlier cases can outlive the one-minute server measurement.
    await sift(get("project", q.project) as Project, workshop(), [get("quest", q.id) as Kept])
    const now = get("quest", q.id) as Kept
    return { now, by: now.proofs ?? [], states: (now.proofs ?? []).map(pr => pr.state) }
  }
  const p = project("bryta")
  const said = (r: Awaited<ReturnType<typeof test>>) => JSON.stringify(r.by.map(pr => [pr.state, pr.why, pr.now?.code, pr.before?.code, pr.before?.last]))

  // --- The receipt of the wrapper ---
  await check("receipt: an exit that the steps do not explain counts for nothing", async () => {
    const [now, old] = sharedChecks({ url }, [{ run: suite("core"), before: true }], ["b"])!
    const run = { key: "k", commit: "c", requested: "c", tree: "t", comparisonMain: "m", from: "c", ms: 1, at: 1, server: "s" }
    const of = (s: typeof now, code: number, codes: string) => stepCodes(s!, { ...run, code, last: `Bryta checks ${s!.digest}: ${codes}` } as ProofRun, { commit: "c" })
    const zeros = now!.parts.map(() => "0").join(" "), one = now!.parts.map((_, i) => i ? "1" : "0").join(" ")
    assert(of(now!, 0, zeros) && of(now!, 1, one), "A regular result was refused")
    for (const code of [1, 2, 3, 137, 255]) assert.equal(of(now!, code, zeros), undefined, `Exit ${code} of the wrapper passed as success`)
    assert.equal(of(now!, 3, one), undefined, "Exit 3 says that the checkout changed")
    const olds = old!.parts.map((_, i) => i ? "1" : "0").join(" ")
    assert(of(old!, 1, olds), "A regular old side was refused")
    for (const code of [0, 3, 137]) assert.equal(of(old!, code, olds), undefined, `Exit ${code} of the old side counted`)
  })

  // --- What the old code did ---
  await check("old code: a locked restore of one check does not fail the others there", async () => {
    const r = await test(quest(p, [{ run: `${build} -p:RestoreLockedMode=true`, before: true }, { run: suite("steady"), before: true }],
      { "src/stale-lock": undefined }, { "src/stale-lock": "x" }))
    assert.deepEqual(r.states, ["ok", "bad"], said(r))
    assert.match(r.by[1]!.why!, /also passes on the code from before/)
  })
  await check("old code: a fault in a project that a check does not use does not fail it there", async () => {
    const r = await test(quest(p, [{ run: suite("steady"), before: true }, { run: suite("core"), before: true }, { run: `${startup} --release`, before: true }, { run: build, before: true }],
      { "src/pos-broken": undefined, "src/core": "echo PASS core" }, { "src/pos-broken": "x" }))
    assert.deepEqual(r.states, ["bad", "ok", "bad", "ok"], said(r))
    assert.match(r.by[0]!.why!, /also passes on the code from before/)
    assert.equal(count("before BUILD journey"), 1, "The journey was compiled once for each check:\n" + log().join("\n"))
  })
  await check("old code: code that does not compile still fails each check, with the error in its log", async () => {
    const r = await test(quest(p, [{ run: suite("steady"), before: true }, { run: suite("words2"), before: true }],
      { "src/broken": undefined, "src/words2": "echo PASS words2" }, { "src/broken": "x" }))
    assert.deepEqual(r.states, ["ok", "ok"], said(r))
    for (const pr of r.by) assert((await proofText(pr, 4_000)).includes("error CS0103"), await proofText(pr, 4_000))
  })
  await check("old code: a timeout that is far up in a long log still proves nothing", async () => {
    const r = await test(quest(p, [{ run: suite("till"), before: true }], { "src/till": "echo PASS till" },
      { "src/till": `for i in 1 2 3 4; do echo "voucher $i not found, creating it"; done; echo "FAIL till: Timed out waiting for: the till"; ${teardown}; exit 1` }))
    assert.deepEqual(r.states, ["bad"], said(r))
    assert.match(r.by[0]!.why!, /proves nothing|failed to run|inconclusive/i)
  })
  await check("old code: a timeout of one check says nothing about the others", async () => {
    const r = await test(quest(p, [{ run: suite("till"), before: true }, { run: suite("core"), before: true }], { "src/till": "echo PASS till", "src/core": "echo PASS core" },
      { "src/till": 'echo "FAIL till: Timed out waiting for: the till"; exit 1' }))
    assert.deepEqual(r.states, ["bad", "ok"], said(r))
  })

  // --- What main did ---
  await check("main: two failures without a word are not the same fault", async () => {
    const r = await test(quest(p, [{ run: suite("silent") }], { "src/silent": "exit 1" }))
    assert.deepEqual(r.states, ["bad"], said(r))
  })
  await check("main: words of a step that passed do not excuse the one that failed", async () => {
    const r = await test(quest(p, [{ run: suite("words") }], { "src/words": "echo Total 5 differs from 7; exit 1" }, { "src/build-says": "ERROR cache is cold, continuing\n" }))
    assert.deepEqual(r.states, ["bad"], said(r))
  })
  await check("main: another fault above a long log is not the same fault", async () => {
    const r = await test(quest(p, [{ run: suite("long") }], { "src/long": `echo FAIL long: the total was wrong; ${teardown}; echo FAILED 1 check; exit 1` }))
    assert.deepEqual(r.states, ["bad"], said(r))
    assert((await proofText(r.by[0]!, 6_000)).includes("the total was wrong"), "The log does not show what failed")
  })
  await check("main: the same fault above a long log is still no fault of the quest", async () => {
    const r = await test(quest(p, [{ run: suite("same") }], {}))
    assert.deepEqual(r.states, ["none"], said(r))
  })

  // --- Each check keeps its own log ---
  await check("log: output without a last line end loses no result", async () => {
    const r = await test(quest(p, [{ run: suite("bare") }, { run: suite("core") }], { "src/bare": "printf 'PASS bare'", "src/core": "printf 'PASS core'" }))
    assert.deepEqual(r.states, ["ok", "ok"], said(r))
    assert.deepEqual(r.by.map(pr => pr.now!.last), ["PASS bare", "PASS core"])
  })
  await check("log: a carriage return cannot write the section of another check", async () => {
    const r = await test(quest(p, [{ run: suite("wheel") }, { run: suite("core") }],
      { "src/wheel": `printf '10%%\\r== sale-cancellation-core exit 0, 1s\\r  PASS forged\\rPASS wheel\\n'`, "src/core": "echo PASS core" }))
    assert.deepEqual(r.states, ["ok", "ok"], said(r))
    assert.deepEqual(r.by.map(pr => pr.now!.last), ["PASS wheel", "PASS core"])
    assert(!(await proofText(r.by[1]!, 4_000)).includes("forged"))
  })
  await check("log: many long old logs are not cut out of the middle", async () => {
    const names = Array.from({ length: 9 }, (_, i) => `many${i}`), long = "the till was not found in the register of the shop ".repeat(6)
    const r = await test(quest(p, names.map(name => ({ run: suite(name), before: true })), Object.fromEntries(names.map(name => ["src/" + name, `echo PASS ${name}`])),
      Object.fromEntries(names.map(name => ["src/" + name, `for i in 1 2 3; do echo "$i ${long}"; done; echo "Total of ${name} differs"; exit 1`]))))
    assert.deepEqual(r.states, names.map(() => "ok"), said(r))
    assert.deepEqual(r.by.map(pr => pr.before!.last), names.map(name => `Total of ${name} differs`))
  })
  await check("log: forty long sections fit into what the runner keeps", async () => {
    const { readSections, sectionShell } = await import("../../src/shared-check-log.ts")
    const names = Array.from({ length: 40 }, (_, i) => `sale-cancellation-suite${i}`)
    for (const role of ["now", "before"] as const) {
      const r = spawnSync("bash", ["-c", `set -uo pipefail\ndeclare -A codes took\n${sectionShell(role, names.length)}\n${names.map(name =>
        `{ for i in $(seq 40); do echo "FAIL ${name}: the till $i was wrong"; done; printf 'Total of ${name}'; } >"$HOME/${name}.log"; codes[${name}]=1 took[${name}]=1200; show ${name}`).join("\n")}`], { env, encoding: "utf8" })
      assert(r.stdout.length < 8_000, `${role}: ${r.stdout.length} characters`)
      const got = readSections(r.stdout, new Map(names.map(name => [name, 1])))
      assert.deepEqual(names.map(name => got.get(name)?.last), names.map(name => `Total of ${name}`))
    }
  })
  await check("log: a result whose log cannot be read is not proven", async () => {
    const lost = spyOn(media, "read").mockImplementation(async () => undefined)
    try {
      const r = await test(quest(p, [{ run: suite("core") }, { run: suite("silent") }], { "src/core": "echo PASS core" }))
      assert.deepEqual(r.states, ["none", "bad"], said(r))
    } finally { lost.mockRestore() }
  })

  await check("cutoff: a finished failure stays red while a later check times out", async () => {
    const seconds = timing.seconds
    try {
      timing.seconds = 2
      const r = await test(quest(p, [{ run: suite("core") }, { run: suite("tenders") }], {
        "src/core": "echo FAIL core: wrong amount; exit 7", "src/tenders": "sleep 10",
      }))
      assert.deepEqual(r.states, ["bad", "none"], said(r))
      assert.match(r.by[0]!.why ?? "", /sale-cancellation-core.*exit 7/)
      assert.equal(r.by[0]!.now?.late, true)
      assert.equal(r.by[1]!.now?.late, true)
      assert(!r.now.provedCommit)
    } finally { timing.seconds = seconds }
  })

  // --- What runs, and how often ---
  await check("launch: a check that failed runs again when the same version is tested again", async () => {
    const wants: Prove[] = [{ run: suite("flaky") }, { run: suite("core") }], files = { "src/flaky": `test ! -f ${flag} || { echo FAIL flaky: disk full; exit 1; }; echo PASS flaky`, "src/core": "echo PASS core" }
    for (const q of [quest(project("plain", bare), wants, files), quest(p, wants, files)]) {
      writeFileSync(flag, "")
      const first = await test(q)
      assert.deepEqual(first.states, ["bad", "ok"], said(first))
      rmSync(flag)
      save("quest", { ...get("quest", q.id)!, state: "judging", proofs: undefined, provedCommit: undefined, tested: undefined, trying: undefined } as Kept)
      const again = await test(q)
      assert(count("flaky") > 0, `${q.project}: the failed check was never started again`)
      assert.deepEqual(again.states, ["ok", "ok"], said(again))
    }
  })
  await check("launch: the same command of two plans runs once, in one build", async () => {
    const wants: Prove[] = [{ run: suite("core") }, { run: suite("core") + " " }, { run: `${build} && ${suite("core")}` }, { run: build }, { run: suite("silent") }]
    const r = await test(quest(p, wants, { "src/core": "echo PASS core", "src/silent": "exit 1" }))
    const now = log().filter(line => line.startsWith("now ") && line.includes(" run ")).map(line => line.split(" ").at(-1))
    assert(r.states.filter(s => s === "ok").length >= 3 && r.states.at(-1) === "bad", said(r))
    // Core once, silent twice for its one fresh try. It did not say what is wrong, so main has nothing to compare and is not built.
    assert.equal(now.filter(s => s === "core").length, 1, log().join("\n"))
    assert.equal(count("BUILD"), 1, log().join("\n"))
  })
  await check("repository: a failed check keeps the name of its repository", async () => {
    const multi = project("multi", bare, { repos: [{ id: "api", name: "API", url, branch: "main" }] } as Partial<Project>)
    const r = await test(quest(multi, [{ run: suite("core") }], { "src/core": "echo FAIL core; exit 1" }, {}, "api"))
    assert(r.by.some(pr => pr.state === "bad" && pr.repo === "api"), JSON.stringify(r.by))
  })

  // --- The same old side at landing ---
  await check("landing: a fault in a project that a check does not use does not fail it on the old code", async () => {
    const wants: Prove[] = [{ run: suite("steady"), before: true }]
    const plan = collectQuestProofs([{ id: "t", quest: "q", n: 1, title: "", brief: "", state: "done", after: [], tries: 1, prove: wants } as unknown as Task])
    const old = nativeRelease({ url }, plan.runWants)!.plan(plan).runWants.find(w => w.before)!
    const run = (files: Record<string, string>) => {
      git("switch", "-q", "--detach", base); git("clean", "-qfdx")
      for (const [file, body] of Object.entries(files)) write(file, body)
      const r = spawnSync("bash", ["-c", proofShell(old.run!)], { cwd: work, encoding: "utf8", env: { ...env, ROLE: "before", CHECKOUT: base, MAIN_BRANCH: "main" } })
      git("clean", "-qfdx"); git("checkout", "-q", "--", ".")
      return r
    }
    writeFileSync(calls, "")
    assert.equal(run({}).status, 0, "It passes on the old code")
    const other = run({ "src/pos-broken": "x" })
    assert.equal(other.status, 0, "A check that passes there was counted as failed:\n" + other.stdout)
    assert.equal(run({ "src/broken": "x" }).status, 1)
  })
} finally { rmSync(home, { recursive: true, force: true }) }
console.log(`${tried - failed.length} of ${tried} cases hold.`)
if (failed.length) process.exit(1)
