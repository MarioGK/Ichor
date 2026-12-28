/** Detached shared-check repair. Each phase opens the same fake store in a new process. */
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2]
const home = phase ? process.argv[3]! : mkdtempSync("/tmp/ichor-parked-repair-")
const root = home + "/ichor/projects/demo", url = home + "/origin.git", sends = home + "/sends"
const t3 = home + "/.t3", projection = t3 + "/userdata/statev2.sqlite"
const deltaHome = home + "/delta", deltaRoot = deltaHome + "/ichor/projects/demo"
const deltaT3 = deltaHome + "/.t3", deltaWork = deltaT3 + "/worktrees/demo/delta-source"
const deltaProjection = deltaT3 + "/userdata/statev2.sqlite"
const base = "ichor/q100", source = base + "-3-1j7ux", branch = base + "-11-" + Bun.hash("1 ").toString(36).slice(0, 5)
const delta = "mcp:00000000-0000-4000-8000-000000000003", old = "mcp:00000000-0000-4000-8000-000000000011"
const gitEnv = { ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" }
function dated(date: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...gitEnv,
    ...(date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) } }).trim()
}
const git = (...args: string[]) => dated("", ...args)
const proof: Kept["proofs"] = [{ id: "shared", state: "bad", n: 3, what: { run: "bun check-skill.ts", why: "Check saved skill" } }]
const problem = "$ bun check-skill.ts\nSaved skill does not reopen"
const parked = { from: "delta", thread: delta, branch: source, unsentRepair: true as const,
  said: JSON.stringify({ done: true, result: "Saved the skill" }) }
if (!phase) {
  const store = fakeTs()
  try {
    mkdirSync(root, { recursive: true })
    git("init", "-q", "--object-format=sha256", "-b", "main", "--bare", url)
    git("init", "-q", "--object-format=sha256", "-b", "main")
    git("remote", "add", "origin", url)
    function commit(date: string, file: string) {
      writeFileSync(root + "/" + file, file + " edits\n")
      git("add", file)
      dated(date, "commit", "-qm", file)
    }
    commit("2026-12-25T12:00:00Z", "initial")
    dated("2026-12-26T05:41:07Z", "switch", "-qc", branch)
    commit("2026-12-26T05:41:57Z", "historical")
    git("switch", "-q", "main")
    dated("2026-12-26T06:04:00Z", "merge", "--ff-only", "-q", branch)
    commit("2026-12-26T06:05:00Z", "later")
    git("push", "-q", "origin", "main")
    git("switch", "-q", "--detach")
    commit("2026-12-27T23:55:00Z", "skill")
    git("push", "-q", "origin", "HEAD:refs/heads/" + source)
    commit("2026-12-28T00:10:00Z", "joined")
    git("push", "-q", "origin", "HEAD:refs/heads/" + base)
    git("switch", "-q", "main")
    git("clone", "-q", url, deltaRoot)
    git("-C", deltaRoot, "worktree", "add", "-q", "-b", source, deltaWork, "origin/" + source)
    git("worktree", "add", "-q", "-b", "ichor/q25-1-11oab", t3 + "/worktrees/demo/ichor-q25-1-11oab-fedcba9876543210", "main~2")
    const log = root + "/.git/logs/refs/heads/" + branch
    const evidence = () => [git("show-ref"), git("ls-remote", "--refs", "origin"), git("worktree", "list", "--porcelain"),
      git("-C", deltaRoot, "show-ref"), git("-C", deltaWork, "rev-parse", "HEAD"), git("-C", deltaWork, "status", "--porcelain"),
      readFileSync(deltaWork + "/skill", "utf8"), readFileSync(log, "utf8"), git("show", "origin/" + source + ":skill"), readFileSync(root + "/historical", "utf8")]
    const before = evidence()
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map(line => line.split("\t")[0]!.split(" ").at(-2)),
      ["1798263667", "1798263717"])
    git("merge-base", "--is-ancestor", branch, "origin/main")
    git("merge-base", "--is-ancestor", "origin/" + source, "origin/" + base)
    assert.equal(git("ls-remote", "origin", "refs/heads/" + branch), "")
    writeFileSync(sends, "")
    const child = async (name: string, code = 0, db = store) => {
      const proc = Bun.spawn([process.execPath, import.meta.path, name, home], { stdout: "inherit", stderr: "inherit",
        env: { ...gitEnv, ...db.env, ICHOR_HOME: home, ICHOR_TEST: "1" } })
      assert.equal(await proc.exited, code, name)
    }
    const read = () => store.get<KeptTask>("task", "q-11")!
    const readLimit = (db: typeof store) => db.get<KeptTask>("task", "q-11")!
    const author = () => store.get<KeptTask>("task", "q-3")!
    const quest = () => store.get<Kept>("quest", "q")!
    await child("seed")
    const original = read(), initialQuest = quest(), completed = author(), history = readFileSync(projection)
    const sourceHistory = readFileSync(deltaProjection)
    await child("queue")
    assert.equal(read().workerStart, undefined, "Proven unsent parked repair remains waiting on the historical Husk worker")
    assert.deepEqual(read().collisionRetry?.original, original.workerStart)
    assert.equal(read().collisionRetry?.count, 1)
    assert.equal(read().branchRetry, 1)
    assert.equal(read().workerRepairs?.count, 1)
    assert.deepEqual(read().parked, parked)
    assert.equal(read().tries, 0)
    assert.equal(readFileSync(sends, "utf8"), "")
    const unsafe = fakeTs()
    try {
      unsafe.seed("quest", initialQuest)
      unsafe.seed("task", completed)
      unsafe.seed("task", original)
      await child("blocked", 0, unsafe)
    } finally {
      await unsafe.close()
    }
    await child("launch", 42)
    const submitted = read().workerStart!
    assert.equal(submitted.phase, "submit")
    assert.notEqual(submitted.token, original.workerStart!.token)
    assert.notEqual(submitted.key, original.workerStart!.key)
    assert.equal(submitted.key, read().workerRepairs?.key)
    assert.deepEqual(read().collisionRetry?.original, original.workerStart)
    assert.equal(read().tries, 0)
    await child("invisible")
    assert.deepEqual(read().workerStart, submitted)
    assert.equal(read().tries, 0)
    await child("visible")
    await child("adopted")
    assert.equal(read().run?.thread, "fresh")
    assert.notEqual(read().run?.thread, old)
    assert.equal(read().run?.from, "delta")
    assert.equal(read().run?.branch, submitted.branch)
    assert.equal(read().tries, 1)
    assert.equal(read().providerRecovery?.attempts, 1)
    assert.equal(read().workerStart, undefined)
    assert.equal(read().collisionRetry, undefined)
    assert.equal(read().brief, original.brief)
    assert.equal(read().why, original.why)
    assert.equal(read().done_means, original.done_means)
    assert.deepEqual(read().files, original.files)
    assert.equal(read().tested, original.tested)
    assert.equal(read().wordsAt, original.wordsAt)
    assert.deepEqual(quest().threads, [delta, "fresh"])
    assert.equal(quest().events?.filter(e => e.n === 11 && e.what === "begun").length, 1)
    assert.deepEqual(quest().proofs, initialQuest.proofs)
    assert.deepEqual(quest().proofs, proof)
    assert.deepEqual(author(), completed)
    assert.deepEqual(evidence(), before)
    assert.deepEqual(readFileSync(projection), history)
    assert.deepEqual(readFileSync(deltaProjection), sourceHistory)
    assert.equal(readFileSync(sends, "utf8"), submitted.branch + "\n")

    writeFileSync(sends, "")
    const limitStore = fakeTs()
    try {
      limitStore.seed("quest", initialQuest)
      limitStore.seed("task", completed)
      limitStore.seed("task", { ...original, workerRepairs: { key: original.workerStart!.key, count: 2 } })
      await child("limit", 0, limitStore)
      assert.equal(readLimit(limitStore).workerStart, undefined)
      assert.equal(readLimit(limitStore).workerRepairs?.count, 3)
      assert.equal(readLimit(limitStore).collisionRetry?.count, 3)
      assert.equal(readLimit(limitStore).tries, 0)
      assert.equal(readFileSync(sends, "utf8"), "")
      await child("limit-check", 0, limitStore)
      await child("limit-restart", 42, limitStore)
      assert.equal(readLimit(limitStore).workerStart?.phase, "submit")
      assert.equal(readLimit(limitStore).workerStart?.branch, target)
      assert.equal(readLimit(limitStore).workerRepairs?.count, 3)
      assert.equal(readLimit(limitStore).collisionRetry?.count, 3)
      assert.equal(readLimit(limitStore).tries, 0)
      assert.equal(readFileSync(sends, "utf8"), target + "\n")
    } finally { await limitStore.close() }
    writeFileSync(sends, "")
    const exhaustStore = fakeTs()
    try {
      exhaustStore.seed("quest", initialQuest)
      exhaustStore.seed("task", completed)
      exhaustStore.seed("task", { ...original, workerRepairs: { key: original.workerStart!.key, count: 3 } })
      const exhausted = readLimit(exhaustStore)
      await child("exhaust", 0, exhaustStore)
      assert.deepEqual(readLimit(exhaustStore), exhausted)
      await child("exhaust", 0, exhaustStore)
      assert.deepEqual(readLimit(exhaustStore), exhausted)
      assert.equal(readFileSync(sends, "utf8"), "")
    } finally { await exhaustStore.close() }
    assert.deepEqual(readFileSync(projection), history)
    assert.deepEqual(readFileSync(deltaProjection), sourceHistory)
    assert.deepEqual(evidence(), before)
    console.log("Parked repair: 0 unsafe sends, 1 fresh send, 1 adoption, 1 recovery, 1 try. Proof, Delta work, Husk thread, refs and reflog unchanged.")
  } finally {
    await store.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

delete process.env.TS_KEY_FILE
await import("../../src/quests.ts")
const { get, save, remove, openStore, confirmWrite } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { attemptKey, recoverWorker } = await import("../../src/engine/worker-start.ts")
const { lookupReceipt, originOf } = await import("../../src/engine/legacy-start.ts")
const { taskBranch } = await import("../../src/engine/kept.ts")
await openStore()
const model = "codex/gpt-6.3-astra:medium"
const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "only", servers: ["husk"], push: "ask",
  models: { party: model, leader: model, judge: model, helper: model, god: model } })
