import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { git } from "../../src/git.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-reconcile-"))
try {
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  await import("../../src/quests.ts")
  const { land } = await import("../../src/engine/land.ts")
  const { save, get } = await import("../../src/store.ts")
  const p = save("project", { id: "p", name: "Recovery", branch: "main", url: home, live: "https://app.example.com/health",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
    { cwd: home, encoding: "utf8" }).trim()
  run("init", "-q")
  const tree = run("write-tree")
  const commit = (name: string, ...parents: string[]) => run("commit-tree", tree, "-m", name, ...parents.flatMap(x => ["-p", x]))
  const base = commit("base")
  const numbers = [6, 10, 17, 21]
  const tips = numbers.map(n => commit("task " + n, base))
  const release = tips.reduce((head, tip, i) => commit("Quest " + numbers[i], head, tip), base)
  const later = commit("newer main", release)
  run("update-ref", "refs/remotes/origin/main", later)
  const at = Date.now()
  const group: Kept[] = numbers.map((n, i) => ({
    id: String(n), project: p.id, n, title: "Example", goal: "Ship", at, round: 1,
    state: i ? "stuck" : "pushing", events: [{ at, what: "stuck", cause: "send" }],
    commit: tips[i], passed: tips[i], tested: { commit: release, tree, base, with: numbers },
  }))
  const missing = { ...group[0]!, id: "99", n: 99, commit: commit("same tree, absent", base) }
  const paused = { ...group[0]!, id: "98", n: 98 }
  const all = [...group, missing, paused]
  const read: typeof git = async (_, script, env) => {
    save("quest", { ...paused, state: "paused" })
    const out = execFileSync("bash", ["-ec", script], { cwd: home, encoding: "utf8", env: { ...process.env, MAIN: p.branch, ...env } })
    return { ready: true, ok: true, out, err: "" }
  }
  // Both versions can retry a push whose tip is already on main.
  save("quest", group[0]!)
  const local = spyOn(await import("../../src/git.ts"), "git").mockImplementation(read)
  try {
    await land(p)
    assert.equal(get("quest", "6")?.commit, release, "retry must recover the shared release, not the task tip")
  } finally {
    local.mockRestore()
  }

  const { reconcile } = await import("../../src/engine/reconcile.ts")
  for (const q of all) save("quest", q)
  await reconcile(p, all, "", read)
  for (const q of group) {
    const now = get("quest", q.id)!
    assert.equal(now.state, "going")
    assert.equal(now.commit, release)
    assert.equal(now.tip, q.commit)
    assert.equal(now.base, base)
  }
  assert.equal(get("quest", missing.id)?.state, "pushing")
  assert.equal(get("quest", paused.id)?.state, "paused")
  const timedOut: Kept = { ...get("quest", "17")!, state: "stuck", events: [{ at, what: "stuck", cause: "live" }] }
  save("quest", timedOut)
  await reconcile(p, [timedOut], base, read)
  assert.equal(get("quest", "17")?.state, "stuck")
  await reconcile(p, [timedOut], later, read)
  assert.equal(get("quest", "17")?.state, "going")
  assert.equal(run("rev-parse", "origin/main"), later)
  console.log("Quests 6, 10, 17 and 21 recovered one release. Main unchanged, paused and absent work untouched.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
