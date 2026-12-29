/** Hand delivery closes the task. Only the original rental can certify its queued turns and checkout. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-parked-delivery-")
Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byHand } = await import("../../src/quests.ts")
  const { finish } = await import("../../src/engine/land.ts")
  const { all, get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { parkedWork } = await import("../../src/parked-rental.ts")
  const { protectedDisk, backupCandidates, recordCopies } = await import("../../src/worker-backup.ts")
  const { collectStoreThreads } = await import("../../src/threads.ts")
  const { park, parkedRef } = await import("../../src/park.ts")
  const { wanted } = await import("../../src/agent37.ts")
  save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: 1 })
  const model = "codex/test"
  const remote = home + "/remote", root = home + "/ichor/projects/demo"
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, stdio: "pipe" }).toString().trim()
  git("init", "-q", "--bare", "-b", "main", remote)
  git("init", "-q", "-b", "main", root)
  git("-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Delivered")
  const full = git("-C", root, "rev-parse", "HEAD")
  git("-C", root, "remote", "add", "origin", remote)
  git("-C", root, "push", "-q", "origin", "main")
  const p = save("project", { id: "demo", name: "Demo", url: remote, branch: "main", servers: [], rule: "any",
    push: "ask", models: { god: model, party: model, leader: model, judge: model, helper: model } })
  save("server", { id: "owned", ssh: "owned.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 4, freeGb: 4, totalGb: 8, load1: 1 } })
  const s = save("server", { id: "rental", ssh: "rental.invalid", on: false,
    rented: { instance: "disk", project: p.id, made: 1, state: "asleep", idle_since: 9, from: "old" } })
  mkdirSync(home + "/.t3/userdata", { recursive: true })
  const db = new Database(home + "/.t3/userdata/statev2.sqlite", { create: true })
  db.exec(`CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs(thread_id, status, run_id);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json)`)
  db.run("INSERT INTO projection_projects VALUES('p',?,NULL)", [root])
  let rentalCalls = 0
  for (const [n, part] of [[44, 6], [45, 8], [50, 5]] as const) {
    const base = "ichor/q" + n, branch = base + "-" + part + "-36gpu", target = base + "-" + part + "-12q4a"
    const thread = "mcp:prior" + n, title = `[Q${n}][T${part}][BUILDER] Part`
    const q = save("quest", { id: "q" + n, n, title: "Test", goal: "Test", project: p.id, state: "working",
      round: 1, at: 1, began: 1, threads: [thread, "sibling" + n] } as Kept)
    const t: KeptTask = { id: q.id + "-task", quest: q.id, n: part, title: "Part", brief: "Build", role: "builder",
      state: "waiting", after: [], tries: 0, run: { server: s.id, thread, link: "", started: 2, ended: 3, branch, model },
      parked: { thread, branch, ...(n !== 44 && { from: s.id, verifyTerminal: true }) } }
    if (n === 44) t.workerStart = { server: s.id, title, branch: target, base: "origin/" + base, model, had: 1, token: "token", key: "prior" }
    save("task", t)
    const current = () => get("task", t.id) as KeptTask
    const tree = home + "/tree" + n
    git("-C", root, "worktree", "add", "-qb", branch, tree)
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES(?,'p',NULL,?)", [thread, JSON.stringify({ branch, worktreePath: tree })])
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES(?,'failed','first'),(?,'queued','second')", [thread, thread])
    const head = (name: string) => "refs/heads/" + name
    const keep = [head(branch), head(branch + "-parked"), parkedRef({ thread }),
      ...(t.workerStart ? [head(target), head(target + "-parked"), head(base)] : [])]
    const remove = [head(base + "-1-other"), parkedRef({ thread: "sibling" + n })]
    git("-C", root, "push", "-q", "origin", ...[...keep, ...remove].map(ref => "HEAD:" + ref))
    const settled: string[] = []
    let blocked: string[] = []
    const sibling = { threadId: "sibling" + n, title: "[Q" + n + "][T1] Other", status: "completed", branch: base + "-1-other" }
    byAgent.run = async (server, script, env) => {
      if (server.rented) rentalCalls++
      if (script.includes("thread list")) return { ok: true, err: "", out: JSON.stringify([
        { threadId: thread, title }, sibling,
        ...(t.workerStart ? [{ threadId: "pending", title }] : []),
      ]) }
      if (script.includes("thread show") && env.ID === sibling.threadId)
        return { ok: true, err: "", out: JSON.stringify({ thread: sibling }) }
      if (script.includes("thread settle")) { settled.push(env.ID!); return { ok: true, err: "", out: "" } }
      if (env.UNSETTLED !== undefined) { blocked = env.UNSETTLED.split("\n"); return { ok: true, err: "", out: "@done" } }
      const child = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home, T3CODE_HOME: home + "/.t3" } })
      return { ok: child.success, out: child.stdout.toString(), err: child.stderr.toString() }
    }
    await byHand(q, full)
    assert.equal(current().state, "done")
    assert.deepEqual(current().workerStart, t.workerStart)
    assert.deepEqual(current().parked, t.parked)
    assert.ok(protectedDisk(s.id), "hand delivery must not release a queued turn")
    save("task", JSON.parse(JSON.stringify(current())))
    const delivered = save("quest", { ...get("quest", q.id)!, state: "delivered", ended: 5, closed: true })
    const before = rentalCalls
    await finish(delivered)
    assert.equal(get("quest", q.id)?.cleaned, true)
    assert.equal(rentalCalls, before)
    assert.equal(wanted.size, 0)
    assert.deepEqual(settled, ["sibling" + n])
    assert.ok(blocked.includes(branch) && (!t.workerStart || blocked.includes(target)))
    const refs = git("-C", remote, "for-each-ref", "--format=%(refname)").split("\n")
    for (const name of keep) assert.ok(refs.includes(name), name)
    for (const name of remove) assert.ok(!refs.includes(name), name)
    const index = collectStoreThreads({ quests: all("quest"), tasks: all("task"), projects: [p], routines: [] })
    assert.ok(index.blocked.has(thread))
    if (t.workerStart) assert.ok(index.activeBranchesByProject.get(p.id)?.has(target))
    assert.ok(protectedDisk(s.id) && parkedWork(s, p))
    assert.ok(backupCandidates(s).some(x => x.thread === thread))
    assert.ok(!backupCandidates({ ...s, rented: { ...s.rented!, instance: "other" } }).some(x => x.thread === thread))
    const awake = save("server", { ...s, rented: { ...s.rented!, state: "awake", idle_since: undefined } })
    const pending = await park(awake)
    assert.ok(pending.ok, pending.why)
    assert.ok(!pending.copies?.some(x => x.thread === thread))
    db.run("UPDATE orchestration_v2_projection_runs SET status='completed' WHERE thread_id=? AND status='queued'", [thread])
    if (n === 50) {
      writeFileSync(tree + "/edit", "unfinished")
      git("-C", tree, "add", "edit")
      rmSync(tree + "/edit")
    }
    const complete = await park(awake)
    assert.ok(complete.ok, complete.why)
    const copy = complete.copies?.find(x => x.thread === thread)
    if (n === 45) {
      assert.ok(copy?.clean)
      recordCopies(awake, [copy])
      assert.ok(current().retainedRental, "an awake server is not a sleep receipt")
      save("server", s)
      recordCopies(awake, [{ ...copy, commit: "b".repeat(40) }])
      assert.ok(current().retainedRental, "an unrelated commit is not the delivery")
    }
    save("server", s)
    recordCopies(awake, complete.copies ?? [])
    assert.equal(backupCandidates(s).some(x => x.thread === thread), n !== 45)
    assert.ok(backupCandidates(s).some(x => x.thread === "mcp:prior44"), "a pending launch still holds the original checkout")
    console.log("Q" + n, "T" + part, n === 45 ? "verified clean terminal copy released" :
      n === 44 ? "original turn and pending launch retained" : "unpublished edits retained")
  }
  assert.ok(protectedDisk(s.id))
  db.close()
} finally { rmSync(home, { recursive: true, force: true }) }
