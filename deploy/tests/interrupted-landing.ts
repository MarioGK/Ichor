/** Lose the worker reply after a real push, then recover after main has advanced. */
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
  const { land } = await import("../../src/engine/land.ts")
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
      round: 1, at: Date.now(), commit: git("rev-parse", "HEAD") })
  })
  let pushes = 0, offline = false
  byAgent.run = async (_, script, vars) => {
    // The immediate history check also loses contact until the next landing attempt.
    if (offline) return { ok: false, out: "", err: "Worker offline" }
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...env, ...vars } })
    assert.equal(r.exitCode, 0, r.stderr.toString())
    // The next join is the last successful request. Its verified ranges must suffice
    // even if the worker disconnects before a separate lookup for either quest.
    if (r.stdout.toString().includes("@there ")) offline = true
    if (/^@(?:pushed|base )/m.test(r.stdout.toString())) {
      pushes++
      offline = true
      return { ok: false, out: "", err: "Connection lost after push" }
    }
    return { ok: true, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  await land(p)
  assert.equal(pushes, 1)
  for (const q of quests) assert.equal(get("quest", q.id)?.state, "pushing")
  git("fetch", "origin")
  const release = git("rev-parse", "origin/main")
  git("switch", "-qc", "later", release)
  git("commit", "--allow-empty", "-qm", "unrelated later release")
  git("push", "origin", "HEAD:main")
  offline = false
  await land(p)
  assert.equal(pushes, 1)
  for (const q of quests) {
    const recovered = get("quest", q.id)!
    assert.equal(recovered.state, "going")
    assert.equal(recovered.commit, release)
    assert.equal(recovered.tip, q.commit)
    assert.equal(recovered.base, base)
  }
  assert.equal(git("--git-dir", bare, "rev-parse", "main"), git("rev-parse", "HEAD"))
  console.log("Both quests await live verification of the original release with separate tips and one push.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