const s = save("server", { id: "husk", on: true, ssh: "husk.invalid", agent: { joined: 1798317924148, connected: true },
  load: { at: Date.now(), online: true, cores: 8, freeGb: 8, totalGb: 16, diskGb: 100, load1: 0 } })
save("server", { ...s, id: "delta", ssh: "delta.invalid" })
const run = { server: "delta", thread: delta, branch: source, link: "delta-link", started: 1798415583841,
  ended: 1798415760589, heard: 1, model: "antigravity/gemini-helium:medium" }
const initial: Kept = { id: "q", n: 100, project: p.id, state: "working", round: 5, starts: 1,
  at: 1798415354342, began: 1798415354342, wished: 1798415326563, goal: "Save a skill", title: "Save a skill", words: ["Make skill"],
  threads: [delta], agents: [{ ...run, n: 3, role: "builder", state: "done" }], proofs: proof, commit: git("rev-parse", "origin/" + base),
  events: [{ what: "step", n: 11, step: "branch", at: 1798423518966 }, { what: "step", n: 11, step: "start", at: 1798423529106 }] }
const q = (get("quest", initial.id) ?? save("quest", initial)) as Kept
const commit = git("rev-parse", "origin/" + source)
const owner: KeptTask = { id: "q-3", quest: q.id, n: 3, title: "Save", role: "builder", brief: "Save", tries: 1,
  state: "done", after: [], run, result: "Saved the skill", commit, proved: commit }
const task: KeptTask = { id: "q-11", quest: q.id, n: 11, title: "Repair failing proof", brief: "- " + problem, role: "repair",
  done_means: "Each of these is fixed and the checks pass.", files: ["skill"], why: problem, tested: true,
  wordsAt: 1, tries: 0, after: [], state: "waiting", parked }
const read = () => get("task", task.id) as KeptTask
const step = () => taskStep(q.id, task.id)
const target = taskBranch(base, q, { ...task, branchRetry: 1 })
const x: WorkerStart = { server: s.id, title: "[Q100][T11][REPAIR] Repair failing proof", branch, base: "origin/" + base, had: 1,
  key: attemptKey(q, task), token: (1798423529200).toString(16).padStart(12, "0") + "abcdef123456",
  fields: { model, modelSource: "automatic", modelWhy: "Available" }, here: "Husk", model, phase: "lookup", origin: originOf(s, p) }
x.lookupReceipt = lookupReceipt(x)

const projectId = "00000000-0000-4000-8000-000000000100"
const createdAt = "2026-12-26T05:41:06.161Z", updatedAt = "2026-12-26T06:03:00.246Z"
const latestRunId = "run:thread:" + encodeURIComponent(old) + ":ordinal:1"
const common = { threadId: old, projectId, title: x.title, link: "old-link", status: "completed", settled: true,
  createdAt, updatedAt, settledAt: updatedAt, latestRunId, parentThreadId: null, itemCount: 16, snoozed: false }
