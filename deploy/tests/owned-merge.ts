/** A shared builder thread advanced once, and two other repairs joined.
 * Prove the two original turns with a real worktree and T3 projection. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-owned-merge-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_EMPTY: "1", ICHOR_TEST: "1", T3CODE_HOME: home + "/.t3" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byAgent } = await import("../../src/servers.ts")
  const { save, get, remove } = await import("../../src/store.ts")
  const { detachBorrowedRun } = await import("../../src/engine/borrowed-run.ts")
  const { taskBranch } = await import("../../src/engine/kept.ts")
  const { workerSlot } = await import("../../src/engine/worker-start.ts")
  const { preparePickup } = await import("../../src/engine/parked-pickup.ts")
  const { sending } = await import("../../src/thread-sending.ts")
  const B = "ichor/q108", old = B + "-3-abcde", left = B + "-6-parts", right = B + "-7-parts"
  const root = join(home, "ichor/git/demo"), url = join(home, "origin.git"), checkout = join(home, "ichor/projects/demo")
  const work = join(home, "tree"), data = join(home, ".t3/userdata")
  for (const dir of [root, data, checkout]) mkdirSync(dir, { recursive: true })
  const isolated = { HOME: home, PATH: process.env.PATH!, T3CODE_HOME: join(home, ".t3"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", TMPDIR: home }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: root, env: isolated, encoding: "utf8" }).trim()
  git("init", "-q", "--bare", "-b", "main", url)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", url)
  const commit = (title: string) => {
    writeFileSync(join(root, "file"), title)
    git("add", "file")
    git("commit", "--allow-empty", "-qm", title)
    return git("rev-parse", "HEAD")
  }
  const first = commit("builder"), owner = commit("repair"), failed = commit("comparison")
  git("checkout", "-qb", left)
  const l = commit("fix")
  git("checkout", "-qb", right, failed)
  commit("same change in parallel")
  writeFileSync(join(root, "file"), "fix")
  git("add", "file")
  git("commit", "--amend", "-qm", "right")
  const replace = git("rev-parse", "HEAD")
  git("checkout", "-q", "--detach", left)
  git("merge", "-q", "--no-ff", "-m", "joined", replace)
  const joined = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}")
  assert.equal(tree, git("merge-tree", "--write-tree", l, replace))
  git("push", "-q", "origin", "main", left, right, joined + ":refs/heads/" + B, owner + ":refs/heads/" + old)
  git("clone", "-q", url, checkout)
  git("-C", checkout, "worktree", "add", "-qb", old, work, "origin/" + old)
  const remote = (...args: string[]) => git("--git-dir", url, "update-ref", ...args)
  const db = new Database(join(data, "statev2.sqlite"), { create: true })
  db.exec("CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);" +
    "CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, payload_json);" +
    "CREATE TABLE orchestration_v2_projection_runs(thread_id, status, run_id);" +
    "CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, status);" +
    "CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json);" +
    "INSERT INTO orchestration_v2_projection_runs VALUES('old','completed','first'),('old','completed','second')")
  db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [checkout])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES('old','project',NULL,?)", [JSON.stringify({ branch: old, worktreePath: work })])
  const model = "codex/gpt-6.3-astra:medium", at = Date.now() - 90000
  const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const host = save("server", { id: "husk", ssh: "worker.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const source = { server: host.id, thread: "old", started: at + 1, ended: at + 2, branch: old, model, link: "" }
  const update = { ...source, started: at + 3, ended: at + 4, seen: "first", seenCount: 1 }
  const quest = save("quest", { id: "q", project: p.id, n: 108, title: "Fixture", goal: "Repair", round: 3, starts: 3, state: "working",
    at, began: at, commit: failed, threads: ["old", "left", "right"],
    agents: [{ ...source, role: "builder", n: 3, state: "done" }] } as Kept) as Kept
  const current = () => get("quest", "q") as Kept
  const part = (n: number, commit: string, run: typeof source, base?: string) => save("task", { id: "task" + n, n, quest: "q",
    role: n === 3 ? "builder" : "repair", title: "Task", brief: "Fix", after: [], state: "done", tries: 1, base,
    commit, proved: commit, run } as KeptTask) as KeptTask
  const a = part(3, first, source), b = part(4, owner, update, owner)
  const c = part(6, l, { ...source, thread: "left", branch: left, started: at + 6, ended: at + 8 }, failed)
  const d = part(7, replace, { ...source, thread: "right", branch: right, started: at + 7, ended: at + 9 }, failed)
  const task = save("task", { id: "repair", quest: "q", n: 8, role: "repair", title: "Repair", brief: "Check again",
    after: [], tries: 0, state: "waiting", together: true, tested: true, run: { ...update, ended: at + 5 },
    parked: { thread: "old", branch: old, from: host.id, unsentRepair: true },
    providerRecovery: { attempts: 0, thread: "old", started: update.started, server: host.id, branch: old, phase: "blocked",
      why: "Worker assignment or task ownership changed.", token: "saved" } } as KeptTask) as KeptTask
  const read = () => get("task", "repair") as KeptTask
  const row = { threadId: "old", branch: old, worktreePath: work, runCount: 2, settled: true, pendingRequestCount: 0,
    activeRunId: null, status: "completed" }
  let race: (() => void) | undefined, reads = 0, joins = 0, probes = 0
  byAgent.run = async (_, script, env) => {
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: row, messages: [] }), err: "" }
    if (script.includes("@terminal")) probes++
    else if (script.includes("@writer")) assert.equal(env.SAVE, "")
    else if (script.includes("git ls-remote")) {
      reads++
      if (script.includes("git merge-tree")) { joins++; race?.() }
    } else throw new Error("Unexpected worker action")
    const result = Bun.spawnSync(["bash", "-c", script], { env: { ...isolated, ...env }, cwd: root })
    return { ok: result.success, out: result.stdout.toString(), err: result.stderr.toString() }
  }
  const detach = () => detachBorrowedRun(p, current(), read())
  const untouched = git("ls-remote", "--refs", "origin")
  const detached = await detach()
  console.log("Two completed turns, two proved sibling tips, one exact merge", { detached, probes, reads, joins })
  assert.equal(detached, true)
  const offer = read()
  assert.equal(offer.parked?.ownedMerge?.tip, joined)
  assert.equal(offer.run, undefined)
  assert.equal(offer.providerRecovery, undefined)
  assert.equal(offer.tries, 0)
  for (const t of [a, b, c, d]) assert.equal(get("task", t.id), t)
  assert.equal(current().commit, failed)
  const reject = async (why: string, patch?: Partial<KeptTask>) => {
    const candidate = save("task", { ...task, ...patch } as KeptTask)
    assert.equal(await detach(), false, why)
    assert.equal(read(), candidate, why)
  }
  await reject("no unsent receipt", { parked: { ...task.parked!, unsentRepair: undefined } })
  await reject("already tried", { tries: 1 })
  await reject("a takeover is underway", { providerRecovery: { ...task.providerRecovery!, attempts: 1 } })
  save("task", { ...a, proved: undefined } as KeptTask)
  await reject("no original proof")
  save("task", { ...a, proved: failed, commit: failed } as KeptTask)
  await reject("later work is not an ancestor of the repair")
  save("task", a)
  save("task", { ...c, proved: undefined } as KeptTask)
  await reject("missing sibling proof")
  save("task", c)
  save("task", { ...d, id: "other", quest: "elsewhere", run: source })
  await reject("another quest claims the thread")
  remove("task", "other")
  save("quest", { ...quest, state: "paused" })
  await reject("paused")
  save("quest", quest)
  sending.set("old", Promise.resolve())
  await reject("still sending")
  sending.delete("old")
  row.runCount = 3
  await reject("unexpected turn")
  row.runCount = 2
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES('old','queued','third')")
  await reject("hidden queued turn")
  db.exec("DELETE FROM orchestration_v2_projection_runs WHERE run_id='third'")
  writeFileSync(join(work, "unsaved"), "work")
  await reject("untracked work")
  rmSync(join(work, "unsaved"))
  for (const ref of ["refs/ichor/parked/old", "refs/heads/" + B + "-8-attempt"]) {
    remote(ref, owner)
    await reject("unexpected save or destination")
    remote("-d", ref)
  }
  const wrong = git("commit-tree", failed + "^{tree}", "-p", l, "-p", replace, "-m", "wrong join")
  git("push", "-q", "origin", wrong + ":refs/heads/wrong")
  remote("refs/heads/" + B, wrong)
  await reject("same parents with unproved content")
  remote("refs/heads/" + B, joined)
  remote("-d", "refs/heads/wrong")
  race = () => save("task", { ...c, state: "running" })
  await reject("concurrent writer")
  race = undefined
  save("task", c)
  console.log("Missing evidence, a submitted turn, pause, hidden queue, dirty work, foreign ownership, extra refs, forged join and concurrent writer blocked.")
  for (const [count, tip] of [[0, failed], [1, l]] as const) {
    remove("task", d.id)
    if (!count) remove("task", c.id)
    remote("refs/heads/" + B, tip)
    save("task", task)
    assert.equal(await detach(), true)
    assert.equal(read().parked?.ownedMerge?.tip, tip)
    save("task", c)
    save("task", d)
  }
  remote("refs/heads/" + B, joined)
  console.log("An unchanged comparison and a single fast-forward also required the exact proved tip.")
  const submit = async () => {
    const t = save("task", JSON.parse(JSON.stringify(offer))) as KeptTask
    const q = current(), branch = taskBranch(B, q, t), pickup = await preparePickup(p, q, t, branch)
    assert.deepEqual(pickup, { base: "origin/" + B, parked: false })
    const start = workerSlot(p, q, t).submission({ title: "Retry", server: host.id, model, base: "origin/" + B, branch, had: 0 }, () => true)
    await start.beforeLookup()
    await start.beforeSubmit()
    return start
  }
  const tampered = save("task", { ...offer, parked: { ...offer.parked!,
    ownedMerge: { ...offer.parked!.ownedMerge!, tip: owner } } } as KeptTask) as KeptTask
  const invalid = workerSlot(p, current(), tampered).submission({ title: "Retry", server: host.id,
    model, base: "origin/" + B, branch: taskBranch(B, current(), tampered), had: 0 }, () => true)
  await assert.rejects(invalid.beforeLookup(), /history changed/)
  assert.equal(read().workerStart, undefined)
  remote("refs/heads/" + right, owner)
  await assert.rejects(submit)
  remote("refs/heads/" + right, replace)
  const start = await submit()
  assert.equal(start.guard(), true)
  save("task", { ...b, proved: undefined } as KeptTask)
  assert.equal(start.guard(), false)
  assert.equal(git("ls-remote", "--refs", "origin"), untouched)
  console.log("Confirmed launch re-read the checkout and join after reload. Changed sibling ref or late source change stopped transport. No refs changed.")
  save("task", b)
  save("task", task)
  save("quest", quest)
  const { taskStep } = await import("../../src/engine/part.ts")
  const { spyOn } = await import("bun:test")
  const t3 = await import("../../src/t3.ts")
  let prior = true, sends = 0
  spyOn(t3, "start").mockImplementation(async (s, _, x) => {
    await x.beforeLookup!()
    if (prior) return { server: s.id, thread: "foreign", model, branch: x.branch, started: at + 3, link: "" }
    await x.beforeSubmit!()
    assert.equal(x.guard!(), true)
    assert.equal(read().workerStart?.phase, "submit")
    assert.equal(x.base, "origin/" + B)
    assert.match(x.branch, /^ichor\/q108-8-[a-z0-9]+$/)
    sends++
    return { server: s.id, thread: "new", model, branch: x.branch, started: Date.now(), link: "" }
  })
  const step = () => taskStep(quest.id, task.id)
  await step()
  assert.equal(read().parked?.ownedMerge?.tip, joined)
  await step()
  assert.equal(read().state, "waiting")
  assert.equal(read().run, undefined)
  assert.equal(sends, 0)
  prior = false
  await Promise.all([step(), step()])
  assert.equal(read().state, "running", current().why)
  assert.equal(read().run?.thread, "new")
  assert.equal(read().tries, 1)
  assert.equal(sends, 1)
  assert.equal(git("ls-remote", "--refs", "origin"), untouched)
  console.log("Two dispatches started one repair after rejecting an existing launch.", read().run?.branch, "tries", read().tries)
  db.close()
} finally { rmSync(home, { recursive: true, force: true }) }
