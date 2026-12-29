/** A background command completed just after Ichor consumed a no-push result. No live provider or worker. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-background-retry-"))
Object.assign(process.env, { ICHOR_HOME: home, T3CODE_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
mkdirSync(join(home, "userdata"))
const db = new Database(join(home, "userdata/statev2.sqlite"), { create: true })
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { taskWaits } = await import("../../src/engine/waits.ts")
  const { clearLaunchBackoff } = await import("../../src/engine/launch-backoff.ts")
  const { titles } = await import("../../src/t3.ts")
  const root = join(home, "ichor/projects/demo"), remote = join(home, "remote.git"), work = join(home, "worker")
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim()
  const server = "delta", model = "codex/gpt-6.3-astra:medium"
  const branch = "ichor/q109-15-1y4c4", thread = "mcp:worker", provider = "provider-a"
  const qbranch = "ichor/q109", why = `The branch ${branch} was not pushed.`
  git(home, "init", "-q", "--bare", "-b", "main", remote)
  git(home, "init", "-q", "-b", "main", root)
  git(root, "remote", "add", "origin", remote)
  writeFileSync(join(root, "file"), "original")
  git(root, "add", "file")
  git(root, "commit", "-qm", "Base")
  const original = git(root, "rev-parse", "HEAD")
  git(root, "worktree", "add", "-qb", branch, work)
  writeFileSync(join(root, "file"), "shared fix")
  git(root, "commit", "-qam", "Sibling fix")
  git(root, "push", "-q", "origin", "HEAD:refs/heads/" + qbranch)
  const savedTip = git(root, "rev-parse", "HEAD")
  const p = save("project", { id: "demo", name: "Demo", url: remote, branch: "main", push: "ask",
    rule: "only", servers: [server], models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const created = Date.now() - 400_000, started = created + 2_800, ended = created + 217_778
  const at = (ms: number) => new Date(created + ms).toISOString()
  const rid = (n: number) => `run:thread:${encodeURIComponent(thread)}:ordinal:${n}`
  const q: Kept = { id: "quest", n: 109, project: p.id, title: "Build", goal: "Build", at: created - 100,
    began: created - 50, round: 1, state: "working", words: ["original"], threads: [thread],
    agents: [{ n: 15, role: "repair", server, branch, model, thread, started, ended, state: "done" }],
    events: [{ what: "again", n: 15, server, model, cause: "fault", why, at: ended + 2_158 }] }
  const task: KeptTask = { id: "t15", n: 15, title: "Repair compiler diagnostics", brief: "Verify and repair",
    after: [], role: "repair", tested: true, state: "waiting", quest: q.id, tries: 1, why, tried: [why],
    run: { server, thread, branch, model, started, ended, link: "", heard: 1 },
    providerRecovery: { attempts: 0, phase: "blocked", token: "verified-retry", server, branch, thread, started,
      why: "Current turn or safe stop cannot be verified.", retryAt: 1 } }
  const read = () => get("task", task.id) as KeptTask
  const P = "orchestration_v2_projection_"
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE ${P}threads(thread_id,project_id,deleted_at,payload_json);
    CREATE TABLE ${P}runs(thread_id,run_id,ordinal,status,requested_at,completed_at,provider_thread_id,payload_json);
    CREATE TABLE ${P}run_attempts(attempt_id,thread_id,run_id,status);
    CREATE TABLE ${P}provider_threads(thread_id,provider_thread_id,status,first_run_ordinal,last_run_ordinal,payload_json);
    CREATE TABLE ${P}runtime_requests(thread_id,status);
    CREATE TABLE ${P}messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json);
    CREATE TABLE orchestration_v2_thread_launch_workflows(thread_id,status)`)
  db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [root])
  const row = { threadId: thread, projectId: "project", title: titles.party(q, task), branch, worktreePath: work,
    status: "completed", createdAt: at(0), updatedAt: at(314_574), runCount: 2, activeRunId: null, latestRunId: rid(2),
    settled: false, waitingForInput: false, blockedOnThreadWait: false, pendingRequestCount: 0 }
  const active = { id: provider, appThreadId: thread, status: "idle", firstRunOrdinal: 1, lastRunOrdinal: 2, pendingBackgroundTasks: [] }
  const runs = [[3, 19_290, 213_891], [311_395, 311_588, 314_497]].map(([a,b,c],i) => ({
    id: rid(i + 1), threadId: thread, ordinal: i + 1, status: "completed", providerThreadId: provider, userMessageId: "input" + i,
    activeAttemptId: "attempt" + i, requestedAt: at(a!), startedAt: at(b!), completedAt: at(c!) }))
  const response = 'No further edits.\n~~~json\n{"done":true,"summary":"Resolved in sibling"}\n~~~'.replaceAll("~~~", "```")
  const message = (id: string, n: number, user: boolean, ms: number, text: string, extra: object = {}) => ({
    id, threadId: thread, runId: rid(n), createdBy: "agent", creationSource: user && n === 1 ? "mcp" : "provider",
    role: user ? "user" : "assistant", createdAt: at(ms), updatedAt: at(ms), streaming: false, text, attachments: [], ...extra })
  const notification = { source: { kind: "background_command", commandCount: 1 }, outcome: "completed", summary: "Complete" }
  const messages = [message("input0", 1, true, 3, "Build"), message("steer", 1, true, 192_048, "Keep the original instructions"),
    message("reply", 1, false, 213_638, response), message("input1", 2, true, 311_395, "Command finished", { notification }),
    message("later", 2, false, 314_331, response)]
  const input = (m: typeof messages[number]) => db.run(`INSERT INTO ${P}messages VALUES (?,?,?,?,0,?,?,?)`,
    [m.id,thread,m.runId,m.role,m.createdAt,m.updatedAt,JSON.stringify(m)])
  const enqueue = () => db.run(`INSERT INTO ${P}runs (thread_id,run_id,ordinal,status) VALUES(?,?,3,'queued')`, [thread,rid(3)])
  let issue = "", starts = 0, saves = 0, interrupts = 0, shows = 0, proofs = 0, postIntent = 0
  const reset = (name: string) => {
    issue = name
    starts = saves = interrupts = shows = proofs = postIntent = 0
    taskWaits.clear()
    clearLaunchBackoff()
    writeFileSync(join(work, "file"), "original")
    save("server", { id: server, ssh: "worker.invalid", on: true, load: { online: true, at: Date.now(),
      cores: 8, load1: 0, freeGb: 12, totalGb: 16, diskGb: 100 } })
    save("quest", structuredClone(q))
    save("task", structuredClone(task))
    for (const table of ["threads","provider_threads","runs","run_attempts","messages","runtime_requests"]) db.exec(`DELETE FROM ${P}${table}`)
    db.exec("DELETE FROM orchestration_v2_thread_launch_workflows")
    const projection = { id: thread, projectId: row.projectId, branch, worktreePath: work, createdAt: at(0), updatedAt: at(314_497),
      activeProviderThreadId: provider }
    db.run(`INSERT INTO ${P}threads VALUES (?,'project',NULL,?)`,[thread, JSON.stringify(projection)])
    db.run(`INSERT INTO ${P}provider_threads VALUES (?,?,'idle',1,2,?)`, [thread,provider,JSON.stringify(active)])
    for (const r of runs) db.run(`INSERT INTO ${P}runs VALUES (?,?,?,'completed',?,?,?,?)`,
      [thread,r.id,r.ordinal,r.requestedAt,r.completedAt,provider,JSON.stringify(r)])
    for (const r of runs) db.run(`INSERT INTO ${P}run_attempts VALUES (?,?,?,'completed')`, [r.activeAttemptId,thread,r.id])
    messages.forEach(input)
  }
  const reply = (out: string) => ({ ok: true, err: "", out })
  const spare = "a37-112233"
  let idleTransitions = 0
  byAgent.run = async (on, script, env) => {
    if (on.id === spare) {
      assert(script.includes("thread list"))
      return reply("[]")
    }
    if (script.includes("thread show") && (issue === "busy fleet" || issue === "replaced rental")) {
      const other = get("server", spare)!
      // A simultaneous build ends or starts on a different machine while
      // Delta checks its own writer. Replacing that machine is different.
      save("server", { ...other, rented: { ...other.rented!,
        ...(issue === "replaced rental" ? { instance: "new-" + ++idleTransitions } :
          { idle_since: ++idleTransitions % 2 ? Date.now() : undefined }) } })
    }
    if (script.includes("thread list")) return reply(JSON.stringify([row,
      ...(issue === "rival" ? [{ ...row, threadId: "rival", status: "running" }] : [])]))
    if (script.includes("thread show")) {
      shows++
      const change = issue === "active" ? { activeRunId: rid(2) } : issue === "request" ? { pendingRequestCount: 1 } :
        issue === "background" ? { pendingBackgroundTasks: [{}] } : {}
      const shown = issue === "changed reply" && shows > 1 ? [{ ...messages.at(-1), text: response + " " }] : messages
      return reply(JSON.stringify({ thread: { ...row, ...change }, messages: shown.slice(-Number(env.N)), error: null }))
    }
    if (script.includes("project add")) return reply("")
    if (script.includes("thread configure")) return reply(JSON.stringify({ instanceId: "codex", model: "gpt-6.3-astra",
      options: [{ id: "reasoningEffort", value: "medium" }] }))
    if (script.includes("thread start")) {
      starts++
      assert.equal(read().workerStart?.phase, "submit")
      assert.equal(read().providerRecovery?.runId, rid(2))
      assert.equal(env.BASE, "origin/" + qbranch)
      assert.notEqual(env.BRANCH, branch)
      return reply(JSON.stringify({ threadId: "replacement" }))
    }
    if (script.includes("t3_thread_interrupt")) interrupts++
    assert.ok(script.includes("statev2.sqlite") || script.includes("@writer"), script.slice(-150))
    if (script.includes("statev2.sqlite")) proofs++
    if (read().workerStart?.phase === "submit" && script.includes("@writer")) {
      postIntent++
      if (issue === "late queue") enqueue()
      if (issue === "late edit") writeFileSync(join(work, "file"), "keep late edits")
      if (issue === "late push") git(work, "push", "-q", "origin", "HEAD:refs/heads/" + branch)
      if (issue === "late owner hold") save("quest", { ...q, questions: [{ id: "hold", state: "open" }] } as Kept)
    }
    if (env.SAVE) saves++
    const proc = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env, HOME: home } })
    return { ok: proc.status === 0, err: proc.stderr, out: proc.stdout }
  }
  const tick = () => taskStep(q.id, task.id)
  const concurrent = () => Promise.all([tick(), tick()])
  reset("")
  await concurrent()
  assert.equal(starts, 1, read().providerRecovery?.why ?? "missing replacement")
  assert.equal(interrupts, 0)
  assert.equal(read().run?.thread, "replacement")
  assert.equal(read().state, "running")
  assert.equal(read().tries, 2)
  assert.equal(read().commit, undefined)
  assert.equal(read().proved, undefined)
  assert.equal(get("quest", q.id)?.state, "working")
  assert.equal(git(root, "rev-parse", branch), original)
  assert.equal(git(remote, "rev-parse", qbranch), savedTip)
  assert.equal(readFileSync(join(work, "file"), "utf8"), "original")
  const ref = git(remote, "for-each-ref", "--format=%(objectname)", "refs/ichor/parked/writer-*")
  assert.equal(git(remote, "rev-parse", ref + "~3"), original)
  console.log("Completed command after a no-push fault. One verified replacement, no interruption or success credit.",
    { starts, saves, shows, proofs, interrupts })
  save("server", { id: spare, ssh: null, on: true, load: { online: true, at: Date.now(),
    cores: 4, load1: 0, freeGb: 5, totalGb: 8, diskGb: 44 },
    rented: { instance: "other", state: "awake", made: created, project: p.id } })
  reset("busy fleet")
  await concurrent()
  console.log("Unrelated idle transitions", idleTransitions, "starts", starts, read().providerRecovery?.why)
  assert(idleTransitions > 0)
  assert.equal(starts, 1, read().providerRecovery?.why ?? "idle timers blocked the replacement")
  assert.equal(interrupts, 0)
  assert.equal(read().tries, 2)
  assert.equal(read().proved, undefined)
  const change = (i: number, patch: object) => {
    const m = messages[i]!
    db.run(`UPDATE ${P}messages SET payload_json=? WHERE message_id=?`, [JSON.stringify({ ...m, ...patch }), m.id])
  }
  const cases: Record<string, () => unknown> = {
    "human instruction": () => change(3, { createdBy: "user", creationSource: "web" }),
    "plain command text": () => change(3, { notification: undefined }),
    "wrong command": () => change(3, { notification: { ...notification, sourceRunId: "another" } }),
    "monitor": () => change(3, { notification: { ...notification, source: { kind: "monitor" } } }),
    "failed notification": () => change(3, { notification: { ...notification, outcome: "failed" } }),
    "human steer": () => change(1, { createdBy: "user" }),
    "first answer differs": () => change(2, { text: '{"done":false}' }),
    "projected reply differs": () => change(4, { text: response + " " }),
    "additional message": () => input(message("extra", 2, true, 312_000, "Please wait")),
    "queued": enqueue,
    "unfinished attempt": () => db.exec(`UPDATE ${P}run_attempts SET status='running' WHERE attempt_id='attempt1'`),
    "missing attempt": () => db.exec(`DELETE FROM ${P}run_attempts WHERE attempt_id='attempt0'`),
    "pending request": () => db.run(`INSERT INTO ${P}runtime_requests VALUES(?,'pending')`, [thread]),
    "pending launch": () => db.run("INSERT INTO orchestration_v2_thread_launch_workflows VALUES(?,'pending')", [thread]),
    "active provider": () => db.exec(`UPDATE ${P}provider_threads SET status='running'`),
    "queued command": () => db.run(`UPDATE ${P}provider_threads SET payload_json=?`,
      [JSON.stringify({ ...active, pendingBackgroundTasks: [{}] })]),
    "dirty checkout": () => writeFileSync(join(work, "file"), "pending"),
    "owner approval": () => save("quest", { ...q, questions: [{ id: "hold", state: "open" }] } as Kept),
    "paused": () => save("quest", { ...q, state: "paused" }),
    "wrong diagnosis": () => save("task", { ...task, why: "another failure" }),
    "spent budget": () => save("task", { ...task, providerRecovery: { ...task.providerRecovery!, attempts: 3 } } as KeptTask),
  }
  const negative = [...Object.keys(cases), "replaced rental", "rival", "active", "request", "background", "changed reply",
    "late queue", "late owner hold", "late edit", "late push"]
  for (const name of negative) {
    reset(name)
    cases[name]?.()
    await concurrent()
    assert.equal(starts + interrupts, 0, name)
    assert.equal(read().state, "waiting", name)
    assert.equal(read().run?.thread, thread, name)
    assert.equal(read().tries, 1, name)
    assert.equal(read().commit, undefined, name)
    if (name.startsWith("late ")) assert.equal(postIntent, 1, name + " reached the durable launch guard")
    assert.equal(git(remote, "rev-parse", "refs/ichor/parked/writer-" + ref), ref, name)
    if (name === "late edit") assert.equal(readFileSync(join(work, "file"), "utf8"), "keep late edits")
    if (name === "late push") assert.equal(git(remote, "rev-parse", branch), original)
  }
  console.log(negative.length, "blocked variants preserved the writer, the saved ref and the original try.")
} finally {
  db.close()
  rmSync(home, { recursive: true, force: true })
}
