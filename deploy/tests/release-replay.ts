/** A fresh fetch must reproduce the same candidate after workers restart. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"

const home = mkdtempSync("/tmp/ichor-landing-")
const work = home + "/work", bare = home + "/origin.git"
const env = {
  PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home + "/ichor", ICHOR_TEST: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@localhost",
}
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd: work, env })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString().trim()
}

try {
  process.env.ICHOR_HOME = env.ICHOR_HOME
  process.env.ICHOR_TEST = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  await import("../../src/quests.ts")
  const { joinAll } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  mkdirSync(work)
  git("init", "--bare", "-b", "main", bare)
  git("init", "-b", "main")
  git("remote", "add", "origin", bare)
  git("commit", "--allow-empty", "-qm", "base")
  git("push", "origin", "main")
  const base = git("rev-parse", "HEAD")
  const p = save("project", {
    id: "landing", name: "Landing", url: bare, branch: "main", rule: "any", servers: [], push: "alone",
    live: "https://app.example.com/health", models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  save("server", { id: "own", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const quests = [23, 31].map(n => {
    const id = "q" + n
    git("switch", "-qc", id, base)
    git("commit", "--allow-empty", "-qm", id)
    git("push", "origin", id)
    return save("quest", { id, n, project: p.id, title: id, goal: id, state: "pushing",
      round: 1, at: Date.now(), events: [{ what: "pushing", at: Date.now() }], commit: git("rev-parse", "HEAD") })
  })
  let clock = Math.floor(Date.now() / 1000)
  byAgent.run = async (_, script, vars) => {
    // Same requested release, different worker clocks, no stale clone.
    const stamp = String(clock += 30) + " +0000"
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...env, GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp, ...vars } })
    assert.equal(r.exitCode, 0, r.stderr.toString())
    return { ok: true, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const join = async (batch = quests) => {
    const j = await joinAll(p, batch)
    assert.ok(!("wait" in j))
    return j
  }
  const attempts = []
  for (let i = 0; i < 4; ++i) {
    rmSync(home + "/ichor/git", { recursive: true, force: true })
    const start = performance.now()
    const j = await join()
    attempts.push(j)
    console.log("fresh checkout", i + 1, j.head, j.main, j.tree, Math.round(performance.now() - start) + "ms")
  }
  console.log("candidate commits requiring their own checks", new Set(attempts.map(a => a.head)).size)
  assert.equal(new Set(attempts.map(a => a.head)).size, 1)
  const first = attempts[0]!
  assert.equal(first.main, base)
  assert.deepEqual(first.in, [23, 31])
  assert.notEqual((await join(quests.slice(0, 1))).head, first.head)
  git("switch", "main")
  git("commit", "--allow-empty", "-qm", "new base with identical tree")
  git("push", "origin", "main")
  const moved = await join()
  assert.equal(moved.tree, first.tree)
  assert.notEqual(moved.head, first.head)
  assert.notEqual(moved.main, first.main)
  git("switch", "q31")
  git("commit", "--allow-empty", "-qm", "new requested tip")
  git("push", "origin", "q31")
  const next = await join([quests[0]!, { ...quests[1]!, commit: git("rev-parse", "HEAD") }])
  assert.equal(next.tree, moved.tree)
  assert.notEqual(next.head, moved.head)
  assert.equal(next.main, moved.main)
  assert.equal(git("--git-dir", bare, "rev-parse", "main"), moved.main)
  console.log("New base, member list and tip required new candidates. No push to main.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
