/** Exercise the release scripts against a real local commit graph, with no remote service. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-delivery-"))
try {
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, encoding: "utf8" }).trim()
  git("init", "-q")
  git("config", "user.name", "Delivery")
  git("config", "user.email", "delivery@example.invalid")
  git("config", "commit.gpgsign", "false")
  function commit(name: string) {
    git("commit", "-q", "--allow-empty", "-m", name)
    return git("rev-parse", "HEAD")
  }
  const base = commit("base"), a = commit("eight"), b = commit("eleven"), release = commit("thirteen")
  git("update-ref", "refs/remotes/origin/main", base)
  const oldGit = await import("../../src/git.ts")
  mock.module("../../src/git.ts", () => ({ ...oldGit, git: async (_p: Project, script: string, env: Record<string, string>) => {
    if (script.includes("echo \"@there")) return { ready: true, ok: true, out: `@in 8\n@head ${release} ${git("rev-parse", "HEAD^{tree}")}\n@main ${base}`, err: "" }
    // The remote accepts the update but the client receives a failure.
    const result = Bun.spawnSync(["bash", "-ec", `git() {
      case "$1" in
        push) command git update-ref refs/remotes/origin/main "$COMMIT"; return 1 ;;
        fetch) return 0 ;;
        *) command git "$@" ;;
      esac
    }
    ${script}`], { cwd: home, env: { ...process.env, MAIN: "main", ...env } })
    return { ready: true, ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
  } }))
  await import("../../src/quests.ts")
  const { save, get } = await import("../../src/store.ts")
  const { land } = await import("../../src/engine/land.ts")
  const { probe } = await import("../../src/going.ts")
  const { trying } = await import("../../src/tryout.ts")
  trying.own = () => false
  trying.page = async () => ({ at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] })
  const p = save("project", { id: "p", name: "Release", url: "", branch: "main", live: "https://app.example.com/version",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const at = Date.now()
  const seed = (n: number, commit: string, change: Partial<Quest> = {}) => save("quest", {
    id: String(n), n, project: p.id, title: "Release", goal: "Ship", state: "stuck", at, round: 1,
    commit, events: [{ what: "pushing", at }, { what: "stuck", cause: "send", at }], ...change,
  })
  seed(8, a, { state: "pushing", events: [] })
  await land(p)
  assert.equal(git("rev-parse", "origin/main"), release)
  const tracked = get("quest", "8")?.state
  console.log(`Remote accepted the push, tracking state is ${tracked}`)
  assert.equal(tracked, "going", "lost acknowledgement must not fail the release")
  assert.equal(get("quest", "8")?.base, base)

  const { going, goingState, liveTiming } = await import("../../src/engine/live.ts")
  const overdue = seed(7, a, { state: "going", pushed: at - liveTiming.waitMs })
  goingState.set(overdue.id, { at: at - liveTiming.waitMs, seen: release, checked: Date.now() })
  probe.running = async () => ({ commit: release })
  await going(p, overdue)
  assert.equal(get("quest", overdue.id)?.state, "delivered", "recheck cached ancestry before timing out")

  const { recoverDeliveries, recoveryBatch } = await import("../../src/engine/delivery-recovery.ts")
  const deliveryDue = (q: Quest) => recoveryBatch([q]).has(p.id)
  const timedOut: Partial<Quest> = { pushed: at, why: "It is on main, but app.example.com still runs an older version.", events: [{ what: "stuck", cause: "live", at }] }
  const { workspaceReviews } = await import("../../src/web/game/board/reviews.ts")
  const proofs: Quest["proofs"] = [{ id: "earlier", what: { run: "check" }, state: "bad" }]
  const group = [seed(8, a), seed(11, b, { proofs }), seed(13, release, { ...timedOut, proofs })]
  const review = seed(16, release, { proofs, events: [{ what: "stuck", cause: "rounds", at }] })
  assert.equal(deliveryDue(review), false)
  assert.deepEqual(workspaceReviews(p.id, [...group, review], []).map(r => [r.quest.n, r.state]),
    [[16, "failed"]], "Only the stalled review belongs in workspace reviews while push and deployment await recovery")
  probe.running = async () => ({ commit: base })
  assert.deepEqual(recoveryBatch(group).get(p.id), group)
  await recoverDeliveries(p, [group[0]!])
  assert.equal(deliveryDue(group[0]!), false)
  assert.equal(get("quest", "8")?.state, "stuck")
  const side = commit("side")
  probe.running = async () => ({ commit: side })
  await recoverDeliveries(p, [group[1]!])
  assert.equal(get("quest", "11")?.state, "stuck")
  probe.running = async () => ({ commit: release.slice(0, 9) })
  for (const q of group) {
    await recoverDeliveries(p, [q])
    await recoverDeliveries(p, [q])
    const done = get("quest", q.id)!
    assert.equal(done.state, "delivered")
    assert.equal(done.events?.filter(e => e.what === "delivered").length, 1)
  }
  assert.equal(deliveryDue(seed(14, release, { ...timedOut, broke: { saw: ["Broken"], at } })), false)
  assert.equal(deliveryDue(seed(15, release, { state: "stopped" })), false)
  const late = seed(17, release, timedOut)
  probe.running = async () => {
    save("quest", { ...late, state: "stopped" })
    return { commit: release }
  }
  await recoverDeliveries(p, [late])
  assert.equal(get("quest", late.id)?.state, "stopped")
  console.log("Lost push response recovered. Quests 8, 11 and 13 delivered once. Side branch, page fault and owner stop preserved.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
