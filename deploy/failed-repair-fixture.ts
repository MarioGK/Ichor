import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../src/engine/kept.ts"

export const thread = "mcp:builder", branch = "ichor/q103-4-36gpu"
export const runId = (n: number) => `run:thread:${encodeURIComponent(thread)}:ordinal:${n}`
export const why = "Pushed the repair but cannot finish until the prerequisite schema ships."
export const terminal = JSON.stringify({ done: false, summary: why })
const iso = (at: number) => new Date(at).toISOString()

// Use once per test process. Set the in-memory store up before importing the engine.
// Only child processes see the temporary worker HOME.
type Check = (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>

export async function withRepairFixture(check: Check, builderWords = false) {
  return fixture(check, builderWords)
}

// The restart harness owns this directory and the loopback fake store across child exits.
export async function withStoredRepairFixture(home: string, check: Check, builderWords = false) {
  assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(process.env.TS_KEY, "fake-ts-key")
  return fixture(check, builderWords, home)
}

async function fixture(check: Check, builderWords: boolean, shared?: string) {
  const home = shared ?? mkdtempSync("/tmp/ichor-multiturn-")
  const env = { ...process.env }
  Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: home, T3CODE_HOME: home })
  if (!shared) delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  mkdirSync(home + "/userdata")
  const db = new Database(home + "/userdata/statev2.sqlite", { create: true })
  try {
    await import("../src/quests.ts")
    if (shared) await (await import("../src/store.ts")).openStore()
    const { byAgent } = await import("../src/servers.ts")
    const previous = byAgent.run
    try { await check(await prepare(home, db, builderWords)) }
    finally { byAgent.run = previous }
  } finally {
    db.close()
    if (!shared) rmSync(home, { recursive: true, force: true })
    for (const name of ["ICHOR_TEST", "ICHOR_HOME", "T3CODE_HOME", "TS_KEY", "TS_KEY_FILE"]) {
      if (env[name] === undefined) delete process.env[name]
      else process.env[name] = env[name]
    }
  }
}

