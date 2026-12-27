import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ABSENT_SCRIPT } from "../../src/absent.ts"

const cwd = mkdtempSync(join(tmpdir(), "absent-refs-"))
const OPEN = Array.from({ length: 32 }, (_, i) => i + 1).join(" ")
function run(prefix = "", env: Record<string, string> = {}) {
  return Bun.spawnSync(["flock", "repo.lock", "bash", "-ec", prefix + "\n" + ABSENT_SCRIPT], {
    cwd, env: { ...process.env, MAIN: "main", OWN: "", PATHS: "added", OPEN, GIT_TRACE: "1", ...env },
  })
}

try {
  const setup = Bun.spawnSync(["bash", "-ec", `
    git init -q
    git config user.name Test
    git config user.email test@example.org
    git commit -qm base --allow-empty
    git update-ref refs/remotes/origin/main HEAD
    echo new > added
    git add added
    git commit -qm added
    for ref in q3 q3-task q12/sub q36 q3x q12-task/sub; do
      git update-ref "refs/remotes/origin/ichor/$ref" HEAD
    done
  `], { cwd })
  assert.equal(setup.exitCode, 0, setup.stderr.toString())
  const expected = [
    "@missing added",
    "@hit 3 refs/remotes/origin/ichor/q3", "@exact added",
    "@hit 3 refs/remotes/origin/ichor/q3-task", "@exact added",
    "@hit 12 refs/remotes/origin/ichor/q12/sub", "@exact added",
  ]
  for (const refs of [3, 35]) {
    if (refs === 35) {
      // Give each open quest a task branch without the planned file.
      const tasks = Bun.spawnSync(["git", "update-ref", "--stdin"], {
        cwd, stdin: Buffer.from(OPEN.split(" ").map(n => `create refs/remotes/origin/ichor/q${n}-other HEAD^\n`).join("")),
      })
      assert.equal(tasks.exitCode, 0, tasks.stderr.toString())
    }
    const scans = []
    const lookups = []
    const times = []
    for (let i = 0; i < 3; i++) {
      const start = performance.now()
      const result = run()
      times.push(Math.round(performance.now() - start))
      assert.equal(result.exitCode, 0, result.stderr.toString())
      assert.deepEqual(result.stdout.toString().trim().split("\n"), expected)
      const trace = result.stderr.toString()
      scans.push(trace.match(/built-in: git for-each-ref/g)?.length ?? 0)
      lookups.push(trace.match(/built-in: git cat-file/g)?.length ?? 0)
    }
    console.log(`32 open quests, ${refs} refs: scans=${scans} cat_file=${lookups} elapsed_ms=${times}`)
    assert.deepEqual(scans, [1, 1, 1])
    assert.deepEqual(lookups, [3, 3, 3]) // main, all tips, all relevant merge bases
  }

  const reversed = run("", { OPEN: "12 3", OWN: "ichor/q99" })
  assert.equal(reversed.exitCode, 0, reversed.stderr.toString())
  assert.deepEqual(reversed.stdout.toString().trim().split("\n"), [
    expected[0], ...expected.slice(5), ...expected.slice(1, 5),
  ])

  // A failed scan can emit valid-looking partial results. Never accept them.
  for (const command of ["for-each-ref", "cat-file", "merge-base", "rev-parse"]) {
    const result = run(`git() {
      if [ "$1" = "${command}" ]; then command git "$@"; return 128; fi
      command git "$@"
    }`, { OWN: "ichor/q1-other" })
    assert.notEqual(result.exitCode, 0, command)
    assert.doesNotMatch(result.stdout.toString(), /@hit /)
  }
  assert.notEqual(run("", { MAIN: "missing" }).exitCode, 0)
  // The main lookup has two rows. Drop a row from the larger tip batch.
  const partial = run(`git() {
    if [ "$1" = cat-file ]; then command git "$@" | sed '3d'; else command git "$@"; fi
  }`)
  assert.notEqual(partial.exitCode, 0)
  assert.equal(partial.stdout.toString(), "@missing added\n")
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
