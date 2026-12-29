/** Bryta checks before the Angel share one build and keep their own IDs, exit codes and logs. Real Git and shell, no .NET. */
import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-shared-checks-"))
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
  const { sift } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { proofText, timing } = await import("../../src/proving.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "built\n")
  write(review, `#!/bin/bash\necho review >> ${calls}
if [ -f src/flag ] || [ "$1" = always ]; then echo "FAIL review-diff: 1 flag"; exit 1; fi`)
  write(startup, `#!/bin/bash\necho "startup $*" >> ${calls}\ntest -f built || touch built\necho Healthy`)
  // A suite passes when its file is there and does not say "fails". Main has neither core nor tenders.
  write(limited, `#!/bin/bash
echo "$ROLE $*" >> ${calls}
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ] || [[ "$*" != *" --no-build -- "* ]]; then
  echo "$ROLE BUILD" >> ${calls}
  if [ -f src/broken ]; then echo "src/A.cs(4,9): error CS0103: missing symbol"; exit 1; fi
  if [ -f src/slow ]; then sleep 5; fi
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
  let pause = "", busy = false, blockedBuild = false
  byAgent.run = async (_, script, vars) => {
    if (blockedBuild && vars.ICHOR_BUILD_CPUS) return { ok: true, out: "@busy\n", err: "" }
    if (vars.CMD === review && busy) return { ok: true, out: "@busy\n", err: "" }
    if (vars.CMD === review && pause) save("quest", { ...get("quest", pause)!, state: "paused" } as Kept)
    if (vars.URL === url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }
  const quest = (p: Project, n: number, files: Record<string, string>, prove: Prove[]) => {
    const id = "q" + n
    git("switch", "-qc", id, base)
    for (const [file, body] of Object.entries(files)) write(file, body)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", after: [], tries: 1, base, commit: tip, prove })
    return save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip }) as Kept
  }
  const test = async (p: Project, q: Kept) => {
    writeFileSync(calls, "")
    await sift(p, server, [get("quest", q.id) as Kept])
    const now = get("quest", q.id) as Kept
    return { now, by: new Map(now.proofs?.map(pr => [pr.id, pr])) }
  }
  const p = project("bryta")

  // A repeated standalone failure used to wait for the full solution and the old code.
  const checking = (n: number, flags: Record<string, string> = {}, failed = ["P10"], command = review) => {
    const plan = [{ run: suite("core"), before: true, files: ["src/fixture"] },
      { run: `echo other >> ${calls} && test -f src/core` }, { run: command, minutes: 2 }, { run: build }]
    const q = quest(p, n, { "src/core": "ok", "src/fixture": String(n), ...flags }, plan)
    const ids = ["P1", "P9", "P10", "P11"]
    return save("quest", { ...q, proofs: plan.map((what, i) => ({
      id: ids[i]!, what, n: 1, state: failed.includes(ids[i]!) ? "bad" : "runs",
    })) } as Kept) as Kept
  }
  const repeat = await test(p, checking(109, { "src/flag": "yes" }))
  console.log("Repeated failure", repeat.now.state, [...repeat.by].map(([id, pr]) => [id, pr.state]), log())
  assert.equal(repeat.now.state, "working")
  assert.equal(repeat.now.provedCommit, undefined)
  assert.equal(repeat.by.get("P10")!.now?.code, 1)
  assert.equal(count("review"), 3, "The failure needs a fresh retry and the comparison on main")
  assert.equal(count("BUILD"), 0, "An already failing review started the unrelated builds")
  assert.equal(count("other"), 0)
  assert.deepEqual([...repeat.by.values()].map(pr => pr.state), ["waits", "waits", "bad", "waits"])
  assert.match(await proofText(repeat.by.get("P10")!, 4000), /FAIL review-diff: 1 flag/)

  const repaired = checking(110)
  const clear = await test(p, repaired)
  assert.equal(clear.now.provedCommit, repaired.commit)
  assert.deepEqual([...clear.by.values()].map(pr => pr.state), ["ok", "ok", "ok", "ok"])
  assert.equal(clear.by.get("P1")!.before?.code, 2)
  assert.deepEqual(clear.by.get("P1")!.before?.files?.map(f => f.path), ["src/fixture"])
  assert.equal(log()[0], "review")
  assert.equal(count("review"), 1)
  assert.equal(count("other"), 1)
  assert.equal(count("BUILD"), 2)

  const same = await test(p, checking(111, {}, ["P10"], review + " always"))
  assert.match(same.by.get("P10")!.why!, /same way on the main branch/)
  assert.deepEqual([...same.by.values()].map(pr => pr.state), ["ok", "ok", "none", "ok"])
  assert.equal(count("BUILD"), 2)
  const mixed = await test(p, checking(112, { "src/flag": "yes" }, ["P10", "P11"]))
  assert.equal(mixed.by.get("P10")!.state, "bad")
  assert.equal(mixed.by.get("P11")!.state, "ok")
  assert.equal(count("BUILD"), 2)
  console.log("A correction ran both builds once. A main fault and a prior native failure kept native checks.")

  busy = true
  const blocked = await test(p, checking(113))
  busy = false
  assert(blocked.now.wait && !blocked.now.provedCommit && !log().length)
  const paused = checking(114)
  pause = paused.id
  const held = await test(p, paused)
  pause = ""
  assert.equal(held.now.state, "paused")
  assert.equal(held.now.provedCommit, undefined)
  assert.equal(count("BUILD") + count("other"), 0)
  console.log("A workshop wait and a pause during the recheck started no further work.")

  blockedBuild = true
  const blockedNative = await test(p, checking(115, { "src/flag": "yes" }, []))
  console.log("New failure with a busy compiler", blockedNative.now.state, blockedNative.now.wait?.key,
    [...blockedNative.by].map(([id, pr]) => [id, pr.state]))
  assert.equal(blockedNative.now.state, "working")
  assert.equal(blockedNative.now.provedCommit, undefined)
  assert.equal(blockedNative.by.get("P10")!.now?.code, 1)
  assert.deepEqual([...blockedNative.by.values()].map(pr => pr.state), ["waits", "ok", "bad", "waits"])
  const stillWaiting = await test(p, checking(116, {}, []))
  assert(stillWaiting.now.wait && !stillWaiting.now.provedCommit)
  blockedBuild = false

  const plan: Prove[] = [
    { run: suite("core"), before: true, minutes: 5 }, { run: suite("tenders"), before: true, minutes: 5 },
    { run: review }, { run: build }, { run: `${startup} --release` }, { run: "test -e src/core && echo custom" },
  ]
  const good = quest(p, 1, { "src/core": "ok", "src/tenders": "ok" }, plan)
  const media = await import("../../src/media.ts")
  const loaded = spyOn(media, "read")
  const one = await test(p, good)
  const ids = loaded.mock.calls.map(([id]) => id)
  loaded.mockRestore()
  console.log("Individual proof logs, source object fetches", ids.length, "distinct", new Set(ids).size)
  assert.ok(ids.length >= 2)
  assert.equal(ids.length, new Set(ids).size, "a shared log must be fetched once per run")
  assert.equal(count("BUILD"), 2, "One build of each side:\n" + log().join("\n"))
  assert.deepEqual([...one.by].map(([id, pr]) => [id, pr.what.run, pr.state, pr.now?.code, pr.before?.code]), plan.map((w, i) =>
    [`P${i + 1}`, w.run, "ok", 0, w.before ? 2 : undefined]))
  assert.equal(one.now.provedCommit, good.commit)
  assert.equal(log().filter(line => line.startsWith("startup ")).length, 1)
  assert.equal(count("--seed-baseline") + count("-warnaserror"), 0, "The release checks ran before the Angel")
  const text = await proofText(one.by.get("P2")!, 4_000)
  assert(text.startsWith(`$ ${suite("tenders")}`) && text.includes("PASS tenders") && text.includes("Unknown suite tenders"), text)
  assert(!text.includes("PASS core"), text)
  assert.equal(one.by.get("P2")!.now!.last, "PASS tenders: 12 checks passed.")
  console.log("Six checks, two builds. Each ID has its own command, exit codes and logs of both sides.\n" + text)

  // The same version after a restart: the finished runs count, and nothing is built again.
  save("quest", { ...get("quest", good.id)!, state: "judging", proofs: undefined, provedCommit: undefined, tested: undefined } as Kept)
  const cached = await test(p, good)
  assert.equal(count("BUILD"), 0, log().join("\n"))
  assert(cached.by.get("P1")?.state === "ok" && cached.by.get("P1")?.now?.cache === "server" && cached.by.get("P1")?.before?.code === 2)
  console.log("The same version again: the finished runs were read, nothing was built.")

  const bad = quest(p, 2, { "src/core": "ok", "src/tenders": "fails", "src/other": "x" }, plan)
  const two = await test(p, bad)
  assert.deepEqual([...two.by].map(([, pr]) => pr.state), ["ok", "bad", "ok", "ok", "ok", "ok"])
  assert.equal(two.by.get("P2")!.why, "Exited with 1, expected 0.")
  assert.equal(count("now " + suite("tenders").replace(`${limited} `, "").replace("Release", "Release --no-build")), 2, "It did not get its one fresh try")
  assert.equal(two.now.provedCommit, undefined)
  console.log("One suite failed twice. Only its ID is red, and the quest did not pass.")

  const mains = quest(p, 3, { "src/core": "ok" }, [{ run: suite("shared") }, { run: suite("core") }])
  const three = await test(p, mains)
  assert.deepEqual([...three.by].map(([, pr]) => pr.state), ["none", "ok"])
  assert.match(three.by.get("P1")!.why!, /same way on the main branch/)
  assert.equal(count("BUILD"), 2)

  const passes = await test(p, quest(p, 4, { "src/core": "ok", "src/shared": "fails" , "src/z": "z" }, [{ run: build, before: true }, { run: suite("core"), before: true }]))
  assert.deepEqual([...passes.by].map(([, pr]) => pr.state), ["bad", "ok"])
  assert.match(passes.by.get("P1")!.why!, /also passes on the code from before/)

  const broken = await test(p, quest(p, 5, { "src/core": "ok", "src/broken": "x" }, [{ run: build }, { run: suite("core") }]))
  assert.deepEqual([...broken.by].map(([, pr]) => [pr.state, pr.now?.code]), [["bad", 1], ["bad", 1]])
  assert((await proofText(broken.by.get("P1")!, 3_000)).includes("error CS0103"))
  console.log("A check that passes on the old code, a broken build and a fault of main each say so on their own ID.")

  const light = await test(p, quest(p, 6, { "docs/guide.md": "x" }, [{ run: `bash ${review}` }, { run: "test -e docs/guide.md" }]))
  assert.deepEqual([...light.by].map(([, pr]) => pr.state), ["ok", "ok"])
  assert.equal(count("BUILD"), 0)

  const elsewhere = await test(project("other", bare), quest({ id: "other" } as Project, 7, { "src/core": "ok", "src/y": "y" }, [{ run: suite("core") }, { run: build }]))
  assert.deepEqual([...elsewhere.by].map(([, pr]) => pr.state), ["ok", "ok"])
  assert.equal(count("BUILD"), 2, "Another repository was treated as Bryta")
  console.log("A plan without a build builds nothing. Another repository keeps a check for each command.")

  timing.seconds = 2
  const slow = await test(p, quest(p, 8, { "src/core": "ok", "src/slow": "x" }, [{ run: suite("core") }, { run: build }]))
  assert([...slow.by].every(([, pr]) => pr.state !== "ok" && pr.now?.late), JSON.stringify([...slow.by]))
  timing.seconds = undefined
  console.log("A run that was cut off proves none of its checks.")
} finally { rmSync(home, { recursive: true, force: true }) }