async function prepare(home: string, db: Database, builderWords: boolean) {
  const { resetTaskForRetry } = await import("../src/quests.ts")
  const { get, save, remove } = await import("../src/store.ts")
  const { byAgent } = await import("../src/servers.ts")
  const { addRepairTask } = await import("../src/engine/orders.ts")
  const { sendBack, taskStep } = await import("../src/engine/part.ts")
  const { keepWords } = await import("../src/engine/record.ts")
  const { hash } = await import("../src/engine/kept.ts")
  const { inspectFailedRepair } = await import("../src/engine/failed-repair.ts")
  const backup = await import("../src/failed-repair-backup.ts")
  const url = home + "/origin.git", checkout = home + "/ichor/projects/demo", tree = home + "/repair"
  const worker = { HOME: home, PATH: process.env.PATH!, T3CODE_HOME: home, GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    ...args], { cwd: home, env: worker, encoding: "utf8", stdio: "pipe" }).trim()
  const format = process.env.ICHOR_FIXTURE_FORMAT === "sha256" ? "--object-format=sha256" : "--object-format=sha1"
  git("init", format, "--bare", "-q", "-b", "main", url)
  git("init", format, "-q", "-b", "main", checkout)
  git("-C", checkout, "remote", "add", "origin", url)
  const commit = (dir: string, file: string) => {
    writeFileSync(dir + "/" + file, file)
    git("-C", dir, "add", file)
    git("-C", dir, "commit", "-qm", file)
    return git("-C", dir, "rev-parse", "HEAD")
  }
  const author = commit(checkout, "builder"), base = commit(checkout, "joined")
  git("-C", checkout, "push", "-q", "origin", "main", base + ":refs/heads/ichor/q103", author + ":refs/heads/" + branch)
  git("-C", checkout, "worktree", "add", "-q", "-b", branch, tree, author)

  const at = Date.now() - 10_000, server = "a37-abcdef", model = "codex/gpt-6.3-astra:medium"
  const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const load = { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 }
  const s = save("server", { id: server, ssh: null, on: true, load, agent: { joined: at, connected: true },
    rented: { project: p.id, instance: "fixture", made: at, state: "awake", answers: { "codex/gpt-6.3-astra": at } } })
  const q = save("quest", { id: "q", n: 103, project: p.id, at, began: at, round: 2, title: "Schema", goal: "Check schema",
    state: "working", commit: base, threads: [], agents: [], events: [] } as Kept)
  const read = () => get("task", repair.id) as KeptTask
  const quest = () => get("quest", q.id) as Kept
  const step = () => taskStep(q.id, repair.id)

  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,payload_json,deleted_at);
    CREATE TABLE orchestration_v2_projection_runs(thread_id,ordinal,run_id,status,requested_at,completed_at,payload_json);
    CREATE TABLE orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id,status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id,status,payload_json);`)
  db.run("INSERT INTO projection_projects VALUES ('p',?,NULL)", [checkout])
  db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,'idle',?)",
    [thread, JSON.stringify({ appThreadId: thread, status: "idle", pendingBackgroundTasks: [] })])
  const messages: { role: string; text: string; runId: string; createdAt: string }[] = []
  let request = { text: "", at: 0 }
  const row = () => ({ id: thread, threadId: thread, projectId: "p", branch, worktreePath: tree, link: "",
    status: "completed", activeRunId: null, latestRunId: runId(messages.length / 2), runCount: messages.length / 2,
    createdAt: messages[0]!.createdAt, updatedAt: messages.at(-1)!.createdAt, messageCount: messages.length,
    pendingRequestCount: 0, pendingApprovalCount: 0, pendingBackgroundTasks: [], pendingMessages: [], queuedMessages: [] })
  function complete(answer: string, end = Date.now()) {
    const n = messages.length / 2 + 1, id = runId(n)
    const run = { id, threadId: thread, ordinal: n, status: "completed", requestedAt: iso(request.at),
      completedAt: iso(end), userMessageId: "user-" + n }
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,'completed',?,?,?)",
      [thread, n, id, run.requestedAt, run.completedAt, JSON.stringify(run)])
    for (const [role, text, time] of [["user", request.text, request.at], ["assistant", answer, end]] as const) {
      const createdAt = iso(time)
      const m = { id: role + "-" + n, threadId: thread, runId: id, role, text, streaming: false, createdAt, updatedAt: createdAt }
      messages.push(m)
      db.run("INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,?,0,?,?,?)",
        [m.id, thread, id, role, createdAt, createdAt, JSON.stringify(m)])
    }
    db.run("DELETE FROM orchestration_v2_projection_threads WHERE thread_id=?", [thread])
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?,'p',?,NULL)", [thread, JSON.stringify(row())])
  }
  byAgent.run = async (_, script, env, input) => {
    if (env.ID === p.id && (script.includes("git clone") || script.includes("thread list"))) return { ok: true, err: "", out: "[]" }
    if (script.includes("thread start")) {
      assert.equal(env.BRANCH, branch)
      request = { text: input, at: Date.now() }
      return { ok: true, err: "", out: JSON.stringify({ threadId: thread, runId: runId(1) }) }
    }
    if (script.includes("thread show") && !messages.length)
      return { ok: true, err: "", out: JSON.stringify({ thread: { threadId: thread, branch, link: "" } }) }
    if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({ thread: row(),
      latestRun: { runId: row().latestRunId, status: "completed" }, messages: Number(env.N) ? messages.slice(-Number(env.N)) : [] }) }
    if (script.includes("thread send")) {
      assert.equal(env.ID, thread)
      request = { text: input, at: Date.now() }
      await Bun.sleep(5) // T3 accepted the request before tellRun's second started stamp.
      return { ok: true, err: "", out: "{}" }
    }
    assert.ok(script.includes("statev2.sqlite") || script.includes("ichor/git"), "Unexpected worker command")
    const result = Bun.spawnSync(["bash", "-c", script], { cwd: home, env: { ...worker, ...env } })
    return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
  }

  // Both revisions must launch through the same engine entry point. Only the
  // prospective engine attaches authenticated evidence to the returned run.
  const { agent } = await import("../src/engine/threads.ts")
  const { titles } = await import("../src/t3.ts")
  const builder = save("task", { id: "builder", quest: q.id, n: 4, title: "Build", brief: "Build", after: [], tries: 0,
    role: "builder", state: "waiting" })
  const original = await agent(p, "party", q.id, { task: builder, n: builder.n, title: titles.party(q, builder),
    model, branch, base: "origin/main", message: () => "Build the schema" })
  if ("wait" in original) throw new Error(original.wait)
  assert.equal(original.thread, thread)
  assert.ok(request.text.endsWith("Build the schema"))
  assert.equal((get("task", builder.id) as KeptTask).workerStart?.phase, "submit")
  save("quest", { ...quest(), threads: [thread],
    events: [...quest().events!, { what: "begun", n: 4, at: original.started, server, model }] } as Kept)
  const running = save("task", { ...builder, state: "running", tries: 1, run: { ...original, heard: 0 } })
  if (builderWords) {
    complete(JSON.stringify({ done: true, summary: "Initial work" }))
    keepWords(q.id, "Check the initial migration.")
    await taskStep(q.id, running.id)
    assert.equal(get("task", running.id)?.run?.seenCount, 1)
  }
  const built = JSON.stringify({ done: true, summary: "Built" })
  complete(built)
  const ended = Date.now()
  save("quest", { ...quest(), agents: [{ ...original, ended, n: 4, role: "builder", state: "done" }],
    events: [...quest().events!, { what: "done", n: 4, at: ended, server }] } as Kept)
  const owner = save("task", { ...running, state: "done", commit: author, proved: author, summary: "Built",
    run: { ...get("task", running.id)!.run!, ended },
    proofs: [{ id: "build-check", state: "ok", what: { run: "test -f builder" } }] } as KeptTask)
  const repair = addRepairTask(quest(), ["Schema check failed"], { owner, tested: true })
  assert.ok(repair.retryRun && repair.together && repair.tries === 0)
  const extra = Number(builderWords)

  // sendBack -> tellRun -> keepSendBack consumes one try and opens one task.
  // An answer reminder (patientAnswer), owner answer/correction, system repair
  // (repair-delivery) or unheard words (ask-run) can all advance the thread.
  // Reminders have asked.count/since, answers have question revisions and
  // system repairs have ledger entries. This path leaves words, added and heard.
  // None replaces the ordered worker messages. tellRun overwrites seenCount
  // (pre-send runCount) and seen (previous answer hash) on each acknowledgement.
  assert.equal(await sendBack(p, quest(), repair, branch), true)
  const first = read().run!
  assert.ok(request.text.includes(branch))
  assert.ok(request.at < first.started)
  assert.equal(first.seenCount, 1 + extra)
  assert.equal(first.seen, hash(built))
  assert.equal(read().tries, 1)
  git("-C", tree, "merge", "--ff-only", base)
  const words = "Check the prerequisite schema before finishing."
  keepWords(q.id, words)
  const intermediate = JSON.stringify({ done: true, summary: "Updated the check" })
  await Bun.sleep(5)
  complete(intermediate)
  // attend sends the outstanding addition before consuming this completed answer.
  await step()
  const last = read().run!
  assert.ok(request.text.includes(words))
  assert.ok(request.at < last.started)
  assert.equal(last.seenCount, 2 + extra)
  assert.equal(last.seen, hash(intermediate))
  assert.deepEqual(quest().words, builderWords ? ["Check the initial migration.", words] : [words])
  assert.ok(quest().events?.some(e => e.what === "added" && e.why === words))
  assert.equal(last.heard, 1 + extra)
  assert.equal(read().tries, 1)
  assert.equal(last.thread, original.thread)
  assert.equal(last.branch, original.branch)
  const saved = commit(tree, "repair")
  git("-C", tree, "push", "-q", "origin", "HEAD:refs/heads/" + branch)
  assert.equal(git("--git-dir", url, "rev-parse", branch), saved)
  complete(terminal)
  assert.deepEqual(messages.map(m => m.runId), Array.from({ length: 3 + extra }, (_, i) => [runId(i + 1), runId(i + 1)]).flat())

  async function retire() {
    const copies = await backup.beforeRepairSleep(s)
    const asleep = save("server", { ...s, rented: { ...s.rented!, state: "asleep", idle_since: Date.now() } })
    backup.recordRepairSleep(s, copies)
    save("server", { ...asleep, rented: { ...asleep.rented!, state: "leaving" } })
    backup.recordRepairRemoval(asleep)
    remove("server", server)
    git("clone", "-q", url, home + "/ichor/git/demo")
    save("server", { id: "delta", ssh: "worker.invalid", on: true, load })
  }
  function resume() {
    const dep = save("quest", { ...quest(), id: "dep", n: 104, state: "delivered", ended: Date.now(), threads: [], agents: [], events: [] } as Kept)
    const stuck = save("quest", { ...quest(), state: "stuck", help: { state: "waiting", afterId: dep.id, n: 1, total: 1, reasons: [] } }) as Kept
    const starts = (stuck.starts ?? 0) + 1
    const reset = resetTaskForRetry(read(), { parkWork: true, dependency: { quest: stuck, starts } })
    save("quest", { ...stuck, state: "working", starts, help: undefined, events: [...stuck.events!, { what: "resumed", at: Date.now() }] } as Kept)
    return reset
  }
  const inspect = () => inspectFailedRepair(p, quest(), read())
  return { db, git, tree, url, author, base, saved, owner, repair, first, last, messages, read, quest, step, retire, resume, inspect, get, save }
}
