/** Q103: a proof-only repair reused its builder's thread without a new commit.
 * The next offer was never sent, then two other repairs joined the quest.
 * Real Git, worktree and T3 projection; the shape follows the masked live task. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { spyOn } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-proof-only-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_EMPTY: "1", ICHOR_TEST: "1", T3CODE_HOME: home + "/.t3" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byAgent } = await import("../../src/servers.ts")
  const { save, get, remove } = await import("../../src/store.ts")
  const { detachBorrowedRun } = await import("../../src/engine/borrowed-run.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { sending } = await import("../../src/thread-sending.ts")
  const t3 = await import("../../src/t3.ts")
  const B = "ichor/q103", old = B + "-5-11oab", left = B + "-8-36gpu", right = B + "-9-36gpu"
  const root = join(home, "ichor/git/demo"), url = join(home, "origin.git"), checkout = join(home, "ichor/projects/demo")
  const work = join(home, "tree"), data = join(home, ".t3/userdata")
  for (const dir of [root, data, checkout]) mkdirSync(dir, { recursive: true })
  const isolated = { HOME: home, PATH: process.env.PATH!, T3CODE_HOME: join(home, ".t3"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", TMPDIR: home, ICHOR_TEST: "1" }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: root, env: isolated, encoding: "utf8" }).trim()
  git("init", "-q", "--bare", "-b", "main", url)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", url)
  const commit = (file: string) => {
    writeFileSync(join(root, file), file)
    git("add", file)
    git("commit", "-qm", file)
    return git("rev-parse", "HEAD")
  }
  const early = commit("early"), owner = commit("builder"), failed = commit("failed-check")
  git("checkout", "-qb", left)
  const l = commit("approval")
  git("checkout", "-qb", right, failed)
  const r = commit("safety")
  git("checkout", "-q", "--detach", left)
  git("merge", "-q", "--no-ff", "-m", "joined", right)
  const joined = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "main", left, right, joined + ":refs/heads/" + B, owner + ":refs/heads/" + old)
  git("clone", "-q", url, checkout)
  const addTree = () => git("-C", checkout, "worktree", "add", "-q", "-B", old, work, "origin/" + old)
  addTree()
  const remote = (...args: string[]) => git("--git-dir", url, "update-ref", ...args)
  const thread = "mcp:masked", model = "codex/gpt-6.3-astra:medium", at = Date.now() - 90_000
  const db = new Database(join(data, "statev2.sqlite"), { create: true })
  db.exec("CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);" +
    "CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, payload_json);" +
    "CREATE TABLE orchestration_v2_projection_runs(thread_id, status, run_id, ordinal, requested_at, completed_at, payload_json);" +
    "CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, status);" +
    "CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json);")
  type Turn = [status: string, asked: number, done: number, started?: number | null]
  // Quest 103: a cancelled first turn, the builder's result, then the repair.
  const live: Turn[] = [["cancelled", 11, 12], ["completed", 13, 16], ["completed", 21, 22]], plain: Turn[] = [["completed", 11, 16], ["completed", 21, 22]]
  const runId = (n: number) => `run:thread:${encodeURIComponent(thread)}:ordinal:${n}`
  const history = (turns: Turn[]) => {
    db.run("DELETE FROM orchestration_v2_projection_runs")
    turns.forEach(([status, asked, done, started = asked], i) => db.run("INSERT INTO orchestration_v2_projection_runs VALUES(?,?,?,?,?,?,?)",
      [thread, status, runId(i + 1), i + 1, new Date(at + asked).toISOString(), new Date(at + done).toISOString(),
        JSON.stringify({ startedAt: started == null ? null : new Date(at + started).toISOString() })]))
  }
  db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [checkout])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES(?,'project',NULL,'{}')", [thread])
  const project = (settled = true) => db.run("UPDATE orchestration_v2_projection_threads SET payload_json=?",
    [JSON.stringify({ branch: old, worktreePath: work, ...(settled && { settledAt: new Date(at).toISOString() }) })])
  project()
  const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const load = { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 }
  const husk = save("server", { id: "husk", ssh: "worker.invalid", on: true, load })
  save("server", { id: "delta", ssh: "other.invalid", on: true, load })
  const run = (id: string, server: string, branch: string, started: number) =>
    ({ server, thread: id, started: at + started, ended: at + started + 1, branch, model, link: "" })
  const built = { ...run(thread, "husk", old, 10), ended: at + 18 }, reused = { ...run(thread, "husk", old, 20), ended: at + 24, seen: "built", seenCount: 2 }
  const part = (n: number, role: "scout" | "builder" | "repair", x: Partial<KeptTask>) => save("task", { id: "task" + n, n, quest: "q", role,
    title: "Task", brief: "Fix", after: [], state: "done", tries: 1, ...(x.commit && { proved: x.commit }), ...x } as KeptTask) as KeptTask
  part(1, "scout", { summary: "Read", run: run("one", "husk", B + "-1-11oab", 1) })
  part(2, "builder", { commit: early, run: run("two", "husk", B + "-2-11oab", 2) })
  const first = part(5, "builder", { commit: owner, run: built })
  let proof = part(6, "repair", { commit: owner, base: owner, run: reused })
  part(7, "repair", { commit: failed, base: owner, run: run("seven", "delta", B + "-7-36gpu", 30) })
  const a = part(8, "repair", { commit: l, base: failed, run: run("eight", "delta", left, 50) })
  const b = part(9, "repair", { commit: r, base: failed, run: run("nine", "delta", right, 51) })
  const quest = save("quest", { id: "q", project: p.id, n: 103, title: "Fixture", goal: "Repair", round: 3, starts: 1, state: "working",
    at, began: at, commit: failed, threads: [thread, "eight", "nine"],
    agents: [{ ...built, role: "builder", n: 5, state: "done" }] } as Kept) as Kept
  let task = save("task", { id: "repair", quest: "q", n: 10, role: "repair", title: "Repair failing proof", brief: "Correct the command",
    after: [], tries: 0, state: "waiting", together: true, tested: true, run: { ...reused, ended: at + 40 }, why: "The proof command failed.",
    parked: { thread, branch: old, from: "husk", said: "Only the proof command was wrong; no repository files need changes.", unsentRepair: true },
    providerRecovery: { attempts: 0, phase: "checking", thread, started: reused.started, server: "husk", branch: old, token: "masked",
      why: "Thread, project, branch, checkout or retention identity is uncertain." } } as KeptTask) as KeptTask
  const read = () => get("task", "repair") as KeptTask
  const row: Record<string, unknown> = { threadId: thread, branch: old, worktreePath: work, runCount: 3, settled: true,
    pendingRequestCount: 0, activeRunId: null, status: "completed" }
  let race: (() => void) | undefined
  byAgent.run = async (_, script, env) => {
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: row, messages: [] }), err: "" }
    if (script.includes("@writer")) assert.equal(env.SAVE, "", "Inspection must not save or change the author's checkout")
    else if (script.includes("git merge-tree")) race?.()
    // A failed comparison may refresh Ichor's own clone, inside this home only.
    else if (!/@terminal|@cleared|@turns|git ls-remote|root="\$HOME\/ichor\/git"/.test(script)) throw new Error("Unexpected worker action")
    const result = Bun.spawnSync(["bash", "-c", script], { env: { ...isolated, ...env }, cwd: root })
    return { ok: result.success, out: result.stdout.toString(), err: result.stderr.toString() }
  }
  const detach = () => detachBorrowedRun(p, get("quest", "q") as Kept, read())
  const untouched = git("ls-remote", "--refs", "origin")
  const removeTree = () => { git("-C", checkout, "worktree", "remove", "--force", work) }

  const accepts = async (what: string) => {
    save("task", task)
    assert.equal(await detach(), true, what)
    const now = read()
    assert.equal(now.parked?.ownedMerge?.tip, joined, what)
    assert.deepEqual([now.run, now.providerRecovery, now.together, now.tries, now.brief], [undefined, undefined, undefined, 0, task.brief])
    for (const t of [first, proof, a, b]) assert.equal(get("task", t.id), t)
    assert.equal(git("ls-remote", "--refs", "origin"), untouched)
  }
  const reject = async (why: string, change?: () => void, undo?: () => void) => {
    save("task", task)
    change?.()
    const before = read()
    assert.equal(await detach(), false, why)
    assert.equal(read(), before, why)
    undo?.()
  }
  const patch = (x: Partial<KeptTask>) => () => { save("task", { ...task, ...x } as KeptTask) }
  const other = (t: KeptTask, x: Partial<KeptTask>): [() => void, () => void] =>
    [() => { save("task", { ...t, ...x } as KeptTask) }, () => { save("task", t) }]
  const asked = (x: Partial<Kept>): [() => void, () => void] => [() => { save("quest", { ...quest, ...x } as Kept) }, () => { save("quest", quest) }]
  const seen = (key: string, value: unknown): [() => void, () => void] => {
    const was = row[key]
    return [() => { row[key] = value }, () => { row[key] = was }]
  }
  const ref = (name: string, to: string, back?: string): [() => void, () => void] =>
    [() => { remote(name, to) }, () => { back ? remote(name, back) : remote("-d", name) }]
  const sql = (change: string, undo: string): [() => void, () => void] => [() => { db.exec(change) }, () => { db.exec(undo) }]
  const host = (x: object): [() => void, () => void] => [() => { save("server", { ...husk, ...x }) }, () => { save("server", husk) }]
  /** How many turns the builder took before the repair reused its thread. */
  const shape = (turns: Turn[]) => {
    history(turns)
    row.runCount = turns.length
    const seenCount = turns.length - 1
    proof = save("task", { ...proof, run: { ...proof.run!, seenCount } } as KeptTask) as KeptTask
    task = { ...task, run: { ...task.run!, seenCount } }
  }
  const turns = (...x: Turn[]): [() => void, () => void] => [() => { history(x); row.runCount = x.length }, () => { history(live); row.runCount = live.length }]
  shape(live)
  await accepts("cancelled turn, result and repair, clean checkout")
  // T3 registers the request and then acknowledges it. Ichor records that
  // acknowledgement before the provider starts the actual repair.
  shape([live[0]!, live[1]!, ["completed", 19, 23, 21]])
  await accepts("repair registered by T3 before Ichor received the send receipt")
  shape(live)
  const foreign: [string, () => void, (() => void)?][] = [
    ["turn between builder and repair", ...turns(["cancelled", 11, 12], ["completed", 19, 20], ["completed", 21, 22])],
    ["builder's result ended after its run", ...turns(["cancelled", 11, 12], ["completed", 13, 19], ["completed", 21, 22])],
    ["turn before the builder", ...turns(["cancelled", 5, 6], ["completed", 13, 16], ["completed", 21, 22])],
    ["repair asked before it was offered", ...turns(live[0]!, live[1]!, ["completed", 19, 22])],
    ["repair before builder finished", ...turns(live[0]!, live[1]!, ["completed", 17, 23, 21])],
    ["unknown repair start before receipt", ...turns(live[0]!, live[1]!, ["completed", 19, 23, null])],
    ["provider started before request", ...turns(live[0]!, live[1]!, ["completed", 21, 23, 20])],
    ["provider started after completion", ...turns(live[0]!, live[1]!, ["completed", 21, 23, 24])],
    ["repair ended after its run", ...turns(live[0]!, live[1]!, ["completed", 21, 30])],
    ["later turn", ...turns(...live, ["completed", 60, 61])],
    ["later turn hidden by the count", () => history([...live, ["completed", 60, 61]]), () => history(live)],
    ["missing turn", ...turns(...plain)],
    ["builder's result cancelled", ...turns(live[0]!, ["cancelled", 13, 16], live[2]!)],
    ["repair cancelled", ...turns(live[0]!, live[1]!, ["cancelled", 21, 22])],
    ["first turn failed", ...turns(["failed", 11, 12], live[1]!, live[2]!)],
    ["overlapping turns", ...turns(["cancelled", 11, 15], ["completed", 13, 16], live[2]!)],
    ["foreign turn id", () => db.run("UPDATE orchestration_v2_projection_runs SET run_id='foreign' WHERE ordinal=1"), () => history(live)],
    ["contradictory run data", () => db.run(`UPDATE orchestration_v2_projection_runs SET payload_json='{"ordinal":2}' WHERE ordinal=3`), () => history(live)],
    ["contradictory provider start", () => db.run(`UPDATE orchestration_v2_projection_runs SET payload_json='{"startedAt":null,"startedAt":null}' WHERE ordinal=3`), () => history(live)],
    ["turn without an end", () => db.run("UPDATE orchestration_v2_projection_runs SET completed_at=NULL WHERE ordinal=1"), () => history(live)],
    ["repair saw fewer turns", ...other(proof, { run: { ...proof.run!, seenCount: 1 } })],
    ["repair and offer saw different results", ...other(proof, { run: { ...proof.run!, seen: "else" } })],
    ["turn count not a number", patch({ run: { ...task.run!, seenCount: 1.5 } })],
    ["unsaved file", () => writeFileSync(join(work, "late"), "work"), () => rmSync(join(work, "late"))],
    ["checkout gone with a cancelled turn", removeTree, addTree],
  ]
  for (const x of foreign) await reject(...x)
  await accepts("restored after every exclusion")
  console.log("Accepted three turns placed in two recorded runs. Kept protected:", foreign.length, "foreign, missing or unexplained histories.")

  shape(plain)
  await accepts("one builder turn, clean checkout")
  removeTree()
  await accepts("checkout removed after settling")
  console.log("One builder turn released with a clean checkout, and after cleanup with only the exact local branch.")

  const cases: [string, () => void, (() => void)?][] = [
    ["may have been sent", patch({ parked: { ...task.parked!, unsentRepair: undefined } })],
    ["already tried", patch({ tries: 1 })],
    ["recovery attempted", patch({ providerRecovery: { ...task.providerRecovery!, attempts: 1 } })],
    ["unconfirmed stop", patch({ providerRecovery: { ...task.providerRecovery!, stop: "unconfirmed" } })],
    ["pending launch", patch({ workerStart: { phase: "submit" } as KeptTask["workerStart"] })],
    ["saved files", patch({ parked: { ...task.parked!, snapshot: owner } })],
    ["builder not proved", ...other(first, { proved: undefined })],
    ["repair not proved", ...other(proof, { proved: undefined })],
    ["sibling not proved", ...other(a, { proved: undefined })],
    ["sibling still running", ...other(b, { state: "running" })],
    ["sibling repeats the author's commit", ...other(a, { commit: owner, proved: owner })],
    ["paused", ...asked({ state: "paused" })],
    ["open question on the thread", ...asked({ questions: [{ thread, state: "open" }] } as unknown as Partial<Kept>)],
    ["this repair already began", ...asked({ events: [{ what: "begun", n: 10, at }] } as Partial<Kept>)],
    ["claimed by another quest", () => { save("task", { ...b, id: "foreign", quest: "elsewhere", run: built } as KeptTask) }, () => remove("task", "foreign")],
    ["message on its way", () => { sending.set(thread, Promise.resolve()) }, () => { sending.delete(thread) }],
    ["server switched off", ...host({ on: false })],
    ["server lost", ...host({ load: { ...load, online: false } })],
    ["third turn", ...seen("runCount", 3)],
    ["turn active", ...seen("activeRunId", "live")],
    ["request pending", ...seen("pendingRequestCount", 1)],
    ["thread not settled after cleanup", ...seen("settled", false)],
    ["settling not recorded", () => project(false), () => project()],
    ["hidden queued turn", ...sql(`INSERT INTO orchestration_v2_projection_runs VALUES('${thread}','queued','third',3,NULL,NULL,NULL)`, "DELETE FROM orchestration_v2_projection_runs WHERE run_id='third'")],
    ["interrupted turn after cleanup", ...sql("UPDATE orchestration_v2_projection_runs SET status='interrupted' WHERE ordinal=2", "UPDATE orchestration_v2_projection_runs SET status='completed' WHERE ordinal=2")],
    ["local branch moved", () => git("-C", checkout, "branch", "-f", old, failed), () => git("-C", checkout, "branch", "-f", old, owner)],
    ["author's branch moved", ...ref("refs/heads/" + old, failed, owner)],
    ["unexpected save", ...ref("refs/ichor/parked/mcp-masked", owner)],
    ["earlier attempt of this repair", ...ref("refs/heads/" + B + "-10-36gpu", owner)],
    ["quest branch moved", ...ref("refs/heads/" + B, l, joined)],
    ["sibling branch moved", ...ref("refs/heads/" + right, failed, r)],
    ["concurrent writer", () => { race = () => save("task", { ...a, state: "running" }) }, () => { race = undefined; save("task", a) }],
  ]
  for (const x of cases) await reject(...x)
  // The same shape with the checkout back: files nobody saved must hold it.
  addTree()
  writeFileSync(join(work, "unsaved"), "work")
  await reject("unsaved file in the checkout")
  rmSync(join(work, "unsaved"))
  const wrong = git("commit-tree", failed + "^{tree}", "-p", l, "-p", r, "-m", "wrong join")
  git("push", "-q", "origin", wrong + ":refs/heads/wrong")
  await reject("join with other content", ...ref("refs/heads/" + B, wrong, joined))
  remote("-d", "refs/heads/wrong")
  console.log("Kept protected:", cases.length + 2, "unsafe or uncertain states.")

  // End to end in the live shape: two dispatches, one new worker, one try.
  shape(live)
  save("task", task)
  let sends = 0, late: (() => void) | undefined
  spyOn(t3, "start").mockImplementation(async (s, _, x) => {
    await x.beforeLookup!()
    late?.()
    await x.beforeSubmit!()
    assert.equal(x.guard!(), true)
    assert.equal(x.base, "origin/" + B)
    assert.match(x.branch, /^ichor\/q103-10-[a-z0-9]+$/)
    sends++
    return { server: s.id, thread: "new", model, branch: x.branch, started: Date.now(), link: "" }
  })
  const step = () => taskStep("q", "repair")
  await step()
  assert.equal(read().run, undefined)
  // A checkout that changes between release and launch stops the launch.
  late = () => writeFileSync(join(work, "late"), "work")
  await step()
  assert.deepEqual([sends, read().state, read().tries, read().run], [0, "waiting", 0, undefined])
  late = undefined
  rmSync(join(work, "late"))
  await Promise.all([step(), step()])
  assert.equal(read().state, "running", (get("quest", "q") as Kept).why)
  assert.deepEqual([sends, read().run?.thread, read().tries, read().commit, read().proved], [1, "new", 1, undefined, undefined])
  assert.equal(git("ls-remote", "--refs", "origin"), untouched)
  for (const t of [first, proof, a, b]) assert.equal(get("task", t.id), t)
  console.log("Two dispatches started one new repair with its own proof still to do. A late change stopped the launch.")
  db.close()
} finally { rmSync(home, { recursive: true, force: true }) }
