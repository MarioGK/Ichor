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
    const read = (db = store) => db.get<KeptTask>("task", "q-11")!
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
      assert.equal(read(limitStore).workerStart, undefined)
      assert.equal(read(limitStore).workerRepairs?.count, 3)
      assert.equal(read(limitStore).collisionRetry?.count, 3)
      assert.equal(read(limitStore).tries, 0)
      assert.equal(readFileSync(sends, "utf8"), "")
      await child("limit-check", 0, limitStore)
      await child("limit-restart", 42, limitStore)
      assert.equal(read(limitStore).workerStart?.phase, "submit")
      assert.equal(read(limitStore).workerStart?.branch, submitted.branch)
      assert.equal(read(limitStore).workerRepairs?.count, 3)
      assert.equal(read(limitStore).collisionRetry?.count, 3)
      assert.equal(read(limitStore).tries, 0)
      assert.equal(readFileSync(sends, "utf8"), submitted.branch + "\n")
      await child("invisible", 0, limitStore)
      await child("visible", 0, limitStore)
      await child("adopted", 0, limitStore)
      assert.equal(read(limitStore).run?.thread, "fresh")
      assert.equal(read(limitStore).tries, 1)
      assert.equal(read(limitStore).providerRecovery?.attempts, 3)
      assert.equal(readFileSync(sends, "utf8"), submitted.branch + "\n")
    } finally { await limitStore.close() }
    writeFileSync(sends, "")
    const exhaustStore = fakeTs()
    try {
      exhaustStore.seed("quest", initialQuest)
      exhaustStore.seed("task", completed)
      for (const workerRepairs of [
        { key: original.workerStart!.key, count: 3 },
        { key: original.workerStart!.key, count: 1, pickup: { why: "Pending", retryAt: Date.now() + 600000 } },
      ]) {
        exhaustStore.seed("task", { ...original, workerRepairs })
        const exhausted = read(exhaustStore)
        for (let i = 0; i < 2; i++) {
          await child("exhaust", 0, exhaustStore)
          assert.deepEqual(read(exhaustStore), exhausted)
          assert.equal(readFileSync(sends, "utf8"), "")
        }
      }
    } finally { await exhaustStore.close() }
    assert.deepEqual(readFileSync(projection), history)
    assert.deepEqual(readFileSync(deltaProjection), sourceHistory)
    assert.deepEqual(evidence(), before)
    console.log("Parked repair: 0 unsafe sends. First and final attempts each sent once and adopted once. Proof, Delta work, Husk thread, refs and reflog unchanged.")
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
  // The independent worker inventory asks the worker CLI for omitted rows directly.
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
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    CREATE TABLE ${T}threads(project_id,thread_id,title,created_at,updated_at,deleted_at,archived_at,payload_json);
    CREATE TABLE orchestration_v2_thread_launch_workflows(thread_id,project_id,title,branch,worktree_path,status);
    CREATE TABLE ${T}runtime_requests(thread_id,kind,status,payload_json);
    CREATE TABLE ${T}messages(thread_id,message_id,run_id,role,streaming,created_at,updated_at,payload_json);
    CREATE TABLE ${T}thread_item_counts(thread_id,item_count);
    CREATE TABLE orchestration_v2_effect_outbox(thread_id,status,effect_type,payload_json);
    CREATE TABLE pending_settle_scripts(thread_id,settled_at);
    CREATE TABLE workflow_steps(thread_id,status);
    CREATE TABLE projection_thread_messages(thread_id);
  `)
  db.run("INSERT INTO projection_projects VALUES (?,?,NULL,NULL)", [projectId, root])
  for (const row of [shown, ...hidden]) {
    const { threadId, title, createdAt, updatedAt, settledAt, branch, itemCount } = row
    const payload = { id: threadId, title, projectId, createdAt, updatedAt, settledAt, branch,
      creationSource: row.parentThreadId ? "provider" : "mcp", createdBy: "agent",
      worktreePath: row.worktreePath, lineage: { parentThreadId: row.parentThreadId,
        relationshipToParent: row.parentThreadId ? "subagent" : null, rootThreadId: row.parentThreadId ?? threadId }, pinnedAt: null, snoozedAt: null, archivedAt: null, deletedAt: null }
    db.run(`INSERT INTO ${T}threads VALUES (?,?,?,?,?,NULL,NULL,?)`,
      [projectId, threadId, title, createdAt, updatedAt, JSON.stringify(payload)])
    db.run(`INSERT INTO ${T}thread_item_counts VALUES (?,?)`, [threadId, itemCount])

    for (const msg of messages.slice(0, threadId === old ? 3 : 2)) {
      const copy = threadId === old ? msg : { ...msg, id: threadId + msg.id, threadId, runId: null, createdAt, updatedAt }
      db.run(`INSERT INTO ${T}messages VALUES (?,?,?,?,0,?,?,?)`,
        [threadId, copy.id, copy.runId, copy.role, copy.createdAt, copy.updatedAt, JSON.stringify(copy)])
    }
  }
  const requested = "2026-12-26T05:41:06.164Z", ended = "2026-12-26T05:42:03.342Z"
  seedActivity(db, old, latestRunId, requested, ended)
  assert.deepEqual(db.query(`SELECT thread_id, status, json_extract(payload_json,'$.appThreadId'),
    json_extract(payload_json,'$.status'), json_type(payload_json,'$.pendingBackgroundTasks')
    FROM ${T}provider_threads`).values(), [[old, "idle", old, "idle", null]])
  for (const h of hidden) for (let i = 1; i <= h.itemCount; i++)
    db.run(`INSERT INTO ${T}turn_items(thread_id,ordinal,status) VALUES (?,?,'completed')`, [h.threadId, i])
  for (let i = 0; i < 2; i++) db.run("INSERT INTO orchestration_v2_effect_outbox VALUES (?,'succeeded','turn','{}')", [old])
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

function mutateProjection(sql: string) {
  const db = new Database(projection)
  try { db.exec(sql) } finally { db.close() }
}
const activeChild = `INSERT INTO ${T}subagents VALUES ('${old}','provider',NULL,'running')`
const explicitEmpty = `UPDATE ${T}provider_threads SET payload_json=json_set(payload_json,'$.pendingBackgroundTasks',json('[]'))`

const fresh = { threadId: "fresh", projectId, title: x.title, branch: target, status: "running",
  link: "fresh-link", settled: false, activeRunId: "new-run", updatedAt: new Date().toISOString() }
let change = {}, lateClaim = false, lateActivity = false, allowLaunch = false, answer = messages[2]!.text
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
  if (script.includes('"$T3" thread list')) return ok([listed, ...(phase === "visible" ? [fresh] : [])])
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
    if (lateActivity && script.includes("@history") && read().workerStart?.phase === "submit") {
      lateActivity = false
      mutateProjection(activeChild)
    }
    const author = server.id === "delta"
    const result = Bun.spawnSync(["bash", "-c", script],
      { cwd: author ? deltaRoot : root, env: { ...gitEnv, ...env, PATH: t3 + "/runtime/versions/fixture:" + process.env.PATH,
        ICHOR_RT: process.execPath, HOME: author ? deltaHome : home, ICHOR_HOME: author ? deltaHome : home,
        T3CODE_HOME: author ? deltaT3 : t3 } })
    if (allowLaunch && result.exitCode === 0 && (author ? result.stdout.toString().trim() === "@contained"
      : result.stdout.toString().includes("@history "))) {
      observations.add((read().workerStart?.phase ?? "before") + server.id)
    }
    if (lateClaim && read().workerStart?.phase === "submit") {
      lateClaim = false
      save("quest", { ...q, threads: [delta, old] } as Kept)
    }
    if (result.exitCode && (phase === "queue" || phase === "limit" || allowLaunch))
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
} else if (phase === "queue" || phase === "limit") {
  const pending = read()
  assert.deepEqual(pending.workerStart, x)
  // Race an outstanding recovery read with the normal dispatcher on the same intent.
  await Promise.all([recoverWorker(p, q, pending.workerStart!, pending), step()])
  await flush()
} else if (phase === "blocked") {
  const { historicalCollision } = await import("../../src/engine/historical-collision.ts")
  const pristine = readFileSync(projection)
  const blocked = async (patch: Partial<KeptTask> = {}) => {
    const pendingTask = save("task", { ...task, workerStart: x, ...patch } as KeptTask) as KeptTask
    await recoverWorker(p, q, pendingTask.workerStart!, pendingTask)
    assert.deepEqual(read(), pendingTask)
    assert.equal(read().collisionRetry, undefined)
    assert.equal(read().tries, 0)
    assert.equal(readFileSync(sends, "utf8"), "")
  }
  const pendingBase = save("task", { ...task, workerStart: x } as KeptTask) as KeptTask
  const baseProof = await historicalCollision(s, p, q, pendingBase, x, () => true)
  assert.match(baseProof ?? "", /^[a-f0-9]{64}$/, "the actual omitted-key idle provider shape must pass the probe")
  mutateProjection(explicitEmpty)
  try {
    const emptyProof = await historicalCollision(s, p, q, pendingBase, x, () => true)
    assert.match(emptyProof ?? "", /^[a-f0-9]{64}$/, "explicit empty pendingBackgroundTasks remains compatible")
    assert.notEqual(emptyProof, baseProof, "raw provider evidence stays bound to the fingerprint")
  } finally { writeFileSync(projection, pristine) }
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

  for (const sql of [
    `DROP TABLE ${T}subagents`,
    `DELETE FROM ${T}provider_sessions`,
    `UPDATE ${T}metadata SET last_sequence=1 WHERE projection_name='thread-projections'`,
    `INSERT INTO ${T}provider_session_bindings VALUES ('session','${old}')`,
    activeChild,
    `UPDATE ${T}turn_items SET payload_json=json_set(payload_json,'$.status','running') WHERE ordinal=1 AND thread_id='${old}'`,
    `UPDATE ${T}threads SET payload_json=json_set(payload_json,'$.pullRequests',json('[{"watch":{}}]')) WHERE thread_id='${old}'`,
    `UPDATE ${T}provider_threads SET status='active'`,
    `UPDATE ${T}provider_threads SET payload_json=json_remove(payload_json,'$.appThreadId')`,
    `UPDATE ${T}provider_threads SET payload_json=json_set(payload_json,'$.pendingBackgroundTasks',null)`,
    `UPDATE ${T}provider_threads SET payload_json=json_set(payload_json,'$.pendingBackgroundTasks',json('[{"kind":"monitor","taskId":"watch","awaited":false}]'))`,
  ]) {
    mutateProjection(sql)
    const changed = readFileSync(projection)
    try {
      await blocked()
      assert.deepEqual(readFileSync(projection), changed, sql)
    } catch (cause) { throw new Error(sql, { cause }) }
    finally { writeFileSync(projection, pristine) }
  }
  await flush()
} else if (phase === "launch") {
  const { clearLaunchBackoff } = await import("../../src/engine/launch-backoff.ts")
  const queued = read()
  const key = attemptKey(q, queued)
  const pristine = readFileSync(projection)
  const held = async () => {
    await step()
    assert.equal(readFileSync(sends, "utf8"), "")
    assert.equal(read().workerStart, undefined)
    assert.equal(read().tries, 0)
    assert.deepEqual(read().collisionRetry, queued.collisionRetry)
    assert.deepEqual(read().workerRepairs, queued.workerRepairs)
    assert.deepEqual(read().parked, queued.parked)
    // Each mutation is a separate case. Reusing the prior cancellation counter
    // would skip the next ownership probe before it reaches the transport guard.
    clearLaunchBackoff(key)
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
    mutateProjection(explicitEmpty)
    await held()
  } finally { writeFileSync(projection, pristine) }
  lateClaim = true
  await held()
  assert.equal(lateClaim, false, "Ownership must be checked again after the durable submit")
  save("quest", q)
  try {
    lateActivity = true
    await held()
    assert.equal(lateActivity, false, "Background activity must be checked again before transport")
  } finally { writeFileSync(projection, pristine) }
  await flush()
  allowLaunch = true
  const settled = await Promise.all([step(), step()])
  const latest = read()
  throw Error("Verified parked repair did not reach ordinary transport: " + JSON.stringify({
    workerStart: latest.workerStart, collisionRetry: latest.collisionRetry, workerRepairs: latest.workerRepairs,
    tries: latest.tries, modelWhy: latest.modelWhy, sends: readFileSync(sends, "utf8"), settled }))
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

// Ichor copies this test alone onto the baseline. Keep its activity fixture
// in sync with historical-collision.ts without importing the newer test.
function seedItem(db: Database, threadId: string, runId: string, ordinal: number, completedAt: string) {
  const id = "item-" + ordinal, type = ordinal === 1 ? "command_execution" : "assistant_message"
  db.run(`INSERT INTO ${T}turn_items VALUES (?,?,?,?,'completed',?,'root','provider','turn',?)`,
    [id, threadId, runId, ordinal, type, JSON.stringify({ id, threadId, runId, ordinal, status: "completed", type,
      nodeId: "root", providerThreadId: "provider", providerTurnId: "turn", completedAt })])
}

function seedActivity(db: Database, threadId: string, runId: string, requestedAt: string, completedAt: string) {
  const P = T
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
}
