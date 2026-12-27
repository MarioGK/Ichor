import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planProveAll } from "../../src/proof-comparison.ts"
import { JOIN_ALL, OWN, readJoin } from "../../src/together.ts"
import type { Task } from "../../src/types.ts"

const cwd = mkdtempSync(join(tmpdir(), "ichor-included-"))
try {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "work")
  git("config", "user.name", "Test")
  git("config", "user.email", "test@example.org")
  git("config", "merge.ff", "true")
  const commit = (name: string) => {
    writeFileSync(join(cwd, name), name)
    git("add", name)
    git("-c", "commit.gpgsign=false", "commit", "-qm", name)
    return git("rev-parse", "HEAD")
  }
  const base = commit("start"), included = commit("feature"), main = commit("another-release")
  git("update-ref", "refs/remotes/origin/main", main)
  const pending = commit("follow-up")
  const out = execFileSync("bash", ["-ec", JOIN_ALL], {
    cwd, encoding: "utf8", env: { ...process.env, MAIN: "main", LIST: `8 ${pending}`, LEAD: "8", PROOF_PARTS: `${included} ${pending}` },
  })
  const j = readJoin(out)!
  assert.equal(j.head, pending)
  assert.equal(j.main, main)
  const task = (n: number, commit: string, run: string): Task => ({
    id: String(n), quest: "q", n, title: run, brief: run, after: [], tries: 1, state: "done",
    role: "builder", base, commit, prove: [{ run, before: true }],
  })
  const tasks = [task(1, included, "test -f feature"), task(2, pending, "test -f follow-up")]
  const plan = planProveAll([{ id: "q", tasks }], j)
  assert.deepEqual(plan.bases, [base, main], "Only the task already on main needs its original comparison")
  assert.deepEqual(plan.wants.map(w => w.before), [true, true])
  const mixed = planProveAll([{ id: "q", tasks, comparisonMain: base }], j)
  assert.deepEqual(mixed.bases, [base, main], "A verified quest base must not replace main for a pending task")
  const blocked = planProveAll([{ id: "q", tasks, comparisonMain: "" }], j)
  assert.deepEqual(blocked.bases, ["", ""], "An unverified range cannot bypass a missing comparison")
  const followUp = { ...tasks[1]!, base: main }
  const verified = planProveAll([{ id: "q", tasks: [tasks[0]!, followUp], comparisonMain: "" }], j)
  assert.deepEqual(verified.bases, ["", main], "Only the task verified to fork from its saved base can proceed")
  assert.deepEqual(verified.wants.map(w => w.before), [true, true])
  // During a conflict the Angel checks the quest alone against its fork point.
  git("checkout", "-q", "-b", "diverged", included)
  const follow = commit("independent")
  const own = readJoin(execFileSync("bash", ["-ec", OWN], {
    cwd, encoding: "utf8", env: { ...process.env, MAIN: "main", COMMIT: follow, N: "10", PROOF_PARTS: `${included} ${follow}` },
  }))!
  assert.equal(own.main, included)
  assert.equal(own.forks?.get(follow), included)
  const separate = planProveAll([{ id: "q", tasks: [tasks[0]!, task(2, follow, "test -f independent")] }], own)
  assert.deepEqual(separate.bases, [base, included], "A conflict must preserve the shipped task's comparison")
  assert.equal(git("rev-parse", "origin/main"), main)
  console.log("Already shipped feature compared with its original base, pending follow-up compared with current main.")
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
