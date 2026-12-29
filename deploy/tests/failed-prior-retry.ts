/** Q106 T16: a failed first turn can mask a never-submitted repair on another branch. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import type { Question } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-failed-prior-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1", GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const key = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: [{ id: "delta", at: Date.now(), ok: true, more: 0,
    providers: [{ id: "opencode", driver: "opencode", canRun: true, more: 0, models: [{ key, id: key.slice(9),
      name: "Flash", maker: "DeepSeek", levels: ["low", "high"], optionId: "variant", favorite: false }] }] }] }))
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { taskWaits } = await import("../../src/engine/waits.ts")
  const { lookupReceipt, originOf } = await import("../../src/engine/legacy-start.ts")
  const { taskBranch } = await import("../../src/engine/kept.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const t3 = await import("../../src/t3.ts")
  const model = key + ":high", B = "ichor/q106"
  const p = save("project", { id: "p", name: "Fixture", url: home + "/origin", branch: "main", servers: [], rule: "any",
    push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const s = save("server", { id: "delta", ssh: "delta.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 16, load1: 0, freeGb: 14, totalGb: 24, diskGb: 100 } })
  const started = Date.now() - 209_000, ended = started + 128_462
  const thread = "mcp:c4cd0bde-1251-4af5-9d01-84d46db72a69", branch = B + "-16-3b8r9"
  const runId = `run:thread:${encodeURIComponent(thread)}:ordinal:1`
  const run = { server: s.id, thread, branch, started, ended, model, link: "", heard: 2 }
  const checkout = home + "/ichor/projects/p", data = home + "/.t3/userdata", worktreePath = home + "/prior"
  mkdirSync(data, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, stdio: "pipe" }).toString().trim()
  git("init", "-q", "-b", "main", checkout)
  git("-C", checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "Finished task 15")
  git("-C", checkout, "switch", "-qc", B)
  const saved = git("-C", checkout, "rev-parse", "HEAD")
  git("-C", checkout, "worktree", "add", "-qb", branch, worktreePath)
  git("init", "--bare", "-q", "-b", "main", p.url)
  git("-C", checkout, "remote", "add", "origin", p.url)
  const q = save("quest", { id: "q", n: 106, title: "Repair", goal: "Prove this work", project: p.id, state: "working",
    round: 8, at: started - 60_000, began: started - 59_000, starts: 6, commit: saved, words: ["First", "Second"],
    events: [{ what: "begun", n: 16, at: started }, { what: "again", n: 16, at: ended, cause: "answer", why: "The agent failed." }],
    threads: [thread], agents: [{ ...run, role: "repair", n: 16, state: "done" }] } as Kept) as Kept
  const why = "The agent failed."
  const t: KeptTask = { id: "part", quest: q.id, n: 16, role: "repair", title: "Repair failing proof", brief: "Fix the failure.",
    state: "waiting", tries: 1, after: [], wordsAt: 2, model, modelSource: "owner", why, tried: [why], run, parked: { thread, branch },
    providerRecovery: { attempts: 0, phase: "waiting", why: "", server: s.id, thread, branch, started,
      token: "original", runId, saved } }
  for (let n = 1; n < t.n; n++) save("task", { id: "done-" + n, quest: q.id, n, role: "builder", title: "Done " + n,
    brief: "Done", state: "done", tries: 1, after: [], commit: saved })
  const wanted = taskBranch(B, q, t), title = t3.titles.party(q, t)
  const intent: WorkerStart = { key: attemptKey(q, t), token: (ended + 1).toString(16).padStart(12, "0") + "123456789abc",
    origin: originOf(s, p), phase: "lookup", server: s.id, title, branch: wanted, base: "origin/" + wanted + "-parked",
    model, had: 2, fields: { model, modelSource: "owner" } }
  intent.lookupReceipt = lookupReceipt(intent)
  const part = () => get("task", t.id) as KeptTask
  const reset = (changes: Partial<KeptTask> = {}) => {
    save("task", JSON.parse(JSON.stringify({ ...t, workerStart: intent, ...changes })))
    taskWaits.delete(t.id)
  }
  reset()
  git("-C", checkout, "push", "-qu", "origin", "main", B, branch, "HEAD:refs/heads/" + wanted + "-parked")
  const db = new Database(data + "/statev2.sqlite", { create: true })
  db.exec(`CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs(thread_id, status, run_id);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json)`)
  db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [checkout])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES(?,'project',NULL,?)", [thread, JSON.stringify({ branch, worktreePath })])
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES(?,'failed',?)", [thread, runId])
  db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES(?,'{}')", [thread])
  db.close()
  const row = { threadId: thread, projectId: "project", title, status: "failed", latestRunId: runId, settled: false,
    waitingForInput: false, blockedOnThreadWait: false, pendingBackgroundTasks: [],
    createdAt: new Date(started - 3001).toISOString(), updatedAt: new Date(ended - 6287).toISOString() }
  const details = { ...row, worktreePath, branch, activeRunId: null, pendingRequestCount: 0, runCount: 1 }
  const resume = "[Q106][T16][REPAIR] Resume 1 · Repair failing proof"
  const replacement = { ...row, title: resume, threadId: "replacement", status: "running", latestRunId: "next:ordinal:1", createdAt: new Date().toISOString() }
  let rows: unknown[] = [row], shown: unknown = details, lastTurn = runId
  let submissions = 0, pickups = 0, reads = 0, readsAtLookup = -1, changed = false
  const unexpected: string[] = []
  const other = { ...row, threadId: "other", status: "completed", latestRunId: "other:ordinal:1" }
  const question: Question = { id: "one", n: 1, who: "task", task: t.n, thread, server: s.id, at: ended,
    parts: [{ text: "Continue?", choices: [] }], about: "other", kind: "asked", state: "open" }
  const conversation = { ...q, threads: [thread, other.threadId] }
  let duringRead: (() => void) | undefined
  byAgent.run = async (_, script, env) => {
    const ok = (data: unknown) => ({ ok: true, out: JSON.stringify(data), err: "" })
    if (script.includes("project add")) {
      git("-C", checkout, "fetch", "-q", "--prune", "origin")
      return ok({})
    }
    if (script.includes("thread list")) {
      if (pickups && readsAtLookup < 0) {
        readsAtLookup = reads
        if (changed) writeFileSync(worktreePath + "/late", "new unsaved work")
      }
      return ok(rows)
    }
    if (script.includes("thread show") && env.ID === other.threadId) {
      duringRead?.()
      return ok({ thread: { ...other, branch: B + "-16-other", pendingRequestCount: 0, activeRunId: null } })
    }
    if (script.includes("thread show") && env.ID === "replacement") return ok({ thread: { ...replacement, branch: wanted,
      activeRunId: replacement.latestRunId, pendingRequestCount: 0, link: "" } })
    if (script.includes("thread show")) return ok({ thread: shown, error: "The agent failed.",
      messages: env.N === "1" ? [{ role: "user", text: "Repair failing proof", runId: lastTurn }] : [] })
    if (script.includes("thread start")) {
      submissions++
      console.log("T3 CLI intercepted", env.TITLE, env.BASE, saved, "writer reads after preflight", reads - readsAtLookup)
      assert.equal(part().workerStart?.phase, "submit")
      assert.equal(part().providerRecovery?.saved, saved)
      assert.equal(env.BRANCH, wanted)
      assert.equal(env.TITLE, resume)
      assert.equal(env.BASE, intent.base)
      assert.equal(git("-C", checkout, "rev-parse", env.BASE!), saved)
      assert(reads > readsAtLookup, "a fresh writer check is required after the lookup")
      rows = [row, replacement]
      return ok({ threadId: "replacement", projectId: "project" })
    }
    if (script.includes("statev2.sqlite") || script.includes("@writer") || script.includes(t3.PICKUP)) {
      if (script.includes(t3.PICKUP)) pickups++
      if (script.includes("@writer")) reads++
      const result = Bun.spawnSync(["bash", "-c", script], { cwd: home,
        env: { ...process.env, ...env, HOME: home, T3CODE_HOME: home + "/.t3" } })
      return { ok: result.success, out: result.stdout.toString(), err: result.stderr.toString() }
    }
    unexpected.push(script.slice(0, 60))
    throw Error("Unexpected command")
  }
  const probe = () => t3.findWorkerStart(s, p, part().workerStart!)
  const step = () => taskStep(q.id, t.id)
  const result = await probe()
  await step()
  console.log("Q106 T16", { result, intent: part().workerStart?.phase, wait: taskWaits.get(t.id)?.wait, submissions, pickups })
  assert.equal(result, null, "the earlier failed branch must not mask an empty preflight")
  assert.equal(part().workerStart, undefined)
  assert.equal(part().workerRepairs?.count, 1)
  assert.equal(part().tries, 1)
  assert.equal(submissions + pickups, 0)
  const queued = part()
  reset()

  // Some workers report counts and timestamps on only one of list and show.
  for (const listing of [{ ...row, createdAt: undefined }, row, { ...row, queuedMessageCount: 0, pendingMessages: [] }]) {
    rows = [listing]
    for (const createdAt of [undefined, row.createdAt]) {
      shown = { ...details, createdAt }
      assert.equal(await probe(), null)
    }
  }
  shown = details
  const conflicts: string[] = []
  const held = async (what: string) => {
    reset()
    await step()
    if (!part().workerStart || part().workerRepairs || part().tries !== 1 || submissions || pickups) conflicts.push(what)
    else assert.deepEqual(part().workerStart, intent)
  }
  rows = [{ ...row, queuedMessageCount: 1 }]
  await held("listed message")
  rows = [{ ...row, createdAt: new Date(ended + 1).toISOString() }]
  await held("listed creation after end")
  rows = [row]
  for (const state of ["open", "answered"] as const) {
    save("quest", { ...q, questions: [{ ...question, state, sent: false }] })
    await held(state)
  }
  save("quest", conversation)
  rows = [row, other]
  duringRead = () => save("quest", { ...conversation, questions: [question] })
  await held("question arriving during another candidate read")
  save("quest", conversation)
  duringRead = () => save("task", { ...part(), providerRecovery: { ...t.providerRecovery!, saved: "1".repeat(40) } } as KeptTask)
  await held("receipt changing during another candidate read")
  duringRead = undefined
  save("quest", { ...q, questions: [question] })
  save("server", { ...s, on: false })
  await held("open question while the worker is offline")
  save("server", s)
  console.log("Conflicts that incorrectly consumed a retry", conflicts)
  assert.deepEqual(conflicts, [])
  save("quest", q)
  rows = [row]
  reset()
  for (const patch of [{ pendingMessageCount: 1 }, { queuedMessageCount: "0" }, { pendingMessages: [{}] },
    { queuedMessages: "not a list" }, { createdAt: "bad" }, { createdAt: new Date(started - 3000).toISOString() }]) {
    rows = [{ ...row, ...patch }]
    assert.equal(await probe(), undefined, JSON.stringify(patch))
    rows = [row]
    shown = { ...details, ...patch }
    assert.equal(await probe(), undefined, JSON.stringify(patch))
    shown = details
  }
  for (const createdAt of [new Date(ended + 1).toISOString(), "invalid"]) {
    rows = [{ ...row, createdAt }]
    shown = { ...details, createdAt }
    assert.equal(await probe(), undefined)
  }
  shown = details
  rows = [row]
  save("quest", { ...q, questions: [{ ...question, state: "answered", sent: true }, { ...question, thread: "unrelated" }] })
  assert.equal(await probe(), null)
  save("quest", q)
  for (const patch of [{ status: "running" }, { activeRunId: "active" }, { pendingRequestCount: 1 }, { pendingRequestCount: undefined },
    { pendingQuestionRequestIds: ["question"] }, { pendingBackgroundTasks: [{}] }, { queuedMessageCount: 1 }, { branch: B + "-16-xxxxx" },
    { threadId: "another" }, { projectId: "another" }, { latestRunId: runId + "2" }, { updatedAt: new Date(ended + 1).toISOString() }]) {
    shown = { ...details, ...patch }
    assert.equal(await probe(), undefined, JSON.stringify(patch))
  }
  shown = { ...details, branch: wanted }
  assert.equal(await probe(), undefined, "a failure on the intended branch is ambiguous")
  for (const updatedAt of [started - 1, ended + 1].map(at => new Date(at).toISOString())) {
    rows = [{ ...row, updatedAt }]
    shown = { ...details, updatedAt }
    assert.equal(await probe(), undefined, "last update outside the recorded run")
  }
  shown = details
  for (const patch of [{ settled: true }, { activeRunId: runId }, { latestRunId: undefined }, { waitingForInput: true },
    { blockedOnThreadWait: true }, { pendingBackgroundTasks: [{}] }, { parentThreadId: "parent" }]) {
    rows = [{ ...row, ...patch }]
    assert.equal(await probe(), undefined, JSON.stringify(patch))
  }
  rows = [row]
  for (const patch of [{ stop: "unconfirmed" as const }, { phase: "preserving" as const }, { server: "other" },
    { thread: "other" }, { branch: wanted }, { started: started + 1 }, { saved: "0".repeat(40) }, { saved: undefined },
    { runId: runId + "2" }, { token: undefined }]) {
    reset({ providerRecovery: { ...t.providerRecovery!, ...patch } })
    assert.equal(await probe(), undefined, JSON.stringify(patch))
  }
  for (const changes of [{ providerRecovery: undefined }, { parked: { thread, branch, from: "elsewhere" } },
    { parked: { thread, branch, snapshot: "1".repeat(40) } }, { run: { ...run, ended: undefined } },
    { workerStart: { ...intent, lookupReceipt: undefined } }]) {
    reset(changes)
    assert.equal(await probe(), undefined)
  }
  reset()
  const prior = q.agents![0]!
  for (const agents of [[], [prior, prior], [{ ...prior, ended: ended + 1 }], [{ ...prior, model: "other" }],
    [{ ...prior, n: 15 }], [{ ...prior, state: "running" as const }]]) {
    save("quest", { ...q, agents })
    assert.equal(await probe(), undefined)
  }
  save("quest", q)
  lastTurn = runId + "2"
  assert.equal(await probe(), undefined)
  lastTurn = runId
  rows = [row, row]
  await step()
  assert.deepEqual(part().workerStart, intent)
  rows = [row]
  reset({ workerStart: { ...intent, phase: "submit", lookupReceipt: undefined } })
  await step()
  assert.equal(part().workerStart?.phase, "submit")
  reset({ workerStart: { ...intent, lookupReceipt: "broken" } })
  await step()
  assert.equal(part().workerStart?.lookupReceipt, "broken")
  assert.equal(submissions + pickups, 0)
  console.log("Duplicate, ambiguous, submitted and mismatched attempts stayed held.")
  save("task", queued)
  await step()
  console.log("Retry", { submissions, pickups, reads, state: part().state, tries: part().tries, wait: part().modelWhy })
  assert.deepEqual([submissions, pickups, part().state, part().tries], [1, 1, "running", 2])
  assert.equal(part().run?.thread, "replacement")
  assert.equal(part().run?.branch, wanted)
  assert.equal(git("-C", worktreePath, "rev-parse", "HEAD"), saved)
  assert.equal(part().providerRecovery?.attempts, 1)
  assert((get("quest", q.id) as Kept).threads?.includes(thread))
  assert.equal(part().workerStart, undefined)
  assert.equal(git("-C", p.url, "rev-parse", wanted + "-parked"), saved)
  await step()
  assert.equal(submissions, 1)
  assert.deepEqual(unexpected, [])
  console.log("One replacement from the exact saved commit. The next worker step sent no duplicate.")
  save("quest", q)
  save("task", queued)
  rows = [row]
  readsAtLookup = -1
  changed = true
  await step()
  console.log("Changed checkout", { submissions, pickups, reads, readsAtLookup, state: part().state, wait: part().modelWhy })
  assert(readsAtLookup > 0 && reads > readsAtLookup)
  assert.match(part().modelWhy ?? "", /verify the saved work/)
  assert.equal(submissions, 1)
  assert.equal(pickups, 2)
  assert.equal(part().state, "waiting")
  assert.equal(part().tries, 1)
  assert.equal(git("-C", worktreePath, "status", "--porcelain"), "?? late")
  assert.deepEqual(unexpected, [])
} finally {
  rmSync(home, { recursive: true, force: true })
}
