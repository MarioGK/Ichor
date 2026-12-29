/** The five Bryta POS checks of one quest through the real engine: one build, and each ID keeps its own result. Real Git and shell, no .NET. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Prove } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-pos-shared-"))
const work = join(home, "work"), bare = join(home, "origin.git"), calls = join(home, "calls")
const url = "git@github.com:Bryta-Tech/Bryta.git"
const L = ".agents/skills/bryta-build/scripts/limited.sh"
const S = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const J = ".agents/skills/bryta-journey/scripts/pos-conditional-proof.sh"
const zero = `bash -c '${L} dotnet build Bryta.slnx -c Release > /tmp/bryta-release-proof-$$.log 2>&1; st=$?; tail -n 60 /tmp/bryta-release-proof-$$.log; if [ $st -ne 0 ]; then exit $st; fi; if grep -Eq "warning [A-Z]{2,}[0-9]+|error [A-Z]{2,}[0-9]+" /tmp/bryta-release-proof-$$.log; then echo "build reported warnings or errors"; exit 1; fi; echo "release build: 0 warnings, 0 errors"'`
const start = `${L} dotnet build src/Bryta.Host -c Release && ${S} 300 --release --no-build && echo "host-startup: healthy, no BUI/fail/crit"`
const pos = (profile: string) => `${L} dotnet build src/Bryta.Host -c Release && ${L} dotnet build src/Bryta.Pos -c Release && ${J} ${profile}`
const five: Prove[] = [zero, start, pos("enabled"), pos("disabled"), pos("prerequisite")].map(run => ({ run, minutes: 4 }))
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
  const { proofText, timing } = await import("../../src/proving.ts")
  mkdirSync(work)
  git("init", "-q", "--bare", "-b", "main", bare); git("init", "-q", "-b", "main"); git("remote", "add", "origin", bare)
  write(".gitignore", "artifacts/\n")
  write(L, `#!/bin/bash
[ "$1" = dotnet ] || exec "$@"
echo "BUILD $3" >> ${calls}
cat src/warnings 2>/dev/null || echo "    0 Warning(s)"
mkdir -p artifacts
case "$3" in *Host) touch artifacts/host ;; *Pos) touch artifacts/pos ;; *) touch artifacts/host artifacts/pos ;; esac`)
  write(S, `#!/bin/bash\necho "startup $*" >> ${calls}\n[ -f artifacts/host ] && echo Healthy`)
  write(J, `#!/bin/bash
echo "pos $1" >> ${calls}
[ -f artifacts/host ] && [ -f artifacts/pos ] || exit 1
if [ -f "src/hangs-$1" ]; then sleep 60; fi
if [ -f "src/fails-$1" ]; then echo "FAIL $1: $(cat "src/fails-$1")"; exit 1; fi
echo "pos conditional proof ok: profile=$1"`)
  write("src/fails-prerequisite", "a fault of main")
  const base = commit("base")
  git("push", "-q", "origin", "main")
  const server = save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 64, load1: 0, freeGb: 64, totalGb: 64, diskGb: 100 } })
  const p = save("project", { id: "bryta", name: "Any name", url, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } }) as Project
  byAgent.run = async (_, script, vars) => {
    if (vars.URL === url) vars.URL = bare
    const child = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { ok: code === 0, out, err }
  }
  let n = 0
  const test = async (files: Record<string, string>, prove = five, fixed = true) => {
    const id = "q" + ++n
    git("switch", "-qc", id, base)
    if (fixed) rmSync(join(work, "src/fails-prerequisite"))
    for (const [file, body] of Object.entries({ ["src/z" + n]: id, ...files })) write(file, body)
    const tip = commit(id)
    git("push", "-q", "origin", id)
    save("task", { id: "task-" + id, quest: id, n: 1, title: id, brief: id, state: "done", after: [], tries: 1, base, commit: tip, prove })
    save("quest", { id, project: p.id, n, title: id, goal: id, state: "judging", round: 1, at: Date.now(), commit: tip })
    writeFileSync(calls, "")
    const from = Date.now()
    await sift(p, server, [get("quest", id) as Kept])
    const now = get("quest", id) as Kept, by = now.proofs ?? []
    return { now, by, states: by.map(pr => pr.state), ms: Date.now() - from, said: JSON.stringify(by.map(pr => [pr.state, pr.why, pr.now?.code, pr.now?.late, pr.now?.last])) }
  }
  const good = await test({})
  assert.equal(count("BUILD"), 1, `${count("BUILD")} builds for five checks\n${readFileSync(calls, "utf8")}${good.said}`)
  assert.deepEqual(good.states, five.map(() => "ok"), good.said)
  assert.equal(good.now.provedCommit, good.now.commit)
  assert.equal(count("startup 300 --release --no-build"), 1)
  assert.deepEqual(good.by.map(pr => pr.what.run), five.map(w => w.run))
  assert.equal(new Set(good.by.map(pr => pr.now!.out)).size, 5, "Two checks have the same log")
  for (const [i, profile] of ["enabled", "disabled", "prerequisite"].entries()) {
    const text = await proofText(good.by[i + 2]!, 4_000)
    assert(text.startsWith(`$ ${pos(profile)}\n`) && text.includes(`ok: profile=${profile}`) && text.match(/profile=/g)!.length === 1, text)
    assert.equal(count("pos " + profile), 1)
  }
  console.log("Five checks, one build, three profiles, five logs.")

  const bad = await test({ "src/fails-enabled": "wrong total", "src/warnings": "src/A.cs(1,2): warning CS0168: unused" })
  assert.deepEqual(bad.states, ["bad", "ok", "bad", "ok", "ok"], bad.said)
  assert(!bad.now.provedCommit)
  const main = await test({}, five, false)
  assert.deepEqual(main.states, ["ok", "ok", "ok", "ok", "none"], main.said)
  assert.match(main.by[4]!.why!, /same way on the main branch/)
  console.log("A failed profile and a warning are red alone. One profile that fails is compared with main by itself.")

  const compared = await test({}, [...five.slice(0, 2), { ...five[4]!, before: true }])
  assert.deepEqual(compared.states, ["ok", "ok", "ok"], compared.said)
  assert.equal(compared.by[2]!.before?.code, 1)
  assert.equal(count("BUILD Bryta.slnx"), 1)
  assert.equal(count("BUILD src/Bryta.Pos"), 2, "The comparison did not build both sides by itself")

  timing.seconds = 4
  const cut = await test({ "src/hangs-prerequisite": "x", "src/fails-disabled": "wrong total" })
  timing.seconds = undefined
  assert.deepEqual(cut.states, ["none", "none", "none", "bad", "none"], cut.said)
  assert(cut.by.every(pr => pr.now?.late) && !cut.now.provedCommit)
  console.log("A comparison keeps its own builds. A run that was cut off proves none of its checks.")
} finally { rmSync(home, { recursive: true, force: true }) }
