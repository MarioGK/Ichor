/** Parallel proof checkouts must see the exact comparison commit without moving a shared ref. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-proof-main-")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home + "/ichor", T3CODE_HOME: home + "/t3", ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { prove } = await import("../../src/proving.ts")
  const { byAgent } = await import("../../src/servers.ts")
  byAgent.run = async (_, script, env) => {
    const proc = Bun.spawn(["bash", "-c", script], {
      env: { PATH: process.env.PATH!, HOME: home, ...env }, stdout: "pipe", stderr: "pipe",
    })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { ok: code === 0, out, err }
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, encoding: "utf8" }).trim()
  const repo = home + "/source"
  git("init", "-q", "-b", "main", repo)
  const commit = (title: string) => {
    git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", title, "--allow-empty")
    return git("-C", repo, "rev-parse", "HEAD")
  }
  const old = commit("base")
  const recent = commit("same tree, new main")
  writeFileSync(repo + "/edit", "new")
  git("-C", repo, "add", ".")
  const head = commit("add feature")
  const p: Project = { id: "test", name: "Proof", url: repo, branch: "main", servers: [], rule: "any",
    push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } }
  const on: Server = { id: "local", ssh: null, on: true }
  const check = async (main: string, run: string, before = false, freshRun?: string) => {
    const result = await prove(p, { commit: head, main, base: main, wants: [{ run, before }], on, light: true, noRetry: true, freshRun })
    assert.ok("proofs" in result, JSON.stringify(result))
    const proof = result.proofs[0]!
    assert.equal(proof.state, "ok", proof.now?.last ?? proof.why)
    return proof
  }
  const diff = await check(old, "git diff --name-only origin/main...HEAD | grep -qx edit && git log --oneline origin/main..HEAD | grep -q 'add feature'", true)
  assert.equal(diff.before?.code, 1)
  assert.equal(diff.now?.code, 0)
  const again = await check(old, diff.what.run!, true, diff.what.run!)
  assert.equal(again.now?.cache, "fresh")
  assert.equal(again.before?.cache, "fresh")
  assert.equal(again.now?.commit, head)
  assert.equal(again.before?.commit, old)
  assert.equal(again.before?.code, 1)
  assert.equal(again.now?.code, 0)
  const show = "git rev-parse --verify origin/main && sleep 0.1 && git rev-parse --verify origin/main"
  const [one, two] = await Promise.all([check(old, show), check(recent, show)])
  assert.equal(one.now?.last, old)
  assert.equal(two.now?.last, recent)
  assert.notEqual(one.now?.key, two.now?.key)
  assert.equal(git("-C", home + "/ichor/proofs/test.git", "for-each-ref", "refs/remotes/origin/main"), "")
  assert.equal(git("-C", home + "/ichor/proofs/test.git", "rev-parse", "main"), head)
  console.log("Diff and log failed before and passed after. Parallel comparisons kept distinct main commits and cache keys without moving shared refs.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