const listed = { ...common, pinned: false, waitingForInput: false, blockedOnThreadWait: false, pendingBackgroundTasks: [] }
const shown = { ...common, branch, worktreePath: t3 + "/worktrees/demo/" + branch.replace("/", "-") + "-0123456789abcdef",
  activeRunId: null, runCount: 1, pendingRequestCount: 0, archived: false }
const providerThreadId = "provider-thread:4fQ2m8xK9pL1sV7nW3cZ0A"
const providerSessionId = "provider-session:provider-instance:codex:shared"
const providerNativeId = "0f6e0d4c-2b8a-4f7e-9f7c-4a3b2d1e0c9a"
const providerTurnId = "provider-turn:provider:codex:native-turn:turn%3Afixture%3A1"
const rootNodeId = "node:run:" + encodeURIComponent(latestRunId) + ":root"
const attemptId = "run-attempt:run:" + encodeURIComponent(latestRunId) + ":attempt:1"
const providerPayload = (pending?: unknown) => {
  const payload: Record<string, unknown> = {
    id: providerThreadId, driver: "codex", providerInstanceId: "codex", providerSessionId,
    appThreadId: old, ownerNodeId: null,
    nativeThreadRef: { driver: "codex", nativeId: providerNativeId, strength: "strong" },
    nativeConversationHeadRef: null, status: "idle", firstRunOrdinal: 1, lastRunOrdinal: 1,
    handoffIds: [], forkedFrom: null, createdAt: "2026-12-26T05:41:06.164Z", updatedAt,
  }
  if (pending !== undefined) payload.pendingBackgroundTasks = pending
  return payload
}
const messages = ["user", "assistant", "assistant"].map((role, i) => ({
  id: "message-" + i, role, runId: latestRunId, threadId: old, text: ["Request", "Checking", "Historical result"][i]!,
  streaming: false, createdAt: "2026-12-26T05:4" + (i === 2 ? "2:01.668Z" : "1:0" + (7 + i) + ".000Z"),
  updatedAt: "2026-12-26T05:42:03.252Z" }))
const hidden = [59, 15].map((itemCount, i) => ({
  worktreePath: i ? null : t3 + "/worktrees/demo/ichor-q25-1-11oab-fedcba9876543210",
  threadId: "thread:subagent:fixture-" + i, projectId, title: "Earlier helper " + i, status: "idle",
  branch: "ichor/q25-1-" + (i ? "1ykpr" : "11oab"), settled: true, createdAt: "2026-12-25T15:25:21.530Z",
  updatedAt: "2026-12-25T15:31:00.939Z", settledAt: "2026-12-25T15:31:00.939Z", parentThreadId: "prior-parent",
  activeRunId: null, latestRunId: null, runCount: 0, pendingRequestCount: 0, itemCount, archived: false, snoozed: false }))
