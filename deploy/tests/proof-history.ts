/** A clean tree may still have different history. Output helpers must not certify a failed check. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Proof, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "proof-history-"))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home + "/ichor", T3CODE_HOME: home + "/t3", ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { prove } = await import("../../src/proving.ts")
  const { coveredChecks } = await import("../../src/merged-checks.ts")
  const { byAgent } = await import("../../src/servers.ts")
  // A user systemd bus is usually absent in CI. Model systemd-run's default
  // expansion of Bash parameters as unset environment variables on husk.
  writeFileSync(join(home, "systemd-run"), `#!/usr/bin/env bash
literal=no
while [[ "$1" == -* ]]; do
  case "$1" in
    --expand-environment=no) literal=yes ;;
    -p) shift ;;
  esac
  shift
done
args=()
for arg; do
  if [[ "$literal" == no ]]; then
    arg=$(printf %s "$arg" | sed 's/[$]{!#}//g; s/[$]{PIPESTATUS\\[@\\]}//g; s/[$]{p}//g')
  fi
  args+=("$arg")
done
exec "\${args[@]}"
`, { mode: 0o755 })
  byAgent.run = async (_, script, env) => {
    const proc = Bun.spawn(["bash", "-c", script], { env: { PATH: home + ":" + process.env.PATH!, HOME: home, ...env }, stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { ok: code === 0, out, err }
  }
  const repo = join(home, "source")
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  const commit = (title: string) => {
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", title, "--allow-empty")
    return git("rev-parse", "HEAD")
  }
  for (const [name, code] of [["review/scripts/review-diff.sh", 2], ["build/scripts/limited.sh", 7]] as const) {
    const file = repo + "/.agents/skills/bryta-" + name
    mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true })
    writeFileSync(file, "#!/bin/sh\necho failed\nexit " + code + "\n", { mode: 0o755 })
  }
  git("add", ".")
  const main = commit("main"), other = commit("new main"), head = commit("add feature"), tree = git("rev-parse", "HEAD^{tree}")
  const p: Project = { id: "test", name: "Proof", url: repo, branch: "main", servers: [], rule: "any",
    push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } }
  const on: Server = { id: "local", ssh: null, on: true }
  const check = async (run: string, exit = 0) => {
    const result = await prove(p, { commit: head, main, wants: [{ run, exit }], on, light: true, noRetry: true })
    assert.ok("proofs" in result)
    return result.proofs[0]!
  }
  const review = '.agents/skills/bryta-review/scripts/review-diff.sh; echo "review-diff exit $?"'
  const build = ".agents/skills/bryta-build/scripts/limited.sh dotnet build Bryta.slnx -c Release 2>&1 | tail -5"
  const reviewResult = await check(review)
  const buildResult = await check(build)
  const pipeline = await check("(echo y; exit 7) | grep -q y")
  console.log("Q36 reported review and build exit codes", reviewResult.now?.code, buildResult.now?.code)
  console.log("Short reader after a failed producer", pipeline.now?.code, pipeline.now?.last)
  assert.equal(pipeline.now?.code, 7)
  assert.equal(reviewResult.state, "bad")
  assert.equal(reviewResult.now?.code, 2)
  assert.equal(reviewResult.now?.last, "review-diff exit 2")
  assert.equal(buildResult.state, "bad")
  assert.equal(buildResult.now?.code, 7)
  assert.equal((await check(review, 2)).state, "ok")
  const index = await check('p=table:hash; test "${p}" = table:hash && test "${p%:*}" = table && test "${p#*:}" = hash && echo q34-index-ok')
  assert.equal(index.now?.code, 0)
  assert.equal(index.now?.last, "q34-index-ok")
  assert.equal((await check("echo ok | grep -q ok && (exit 3) | tail")).now?.code, 3)
  assert.equal((await check("false | tail; echo exit $?")).now?.code, 1)
  for (const cmd of ["false || echo handled", "false; rc=$?; test $rc -eq 1; echo matched", "yes | head -1", "yes | grep -q y", "echo ok | tail -5",
    "yes | head -1 && echo done", "yes | grep -qE y", "set -u; true; echo ok"]) {
    assert.equal((await check(cmd)).state, "ok", cmd)
  }
  const ok = await check("git log --oneline origin/main..HEAD | grep -q 'add feature'")
  assert.equal(ok.state, "ok")
  // Progress has already replaced this quest's saved proofs with "runs".
  // A new workshop has no on-disk cache. Only the pre-update snapshot remains.
  const { save } = await import("../../src/store.ts")
  const q = save("quest", { id: "q", n: 1, at: 1, round: 1, state: "judging", project: p.id,
    title: "Check", goal: "Check history", commit: head })
  const resume = async (prior: Proof, fresh = false) => {
    const resumed = [{ id: q.id, proofs: [prior] }]
    const result = await prove(p, { commit: head, main, wants: [ok.what], on, light: true, noRetry: true,
      resumed, freshChecks: fresh ? new Set([0]) : undefined })
    assert.ok("proofs" in result)
    return result.proofs[0]!.now!
  }
  rmSync(home + "/ichor/proofs/done", { recursive: true, force: true })
  const hit = await resume(ok)
  console.log("Replacement workshop proof", hit.cache, hit.cacheFrom)
  assert.equal(hit.cache, "store")
  assert.equal(hit.cacheFrom, "quest:q:P1")
  for (const patch of [{ comparisonMain: other }, { commit: other }, { tree: head }, { code: 1 }, { late: true }, { error: "connection lost" }]) {
    const tried = await resume({ ...ok, now: { ...ok.now!, ...patch } })
    assert.notEqual(tried.cache, "store", JSON.stringify(patch))
  }
  assert.equal((await resume(ok, true)).cache, "fresh")
  console.log("Changed history, stale evidence, timeouts and explicit fresh checks did not reuse the snapshot")
  const joined = { head, main, tree }
  assert.equal(coveredChecks(tree, [index], joined).size, 1)
  assert.equal(coveredChecks(tree, [{ ...index, now: { ...index.now!, key: "a".repeat(64) } }], joined).size, 0)
  assert.equal(coveredChecks(tree, [ok], joined).size, 1)
  assert.equal(coveredChecks(tree, [ok], { ...joined, head: other }).size, 0)
  assert.equal(coveredChecks(tree, [ok], { ...joined, main: other }).size, 0)
  assert.equal(coveredChecks(tree, [{ ...ok, now: { ...ok.now!, comparisonMain: undefined } }], joined).size, 0)
  console.log("Same-tree candidates and comparison branches need their own proof. Explicit exit handling and short readers passed.")
} finally { rmSync(home, { recursive: true, force: true }) }
