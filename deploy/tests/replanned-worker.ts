/** A timed-out retry can still be the exact builder archived when its quest replanned. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-replanned-worker-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1", GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { resetTaskForRetry } = await import("../../src/engine/again.ts")
  const { taskWaits } = await import("../../src/engine/waits.ts")
  const { reconcileWriter } = await import("../../src/engine/worker-ownership.ts")
  const { recordLostTasks } = await import("../../src/stuck/reasons.ts")
  const { collectStoreThreads } = await import("../../src/threads.ts")
  const t3 = await import("../../src/t3.ts")
  const model = "codex/gpt-6.3-astra:medium", B = "ichor/q112"
  const p = save("project", { id: "p", name: "Fixture", url: home + "/remote", branch: "main", servers: [], rule: "any",
    push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const attempts = ["husk", "delta"].map((server, i) => {
    save("server", { id: server, ssh: server + ".invalid", on: true,
      load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 12, totalGb: 16, diskGb: 100 } })
    return { server, thread: "attempt-" + server, model, branch: B + "-3-" + (i ? "2he3n" : "11oab"),
      link: "", started: 100 + 100 * i, ended: 150 + 100 * i, heard: 1 }
  })
  const run = attempts[1]!
  const task: KeptTask = { id: "part", n: 3, title: "Part", brief: "Write", quest: "q", role: "builder",
    state: "stuck", tries: 2, after: [], why: "Waiting on prerequisites.", run }
  const q = save("quest", { id: "q", n: 112, title: "Retry", goal: "Work", project: p.id, state: "working", round: 1,
    at: 1, began: 1, starts: 3, replanned: "Earlier plan", lostTasks: recordLostTasks([task]),
    threads: attempts.map(r => r.thread), agents: attempts.map(r => ({ ...r, role: "builder", n: 3, state: "done" })) } as Kept) as Kept
  save("task", { ...task, run: { ...run, ended: 500 }, why: "Not done in time." })
  const reset = resetTaskForRetry(task, { parkWork: true })
  const why = "Thread, project, branch, checkout or retention identity is uncertain."
  const t = save("task", { ...reset, providerRecovery: { attempts: 0, phase: "blocked", why, server: run.server,
    thread: run.thread, branch: run.branch, started: run.started, retryAt: 1, token: "prior" } } as KeptTask) as KeptTask
  const part = () => get("task", t.id) as KeptTask
  const quest = () => get("quest", q.id) as Kept
  const protectedHistory = () => collectStoreThreads({ projects: [p], quests: [quest()], tasks: [part()], routines: [] })
  const checkout = home + "/ichor/projects/p", data = home + "/.t3/userdata"
  mkdirSync(data, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, stdio: "pipe" }).toString().trim()
  const commit = (name: string) => git("-C", checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", name)
  git("init", "-q", "-b", "main", checkout)
  commit("Base")
  const base = git("-C", checkout, "rev-parse", "HEAD")
  git("init", "--bare", "-q", "-b", "main", p.url)
  git("-C", checkout, "remote", "add", "origin", p.url)
  const db = new Database(data + "/statev2.sqlite", { create: true })
  db.exec(`CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs(thread_id, status, run_id);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json)`)
  db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [checkout])
  const rows = attempts.map(({ server, thread, branch }) => {
    const worktreePath = home + "/" + server
    git("-C", checkout, "worktree", "add", "-qb", branch, worktreePath)
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES(?,'project',NULL,?)", [thread, JSON.stringify({ branch, worktreePath })])
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES(?,'completed','first')", [thread])
    db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES(?,'{}')", [thread])
    return { threadId: thread, projectId: "project", branch, worktreePath, title: "[Q112][T3][BUILDER] Part", status: "completed",
      settled: false, waitingForInput: false, blockedOnThreadWait: false, pendingBackgroundTasks: [], activeRunId: null, pendingRequestCount: 0, latestRunId: thread + ":ordinal:1", runCount: 1, createdAt: "2026-01-01", updatedAt: "2026-01-02" }
  })
  git("-C", checkout, "switch", "-qc", B)
  for (const n of [1, 2]) {
    commit("Sibling " + n)
    save("task", { ...task, id: "sibling-" + n, n, state: "done", commit: git("-C", checkout, "rev-parse", "HEAD"), run: undefined })
  }
  git("-C", checkout, "push", "-qu", "origin", "main", B, ...attempts.map(a => a.branch))
  let submissions = 0, pickups = 0, missingInventory = false
  let afterRead: (() => void) | undefined
  byAgent.run = async (server, script, env, input) => {
    const list = rows.filter(r => r.threadId === "attempt-" + server.id || r.threadId === "replacement" && server.id === part().run?.server)
    const row = list.find(r => r.threadId === env.ID) ?? list[0]!
    if (script.includes("project add")) {
      git("-C", checkout, "fetch", "-q", "--prune", "origin")
      return { ok: true, out: "{}", err: "" }
    }
    if (script.includes("thread start")) {
      submissions++
      assert.equal(env.BASE, "origin/" + env.BRANCH + "-parked")
      const origin = git("-C", checkout, "rev-parse", env.BASE!)
      const questTip = git("-C", checkout, "rev-parse", "origin/" + B)
      assert.equal(origin, base)
      git("-C", checkout, "merge-base", "--is-ancestor", origin, questTip)
      assert(input.includes("bring in origin/ichor/q112 if newer and continue."))
      const tree = home + "/replacement"
      git("-C", checkout, "worktree", "add", "-qb", env.BRANCH!, tree, env.BASE!)
      git("-C", tree, "merge", "--ff-only", "origin/" + B)
      assert.equal(git("-C", tree, "rev-parse", "HEAD"), questTip)
      console.log("T3 CLI intercepted", env.TITLE, env.BRANCH, env.BASE)
      console.log("Prompt instructed bring in origin/ichor/q112, real Git fast-forward", origin, "to", questTip, "exit=0")
      return { ok: true, out: JSON.stringify({ threadId: "replacement", projectId: "project" }), err: "" }
    }
    if (script.includes("thread show") && env.ID === "replacement" && rows.length === 2) return { ok: true,
      out: JSON.stringify({ thread: { ...row, threadId: "replacement", status: "running", link: "" } }), err: "" }
    if (missingInventory && server.id === "husk") return { ok: false, out: "", err: "Unavailable" }
    if (script.includes("thread list")) return { ok: true, out: JSON.stringify(list), err: "" }
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: row,
      messages: [{ role: "assistant", text: "Waiting on prerequisites.", runId: row.latestRunId }] }), err: "" }
    if (script.includes("statev2.sqlite") || script.includes("@writer") || script.includes(t3.PICKUP)) {
      if (script.includes(t3.PICKUP)) pickups++
      const r = Bun.spawnSync(["bash", "-c", script], { cwd: home, env: { ...process.env, ...env, HOME: home, T3CODE_HOME: home + "/.t3" } })
      if (afterRead && script.includes("@writer")) { afterRead(); afterRead = undefined }
      return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
    }
    throw Error("Unexpected command " + script.slice(0, 80))
  }
  const inspect = () => reconcileWriter(p, quest(), part(), "inspect")
  assert(protectedHistory().blocked.has(run.thread))
  const report = await inspect()
  console.log("Two finished attempts after a replan", report.state, report.why, report.evidence.map(e => [e.server, e.status, e.saved, e.blocker]))
  assert.equal(report.state, "clear")
  assert.deepEqual(report.evidence.map(e => e.saved), [base, base])
  const { competingLostTasks } = await import("../../src/engine/replanned-worker.ts")
  assert.deepEqual(competingLostTasks(q, t), [])
  const archive = q.lostTasks![0]!, agent = q.agents![1]!, claim = t.providerRecovery!
  const deny = (next: Kept, task = t) => assert.equal(competingLostTasks(next, task), next.lostTasks)
  for (const changes of [{ ended: undefined }, { ended: 501 }, { started: 201 }, { model: "different" },
    { thread: "other" }, { branch: B + "-3-other" }, { repo: "elsewhere" }, { server: "other" }, { seenCount: 1 }])
    deny({ ...q, lostTasks: [{ ...archive, run: { ...run, ...changes } }] })
  for (const changes of [{ state: "running" as const }, { n: 2 }, { model: "different" }, { thread: "other" },
    { started: 199 }, { ended: 249 }, { server: "other" }, { role: "tester" as const }])
    deny({ ...q, agents: [{ ...agent, ...changes }] })
  for (const changes of [{ replanned: undefined }, { state: "paused" as const }, { resuming: true }, { behind: [102] },
    { wait: { owner: true, at: 1, n: 1, key: "decision" } }, { agents: [] }, { agents: [agent, agent] },
    { threads: [] }, { lostTasks: [archive, archive] }, { lostTasks: [{ ...archive, check: run }] },
    { lostTasks: [archive, { ...archive, n: 4 }] }]) deny({ ...q, ...changes })
  for (const changes of [{ tries: 1 }, { state: "running" as const }, { role: "repair" as const }, { check: run },
    { parked: { ...t.parked!, from: "other" } }, { parked: { ...t.parked!, verifyTerminal: false } },
    { providerRecovery: { ...claim, attempts: 1 } }, { providerRecovery: { ...claim, stop: "denied" as const } },
    { providerRecovery: { ...claim, branch: "different" } }]) deny(q, { ...t, ...changes })

  const question = { id: "ask", n: 1, who: "task" as const, task: 3, thread: run.thread, server: run.server,
    at: 1, parts: [], kind: "asked" as const, about: "other" as const }
  const held = async () => assert.equal((await inspect()).state, "blocked")
  for (const changes of [{ retainedCheckouts: { threads: [run.thread], branches: [], titles: [], snapshots: [] } },
    { retainedCheckouts: { threads: [], branches: [run.branch], titles: [], snapshots: [] } },
    { questions: [{ ...question, state: "open" as const }] }, { questions: [{ ...question, state: "answered" as const, answer: "pending" }] }]) {
    save("quest", { ...q, ...changes })
    await held()
  }
  save("quest", q)
  afterRead = () => { save("quest", { ...q, lostTasks: [archive, archive] }) }
  await held()
  save("quest", q)
  missingInventory = true
  await held()
  missingInventory = false
  rows[1]!.status = "running"
  await held()
  rows[1]!.status = "completed"
  rows[1]!.pendingRequestCount = 1
  await held()
  rows[1]!.pendingRequestCount = 0
  writeFileSync(home + "/husk/edit", "Keep this work")
  await held()
  rmSync(home + "/husk/edit")
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES(?,'queued','later')", [run.thread])
  await taskStep(q.id, t.id)
  assert.equal(part().state, "waiting")
  assert.equal(submissions + pickups, 0)
  db.exec("DELETE FROM orchestration_v2_projection_runs WHERE status='queued'")
  save("task", JSON.parse(JSON.stringify(t)))
  console.log("Conflicting archives, owner holds, retained work, changed history, missing inventory, active, queued and dirty writers remained protected.")
  await taskStep(q.id, t.id)
  console.log("dispatch", { submissions, pickups, wait: taskWaits.get(t.id)?.wait, recovery: part().providerRecovery?.why })
  assert.deepEqual([submissions, pickups, part().state, part().tries], [1, 1, "running", 1])
  assert.equal(part().run?.thread, "replacement")
  assert.equal(git("-C", p.url, "rev-parse", part().run!.branch + "-parked"), base)
  assert.equal(part().handoffs?.[0]?.commit, base)
  assert.deepEqual(quest().lostTasks, q.lostTasks)
  assert(protectedHistory().blocked.has(run.thread))
  assert.deepEqual([1, 2].map(i => get("task", "sibling-" + i)?.state), ["done", "done"])

  // A later interruption must still check the first two workers and the replacement.
  const nextRun = { ...part().run!, ended: Date.now() }
  const next = { ...rows[0]!, threadId: nextRun.thread, worktreePath: home + "/replacement", branch: nextRun.branch!,
    latestRunId: nextRun.thread + ":ordinal:1" }
  rows.push(next)
  git("-C", next.worktreePath, "push", "-qu", "origin", next.branch)
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES(?,'project',NULL,?)", [nextRun.thread,
    JSON.stringify({ branch: next.branch, worktreePath: next.worktreePath })])
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES(?,'completed','first')", [nextRun.thread])
  db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES(?,'{}')", [nextRun.thread])
  const updated = quest()
  save("quest", { ...updated, threads: [...new Set([...updated.threads!, nextRun.thread])],
    agents: [...updated.agents!.filter(x => x.thread !== nextRun.thread), { ...nextRun, n: 3, role: "builder", state: "done" }] } as Kept)
  save("task", { ...part(), state: "stuck", run: nextRun, why: "Not done in time." } as KeptTask)
  resetTaskForRetry(part(), { parkWork: true })
  const again = await inspect()
  console.log("After a later interruption", again.state, again.why, again.evidence.map(e => [e.server, e.status, e.saved, e.blocker]))
  assert.equal(again.state, "clear")
  assert.equal(again.evidence.length, 3)
  assert.equal(again.evidence.find(e => e.thread === run.thread)?.saved, base)
  const resumed = part(), handoff = resumed.handoffs![0]!
  for (const handoffs of [[], [handoff, handoff], [{ ...handoff, commit: "a".repeat(40) }],
    [{ ...handoff, commit: "invalid" }], [{ ...handoff, commit: "0".repeat(40) }],
    [{ ...handoff, started: 100 }], [{ ...handoff, server: "other" }], [{ ...handoff, branch: B + "-3-other" }]]) {
    save("task", { ...resumed, handoffs } as KeptTask)
    await held()
  }
  save("task", resumed)
  afterRead = () => { save("task", { ...resumed, handoffs: [] } as KeptTask) }
  await held()
  save("task", resumed)
  rows[1]!.pendingRequestCount = 1
  await held()
  rows[1]!.pendingRequestCount = 0
  writeFileSync(home + "/delta/edit", "Later work")
  await held()
  rmSync(home + "/delta/edit")
  assert.equal((await inspect()).state, "clear")
  assert.deepEqual(quest().lostTasks, q.lostTasks)
  assert(protectedHistory().blocked.has(run.thread))
  console.log("Missing, duplicate, changed or stale handoffs, pending work and a changed checkout stayed protected.")
  writeFileSync(next.worktreePath + "/continued", "saved replacement")
  await held()
  const preserved = await reconcileWriter(p, quest(), part(), "recover")
  assert.equal(preserved.state, "clear")
  assert.equal(preserved.evidence.find(e => e.thread === run.thread)?.saved, base)
  const saved = preserved.evidence.find(e => e.thread === next.threadId)?.saved
  assert(saved)
  assert.equal(git("-C", p.url, "show", saved + ":continued"), "saved replacement")
  assert.deepEqual([submissions, pickups], [1, 1])
  console.log("Recovery preserved later replacement edits while the archived worker kept its original commit.")
  db.close()
} finally {
  rmSync(home, { recursive: true, force: true })
}
