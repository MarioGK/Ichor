/** Rebuilding a repair on main does not certify its old worktree or release its parked refs. */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-retained-delivery-")
Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: home + "/state", HOME: home, T3CODE_HOME: home + "/.t3",
  GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byHand, finish } = await import("../../src/engine/land.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { parkedRef } = await import("../../src/park.ts")
  const { forOwner } = await import("../../src/owner-view.ts")
  const { collectStoreThreads } = await import("../../src/threads.ts")
  const { runWorktreeCleanup, cleanupTiming } = await import("../../src/cleanup.ts")
  const { retainedWork } = await import("../../src/worker-backup.ts")
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd })
    assert.equal(r.exitCode, 0, r.stderr.toString())
    return r.stdout.toString().trim()
  }
  const model = "codex/test"
  const repos = ["demo", "demo--extra"].map(id => {
    const remote = home + "/" + id + ".git", root = home + "/ichor/projects/" + id
    git(home, "init", "-q", "--bare", "-b", "main", remote)
    git(home, "init", "-q", "-b", "main", root)
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Delivered separately")
    git(root, "remote", "add", "origin", remote)
    git(root, "push", "-q", "origin", "main")
    return { root, remote, id, main: git(root, "rev-parse", "HEAD") }
  })
  const p = save("project", { id: "demo", name: "Demo", url: repos[0]!.remote, branch: "main", servers: [], rule: "any",
    repos: [{ id: "extra", name: "Extra", url: repos[1]!.remote, branch: "main" }],
    push: "ask", models: { god: model, party: model, leader: model, judge: model, helper: model } })
  const owned = save("server", { id: "owned", ssh: "owned.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 4, freeGb: 4, totalGb: 8, load1: 1 } })
  const schedule = save("schedule", { id: "threads", on: false, tz: "UTC", when: { days: [1], every: 30 }, from: 1 })
  for (const [n, author, repair] of [[103, 4, 11], [156, 5, 12]] as const) {
    if (Bun.argv[2] && Number(Bun.argv[2]) !== n) continue
    const base = "ichor/q" + n, branch = base + "-" + author + "-prior", other = base + "-2-clean"
    const thread = "mcp:prior" + n, sibling = "sibling" + n, alternate = "recorded" + n, unseen = "unknown" + n
    const server = n === 103 ? "retired" : owned.id
    const run = { server, thread, branch, model, link: "", started: 2, ended: 3 }
    const q = save("quest", { id: "q" + n, n, title: "Test", goal: "Test", project: p.id, state: "working",
      round: 1, at: 1, began: 1, threads: [thread, thread.replace(":", "-"), sibling, alternate, unseen, branch.replace("/", "-")],
      agents: [{ ...run, thread: alternate, n: author, role: "builder", state: "done" }] } as Kept)
    const t: KeptTask = { id: q.id + "-repair", quest: q.id, n: repair, title: "Repair", brief: "Repair", role: "repair",
      state: "waiting", after: [], tries: 0, run, ...(n === 103 && { parked: { thread, branch } }) }
    save("task", { ...t, id: q.id + "-author", n: author, role: "builder", state: "done", parked: undefined,
      commit: "a".repeat(40) } as KeptTask)
    save("task", t)
    save("task", { ...t, id: q.id + "-done", n: 2, role: "repair", state: "done", repo: "extra", parked: undefined,
      run: { ...run, branch: other, thread: sibling, server: owned.id } } as KeptTask)
    const trees = home + "/.t3/worktrees/demo/"
    const keep = ["refs/heads/" + branch, "refs/heads/" + branch + "-parked",
      ...[thread, alternate, unseen, branch].map(thread => parkedRef({ thread }))]
    const remove = ["refs/heads/" + other, parkedRef({ thread: sibling })]
    for (const { root, id } of repos) {
      git(root, "worktree", "add", "-qb", branch, trees + id + n)
      git(root, "worktree", "add", "-qb", other, trees + id + n + "-other")
      git(root, "push", "-q", "origin", ...[...keep, ...remove].map(ref => "HEAD:" + ref))
    }
    const rows = [thread, alternate, unseen, sibling].map(threadId => ({ threadId, title: "[Q" + n + "] " + threadId,
      status: "completed", branch: threadId === sibling ? other : branch }))
    const settled: string[] = []
    byAgent.run = async (s, script, env) => {
      assert.equal(s.id, owned.id)
      if (script.includes("thread list")) return { ok: true, err: "", out: JSON.stringify(rows.map(({ branch, ...r }) => r)) }
      if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({ thread: rows.find(r => r.threadId === env.ID) }) }
      if (script.includes("thread settle")) { settled.push(env.ID!); return { ok: true, err: "", out: "" } }
      const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env } })
      return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
    }
    await byHand(q, repos[0]!.main)
    const current = get("task", t.id) as KeptTask
    assert.equal(current.state, "done")
    assert.deepEqual(current.parked, t.parked)
    assert.ok(!current.retainedRental && !current.sleepCopy && !current.proved)
    const delivered = save("quest", { ...JSON.parse(JSON.stringify(get("quest", q.id))), state: "delivered", ended: 5, closed: true })
    await finish(delivered)
    if (n === 103 || Bun.argv[2]) {
      assert.deepEqual(settled, [])
      assert.ok(retainedWork(get("quest", q.id)!).threads.has(unseen), "paused settlement lost the parked alias")
      assert.ok(existsSync(trees + p.id + n + "-other"))
      save("schedule", { ...schedule, on: true })
    }
    if (!get("quest", q.id)?.cleaned) {
      const waits = cleanupTiming.waits
      cleanupTiming.waits = []
      const retry = get("quest", q.id)!
      try { await finish(save("quest", { ...retry, cleanup: { ...retry.cleanup!, next: 0 } })) }
      finally { cleanupTiming.waits = waits }
    }
    const done = get("quest", q.id) as Kept
    const missing = repos.flatMap(({ remote, id }) => {
      const refs = git(remote, "for-each-ref", "--format=%(refname)").split("\n")
      return keep.filter(ref => !refs.includes(ref)).map(ref => id + " " + ref)
    })
    console.log("Q" + n, "T" + repair, JSON.stringify({ settled, missing, cleaned: done.cleaned, worktree: existsSync(trees + p.id + n) }))
    assert.deepEqual(missing, [])
    assert.equal(done.cleaned, true)
    assert.deepEqual(settled, [sibling])
    assert.equal(current.commit, undefined, "the manual commit is not evidence of the prior writer's work")
    assert.equal("retainedCheckouts" in forOwner("quest", done), false)
    assert.ok(!existsSync(trees + p.id + n + "-other"))
    const hold = retainedWork(done)
    const snap = collectStoreThreads({ projects: [p], quests: [done], tasks: [], routines: [] })
    for (const id of [thread, alternate, unseen]) {
      assert.ok(hold.threads.has(id) && snap.blocked.has(id) && snap.knownIds.has(id))
      assert.ok(!snap.repairReuses.has(id))
    }
    const active = snap.activeBranchesByProject.get(p.id)!
    assert.ok(active.has(branch) && active.has(branch + "-parked") && !active.has(other))
    for (const { remote, id } of repos) {
      const refs = git(remote, "for-each-ref", "--format=%(refname)").split("\n")
      for (const ref of remove) assert.ok(!refs.includes(ref), ref)
      const swept = await runWorktreeCleanup(owned, id, { mode: "batch", quests: [n], unsettled: [...active] })
      assert.ok(swept.ok, swept.err)
      assert.ok(existsSync(trees + id + n) && !existsSync(trees + id + n + "-other"))
    }
    console.log("Q" + n, "T" + repair, "retained after reload and later sweep in both repositories, ordinary sibling cleared")
  }
} finally { rmSync(home, { recursive: true, force: true }) }
