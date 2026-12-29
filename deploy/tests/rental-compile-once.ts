/** A rental that already gave complete source diagnostics must not compile the same checkout again, also after a restart.
 * A saved time limit is read back without a compiler. Everything less certain keeps its retry. Real Git and shell, counted builds. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"

const parts = ["finished", "restarted", "late", "handoff"]
const only = process.argv.find(a => a.startsWith("--part="))?.slice(7)
if (!only) {
  const codes = await Promise.all(parts.map(n => Bun.spawn([process.execPath, import.meta.path, `--part=${n}`], { stdout: "inherit", stderr: "inherit" }).exited))
  process.exit(codes.some(code => code !== 0) ? 1 : 0)
}

const home = mkdtempSync(join(tmpdir(), "rental-compile-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const core = `${limited} dotnet run --project tests/Bryta.Journey -c Release -- --sale-cancellation core`
const env = {
  HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1", PATH: process.env.PATH!, GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const write = (file: string, body: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), body, { mode: 0o755 }) }
const commit = (label: string) => { git("add", "."); git("commit", "-qm", label); return git("rev-parse", "HEAD") }
const count = (part: string) => readFileSync(calls, "utf8").split("\n").filter(line => line.includes(part)).length
try {
  Object.assign(process.env, env)
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { sift } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { timing } = await import("../../src/proving.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "built\n")
  write(limited, `#!/bin/bash
if [ "$1" != dotnet ]; then exec "$@"; fi
if [ "$2" = build ] || [[ "$*" != *" --no-build -- "* ]]; then
  echo "$ROLE BUILD $(git rev-parse HEAD)" >> ${calls}
  if [ -f src/slow ]; then sleep 30; fi
  if [ -f src/broken ]; then cat src/broken; exit 1; fi
  touch built
fi
[ "$2" = run ] || exit 0
test -f built || exit 9
name="\${!#}"
if [ ! -f "src/$name" ]; then echo "Unknown suite $name"; exit 2; fi
echo "PASS $name: 12 checks passed."`)
  write("src/A.cs", "class A {\n  void Test() {\n    int i =\n        missing;\n  }\n}")
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const load = { online: true, cores: 12, load1: 0, freeGb: 12, totalGb: 16, diskGb: 100 }
  const measured = (s: Server, more = {}) => save("server", { ...s, load: { ...load, at: Date.now(), ...more } })
  const own: Server = { id: "own", ssh: null, on: true }
  const rental: Server = { id: "rental", ssh: null, on: true,
    rented: { instance: "a", from: "gold", state: "awake", made: Date.now() - 60_000, project: "bryta", shop: true } }
  const p = save("project", { id: "bryta", name: "Any name", url, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } }) as Project
  let stop = "", place = ""
  const launched: string[] = []
  byAgent.run = async (on, script, vars) => {
    if (stop === "main" && vars.CHECKOUT === base && vars.ROLE === "now") return { ok: true, out: "@busy\n", err: "" }
    if (stop === "before" && vars.ROLE === "before") return { ok: true, out: "@busy\n", err: "" }
    if (vars.URL === url) vars.URL = bare
    // Only the clock is shortened. The timeout, its receipt and its file name are the worker's own.
    if (stop === "late") script = script.replace('timeout -k 5 "$LIMIT"', "timeout -k 5 1")
    if (vars.ICHOR_BUILD_CPUS) launched.push(vars.ROLE === "before" ? "before" : `${on.id}/${vars.CHECKOUT === base ? "main" : "now"}`)
    const here = join(home, place, on.id)
    mkdirSync(here, { recursive: true })
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, HOME: here, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (stop === "late" && vars.ICHOR_BUILD_CPUS) return { ok: false, out: "", err: "The controller restarted" }
    return { ok: code === 0, out, err }
  }
  const fresh = (q: Kept) => get("quest", q.id) as Kept
  const quest = (n: number, files: Record<string, string>, before = true) => {
    const id = "q" + n
    git("switch", "-qc", id, base)
    for (const [file, body] of Object.entries({ "src/core": "ok", "src/another": id, ...files })) write(file, body)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", role: "repair", after: [], tries: 1, base, commit: tip,
      prove: [...(before ? [{ run: core, before: true, files: ["src/another"] }] : []), { run: build },
        ...(n === 109 ? [{ run: core.replace("--sale-cancellation core", "--app loja") }] : [])] })
    place = id
    launched.length = 0
    writeFileSync(calls, "")
    return save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip }) as Kept
  }
  const error = "src/A.cs(4,9): error CS0103: missing symbol"
  const broken = (line: string) => `${line}\nBuild FAILED.\n${line}\n    0 Warning(s)\n    1 Error(s)\n`
  const killed = broken(`/sdk/Csc.targets(84,5): error MSB6006: "csc" exited with code 137.`)
  const wrong: string[] = []
  const report = (name: string, q: Kept, want: string[], began: number) => {
    const now = fresh(q), builds = count(`now BUILD ${q.commit}`), launches = [...launched].sort()
    console.log(JSON.stringify({ case: name, candidateBuilds: builds, launched: launches, ms: Math.round(performance.now() - began), state: now.state, wait: now.wait?.key }))
    if (JSON.stringify(launches) !== JSON.stringify([...want].sort())) wrong.push(`${name}: ${launches}, expected ${want}`)
    assert.equal(now.provedCommit, undefined, name)
    return now
  }
  const red = (name: string, now: Kept) => {
    assert.equal(now.state, "working", name)
    assert(now.proofs?.length && now.proofs.every(pr => pr.state === "bad" && pr.now?.code === 1), name)
    assert.equal(now.proofs.find(pr => pr.what.before)?.before?.code, 2, name)
  }

  const cases: { name: string; output?: string; on?: Server; next?: Server; retry?: string }[] = only === "finished" ? [
    { name: "source error" },
    { name: "compiler killed", output: killed, retry: "rental" },
    { name: "torn output", output: error + "\n", retry: "rental" },
    { name: "base image", on: { ...rental, rented: { ...rental.rented!, from: "agent37-base" } }, retry: "rental" },
  ] : only === "restarted" ? [
    { name: "same rental" },
    { name: "replaced rental", next: { ...rental, rented: { ...rental.rented!, instance: "b" } }, retry: "rental" },
    { name: "changed image", next: { ...rental, rented: { ...rental.rented!, from: "gold-2" } }, retry: "rental" },
    { name: "changed creation", next: { ...rental, rented: { ...rental.rented!, made: rental.rented!.made + 1 } }, retry: "rental" },
    { name: "owned worker", next: own, retry: "own" },
    { name: "compiler killed, same rental", output: killed, retry: "rental" },
  ] : []
  for (const [i, c] of cases.entries()) {
    measured(own); const on = measured(c.on ?? rental)
    const q = quest(i + 1, { "src/broken": c.output ?? broken(error) })
    const began = performance.now()
    if (only === "restarted") {
      stop = "before"
      await sift(p, on, [q])
      stop = ""
      const held = fresh(q)
      assert(held.wait && held.state === "judging" && held.trying?.server === on.id, c.name)
      assert(!held.proofs?.some(pr => pr.state !== "runs"), "A kept failure became a verdict")
      launched.length = 0
      place += "-next"
      const next = measured(c.next ?? rental)
      await sift(p, next, [held])
      // The old side runs once. The candidate runs again only when its failure was not certain there.
      const now = fresh(q)
      const candidate = launched.filter(l => l.endsWith("/now"))
      console.log("After the restart", c.name, launched)
      if (c.retry ? !candidate.length || !candidate.includes(c.retry + "/now") : candidate.length) wrong.push(`${c.name}: ${candidate.length} candidate builds after the restart`)
      assert.equal(launched.filter(l => l === "before").length, 1, c.name)
      red(c.name, now)
    } else {
      await sift(p, on, [q])
      red(c.name, report(c.name, q, ["before", "rental/now", "rental/main", ...(c.retry ? ["rental/now"] : []), ...(c.on ? ["own/now"] : [])], began))
    }
  }

  if (only === "late") for (const [i, mode] of ["read back", "fresh review", "another worker"].entries()) {
    const wait = timing.shopWaitMs
    measured(own)
    const q = quest(i + 1, { "src/slow": "" }, false)
    stop = "late"
    await sift(p, get("server", "own")!, [q])
    assert.equal(fresh(q).trying?.server, "own")
    assert.equal(launched.length, 1)
    stop = ""
    if (mode === "fresh review") save("quest", { ...fresh(q), reviewTask: 1 } as Kept)
    if (mode === "another worker") place += "-other"
    // Another quest holds the memory, so no compiler can start.
    const full = measured(own, { freeGb: 2.27 })
    timing.shopWaitMs = 1_500
    const began = performance.now()
    await sift(p, full, [fresh(q)])
    timing.shopWaitMs = wait
    const now = fresh(q), ms = Math.round(performance.now() - began)
    console.log(JSON.stringify({ case: "saved time limit, " + mode, launched, ms, proof: now.proofs?.[0]?.state, late: now.proofs?.[0]?.now?.late, wait: now.wait?.key }))
    assert.equal(launched.length, 1)
    assert(!now.proofs?.some(pr => pr.state === "ok"), "A time limit became a success")
    const read = now.proofs?.[0]?.state === "none" && now.proofs[0].now?.late === true
    if (read !== (mode === "read back")) wrong.push(`${mode}: the saved result was ${read ? "used" : "not used"}`)
  }
  if (only === "handoff") {
    const { read } = await import("../../src/media.ts")
    const { tasksOf } = await import("../../src/engine/kept.ts")
    // Q109 reported seven errors. The old preview retained three short
    // prefixes followed by just the last two complete source diagnostics.
    const many = Array.from({ length: 7 }, (_, i) =>
      `src/A.cs(${i + 1},25): error ${i < 3 ? "CS0411" : "CA1859"}: ${"long diagnostic ".repeat(27)}[src/App.csproj]`)
    const repeated = `${many.join("\n")}\nBuild FAILED.\n${many.join("\n")}\n    0 Warning(s)\n    7 Error(s)\n`
    for (const c of [
      { n: 108, label: "Q108, same rented worker, old side unavailable", retry: "before", output: broken(error) },
      { n: 109, label: "Q109, seven errors during main wait", retry: "main", output: repeated },
      { n: 114, label: "Q114, single compiler and two diagnostics", retry: "before", output:
        `${many.slice(0, 2).join("\n")}\nBuild FAILED.\n${many.slice(0, 2).join("\n")}\n    0 Warning(s)\n    2 Error(s)\n` },
    ]) {
      measured(own, { freeGb: 3 })
      const on = measured(rental)
      const q = quest(c.n, { "src/broken": c.output })
      stop = c.retry
      await sift(p, on, [q])
      const blocked = structuredClone(fresh(q))
      assert.equal(blocked.state, "judging")
      assert.equal(blocked.provedCommit, undefined)
      const receipt = blocked.sharedProgress?.find(pr => pr.index === 0)
      const body = receipt?.run.out ? await read(receipt.run.out) : undefined
      const log = body && new TextDecoder().decode(body.bytes)
      console.log(c.label, "before restart", launched, "failure retained", !!receipt?.failure, "wait", blocked.wait?.key)
      if (!receipt?.failure) wrong.push(c.label + ": failed candidate dropped during hold")
      if (c.n === 109 && !many.every(line => log?.includes(line))) wrong.push(c.label + ": incomplete diagnostic list")
      // Simulate a controller reload with no worker cache. A completed
      // comparison is allowed to survive on its own original receipt.
      save("quest", JSON.parse(JSON.stringify(blocked)))
      place += "-next"
      stop = ""
      const before = launched.length
      const began = performance.now()
      await sift(p, measured(rental), [fresh(q)])
      const now = fresh(q)
      const countNow = count(`now BUILD ${q.commit}`)
      const repairs = tasksOf(now).filter(t => t.role === "repair" && t.state === "waiting")
      console.log(JSON.stringify({ quest: c.n, afterRestart: launched.slice(before), candidateBuilds: countNow,
        state: now.state, repairs: repairs.length, ms: Math.round(performance.now() - began) }))
      assert.equal(repairs.length, 1)
      if (countNow !== 1) wrong.push(c.label + ": compiled " + countNow + " times")
      red(c.label, now)
      assert.equal(launched.filter(l => l === "before").length, 1)
      assert.equal(launched.filter(l => l === "rental/main").length, 1)
    }
  }

  assert.deepEqual(wrong, [])
} finally { rmSync(home, { recursive: true, force: true }) }
