import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { git } from "../../src/git.ts"

const cwd = mkdtempSync(join(tmpdir(), "late-delivery-"))
try {
  process.env.ICHOR_HOME = cwd
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  await import("../../src/quests.ts")
  const { save, get } = await import("../../src/store.ts")
  const { going, goingState } = await import("../../src/engine/live.ts")
  const { probe } = await import("../../src/going.ts")
  const { trying } = await import("../../src/tryout.ts")
  trying.own = () => false
  trying.page = async () => ({ at: Date.now(), how: "plain", checks: [{ what: "page", ok: true, saw: "Opened" }] })
  const p = save("project", { id: "late", name: "Late", url: "", live: "https://app.example.com/health", branch: "main",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const command = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  command("init", "-q", "-b", "main")
  function commit(name: string) {
    command("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", name)
    return command("rev-parse", "HEAD")
  }
  const eight = commit("Eight"), eleven = commit("Eleven"), thirteen = commit("Thirteen"), live = commit("Later")
  command("update-ref", "refs/remotes/origin/main", live)
  const outside = commit("Unpublished")
  const run: typeof git = async (_, script, env) => ({
    ready: true, ok: true, err: "",
    out: execFileSync("sh", ["-ec", script], { cwd, encoding: "utf8", env: { ...process.env, MAIN: "main", ...env } }),
  })
  probe.running = async () => ({ commit: live.slice(0, 12) })
  const at = Date.now()
  const q = save("quest", { id: "watch", n: 1, project: p.id, title: "Watching", goal: "Verify", at,
    state: "going", round: 1, pushed: at, commit: eight })
  await going(p, q, async () => ({ ready: true, ok: true, err: "", out: "@unknown" }))
  const first = goingState.get(q.id)!
  assert.equal(first.seen, undefined, "an unknown live SHA must be retried")
  first.at -= 60_000
  await going(p, get("quest", q.id)!, run)
  assert.equal(get("quest", q.id)?.state, "delivered", "the same SHA resolved after a fresh fetch")

  const { reconcileLive } = await import("../../src/engine/reconcile-live.ts")
  const stuck = (n: number, sha: string) => save("quest", { ...q, n, id: String(n), state: "stuck", commit: sha, pushed: at - 3_600_000 })
  stuck(8, eight)
  stuck(11, eleven)
  save("quest", { ...stuck(13, thirteen), pushed: undefined })
  save("task", { id: "part", n: 1, quest: "13", title: "Part", brief: "", state: "done", after: [], tries: 1, commit: thirteen })
  stuck(14, outside)
  save("quest", { ...stuck(15, eight), broke: { at, saw: ["Broken"] } })
  stuck(16, eleven)
  save("quest", { ...stuck(17, eleven), pushed: undefined })
  save("task", { ...get("task", "part")!, id: "missing", quest: "17", commit: outside })
  await reconcileLive(p, async (...args) => {
    save("quest", { ...get("quest", "16")!, state: "stopped" })
    return run(...args)
  })
  for (const id of ["8", "11", "13"]) {
    const resumed = get("quest", id)!
    assert.equal(resumed.state, "going")
    assert.equal((resumed as import("../../src/engine/kept.ts").Kept).recoveredRelease, resumed.commit)
    await going(p, resumed, run)
    const done = get("quest", id)!
    assert.equal(done.state, "delivered")
    assert.equal(done.events?.filter(e => e.what === "delivered").length, 1)
  }
  assert.equal(get("quest", "14")?.state, "stuck")
  assert.equal(get("quest", "15")?.state, "stuck")
  assert.equal(get("quest", "16")?.state, "stopped")
  assert.equal(get("quest", "17")?.state, "stuck")
  console.log("Retried the same release, recovered three deliveries and preserved unpublished, broken and stopped quests.")
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