const T = "orchestration_v2_projection_"
function seedProjection() {
  mkdirSync(t3 + "/userdata", { recursive: true })
  mkdirSync(t3 + "/worktrees/demo", { recursive: true })
  // The independent Python inventory asks the worker CLI for omitted rows directly.
  const bin = t3 + "/runtime/versions/fixture"
  mkdirSync(bin, { recursive: true })
  writeFileSync(t3 + "/userdata/server-runtime.json", JSON.stringify({ serverVersion: "fixture" }))
  writeFileSync(bin + "/t3", ["#!/bin/sh", ...hidden.map(h =>
    `if [ "$*" = 'thread show ${h.threadId} --messages 1 --json' ]; then
cat <<'JSON'
` +
    JSON.stringify({ thread: h, error: null, messages: [{ role: "assistant", text: "Checking", runId: null }] }) +
    "\nJSON\nexit 0\nfi"), "exit 1", ""].join("\n"), { mode: 0o755 })
  const db = new Database(projection)
  db.exec(`
    CREATE TABLE projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,deleted_at,default_model_selection_json,default_thread_env_mode,favicon_path,auto_pull,project_icon_json,pinned_at,archived_at,has_custom_title,tracked_folders_json);
    CREATE TABLE ${T}threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,active_provider_thread_id,created_at,updated_at,archived_at,deleted_at,payload_json,provider_instance_id,fork_run_ids_json);
    CREATE TABLE orchestration_v2_thread_launch_workflows(command_id,thread_id,project_id,status,title,worktree_path,branch,setup_committed,thread_committed,message_committed,last_error,created_at,updated_at);
    CREATE TABLE ${T}runs(run_id,thread_id,ordinal,provider,provider_thread_id,status,requested_at,completed_at,payload_json,provider_instance_id,model_anchor);
    CREATE TABLE ${T}run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,provider_turn_id,status,payload_json,provider_instance_id);
    CREATE TABLE ${T}runtime_requests(runtime_request_id,thread_id,node_id,provider_turn_id,kind,status,created_at,resolved_at,payload_json);
    CREATE TABLE ${T}provider_threads(provider_thread_id,thread_id,owner_node_id,provider,provider_session_id,status,first_run_ordinal,last_run_ordinal,updated_at,payload_json,driver,provider_instance_id);
    CREATE TABLE ${T}provider_sessions(provider_session_id,thread_id,provider,status,model,updated_at,payload_json,driver,provider_instance_id);
    CREATE TABLE ${T}provider_turns(provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,completed_at,payload_json);
    CREATE TABLE ${T}provider_session_bindings(provider_session_id,thread_id);
    CREATE TABLE ${T}subagents(subagent_id,thread_id,run_id,parent_node_id,provider,provider_thread_id,child_thread_id,origin,status,started_at,completed_at,updated_at,payload_json,driver,provider_instance_id,completion_delivery_state);
    CREATE TABLE ${T}messages(message_id,thread_id,run_id,node_id,role,streaming,created_at,updated_at,payload_json,search_text,cjk_bigrams);
    CREATE TABLE ${T}turn_items(turn_item_id,thread_id,run_id,node_id,provider_thread_id,provider_turn_id,parent_item_id,ordinal,type,status,updated_at,payload_json,inline_work_output);
    CREATE TABLE ${T}thread_item_counts(thread_id,item_count);
    CREATE TABLE ${T}turn_item_counts(thread_id,run_key,item_count);
    CREATE TABLE ${T}turn_item_ordinal_buckets(thread_id,level,bucket,item_count);
    CREATE TABLE ${T}checkpoint_scopes(scope_id,thread_id,run_id,node_id,parent_scope_id,provider_thread_id,kind,ordinal_within_parent,advances_app_run_count,created_at,payload_json);
    CREATE TABLE ${T}checkpoints(checkpoint_id,thread_id,scope_id,run_id,node_id,parent_checkpoint_id,ordinal_within_scope,app_run_ordinal,status,captured_at,payload_json);
    CREATE TABLE ${T}nodes(node_id,thread_id,run_id,parent_node_id,root_node_id,kind,status,provider_thread_id,provider_turn_id,runtime_request_id,checkpoint_scope_id,started_at,completed_at,payload_json);
    CREATE TABLE ${T}metadata(projection_name,schema_version,last_sequence,updated_at);
    CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,causation_event_id,correlation_id,actor_kind,payload_json,metadata_json,application_event_version);
    CREATE TABLE orchestration_v2_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,event_id,command_id,thread_id,run_id,node_id,provider,raw_event_id,event_type,occurred_at,payload_json,driver,provider_instance_id);
    CREATE TABLE projection_thread_pull_requests(thread_id,host,repository,number,url,source,linked_at,snapshot_json,stack_json);
    CREATE TABLE orchestration_v2_effect_outbox(effect_id,command_id,thread_id,effect_type,payload_json,status,attempt_count,available_at,lease_owner,lease_expires_at,created_at,updated_at,completed_at,last_error,deleted_thread_cleanup);
    CREATE TABLE pending_settle_scripts(thread_id,settled_at);
    CREATE TABLE workflow_steps(thread_id,status);
    CREATE TABLE projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at,attachments_json,context_json);
  `)
  db.run("INSERT INTO projection_projects(project_id,workspace_root,deleted_at,archived_at) VALUES (?,?,NULL,NULL)", [projectId, root])
  for (const row of [shown, ...hidden]) {
    const { threadId, title, createdAt, updatedAt, settledAt, branch, itemCount } = row
    const payload = { id: threadId, title, projectId, createdAt, updatedAt, settledAt, branch,
      creationSource: row.parentThreadId ? "provider" : "mcp", createdBy: "agent",
      worktreePath: row.worktreePath, providerInstanceId: "codex", runtimeMode: "approval-required",
      interactionMode: "default", modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
      activeProviderThreadId: threadId === old ? providerThreadId : null, pullRequests: [],
      branchPullRequest: null, linkedPullRequest: null, settledOverride: null, unsettledAt: null,
      snoozedUntil: null, forkedFrom: null,
      lineage: { parentThreadId: row.parentThreadId,
        relationshipToParent: row.parentThreadId ? "subagent" : null, rootThreadId: row.parentThreadId ?? threadId }, pinnedAt: null, snoozedAt: null, archivedAt: null, deletedAt: null }
    db.run(`INSERT INTO ${T}threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,active_provider_thread_id,created_at,updated_at,archived_at,deleted_at,payload_json,provider_instance_id,fork_run_ids_json) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,NULL)`,
      [threadId, projectId, title, "codex", "approval-required", "default",
        threadId === old ? providerThreadId : null, createdAt, updatedAt, JSON.stringify(payload), "codex"])
    db.run(`INSERT INTO ${T}thread_item_counts VALUES (?,?)`, [threadId, itemCount])
    for (let i = 1; i <= itemCount; i++) {
      const type = i === 1 ? "user_message" : i === itemCount ? "assistant_message" : "command_execution"
      const itemPayload = { id: `${threadId}:item:${i}`, threadId, runId: row.latestRunId ?? null,
        nodeId: threadId === old ? rootNodeId : null, ordinal: i, status: "completed", type,
        updatedAt: row.updatedAt, ...(type === "assistant_message" ? { text: "Historical result", streaming: false } :
          type === "command_execution" ? { input: "true", output: "ok", exitCode: 0 } : { text: "Request" }) }
      db.run(`INSERT INTO ${T}turn_items(turn_item_id,thread_id,run_id,node_id,provider_thread_id,provider_turn_id,parent_item_id,ordinal,type,status,updated_at,payload_json,inline_work_output) VALUES (?,?,?,?,?,?,NULL,?,?,?,?,?,0)`,
        [`${threadId}:item:${i}`, threadId, row.latestRunId ?? null, threadId === old ? rootNodeId : null,
          threadId === old ? providerThreadId : null, threadId === old ? providerTurnId : null, i,
          type, "completed", row.updatedAt, JSON.stringify(itemPayload)])
    }
    for (const msg of messages.slice(0, threadId === old ? 3 : 2)) {
      const copy = threadId === old ? msg : { ...msg, id: threadId + msg.id, threadId, runId: null, createdAt, updatedAt }
      db.run(`INSERT INTO ${T}messages(message_id,thread_id,run_id,node_id,role,streaming,created_at,updated_at,payload_json) VALUES (?,?,?,?,?,0,?,?,?)`,
        [copy.id, threadId, copy.runId, threadId === old ? rootNodeId : null, copy.role,
          copy.createdAt, copy.updatedAt, JSON.stringify(copy)])
    }
  }
  const requested = "2026-12-26T05:41:06.164Z", ended = "2026-12-26T05:42:03.342Z"
  db.run(`INSERT INTO ${T}provider_sessions VALUES (?,?,?,?,?,?,?,?,?)`,
    [providerSessionId, old, "codex", "stopped", "gpt-6-astra", updatedAt,
      JSON.stringify({ id: providerSessionId, driver: "codex", providerInstanceId: "codex", status: "stopped",
        cwd: root, model: "gpt-6-astra", createdAt, updatedAt }), "codex", "codex"])
  db.run(`INSERT INTO ${T}provider_session_bindings VALUES (?,?)`, [providerSessionId, old])
  db.run(`INSERT INTO ${T}runs(run_id,thread_id,ordinal,provider,provider_thread_id,status,requested_at,completed_at,payload_json,provider_instance_id,model_anchor) VALUES (?,?,1,?,?,?,?,?,?,?,0)`,
    [latestRunId, old, "codex", providerThreadId, "completed", requested, ended,
      JSON.stringify({ id: latestRunId, threadId: old, ordinal: 1, provider: "codex",
        providerThreadId, status: "completed", requestedAt: requested, completedAt: ended,
        providerInstanceId: "codex", model: "gpt-6-astra" }), "codex"])
  db.run(`INSERT INTO ${T}provider_turns VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [providerTurnId, old, providerThreadId, rootNodeId, attemptId, 1, "completed", requested, ended,
      JSON.stringify({ id: providerTurnId, threadId: old, providerThreadId, nodeId: rootNodeId,
        runAttemptId: attemptId, ordinal: 1, status: "completed", startedAt: requested, completedAt: ended })])
  db.run(`INSERT INTO ${T}run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,provider_turn_id,status,payload_json,provider_instance_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [attemptId, old, latestRunId, 1, rootNodeId, "codex", providerThreadId, providerTurnId, "completed",
      JSON.stringify({ id: attemptId, threadId: old, runId: latestRunId, attemptOrdinal: 1,
        rootNodeId, provider: "codex", providerThreadId, providerTurnId, status: "completed",
        providerInstanceId: "codex", startedAt: requested, completedAt: ended }), "codex"])
  db.run(`INSERT INTO ${T}nodes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [rootNodeId, old, latestRunId, null, rootNodeId, "root_turn", "completed", providerThreadId,
      providerTurnId, null, null, requested, ended,
      JSON.stringify({ id: rootNodeId, threadId: old, runId: latestRunId, parentNodeId: null,
        rootNodeId, kind: "root_turn", status: "completed", providerThreadId, providerTurnId,
        startedAt: requested, completedAt: ended })])
  db.run(`INSERT INTO ${T}provider_threads(provider_thread_id,thread_id,owner_node_id,provider,provider_session_id,status,first_run_ordinal,last_run_ordinal,updated_at,payload_json,driver,provider_instance_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [providerThreadId, old, null, "codex", providerSessionId, "idle", 1, 1, updatedAt,
      JSON.stringify(providerPayload()), "codex", "codex"])
  for (let i = 0; i < 2; i++) db.run(`INSERT INTO orchestration_v2_effect_outbox(effect_id,command_id,thread_id,effect_type,payload_json,status,attempt_count,available_at,lease_owner,lease_expires_at,created_at,updated_at,completed_at,last_error,deleted_thread_cleanup) VALUES (?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,NULL,0)`,
    [`effect:fixture-${i}`, `command:fixture-${i}`, old, "turn", "{}", "succeeded", 1, ended,
      requested, updatedAt, ended])
  db.run(`INSERT INTO ${T}metadata VALUES (?,?,?,?)`, ["thread-projections", 2, 100, updatedAt])
  db.run(`INSERT INTO ${T}metadata VALUES (?,?,?,?)`, ["event-log-pruned-through", 2, 0, updatedAt])
  db.run(`INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,causation_event_id,correlation_id,actor_kind,payload_json,metadata_json,application_event_version) VALUES (100,?,?,?,1,?,?,NULL,NULL,NULL,?,?,?,1)`,
    ["event:fixture-history", "thread", old, "thread.projected", updatedAt, "server", "{}", "{}"])
  db.close()

  mkdirSync(deltaT3 + "/userdata", { recursive: true })
  const author = new Database(deltaProjection)
  author.exec(`
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE ${T}threads(project_id,thread_id,deleted_at,payload_json);
    CREATE TABLE ${T}runs(thread_id,status,run_id);
    CREATE TABLE ${T}runtime_requests(thread_id,status);
    CREATE TABLE ${T}provider_threads(thread_id,payload_json);
  `)
  author.run("INSERT INTO projection_projects VALUES ('author',?,NULL)", [deltaRoot])
  author.run(`INSERT INTO ${T}threads VALUES ('author',?,NULL,?)`,
    [delta, JSON.stringify({ id: delta, projectId: "author", branch: source, worktreePath: deltaWork, settledAt: null })])
  author.run(`INSERT INTO ${T}runs VALUES (?,'completed','delta-run')`, [delta])
  author.close()
}
function withProjection(fn: (db: Database) => void) {
  const db = new Database(projection)
  try { fn(db) } finally { db.close() }
}
function updateProviderPayload(payload: string | Record<string, unknown>) {
  withProjection(db => db.run(`UPDATE ${T}provider_threads SET payload_json=? WHERE thread_id=?`,
    [typeof payload === "string" ? payload : JSON.stringify(payload), old]))
}
function addActiveSubagent(patch: Record<string, unknown> = {}) {
  const base = {
    subagent_id: "subagent:fixture-active", thread_id: old, run_id: latestRunId,
    parent_node_id: rootNodeId, provider: "codex", provider_thread_id: providerThreadId,
    child_thread_id: null as string | null, origin: "provider_native", status: "running",
    started_at: createdAt, completed_at: null as string | null, updated_at: updatedAt,
    payload_json: JSON.stringify({ id: "subagent:fixture-active", threadId: old, runId: latestRunId,
      parentNodeId: rootNodeId, origin: "provider_native", status: "running", providerThreadId,
      driver: "codex", providerInstanceId: "codex", completionDelivery: { state: null } }),
    driver: "codex", provider_instance_id: "codex", completion_delivery_state: null as string | null,
  }
  const row = { ...base, ...patch } as typeof base
  withProjection(db => db.run(`INSERT OR REPLACE INTO ${T}subagents(subagent_id,thread_id,run_id,parent_node_id,provider,provider_thread_id,child_thread_id,origin,status,started_at,completed_at,updated_at,payload_json,driver,provider_instance_id,completion_delivery_state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [row.subagent_id, row.thread_id, row.run_id, row.parent_node_id, row.provider, row.provider_thread_id,
      row.child_thread_id, row.origin, row.status, row.started_at, row.completed_at, row.updated_at,
      row.payload_json, row.driver, row.provider_instance_id, row.completion_delivery_state]))
}
function addActiveTurnItem(patch: Record<string, unknown> = {}) {
  const base = {
    turn_item_id: "turn-item:fixture-active", thread_id: old, run_id: latestRunId,
    node_id: rootNodeId, provider_thread_id: providerThreadId, provider_turn_id: providerTurnId,
    parent_item_id: null as string | null, ordinal: 17, type: "background_task", status: "running",
    updated_at: updatedAt,
    payload_json: JSON.stringify({ id: "turn-item:fixture-active", threadId: old, runId: latestRunId,
      nodeId: rootNodeId, providerThreadId, providerTurnId, ordinal: 17, type: "background_task",
      status: "running", taskId: "task:active", awaited: false }),
    inline_work_output: 0,
  }
  const row = { ...base, ...patch } as typeof base
  withProjection(db => db.run(`INSERT OR REPLACE INTO ${T}turn_items(turn_item_id,thread_id,run_id,node_id,provider_thread_id,provider_turn_id,parent_item_id,ordinal,type,status,updated_at,payload_json,inline_work_output) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [row.turn_item_id, row.thread_id, row.run_id, row.node_id, row.provider_thread_id,
      row.provider_turn_id, row.parent_item_id, row.ordinal, row.type, row.status, row.updated_at,
      row.payload_json, row.inline_work_output]))
}
function addWatchedPullRequest() {
  withProjection(db => {
    const row = db.query(`SELECT payload_json FROM ${T}threads WHERE thread_id=?`).get(old) as { payload_json: string }
    const payload = JSON.parse(row.payload_json)
    const watch = { startedAt: updatedAt, headSha: null, failedChecks: [], passed: false,
      remarksThrough: updatedAt, remarkIds: [], conflicting: false, wakes: 0 }
    payload.pullRequests = [{ host: "github.com", repository: "demo/skill", number: 7,
      url: "https://github.com/demo/skill/pull/7", source: "agent", linkedAt: updatedAt,
      snapshot: { state: "open", title: "Open work" }, stack: null, watch }]
    db.run(`UPDATE ${T}threads SET payload_json=? WHERE thread_id=?`, [JSON.stringify(payload), old])
    db.run(`INSERT OR REPLACE INTO projection_thread_pull_requests(thread_id,host,repository,number,url,source,linked_at,snapshot_json,stack_json) VALUES (?,?,?,?,?,?,?,?,?)`,
      [old, "github.com", "demo/skill", 7, "https://github.com/demo/skill/pull/7", "agent", updatedAt,
        JSON.stringify({ state: "open", title: "Open work" }), null])
  })
}

const fresh = { threadId: "fresh", projectId, title: x.title, branch: target, status: "running",
  link: "fresh-link", settled: false, activeRunId: "new-run", updatedAt: new Date().toISOString() }
let change = {}, lateClaim = false, lateActivity = false, allowLaunch = false, answer = messages[2]!.text
let duringList: (() => void) | undefined, duringProbe: (() => void) | undefined
const observations = new Set<string>()
const ok = (v: unknown) => ({ ok: true, out: JSON.stringify(v), err: "" })
byAgent.run = async (server, script, env, input) => {
  if (/thread (send|stop|settle|interrupt|delete)\b/.test(script)) {
    appendFileSync(sends, "unexpected worker mutation\n")
    throw Error("An existing worker must remain untouched")
  }
  if (script.includes('"$T3" thread start')) {
    appendFileSync(sends, env.BRANCH + "\n")
    assert.ok(allowLaunch, "Transport before the verified dispatch")
    for (const stage of ["before", "submit"]) for (const host of ["husk", "delta"])
      assert.ok(observations.has(stage + host), "Missing " + host + " evidence at " + stage)
    assert.ok(phase === "launch" || phase === "limit-restart")
    assert.equal(server.id, "husk")
    assert.equal(env.BRANCH, target)
    assert.notEqual(env.BRANCH, branch)
    assert.equal(env.TITLE, x.title)
    assert.equal(env.BASE, x.base)
    assert.ok(input.includes(task.brief) && input.includes("Branch " + target + " from " + x.base))
    assert.ok(!input.includes("Unfinished work from an earlier try"))
    assert.equal(read().workerStart?.phase, "submit")
    process.exit(42) // Transport accepted the request, controller never received the reply.
  }
  if (script.includes("project add")) return ok({})
  if (script.includes('"$T3" thread list')) {
    const mutate = duringList
    duringList = undefined
    mutate?.()
    return ok([listed, ...(phase === "visible" ? [fresh] : [])])
  }
  if (script.includes('"$T3" thread show')) {
    if (env.ID === "fresh") return ok({ thread: fresh, messages: [], error: null })
    if (env.ID === delta) return ok({ thread: { threadId: delta, projectId: "author", worktreePath: deltaWork, branch: source, status: "completed", runCount: 1,
      settled: false, activeRunId: null, pendingRequestCount: 0, latestRunId: "delta-run", updatedAt: "2026-12-27T23:56:00.480Z" },
      messages: [{ role: "assistant", text: parked.said, runId: "delta-run" }], error: null })
    assert.equal(env.ID, old)
    return ok({ thread: { ...shown, ...change }, error: null,
      messages: Number(env.N) ? [...messages.slice(0, 2), { ...messages[2], text: answer }].slice(-Number(env.N)) : [] })
  }
  if (script.includes("thread configure") && env.ID === fresh.threadId)
    return ok({ instanceId: "codex", model: "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "medium" }] })
  if (script.includes("git ") || script.includes("statev2.sqlite")) {
    if (script.includes("Pickup $1")) {
      appendFileSync(sends, "unexpected publishing pickup\n")
      throw Error("The verified plain base must not run publishing pickup")
    }
    if (script.includes("@history")) {
      if (lateActivity && read().workerStart?.phase === "submit") {
        lateActivity = false
        addActiveSubagent()
      }
      const mutate = duringProbe
      duringProbe = undefined
      mutate?.()
    }
    const author = server.id === "delta"
    const result = Bun.spawnSync(["bash", "-c", script.replaceAll("$HOME/ichor/", "$ICHOR_HOME/ichor/")],
      { cwd: author ? deltaRoot : root, env: { ...gitEnv, ...env, PATH: t3 + "/runtime/versions/fixture:" + process.env.PATH,
        ICHOR_HOME: author ? deltaHome : home,
        T3CODE_HOME: author ? deltaT3 : t3 } })
    if (allowLaunch && result.exitCode === 0 && (author ? result.stdout.toString().trim() === "@contained"
      : result.stdout.toString().includes("@history "))) {
      observations.add((read().workerStart?.phase ?? "before") + server.id)
    }
    if (lateClaim && read().workerStart?.phase === "submit") {
      lateClaim = false
      save("quest", { ...q, threads: [delta, old] } as Kept)
    }
    if (result.exitCode && phase === "queue")
      console.error("Fixture probe", result.exitCode, result.stdout.toString(), result.stderr.toString())
    return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
  }
  throw Error("Unexpected worker operation")
}

const flush = () => Promise.all([confirmWrite("task", task.id), confirmWrite("quest", q.id), confirmWrite("task", owner.id)])
if (phase === "seed") {
  seedProjection()
  save("task", owner)
  save("task", { ...task, workerStart: x } as KeptTask)
  await flush()
} else if (phase === "queue") {
  assert.deepEqual(read().workerStart, x)
  await Promise.all([step(), step()])
  await flush()
} else if (phase === "blocked") {
  const { historicalCollision } = await import("../../src/engine/historical-collision.ts")
  const pristine = readFileSync(projection)
  const restore = () => {
    for (const suffix of ["-wal", "-shm"]) { try { rmSync(projection + suffix) } catch {} }
    writeFileSync(projection, pristine)
  }
  const blocked = async (patch: Partial<KeptTask> = {}) => {
    const pendingTask = save("task", { ...task, workerStart: x, ...patch } as KeptTask) as KeptTask
    await recoverWorker(p, q, pendingTask.workerStart!, pendingTask)
    assert.deepEqual(read().workerStart, pendingTask.workerStart)
    assert.equal(read().collisionRetry, undefined)
    assert.equal(read().tries, 0)
    assert.equal(readFileSync(sends, "utf8"), "")
  }
  const blockedWith = async (why: string, mutate: () => void) => {
    mutate()
    try { await blocked() } finally { restore() }
    console.log("Blocked:", why)
  }
  const pendingBase = save("task", { ...task, workerStart: x } as KeptTask) as KeptTask
  const baseProof = await historicalCollision(s, p, q, pendingBase, x, () => true)
  assert.match(baseProof ?? "", /^[a-f0-9]{64}$/, "the actual omitted-key idle provider shape must pass the probe")
  updateProviderPayload(providerPayload([]))
  try {
    const emptyProof = await historicalCollision(s, p, q, pendingBase, x, () => true)
    assert.match(emptyProof ?? "", /^[a-f0-9]{64}$/, "explicit empty pendingBackgroundTasks remains compatible")
    assert.notEqual(emptyProof, baseProof, "raw provider evidence stays bound to the fingerprint")
  } finally { restore() }
  await blocked({ workerStart: { ...x, phase: "submit", lookupReceipt: undefined } })
  await blocked({ workerStart: { ...x, lookupReceipt: "invalid" } })
  const published = { ...x, base: "origin/" + branch + "-parked" }
  published.lookupReceipt = lookupReceipt(published)
  await blocked({ workerStart: published })
  await blocked({ workerRepairs: { key: x.key, count: 3 } })
  await blocked({ workerRepairs: { key: x.key, count: 1, pickup: { why: "Pending", retryAt: Date.now() + 60000 } } })
  await blocked({ parked: { ...parked, unsentRepair: undefined } })
  await blocked({ parked: { ...parked, snapshot: commit } })
  save("task", { ...owner, state: "running", run: { ...run, ended: undefined } } as KeptTask)
  await blocked()
  save("task", owner)
  await blocked({ parked: { ...parked, said: '{"done":true,"result":"Different work"}' } })
  save("task", { ...owner, proved: undefined } as KeptTask)
  await blocked()
  save("task", owner)
  for (change of [{ activeRunId: "live" }, { pendingRequestCount: 1 }, { runCount: 2 }, { settled: false }]) await blocked()
  change = {}

  const providerWith = (patch: Record<string, unknown>, pending?: unknown) => ({ ...providerPayload(pending), ...patch })
  const noPending = JSON.stringify(providerPayload())
  const duplicatePending = noPending.slice(0, -1) + ',"pendingBackgroundTasks":["active"],"pendingBackgroundTasks":[]}'
  const providerCases: [string, string | Record<string, unknown>][] = [
    ["explicit null background roster", JSON.stringify(providerPayload(null))],
    ["false background roster", providerPayload(false)],
    ["zero background roster", providerPayload(0)],
    ["string background roster", providerPayload("idle")],
    ["object background roster", providerPayload({})],
    ["nonempty unknown background task", providerPayload([{ taskId: "task-1", kind: "future", status: "queued" }])],
    ["nonempty monitor task", providerPayload([{ taskId: "task-2", kind: "monitor", status: "running", awaited: false }])],
    ["malformed provider JSON", "{"],
    ["duplicate background field", duplicatePending],
    ["null appThreadId", providerWith({ appThreadId: null })],
    ["wrong appThreadId", providerWith({ appThreadId: "mcp:00000000-0000-4000-8000-000000000099" })],
    ["active payload status", providerWith({ status: "active" })],
    ["missing payload status", (() => { const p = providerPayload(); delete p.status; return p })()],
    ["mismatched payload id", providerWith({ id: "provider-thread:other" })],
    ["mismatched provider session", providerWith({ providerSessionId: "provider-session:provider-instance:codex:other" })],
  ]
  for (const [why, payload] of providerCases)
    await blockedWith("provider " + why, () => updateProviderPayload(payload))
  await blockedWith("provider missing appThreadId", () => {
    const p = providerPayload()
    delete p.appThreadId
    updateProviderPayload(p)
  })
  await blockedWith("missing provider row", () => withProjection(db => db.run(`DELETE FROM ${T}provider_threads WHERE thread_id=?`, [old])))
  await blockedWith("SQL active status", () => withProjection(db => db.run(`UPDATE ${T}provider_threads SET status='active' WHERE thread_id=?`, [old])))
  await blockedWith("unknown status", () => withProjection(db => db.run(`UPDATE ${T}provider_threads SET status='sleeping', payload_json=? WHERE thread_id=?`,
    [JSON.stringify(providerWith({ status: "sleeping" })), old])))
  await blockedWith("SQL provider id mismatch", () => withProjection(db => db.run(`UPDATE ${T}provider_threads SET provider_thread_id='provider-thread:other' WHERE thread_id=?`, [old])))
  await blockedWith("foreign sibling provider", () => withProjection(db => db.run(`INSERT INTO ${T}provider_threads(provider_thread_id,thread_id,owner_node_id,provider,provider_session_id,status,first_run_ordinal,last_run_ordinal,updated_at,payload_json,driver,provider_instance_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ["provider-thread:foreign-sibling", old, null, "codex", providerSessionId, "active", 1, 2, updatedAt,
      JSON.stringify(providerWith({ id: "provider-thread:foreign-sibling", appThreadId: "mcp:other", status: "active" })),
      "codex", "codex"])))
  await blockedWith("thread active provider mismatch", () => withProjection(db => db.run(`UPDATE ${T}threads SET active_provider_thread_id='provider-thread:other' WHERE thread_id=?`, [old])))
  await blockedWith("thread active provider missing", () => withProjection(db => db.run(`UPDATE ${T}threads SET active_provider_thread_id=NULL WHERE thread_id=?`, [old])))
  await blockedWith("thread payload active provider mismatch", () => withProjection(db => {
    const row = db.query(`SELECT payload_json FROM ${T}threads WHERE thread_id=?`).get(old) as { payload_json: string }
    const payload = JSON.parse(row.payload_json)
    payload.activeProviderThreadId = "provider-thread:other"
    db.run(`UPDATE ${T}threads SET payload_json=? WHERE thread_id=?`, [JSON.stringify(payload), old])
  }))
  await blockedWith("run provider thread mismatch", () => withProjection(db => db.run(`UPDATE ${T}runs SET provider_thread_id='provider-thread:other' WHERE thread_id=?`, [old])))
  await blockedWith("run provider instance mismatch", () => withProjection(db => db.run(`UPDATE ${T}runs SET provider_instance_id='opencode' WHERE thread_id=?`, [old])))
  await blockedWith("attempt provider thread mismatch", () => withProjection(db => db.run(`UPDATE ${T}run_attempts SET provider_thread_id='provider-thread:other' WHERE thread_id=?`, [old])))
  await blockedWith("SQL provider session mismatch", () => withProjection(db => db.run(`UPDATE ${T}provider_threads SET provider_session_id='provider-session:provider-instance:codex:other' WHERE thread_id=?`, [old])))
  await blockedWith("missing projection metadata", () => withProjection(db => db.run(`DELETE FROM ${T}metadata WHERE projection_name='thread-projections'`)))
  await blockedWith("stale projection metadata", () => withProjection(db => db.run(`UPDATE ${T}metadata SET last_sequence=99 WHERE projection_name='thread-projections'`)))
  await blockedWith("pruned-through beyond projection", () => withProjection(db => db.run(`UPDATE ${T}metadata SET last_sequence=101 WHERE projection_name='event-log-pruned-through'`)))
  await blockedWith("missing independent subagent source", () => withProjection(db => db.run(`ALTER TABLE ${T}subagents RENAME TO ${T}subagents_missing`)))
  await blockedWith("active running subagent", () => addActiveSubagent())
  await blockedWith("unresolved subagent delivery", () => addActiveSubagent({
    subagent_id: "subagent:fixture-pending", status: "completed", completed_at: updatedAt,
    origin: "app_owned", completion_delivery_state: "pending",
    payload_json: JSON.stringify({ id: "subagent:fixture-pending", threadId: old, runId: latestRunId,
      parentNodeId: rootNodeId, origin: "app_owned", status: "completed", providerThreadId,
      driver: "codex", providerInstanceId: "codex", completionDelivery: { state: "pending" } }),
  }))
  await blockedWith("active background task item", () => addActiveTurnItem())
  await blockedWith("active monitor item", () => addActiveTurnItem({
    turn_item_id: "turn-item:fixture-monitor", type: "monitor", status: "pending",
    payload_json: JSON.stringify({ id: "turn-item:fixture-monitor", threadId: old, runId: latestRunId,
      nodeId: rootNodeId, providerThreadId, providerTurnId, ordinal: 17, type: "monitor",
      status: "pending", awaited: false }),
  }))
  await blockedWith("malformed turn item payload", () => addActiveTurnItem({
    turn_item_id: "turn-item:fixture-malformed", type: "command_execution", status: "completed",
    payload_json: "{",
  }))
  await blockedWith("active watched pull request", () => addWatchedPullRequest())
  await flush()
} else if (phase === "launch") {
  const queued = read()
  const pristine = readFileSync(projection)
  const restoreProjection = () => {
    for (const suffix of ["-wal", "-shm"]) { try { rmSync(projection + suffix) } catch {} }
    writeFileSync(projection, pristine)
  }
  const held = async () => {
    await step()
    assert.equal(readFileSync(sends, "utf8"), "")
    assert.equal(read().workerStart, undefined)
    assert.equal(read().tries, 0)
    assert.deepEqual(read().collisionRetry, queued.collisionRetry)
  }
  save("quest", { ...q, threads: [delta, old] } as Kept)
  await held()
  save("quest", q)
  writeFileSync(deltaWork + "/unpublished", "New work")
  await held()
  rmSync(deltaWork + "/unpublished")
  answer = "Changed historical result"
  await held()
  answer = messages[2]!.text
  save("task", { ...owner, proved: undefined } as KeptTask)
  await held()
  save("task", owner)
  mkdirSync(shown.worktreePath)
  await held()
  rmSync(shown.worktreePath, { recursive: true })
  change = { pendingRequestCount: 1 }
  await held()
  change = {}
  save("task", { ...task, id: "q-12", n: 12, workerStart: x } as KeptTask)
  await held()
  remove("task", "q-12")
  git("push", "-q", "origin", "HEAD:refs/heads/" + target)
  await held()
  git("push", "-q", "origin", ":refs/heads/" + target)
  git("branch", target)
  await held()
  git("branch", "-D", target)
  try {
    updateProviderPayload(providerPayload([]))
    await held()
  } finally { restoreProjection() }
  try {
    duringProbe = () => addActiveSubagent()
    await held()
  } finally { duringProbe = undefined; restoreProjection() }
  lateClaim = true
  await held()
  assert.equal(lateClaim, false, "Ownership must be checked again after the durable submit")
  save("quest", q)
  try {
    lateActivity = true
    await held()
    assert.equal(lateActivity, false, "Background activity must be checked again before transport")
  } finally { lateActivity = false; restoreProjection() }
  await flush()
  allowLaunch = true
  const settled = await Promise.all([step(), step()])
  const latest = read()
  throw Error("Verified parked repair did not reach ordinary transport: " + JSON.stringify({
    workerStart: latest.workerStart, collisionRetry: latest.collisionRetry, workerRepairs: latest.workerRepairs,
    tries: latest.tries, modelWhy: latest.modelWhy, sends: readFileSync(sends, "utf8"), settled }))
} else if (phase === "limit") {
  assert.equal(read().workerStart?.token, x.token)
  await Promise.all([step(), step()])
  await flush()
} else if (phase === "limit-check") {
  const { pickupHold } = await import("../../src/engine/parked-pickup.ts")
  const { queueCollision } = await import("../../src/engine/collision-retry.ts")
  const saved = read()
  assert.equal(saved.workerStart, undefined)
  assert.equal(saved.workerRepairs?.count, 3)
  assert.equal(saved.collisionRetry?.count, 3)
  assert.equal(saved.tries, 0)
  assert.equal(await queueCollision(p, q, saved, saved.collisionRetry!.original, () => true), false)
  assert.equal(pickupHold(q, saved), undefined, "the final permitted attempt remains usable once")
  assert.ok(pickupHold(q, { ...saved, providerRecovery: { attempts: 1, phase: "waiting", token: "t", why: "", thread: delta, started: 1 } } as KeptTask),
    "a prior provider recovery keeps the shared three-attempt limit")
  assert.equal(read().workerRepairs?.count, 3)
  assert.equal(read().collisionRetry?.count, 3)
  assert.equal(readFileSync(sends, "utf8"), "")
} else if (phase === "limit-restart") {
  assert.equal(read().workerStart, undefined)
  assert.equal(read().collisionRetry?.count, 3)
  allowLaunch = true
  await step()
  await flush()
  throw Error("The final permitted attempt did not reach ordinary transport after restart")
} else if (phase === "exhaust") {
  const pendingTask = read()
  assert.equal(pendingTask.workerRepairs?.count, 3)
  await recoverWorker(p, q, pendingTask.workerStart!, pendingTask)
  assert.deepEqual(read(), pendingTask)
  assert.equal(readFileSync(sends, "utf8"), "")
} else if (phase === "adopted") {
  assert.equal(read().state, "running")
  assert.deepEqual(q.threads, [delta, "fresh"])
} else {
  assert.ok(phase === "visible" || phase === "invisible")
  await Promise.all([step(), step()])
  await flush()
}
process.exit(0)
