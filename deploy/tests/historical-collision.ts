/** The old Husk worker and the new unsent intent have identical names. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import type { Project } from "../../src/types.ts"

async function main() {
const home = mkdtempSync("/tmp/ichor-history-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { findWorkerStart, titles, parkedRef } = await import("../../src/t3.ts")
  const { hash } = await import("../../src/engine/kept.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { originOf, lookupReceipt } = await import("../../src/engine/legacy-start.ts")
  const { historicalCollision } = await import("../../src/engine/historical-collision.ts")
  const root = home + "/ichor/projects/p", url = home + "/origin.git", t3 = home + "/.t3"
  for (const path of [root, t3 + "/userdata"]) mkdirSync(path, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    ...args], { cwd: root, encoding: "utf8", env: { ...process.env,
      GIT_COMMITTER_DATE: "2026-12-26T05:40:00Z", GIT_AUTHOR_DATE: "2026-12-26T05:40:00Z" } })
  git("init", "-q", "--bare", url)
  git("init", "-q", "-b", "main")
  git("commit", "-qm", "initial", "--allow-empty")
  git("remote", "add", "origin", url)
  const p = save("project", { id: "p", name: "Reset", url, branch: "main", rule: "any" } as Project)
  const s = save("server", { id: "husk", ssh: "husk.invalid", on: true, agent: { joined: 1, connected: true },
    load: { at: Date.now(), online: true, cores: 4, load1: 1, freeGb: 3, totalGb: 8, diskGb: 30 } })
  const q: Kept = { id: "new", project: p.id, n: 49, title: "Make skill", goal: "Work", round: 1, starts: 1,
    state: "working", wished: Date.parse("2026-12-27T23:48:00Z"), at: Date.parse("2026-12-27T23:49:00Z"), threads: ["leader"] }
  save("quest", q)
  const task: KeptTask = { id: "task", quest: q.id, n: 11, title: "Build", brief: "Build", role: "repair",
    state: "waiting", tries: 0, after: [] }
  const x: WorkerStart = { phase: "lookup", key: attemptKey(q, task), title: titles.party(q, task),
    branch: "ichor/q49-11-" + hash("1 ").slice(0, 5), server: s.id, base: "origin/ichor/q49", model: "codex/test",
    token: (q.at + 1000).toString(16).padStart(12, "0") + "abc123abc123", origin: originOf(s, p), had: 0 }
  x.lookupReceipt = lookupReceipt(x)
  const t: KeptTask = { ...task, workerStart: x }
  save("task", t)
  const ended = "2026-12-26T06:03:00.000Z"
  // The live-process check also matches CLI flags ending in "=" plus the thread id.
  const priorId = "fixture-worker-" + crypto.randomUUID()
  const row = { parentThreadId: null, pinned: false, snoozed: false, itemCount: 16, projectId: "checkout", threadId: priorId, title: x.title, settled: true, status: "completed",
    createdAt: "2026-12-26T05:00:00.000Z", updatedAt: ended, settledAt: ended, waitingForInput: false,
    pendingBackgroundTasks: [], blockedOnThreadWait: false, latestRunId: "run:thread:" + priorId + ":ordinal:1" }
  const { waitingForInput, pendingBackgroundTasks, blockedOnThreadWait, ...common } = row
  const detail = { ...common, archived: false, activeRunId: null, runCount: 1, pendingRequestCount: 0, branch: x.branch,
    worktreePath: t3 + "/worktrees/p/" + x.branch.replace("/", "-") + "-a2546c28f3da4373" }
  let db = new Database(t3 + "/userdata/statev2.sqlite")
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    CREATE TABLE orchestration_v2_projection_threads(project_id,thread_id,title,deleted_at,archived_at,payload_json);
    CREATE TABLE orchestration_v2_thread_launch_workflows(title,branch,thread_id,worktree_path);
    CREATE TABLE orchestration_v2_projection_messages(thread_id,run_id,role,streaming,created_at,updated_at,payload_json);
    CREATE TABLE projection_thread_messages(thread_id);
    CREATE TABLE workflow_steps(thread_id);
    CREATE TABLE pending_settle_scripts(thread_id);
    CREATE TABLE orchestration_v2_effect_outbox(thread_id,status);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id,status);`)
  db.run("INSERT INTO projection_projects VALUES ('checkout',?,NULL,NULL)", [root])
  db.run("INSERT INTO orchestration_v2_projection_threads(project_id,thread_id,title,deleted_at,archived_at,payload_json) VALUES ('checkout',?,?,NULL,NULL,?)",
    [priorId, x.title, JSON.stringify({ ...detail, id: priorId, pinnedAt: null, snoozedAt: null,
      archivedAt: null, deletedAt: null, lineage: { parentThreadId: null } })])
  const provider = seedActivity(db, row.threadId, row.latestRunId, row.createdAt, ended)
  const messages = ["start", "working", "done"].map((text, i) => ({ role: i ? "assistant" : "user", text, runId: row.latestRunId }))
  for (const m of messages) db.run("INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,0,?,?,?)",
    [priorId, m.runId, m.role, row.createdAt, ended, JSON.stringify({ ...m, threadId: priorId, streaming: false, createdAt: row.createdAt, updatedAt: ended })])
  const said = JSON.stringify({ done: true, result: "saved" })
  const source = { thread: "delta-worker", branch: "ichor/q49-3-source", server: "delta", model: x.model,
    started: q.at + 1, ended: q.at + 500, link: "delta" }
  let truncated = false
  let listing: unknown[] = [row], shown = {}, last = row.latestRunId, message = "done", current = true
  let invalidate = "", reads = 0, diagnostic = "no probe"
  const unexpected: string[] = []
  byAgent.run = async (host, script, env) => {
    const reply = (value: unknown) => ({ ok: true, out: JSON.stringify(value), err: "" })
    if (host.id === "delta") {
      if (script.includes("thread show") && env.ID === source.thread) return reply({ error: null,
        thread: { ...detail, settled: false, branch: source.branch, threadId: source.thread, latestRunId: "delta-run" },
        messages: [{ role: "assistant", runId: "delta-run", text: said }] })
      if (script.includes("@terminal")) return { ok: true, out: "@terminal 1234567890abcdef", err: "" }
      if (script.includes("@contained")) return { ok: true, out: "@contained", err: "" }
    }
    if (host.id !== s.id) unexpected.push(host.id)
    if (invalidate && script.includes(invalidate)) current = false
    if (script.includes("thread list")) return reply(listing)
    if (script.includes("thread show") && env.ID === priorId && ["1", "100"].includes(env.N!))
      return reply({ error: null, thread: { ...detail, ...shown }, messages: [
        ...(env.N === "100" && !truncated ? messages.slice(0, -1) : []), { role: "assistant", text: message, runId: last }] })
    if (!script.includes("@history")) {
      unexpected.push(script)
      throw Error("Unexpected command")
    }
    reads++
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home, T3CODE_HOME: t3 } })
    const gate = r.stdout.toString().trim().split("\n").filter(line => /^@gate [a-z]+$/.test(line)).at(-1)
    diagnostic = (gate ?? "no gate") + (/line 286,.*[\s\S]*KeyError: 'pendingBackgroundTasks'/.test(r.stderr.toString())
      ? " historical-probe.py:286 KeyError: 'pendingBackgroundTasks'" : "")
    return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const check = (part = t, quest = q) => historicalCollision(s, p, quest, part, part.workerStart!, () => current)
  const blocked = async (why: string) => assert.equal(await check(), undefined, why)
  assert.equal(await findWorkerStart(s, p, x), undefined, "Ordinary settled exact lookup must stay uncertain")
  const proof = await check()
  assert.match(proof ?? "", /^[a-f0-9]{64}$/, diagnostic)
  assert.deepEqual(await Promise.all([check(), check()]), [proof, proof])
  assert.equal(reads, 3)
  assert.equal(diagnostic, "@gate processes")
  const P = "orchestration_v2_projection_"
  const setProvider = (raw: string) => db.run(`UPDATE ${P}provider_threads SET payload_json=?`, [raw])
  setProvider(JSON.stringify({ ...provider, pendingBackgroundTasks: [] }))
  const explicit = await check()
  assert.ok(explicit && explicit !== proof)
  const omitted = JSON.stringify(provider)
  for (const raw of ["{", "null", "[]", omitted.replace("{", '{"status":"active",'),
    ...[undefined, null, "", "foreign"].map(appThreadId => JSON.stringify({ ...provider, appThreadId })),
    ...[null, false, 0, "disabled", {}, [{ kind: "monitor", awaited: false }], [{ kind: "unknown" }]]
      .map(pendingBackgroundTasks => JSON.stringify({ ...provider, pendingBackgroundTasks })),
    ...[{ status: "active" }, { status: undefined }, { id: "foreign" }, { ownerNodeId: "foreign" },
      { providerInstanceId: "foreign" }, { providerSessionId: null }].map(delta => JSON.stringify({ ...provider, ...delta }))]) {
    setProvider(raw)
    await blocked("invalid provider")
    assert.equal(diagnostic, "@gate pending")
  }
  setProvider(omitted)
  for (const sql of [
    `UPDATE ${P}provider_threads SET status='active'`,
    `DELETE FROM ${P}provider_threads`,
    `INSERT INTO ${P}provider_threads SELECT 'other','${priorId}','codex','codex','another',NULL,'active',updated_at,1,1,
      json_set(payload_json,'$.id','other','$.providerSessionId','another','$.status','active') FROM ${P}provider_threads`,
    `UPDATE ${P}provider_threads SET thread_id='other'`,
    `UPDATE ${P}threads SET active_provider_thread_id='other'`,
    `UPDATE ${P}runs SET provider_instance_id='other'`,
    `UPDATE ${P}provider_threads SET last_run_ordinal=2`,
    `UPDATE ${P}runs SET payload_json=json_set(payload_json,'$.activeAttemptId','unknown')`,
    `UPDATE ${P}run_attempts SET provider_thread_id='other'`,
    `UPDATE ${P}metadata SET last_sequence=0 WHERE projection_name='thread-projections'`,
    `UPDATE ${P}metadata SET last_sequence=3 WHERE projection_name='event-log-pruned-through'`,
    `INSERT INTO ${P}subagents VALUES ('${priorId}',NULL,NULL,'running')`,
    `INSERT INTO ${P}subagents VALUES ('foreign','provider',NULL,'running')`,
    `INSERT INTO ${P}provider_session_bindings VALUES ('session','${priorId}')`,
    `DELETE FROM ${P}provider_sessions`,
    `UPDATE ${P}provider_sessions SET status='running'`,
    `UPDATE ${P}provider_sessions SET payload_json=json_set(payload_json,'$.capabilities.sessions.supportsMultipleProviderThreadsPerSession',json('false'))`,
    `UPDATE ${P}runs SET payload_json=json_set(payload_json,'$.restartContinuationOfRunId','prior')`,
    `INSERT INTO provider_session_runtime VALUES ('${priorId}')`,
    `UPDATE ${P}turn_items SET payload_json=json_set(payload_json,'$.status','running') WHERE ordinal=1`,
    `UPDATE ${P}turn_items SET status='running' WHERE ordinal=1`,
    `INSERT INTO ${P}turn_items(thread_id,provider_thread_id,status) VALUES ('foreign','provider','running')`,
    `UPDATE ${P}turn_items SET payload_json=json_set(payload_json,'$.inputIntent','queued_turn') WHERE ordinal=1`,
    `UPDATE ${P}threads SET payload_json=json_set(payload_json,'$.pullRequests',json('[{"watch":{}}]'))`,
    `UPDATE ${P}threads SET payload_json=json_set(payload_json,'$.goal','active')`,
    `UPDATE ${P}nodes SET status='running'`,
    `UPDATE ${P}provider_turns SET status='running'`,
    `DROP TABLE ${P}subagents`,
    `DROP TABLE ${P}metadata`,
  ]) {
    const backup = readFileSync(t3 + "/userdata/statev2.sqlite")
    db.exec(sql)
    await blocked(sql)
    db.close()
    writeFileSync(t3 + "/userdata/statev2.sqlite", backup)
    db = new Database(t3 + "/userdata/statev2.sqlite")
  }
  db.exec(`INSERT INTO orchestration_events VALUES (3); UPDATE ${P}metadata SET last_sequence=3 WHERE projection_name='thread-projections'`)
  assert.equal(await check(), proof, "unrelated projected events do not change worker evidence")
  const restored = structuredClone(t)
  save("task", restored)
  assert.equal(await check(restored), proof)
  await blocked("obsolete task object")
  save("task", t)
  message = "different answer"
  await blocked("CLI message differs from independent transcript")
  message = "done"
  truncated = true
  await blocked("incomplete CLI transcript")
  truncated = false
  for (shown of [{ pendingBackgroundTasks: ["later"] }, { activeRunId: undefined }, { itemCount: 3 }, { activeRunId: "live" }, { pendingRequestCount: 1 }, { pendingQuestionRequestIds: ["ask"] },
    { queuedMessages: [{}] }, { pendingMessageCount: 1 }, { waitingForInput: true }, { pendingApprovalCount: 1 },
    { status: "running" }, { runCount: 2 }, { settled: false }, { projectId: "elsewhere" }, { branch: "other" },
    { resumable: true }, { pendingRequests: {} }, { updatedAt: row.createdAt }, { worktreePath: undefined }])
    await blocked(JSON.stringify(shown))
  shown = {}
  last = "wrong"
  await blocked("final message belongs to another run")
  last = row.latestRunId
  for (listing of [[], [row,row], [row, null], [row, { ...row, threadId: "another" }],
    [{ ...row, pendingBackgroundTasks: undefined }], [{ ...row, settledAt: undefined }], [{ ...row, pendingBackgroundTasks: ["later"] }],
    [{ ...row, waitingForInput: undefined }], [row, { ...row, threadId: "different", title: "other", branch: x.branch }]])
    await blocked(JSON.stringify(listing))
  listing = [row]
  for (const delta of [{ lookupReceipt: undefined }, { phase: "submit" as const }, { origin: "other" }, { key: "wrong" }]) {
    const part = { ...t, workerStart: { ...x, ...delta } }
    save("task", part)
    assert.equal(await check(part), undefined)
  }
  save("task", t)
  for (const other of [{ ...q, threads: [priorId] }, { ...q, wished: Date.parse(ended) },
    { ...q, lostTasks: [{ n: 1, title: "lost", brief: "", reasons: [], run: { thread: priorId, link: "", server: s.id, model: x.model, started: 1 } }] } as Kept]) {
    save("quest", other)
    assert.equal(await check(t, other), undefined)
  }
  save("quest", q)
  save("server", { ...s, ssh: "changed.invalid" })
  await blocked("replaced worker")
  save("server", { ...s, on: false })
  await blocked("offline worker")
  save("server", s)
  const sibling = { ...task, id: "second", n: 2 }
  for (const claim of [{ workerStart: x }, { parked: { thread: priorId } }, { parked: { thread: "other", branch: x.branch } }]) {
    save("task", { ...sibling, ...claim })
    await blocked("competing claim")
  }
  save("task", sibling)
  for (invalidate of ["thread list", "thread show", "@history"]) {
    current = true
    await blocked("intent changed during " + invalidate)
  }
  current = true
  invalidate = ""
  for (const sql of [
    "UPDATE projection_projects SET workspace_root='elsewhere'",
    "INSERT INTO projection_projects SELECT * FROM projection_projects",
    "UPDATE orchestration_v2_projection_runs SET status='queued'",
    `INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('${priorId}','pending')`,
    `INSERT INTO orchestration_v2_thread_launch_workflows(title,branch) VALUES(NULL,'${x.branch}')`,
    "INSERT INTO orchestration_v2_projection_threads(project_id,thread_id,title,deleted_at,archived_at,payload_json) SELECT project_id,'extra','other',NULL,NULL,json_set(payload_json,'$.id','extra','$.title','other','$.branch','different') FROM orchestration_v2_projection_threads",
  ]) {
    db.exec(sql)
    await blocked(sql)
    db.exec("DELETE FROM projection_projects; DELETE FROM orchestration_v2_projection_runtime_requests; DELETE FROM orchestration_v2_thread_launch_workflows; DELETE FROM orchestration_v2_projection_threads WHERE thread_id='extra'; UPDATE orchestration_v2_projection_runs SET status='completed'")
    db.run("INSERT INTO projection_projects VALUES ('checkout',?,NULL,NULL)", [root])
  }
  db.run("INSERT INTO orchestration_v2_projection_threads(project_id,thread_id,title,deleted_at,archived_at,payload_json) VALUES ('checkout','other','other',NULL,NULL,?)",
    [JSON.stringify({ ...detail, lineage: { parentThreadId: null }, id: "other", title: "other" })])
  listing = [row, { ...row, threadId: "other", title: "other" }]
  await blocked("second title hides a competing branch from the CLI listing")
  db.run("DELETE FROM orchestration_v2_projection_threads WHERE thread_id='other'")
  listing = [row]
  for (const sql of [
    "UPDATE orchestration_v2_projection_runs SET ordinal=2",
    "UPDATE orchestration_v2_projection_messages SET streaming=1",
    "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal=1",
    "UPDATE orchestration_v2_projection_run_attempts SET status='running'",
    `INSERT INTO orchestration_v2_effect_outbox VALUES ('${priorId}','pending')`,
    `INSERT INTO workflow_steps VALUES ('${priorId}')`,
    `INSERT INTO pending_settle_scripts VALUES ('${priorId}')`,
  ]) {
    db.exec(sql)
    await blocked(sql)
    db.exec("UPDATE orchestration_v2_projection_runs SET ordinal=1; UPDATE orchestration_v2_projection_messages SET streaming=0; UPDATE orchestration_v2_projection_run_attempts SET status='completed'; DELETE FROM orchestration_v2_effect_outbox; DELETE FROM workflow_steps; DELETE FROM pending_settle_scripts")
    if (sql.includes("turn_items")) seedItem(db, priorId, row.latestRunId, 1, ended)
  }
  // This CLI omits provider-created subagents without runs. The probe must
  // account for each missing row through a direct, independent show.
  const child = { ...detail, threadId: "thread:subagent:child", title: "Unrelated", branch: "ichor/q25-1-other",
    worktreePath: null, parentThreadId: "parent", status: "idle", runCount: 0, latestRunId: null, itemCount: 1 }
  db.run("INSERT INTO orchestration_v2_projection_threads(project_id,thread_id,title,deleted_at,archived_at,payload_json) VALUES ('checkout',?,?,NULL,NULL,?)",
    [child.threadId, child.title, JSON.stringify({ ...child, id: child.threadId, creationSource: "provider", createdBy: "agent",
      archivedAt: null, deletedAt: null, lineage: { relationshipToParent: "subagent", parentThreadId: "parent" } })])
  for (let i = 0; i < 2; i++) db.run("INSERT INTO orchestration_v2_projection_messages(thread_id,streaming) VALUES (?,0)", [child.threadId])
  db.run("INSERT INTO orchestration_v2_projection_turn_items(thread_id,run_id,ordinal,status) VALUES (?,NULL,1,'completed')", [child.threadId])
  mkdirSync(t3 + "/runtime/versions/fixture", { recursive: true })
  writeFileSync(t3 + "/userdata/server-runtime.json", JSON.stringify({ serverVersion: "fixture" }))
  const childShow = (pending: number) => writeFileSync(t3 + "/runtime/versions/fixture/t3",
    "#!/bin/sh\n[ \"$*\" = 'thread show thread:subagent:child --messages 1 --json' ] || exit 1\ncat <<'JSON'\n" +
    JSON.stringify({ error: null, thread: { ...child, pendingRequestCount: pending } }) + "\nJSON\n", { mode: 0o755 })
  childShow(1)
  await blocked("hidden provider child with pending work")
  childShow(0)
  const complete = await check()
  assert.ok(complete && complete !== proof, "the verified CLI omission is bound to the proof")
  db.run("INSERT INTO orchestration_v2_projection_runs(thread_id,ordinal) VALUES (?,1)", [child.threadId])
  await blocked("missing child with a run")
  for (const table of ["threads", "runs", "messages", "turn_items"])
    db.run("DELETE FROM orchestration_v2_projection_" + table + " WHERE thread_id=?", [child.threadId])
  mkdirSync(detail.worktreePath, { recursive: true })
  await blocked("retained checkout")
  rmSync(detail.worktreePath, { recursive: true })
  writeFileSync(root + "/edits", "untracked")
  await blocked("saved edits")
  rmSync(root + "/edits")
  git("remote", "set-url", "--push", "origin", url + ".other")
  await blocked("wrong push origin")
  git("config", "--unset-all", "remote.origin.pushurl")
  git("branch", x.branch)
  await blocked("local branch")
  git("branch", "-d", x.branch)
  renameSync(url, url + ".offline")
  await blocked("remote error is not absence")
  renameSync(url + ".offline", url)
  for (const ref of ["refs/heads/" + x.branch, "refs/heads/" + x.branch + "-parked", parkedRef({ thread: priorId })]) {
    git("push", "-q", url, "HEAD:" + ref)
    await blocked(ref)
    git("push", "-q", url, ":" + ref)
  }
  assert.equal(await check(), proof)
  assert.equal(get("task", t.id), t)
  // Keep the original branch in place, with a complete creation and fast-forward
  // before the wish. Only the separate, proven Delta handoff can use it.
  const initial = git("rev-parse", "HEAD").trim()
  git("branch", x.branch)
  git("commit", "-qm", "contained", "--allow-empty")
  const tip = git("rev-parse", "HEAD").trim()
  git("update-ref", "-m", "commit: contained", "refs/heads/" + x.branch, tip, initial)
  git("push", "-qu", "origin", "main")
  git("push", "-q", "origin", initial + ":refs/heads/" + source.branch, tip + ":refs/heads/ichor/q49")
  const log = root + "/.git/logs/refs/heads/" + x.branch
  let seconds = 1798263617
  const history = readFileSync(log, "utf8").replace(/> \d+ [+-]\d{4}/g, () => "> " + (seconds += 50) + " +0000")
  writeFileSync(log, history)
  await blocked("historical ref alone cannot authorize a retry")
  save("server", { ...s, id: source.server, ssh: "delta.invalid" })
  const author: KeptTask = { ...sibling, n: 3, role: "builder", state: "done", run: source,
    result: "saved", commit: initial, proved: initial }
  save("task", author)
  const quest: Kept = { ...q, commit: tip, threads: [source.thread],
    agents: [{ ...source, role: "builder", state: "done", n: 3 }] }
  save("quest", quest)
  const repair: KeptTask = { ...t, wordsAt: 0, parked: { thread: source.thread, branch: source.branch,
    from: source.server, said, unsentRepair: true } }
  save("task", repair)
  const inspect = () => check(repair, quest)
  const retained = await inspect()
  assert.match(retained ?? "", /^[a-f0-9]{64}$/, "verified parked repair and retained historical branch")
  const { queueCollision } = await import("../../src/engine/collision-retry.ts")
  assert.equal(await queueCollision(p, quest, repair, x, () => true), true)
  const restart = structuredClone(get("task", t.id) as KeptTask)
  assert.equal(restart.branchRetry, 1)
  assert.equal(restart.workerRepairs?.count, 1)
  save("task", restart)
  assert.equal(await historicalCollision(s, p, quest, restart, restart.collisionRetry!.original, () => true), retained)
  save("task", repair)
  const { auditRepair } = await import("../repair-collision-audit.ts")
  const reports: string[] = []
  const audit = (refresh = async () => {}) => auditRepair(["--project", p.id, "--quest", String(q.n), "--task", String(t.n)],
    refresh, line => reports.push(line))
  const snapshot = () => [JSON.stringify([get("quest", q.id), get("task", t.id), get("task", author.id)]),
    git("show-ref"), readFileSync(log, "utf8"), readFileSync(t3 + "/userdata/statev2.sqlite")]
  const saved = snapshot()
  assert.equal(await audit(), 0, reports.join("\n"))
  assert.deepEqual(snapshot(), saved)
  assert.equal(JSON.parse(reports[0]!).blocked, null)
  assert(!reports[0]!.includes(x.token) && !reports[0]!.includes(x.title) && !reports[0]!.includes(said))
  const passed: string[] = JSON.parse(reports[0]!).passed
  for (const stage of ["pending", "processes", "ownership"]) assert.equal(passed.filter(g => g === stage).length, 2)
  assert.equal(passed.at(-1), "freshness")
  setProvider(JSON.stringify({ ...provider, pendingBackgroundTasks: [{ taskId: "private-task" }] }))
  const pending = snapshot()
  assert.equal(await audit(), 1)
  assert.equal(JSON.parse(reports.at(-1)!).blocked, "pending")
  assert.deepEqual(snapshot(), pending)
  setProvider(omitted)
  let observations = 0, afterChange = snapshot()
  assert.equal(await audit(async () => {
    if (++observations === 2) {
      db.exec(`UPDATE ${P}turn_items SET payload_json=json_set(payload_json,'$.title','private-change') WHERE ordinal=1`)
      afterChange = snapshot()
    }
  }), 1)
  assert.equal(JSON.parse(reports.at(-1)!).blocked, "freshness")
  assert.deepEqual(snapshot(), afterChange)
  for (const line of reports) for (const secret of [x.token, x.title, said, "private-task", "private-change", "appThreadId"])
    assert.ok(!line.includes(secret))
  db.exec(`DELETE FROM ${P}turn_items WHERE ordinal=1`)
  seedItem(db, priorId, row.latestRunId, 1, ended)
  db.close()
  assert.equal(await inspect(), retained)
  writeFileSync(log, history.replace("1798263667", "1798263666"))
  const changed = await inspect()
  assert.ok(changed && changed !== retained, "a different complete history changes the fingerprint")
  for (const bad of [history.slice(history.indexOf("\n") + 1), history.slice(0, history.indexOf("\n") + 1),
    history.replace("1798263717", String(Math.floor(quest.wished! / 1000))), history.replace(initial + " " + tip, tip + " " + tip),
    history + "broken\n"]) {
    writeFileSync(log, bad)
    assert.equal(await inspect(), undefined)
  }
  renameSync(log, log + ".missing")
  assert.equal(await audit(), 1)
  assert.equal(JSON.parse(reports.at(-1)!).blocked, "history")
  renameSync(log + ".missing", log)
  writeFileSync(log, history)
  git("update-ref", "refs/remotes/origin/main", initial)
  assert.equal(await inspect(), undefined, "stale tracking main")
  git("update-ref", "refs/remotes/origin/main", tip)
  for (const ref of ["refs/heads/" + x.branch, "refs/heads/ichor/q49-11-other", parkedRef(source)]) {
    git("push", "-q", url, "HEAD:" + ref)
    assert.equal(await inspect(), undefined, ref)
    git("push", "-q", url, ":" + ref)
  }
  const attached = t3 + "/worktrees/p/disguised"
  git("worktree", "add", "-q", attached, x.branch)
  assert.equal(await inspect(), undefined, "attached under unrelated directory name")
  git("worktree", "remove", attached)
  const other = t3 + "/worktrees/p/unrelated"
  git("worktree", "add", "-q", "-b", "unrelated", other)
  assert.equal(await inspect(), retained)
  writeFileSync(other + "/.git", "gitdir: /wrong\n")
  assert.equal(await inspect(), undefined, "conflicting checkout metadata")
  writeFileSync(other + "/.git", "gitdir: " + root + "/.git/worktrees/unrelated\n")
  for (const folder of ["p", "checkout"]) {
    const residual = t3 + "/worktrees/" + folder + "/ichor-q49-11-other-leftover"
    mkdirSync(residual, { recursive: true })
    assert.equal(await inspect(), undefined)
    rmSync(residual, { recursive: true })
  }
  save("task", { ...author, parked: { thread: priorId } } as KeptTask)
  assert.equal(await inspect(), undefined)
  save("task", author)
  assert.equal(await inspect(), retained)
  console.log("Retained branch, Delta provenance, restart and read-only audit verified against isolated Git and SQLite.")
  assert.deepEqual(unexpected, [])
  console.log("Husk 26 Dec 06:03 before 27 Dec 23:48: ordinary lookup uncertain, independent historical evidence stable across concurrent and restored reads.")
  console.log("Incomplete, active, claimed, conflicting, changed and unavailable evidence stayed protected.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
}

// Kept in the single test file copied onto the before revision. Both the
// isolated audit and the parked dispatch use this exact serialized shape.
const projection = "orchestration_v2_projection_"
if (import.meta.main) await main()

function seedItem(db: Database, threadId: string, runId: string, ordinal: number, completedAt: string) {
  const id = "item-" + ordinal, type = ordinal === 1 ? "command_execution" : "assistant_message"
  db.run(`INSERT INTO ${projection}turn_items VALUES (?,?,?,?,'completed',?,'root','provider','turn',?)`,
    [id, threadId, runId, ordinal, type, JSON.stringify({ id, threadId, runId, ordinal, status: "completed", type,
      nodeId: "root", providerThreadId: "provider", providerTurnId: "turn", completedAt })])
}

export function seedActivity(db: Database, threadId: string, runId: string, requestedAt: string, completedAt: string) {
  const P = projection
  db.exec(`CREATE TABLE orchestration_events(sequence);
    INSERT INTO orchestration_events VALUES (2);
    CREATE TABLE ${P}metadata(projection_name,schema_version,last_sequence);
    INSERT INTO ${P}metadata VALUES ('thread-projections',2,2),('event-log-pruned-through',2,1);
    ALTER TABLE ${P}threads ADD COLUMN active_provider_thread_id;
    ALTER TABLE ${P}threads ADD COLUMN provider_instance_id;
    CREATE TABLE ${P}runs(thread_id,status,run_id,ordinal,requested_at,completed_at,provider_thread_id,provider_instance_id,payload_json);
    CREATE TABLE ${P}run_attempts(thread_id,run_id,attempt_ordinal,status,attempt_id,root_node_id,provider_thread_id,provider_instance_id,payload_json);
    CREATE TABLE ${P}turn_items(turn_item_id,thread_id,run_id,ordinal,status,type,node_id,provider_thread_id,provider_turn_id,payload_json);
    CREATE TABLE ${P}provider_threads(provider_thread_id,thread_id,provider_instance_id,driver,provider_session_id,owner_node_id,status,updated_at,first_run_ordinal,last_run_ordinal,payload_json);
    CREATE TABLE ${P}provider_sessions(provider_session_id,thread_id,driver,provider_instance_id,status,payload_json);
    CREATE TABLE ${P}provider_session_bindings(provider_session_id,thread_id);
    CREATE TABLE ${P}subagents(thread_id,provider_thread_id,child_thread_id,status);
    CREATE TABLE ${P}nodes(thread_id,node_id,run_id,provider_thread_id,provider_turn_id,status,payload_json);
    CREATE TABLE ${P}provider_turns(thread_id,provider_turn_id,provider_thread_id,node_id,run_attempt_id,status,payload_json);
    CREATE TABLE provider_session_runtime(thread_id);
    CREATE TABLE projection_thread_sessions(thread_id);`)
  db.run(`UPDATE ${P}threads SET active_provider_thread_id='provider',provider_instance_id='codex',
    payload_json=json_set(payload_json,'$.activeProviderThreadId','provider','$.providerInstanceId','codex',
      '$.pullRequests',json('[]')) WHERE thread_id=?`, [threadId])
  const provider = { id: "provider", appThreadId: threadId, providerInstanceId: "codex", driver: "codex",
    providerSessionId: "session", ownerNodeId: null, status: "idle", updatedAt: completedAt, firstRunOrdinal: 1, lastRunOrdinal: 1 }
  db.run(`INSERT INTO ${P}provider_threads VALUES ('provider',?,'codex','codex','session',NULL,'idle',?,1,1,?)`,
    [threadId, completedAt, JSON.stringify(provider)])
  // A shared ready session can remain attached to other workers on Husk.
  db.run(`INSERT INTO ${P}provider_sessions VALUES ('session','foreign','codex','codex','ready',?)`,
    [JSON.stringify({ id: "session", driver: "codex", providerInstanceId: "codex", status: "ready",
      capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: true } } })])
  db.exec(`INSERT INTO ${P}provider_session_bindings VALUES ('session','foreign')`)
  const common = { rootNodeId: "root", providerInstanceId: "codex", providerThreadId: "provider", status: "completed" }
  db.run(`INSERT INTO ${P}runs VALUES (?,'completed',?,1,?,?,'provider','codex',?)`, [threadId, runId, requestedAt, completedAt,
    JSON.stringify({ ...common, id: runId, threadId, activeAttemptId: "attempt", ordinal: 1, requestedAt, completedAt })])
  db.run(`INSERT INTO ${P}run_attempts VALUES (?,?,1,'completed','attempt','root','provider','codex',?)`,
    [threadId, runId, JSON.stringify({ ...common, id: "attempt", runId, attemptOrdinal: 1 })])
  db.run(`INSERT INTO ${P}nodes VALUES (?,'root',?,NULL,NULL,'completed',?)`,
    [threadId, runId, JSON.stringify({ id: "root", threadId, runId, status: "completed", providerThreadId: "provider", providerTurnId: null })])
  db.run(`INSERT INTO ${P}provider_turns VALUES (?,'turn','provider','root','attempt','completed',?)`, [threadId,
    JSON.stringify({ id: "turn", providerThreadId: "provider", nodeId: "root", runAttemptId: "attempt", status: "completed" })])
  for (let i = 1; i <= 16; i++) seedItem(db, threadId, runId, i, completedAt)
  return provider
}
