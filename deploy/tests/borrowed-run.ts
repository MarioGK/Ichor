/** An unsent offer to repair does not make a finished builder the repair's worker. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-borrowed-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save, listen, remove } = await import("../../src/store.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { detachBorrowedRun } = await import("../../src/engine/borrowed-run.ts")
  const { sending } = await import("../../src/thread-sending.ts")
  const root = join(home, "ichor/git/demo"), url = join(home, "origin.git")
  mkdirSync(root, { recursive: true })
  const isolated = { HOME: home, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    { cwd: root, env: isolated, encoding: "utf8" }).trim()
  git("init", "-q", "--bare", "-b", "main", url)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", url)
  const commit = (what: string) => { git("commit", "--allow-empty", "-qm", what); return git("rev-parse", "HEAD") }
  const prior = commit("before")
  writeFileSync(join(root, "saved"), "original builder work\n")
  git("add", "saved")
  const tip = commit("finished repair"), head = commit("more work")
  const branch = "ichor/q53-11-abc", B = "ichor/q53"
  git("push", "-q", "origin", tip + ":refs/heads/" + branch, head + ":refs/heads/" + B)
  const model = "codex/gpt-6.3-astra:medium"
  const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  save("server", { id: "delta", ssh: "worker.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const thread = "mcp:former", at = Date.now() - 10_000
  let cleared = false, settled = false, receipt = true
  let runCount = 2
  let dirty = false, queued = false, race = false, siblingRace = false
  const read = () => get("task", "repair") as KeptTask
  const reply = (out: string) => ({ ok: true, out, err: "" })
  byAgent.run = async (_, script, env) => {
    if (script.includes("git ls-remote") && env.SOURCE) {
      if (race) save("task", { ...read(), tries: 1 })
      if (siblingRace) save("task", { ...get("task", "sibling")!, state: "running" })
      const proc = Bun.spawn(["bash", "-c", script], { cwd: root, env: { ...isolated, ...env }, stdout: "pipe", stderr: "pipe" })
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      return { ok: code === 0, out, err }
    }
    if (script.includes("@cleared")) return reply(receipt && !queued && env.COMMIT === tip && env.WORK === root ? "@cleared 0123456789abcdef" : "")
    if (script.includes("@terminal")) return reply(queued || cleared ? "" : "@terminal 0123456789abcdef")
    if (script.includes("thread show")) return reply(JSON.stringify({ thread: { threadId: thread, branch, runCount, status: "completed", settled, worktreePath: root }, messages: [] }))
    if (script.includes("@writer")) return reply(`@writer ${"a".repeat(64)} ${dirty ? "changed" : "clean"} ${tip}`)
    return { ok: false, out: "", err: "Unexpected worker command" }
  }
  function seed(server = "a37-abcdef") {
    const run = { server, thread, started: at, ended: at + 1, branch, model, link: "" }
    const q = save("quest", { id: "q", project: p.id, n: 53, title: "Q", goal: "Repair", round: 3, state: "working", at,
      commit: head, agents: [{ ...run, started: at - 4, n: 11, state: "done", role: "builder" }] } as Kept) as Kept
    const task = { quest: q.id, title: "Fix", brief: "Keep the proof", after: [], tries: 1, state: "done" as const }
    save("task", { ...task, role: "builder", id: "original", n: 11, run: { ...run, started: at - 4, ended: at - 2 }, commit: prior })
    const owner = save("task", { ...task, role: "repair", id: "source", n: 20, run, commit: tip, result: "Done" })
    const parked = { thread, from: server, branch, ...(server === "delta" ? { said: '{"done":true,"result":"Done"}' } : { why: server + " did not answer." }) }
    const t = save("task", { ...task, role: "repair", id: "repair", n: 24, state: "waiting", tries: 0, run: { ...run, ended: at + 4 },
      together: true, tested: true, parked, providerRecovery: { thread, server, branch, started: at, phase: "checking", attempts: 0,
        token: "saved", why: "Original worker is unavailable." } } as KeptTask) as KeptTask
    return { q, owner, t }
  }
  for (const server of ["a37-abcdef", "delta"]) {
    const { owner, t } = seed(server)
    await Promise.all([taskStep("q", "repair"), taskStep("q", "repair")])
    assert.equal(read().run, undefined, server)
    assert.equal(read().providerRecovery, undefined)
    assert.equal(read().together, undefined)
    assert.deepEqual(read().parked, t.parked)
    assert.equal(read().tries, 0)
    assert.equal(read().brief, t.brief)
    assert.equal(get("task", owner.id), owner)
  }
  const fresh = seed()
  save("task", { ...fresh.t, parked: undefined, providerRecovery: undefined, retryRun: true } as KeptTask)
  await taskStep("q", "repair")
  assert.equal(read().parked?.unsentRepair, true)
  assert.equal(read().run, undefined)
  console.log("The first repair can start after a removed rental or a verified clean model handoff. Both prior commits remain.")
  const { q, t } = seed()
  for (const patch of [
    { workerStart: { phase: "submit" } }, { tries: 1 }, { retryRun: true }, { together: false },
    { parked: { ...t.parked, why: undefined } }, { parked: { ...t.parked, verifyTerminal: true } },
    { providerRecovery: { ...t.providerRecovery, stop: "unconfirmed" } }, { providerRecovery: { ...t.providerRecovery, attempts: 1 } },
    { run: { ...t.run, started: at + 3 } }, { run: { ...t.run, ended: undefined } },
  ]) {
    const changed = save("task", { ...t, ...patch } as KeptTask) as KeptTask
    assert.equal(await detachBorrowedRun(p, q, changed), false, JSON.stringify(patch))
    assert.equal(read(), changed)
  }
  const restored = save("task", t) as KeptTask
  sending.set(thread, Promise.resolve())
  assert.equal(await detachBorrowedRun(p, q, restored), false)
  sending.delete(thread)
  for (const ref of ["refs/ichor/parked/mcp-former", "refs/heads/ichor/q53-24-new"]) {
    git("push", "-q", "origin", head + ":" + ref)
    assert.equal(await detachBorrowedRun(p, q, restored), false)
    git("push", "-q", "origin", ":" + ref)
  }
  git("push", "-q", "origin", head + ":refs/heads/" + branch)
  assert.equal(await detachBorrowedRun(p, q, restored), false)
  git("--git-dir", url, "update-ref", "refs/heads/" + branch, tip, head)
  const siblingBranch = "ichor/q53-12-sibling", advanced = commit("complete the parallel repair")
  git("push", "-q", "origin", advanced + ":refs/heads/" + B, advanced + ":refs/heads/" + siblingBranch)
  assert.equal(await detachBorrowedRun(p, q, restored), false, "An unrecorded advance is not a repair")
  const sibling = { id: "sibling", quest: q.id, n: 25, role: "repair", title: "Parallel", brief: "Fix", after: [], tries: 1,
    state: "done", base: head, proved: advanced, commit: advanced,
    run: { thread: "sibling", branch: siblingBranch, server: "delta", model, link: "", started: at + 5, ended: at + 6 } } as KeptTask
  for (const patch of [{ base: prior }, { proved: undefined }, { state: "running" as const }]) {
    save("task", { ...sibling, ...patch })
    assert.equal(await detachBorrowedRun(p, q, restored), false)
  }
  git("--git-dir", url, "update-ref", "refs/heads/" + B, prior, advanced)
  const older: KeptTask = { ...sibling, commit: prior, proved: prior }
  save("task", older)
  assert.equal(await detachBorrowedRun(p, q, restored), false, "Git must confirm the recorded ancestry")
  git("--git-dir", url, "update-ref", "refs/heads/" + B, advanced, prior)
  save("task", sibling)
  siblingRace = true
  await detachBorrowedRun(p, q, restored)
  assert.equal(read(), restored)
  siblingRace = false
  save("task", sibling)
  assert.equal(await detachBorrowedRun(p, q, restored), true, "A completed sibling advanced the quest branch")
  assert.equal(read().run, undefined)
  assert.equal(get("quest", q.id)?.commit, head)
  console.log("Only the verified completed sibling's advance released Q65. The original comparison commit stayed pinned.")
  git("--git-dir", url, "update-ref", "refs/heads/" + B, head, advanced)
  const live = seed("delta")
  dirty = true
  assert.equal(await detachBorrowedRun(p, live.q, live.t), false)
  dirty = false
  queued = true
  assert.equal(await detachBorrowedRun(p, live.q, live.t), false)
  queued = false
  cleared = true
  const unsent = save("task", { ...live.t, parked: { ...live.t.parked!, unsentRepair: true } } as KeptTask) as KeptTask
  assert.equal(await detachBorrowedRun(p, live.q, unsent), false, "An unsettled worker needs a checkout")
  settled = true
  receipt = false
  assert.equal(await detachBorrowedRun(p, live.q, unsent), false, "Missing proof of the saved branch")
  receipt = true
  assert.equal(await detachBorrowedRun(p, live.q, unsent), true, "Settled builder retained its exact branch after workspace cleanup")
  assert.equal(read().run, undefined)
  assert.equal(get("task", live.owner.id), live.owner)
  console.log("An unsent repair can outlive a settled checkout only with an exact retained branch.")
  cleared = settled = false
  save("task", live.t)
  race = true
  await detachBorrowedRun(p, live.q, live.t)
  assert.equal(read().tries, 1)
  assert.ok(read().run)
  console.log("Uncertain submissions, new branches, parked changes, a dirty checkout, queued work and a concurrent retry stayed protected.")
  race = false
  const reused = seed("delta")
  const first = get("task", "original")!
  const history = save("quest", { ...reused.q, agents: [{ ...reused.q.agents![0]!, ended: first.run!.ended }] } as Kept) as Kept
  const latest = { ...reused.owner, run: { ...reused.owner.run!, seenCount: 1, seen: "first" }, proved: tip } as KeptTask
  const offer = save("task", { ...reused.t, parked: { ...reused.t.parked!, unsentRepair: true },
    run: { ...reused.t.run!, seenCount: 1, seen: "first" } } as KeptTask) as KeptTask
  save("task", latest)
  assert.equal(await detachBorrowedRun(p, history, offer), false, "The first and second receipts must agree on the commit")
  save("task", { ...first, commit: tip, proved: tip } as KeptTask)
  runCount = 3
  assert.equal(await detachBorrowedRun(p, history, offer), false, "Unaccounted later turn")
  runCount = 2
  assert.equal(await detachBorrowedRun(p, history, offer), true, "A completed proof repair reused the original builder's thread")
  assert.equal(read().run, undefined)
  console.log("Two completed turns on a shared branch allowed the next unsent repair. A third turn or different tip blocked it.")

  // A never-sent offer on the original builder, with a verified clean rental sleep.
  const sleeping = seed("a37-123456")
  const source = save("task", { ...sleeping.owner, proved: tip } as KeptTask)
  let pending = save("task", { ...sleeping.t, parked: { ...sleeping.t.parked!, unsentRepair: true } } as KeptTask) as KeptTask
  const machine = save("server", { id: pending.run!.server, ssh: null, on: false,
    rented: { state: "asleep", project: p.id, instance: "rental", made: at - 100, idle_since: at + 100 } })
  let contacts = 0
  const original = byAgent.run
  byAgent.run = async (server, ...args) => {
    if (server.id === machine.id) contacts++
    assert.notEqual(server.id, machine.id, "A sleeping rental must not be contacted")
    return original(server, ...args)
  }
  assert.equal(await detachBorrowedRun(p, sleeping.q, pending), false, "Sleep alone cannot prove the checkout")
  const later = save("quest", { ...sleeping.q, events: [{ what: "back", at: at + 120 }] } as Kept)
  const offerAfterSleep = save("task", { ...pending, run: { ...pending.run!, ended: at + 125 },
    parked: { ...pending.parked!, why: machine.id + " was switched off." } } as KeptTask) as KeptTask
  for (const change of [{ why: "Backup failed" }, { idle_since: at + 121 }, { made: at + 1 }, { project: "other" }]) {
    save("server", { ...machine, rented: { ...machine.rented!, ...change } })
    assert.equal(await detachBorrowedRun(p, later, offerAfterSleep), false)
  }
  save("server", machine)
  assert.equal(await detachBorrowedRun(p, later, offerAfterSleep), true, "A repair created during sleep cannot have a pre-sleep backup")
  assert.equal(read().run, undefined)
  assert.equal(get("task", source.id), source)
  console.log("An offer created after sleep stayed on the merged quest without waking or reassigning its author.")
  save("quest", sleeping.q)
  save("task", pending)
  const { backupCandidates, recordCopies } = await import("../../src/worker-backup.ts")
  const copies = backupCandidates(machine)
  assert.equal(copies.length, 1, "Sleep missed the completed builder of an unsent repair")
  recordCopies(machine, [{ ...copies[0]!, commit: tip }])
  pending = read()
  assert.equal(await detachBorrowedRun(p, sleeping.q, pending), false, "Missing backup ref")
  git("push", "-q", "origin", tip + ":refs/ichor/parked/mcp-former")
  for (const change of [{ why: "Backup failed" }, { idle_since: at }, { made: at + 1 }, { project: "other" }]) {
    save("server", { ...machine, rented: { ...machine.rented!, ...change } })
    assert.equal(await detachBorrowedRun(p, sleeping.q, pending), false)
  }
  save("server", machine)
  assert.equal(await detachBorrowedRun(p, sleeping.q, pending), true, "Clean sleep stranded an unsent repair")
  assert.equal(read().run, undefined)
  assert.equal(get("task", source.id), source)
  save("task", pending)
  const oldRef = B + "-24-3blyn"
  git("push", "-q", "origin", prior + ":refs/heads/" + oldRef)
  assert.equal(await detachBorrowedRun(p, sleeping.q, pending), false, "A fresh reference could be another repair")
  const tracked = "refs/remotes/origin/" + oldRef
  git("update-ref", "-d", tracked)
  execFileSync("git", ["update-ref", "--create-reflog", tracked, prior], { cwd: root,
    env: { ...isolated, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" } })
  assert.equal(await detachBorrowedRun(p, sleeping.q, pending), true, "A branch observed before this wish blocked a new repair")
  assert.equal(read().run, undefined)
  assert.equal(git("--git-dir", url, "rev-parse", oldRef), prior)
  save("task", pending)
  git("--git-dir", url, "update-ref", "refs/heads/" + oldRef, head, prior)
  assert.equal(await detachBorrowedRun(p, sleeping.q, pending), false, "A changed tip cannot use the old observation")
  git("--git-dir", url, "update-ref", "refs/heads/" + oldRef, prior, head)
  const { hash } = await import("../../src/engine/kept.ts")
  const destination = B + "-24-" + hash("0 ").slice(0, 5)
  git("--git-dir", url, "update-ref", "refs/heads/" + destination, prior)
  execFileSync("git", ["update-ref", "--create-reflog", "refs/remotes/origin/" + destination, prior], { cwd: root,
    env: { ...isolated, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" } })
  assert.equal(await detachBorrowedRun(p, sleeping.q, pending), false, "The actual destination must never be ignored")
  console.log("Clean sleep and a pre-wish branch allowed a new unsent repair without waking the rental or changing old work.")

  const remote = (...args: string[]) => git("--git-dir", url, ...args)
  const questRef = "refs/heads/" + B, savedRef = "refs/ichor/parked/mcp-former"
  const builderRef = "refs/heads/" + branch, target = "refs/heads/" + destination
  remote("update-ref", "-d", target, prior)
  remote("update-ref", "-d", "refs/heads/" + oldRef, prior)
  function edit(file: string, text: string, base = head) {
    git("checkout", "-q", "--detach", base)
    writeFileSync(join(root, file), text)
    git("add", file)
    return commit(text)
  }
  const left = edit("left", "one"), right = edit("right", "two"), third = edit("third", "three")
  function merge(a: string, b: string) {
    git("checkout", "-q", "--detach", a)
    git("merge", "-q", "--no-edit", "-m", "Quest 53: join repair", b)
    const id = git("rev-parse", "HEAD")
    assert.equal(git("show", "-s", "--format=%P", id), a + " " + b)
    assert.equal(git("rev-parse", id + "^{tree}"), git("merge-tree", "--write-tree", a, b))
    return id
  }
  const joined = merge(left, right), longer = merge(joined, third)
  assert.equal(git("merge-base", left, right), head)
  for (const [id, file] of [[left, "left"], [right, "right"], [third, "third"]] as const) {
    assert.equal(git("rev-parse", id + "^"), head)
    assert.equal(git("diff", "--name-only", head, id), file)
    git("merge-base", "--is-ancestor", id, longer)
  }
  git("merge-base", "--is-ancestor", tip, head)
  const finished = (n: number, id: string): KeptTask => ({
    ...sibling, id: "part" + n, n, commit: id, proved: id, result: "Done",
    run: { ...sibling.run!, thread: "mcp:part" + n, branch: B + "-" + n + "-abcde", started: at + n, ended: at + n + 1 },
  })
  const a = finished(25, left), b = finished(26, right), c = finished(27, third)
  remove("task", sibling.id)
  git("push", "-q", "origin", joined + ":" + questRef, longer + ":refs/fixture/longer", ...[a, b, c].map(x => x.commit + ":refs/heads/" + x.run!.branch))
  const mergedQuest: Kept = { ...sleeping.q, began: at, agents: [...sleeping.q.agents!, ...[a, b].map(x => ({
    ...x.run!, n: x.n, role: "builder" as const, state: "done" as const,
  }))] }
  const sleepingOriginal = get("task", "original")!
  const rightRef = "refs/heads/" + b.run!.branch
  const { clearLaunchBackoff } = await import("../../src/engine/launch-backoff.ts")
  const reset = () => {
    clearLaunchBackoff()
    save("quest", mergedQuest)
    save("task", sleepingOriginal)
    for (const x of [a, b, source, pending]) save("task", x)
    remove("task", c.id)
    save("server", machine)
    sending.delete(thread)
    remote("update-ref", rightRef, right)
    remote("update-ref", questRef, joined)
    remote("update-ref", savedRef, tip)
    remote("update-ref", builderRef, tip)
    remote("update-ref", "-d", target)
    remote("update-ref", "-d", target + "-parked")
  }
  const ticks = () => Promise.all(Array.from({ length: 4 }, () => taskStep(q.id, pending.id)))
  const refs = () => remote("show-ref")
  const preserved = () => {
    assert.equal(get("quest", q.id)?.commit, head)
    for (const x of [sleepingOriginal, source, a, b]) assert.equal(get("task", x.id), x)
    assert.equal(remote("rev-parse", builderRef), tip)
    assert.equal(remote("show", builderRef + ":saved"), "original builder work")
    assert.equal(contacts, 0)
  }
  const t3 = await import("../../src/t3.ts")
  const { spyOn } = await import("bun:test")
  let afterRead: (() => void) | undefined, beforeSend: (() => void) | undefined
  const worker = byAgent.run
  byAgent.run = async (server, script, env, ...rest) => {
    if (server.id !== "delta" || env.ID !== p.id || !script.includes("ichor/git"))
      return worker(server, script, env, ...rest)
    const child = Bun.spawn(["bash", "-c", script], { cwd: root, env: { ...isolated, ...env }, stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (afterRead && script.includes("ls-remote")) {
      const change = afterRead
      afterRead = undefined
      change()
    }
    return { ok: code === 0, out, err }
  }
  const starts: { server: string; branch: string; base: string; phase?: string }[] = []
  spyOn(t3, "start").mockImplementation(async (server, _, x) => {
    beforeSend?.()
    await x.beforeSubmit!()
    if (!x.guard!()) throw new t3.SendCancelled("Assignment changed")
    starts.push({ server: server.id, branch: x.branch, base: x.base, phase: read().workerStart?.phase })
    return { server: server.id, thread: "replacement", model: x.model, branch: x.branch, started: Date.now(), link: "" }
  })
  reset()
  assert.equal(remote("rev-parse", questRef), joined)
  assert.equal(remote("rev-parse", savedRef), tip)
  assert.equal(pending.sleepCopy?.commit, tip)
  const initialRefs = refs()
  let releases = 0
  const stop = listen(change => {
    if (change.kind === "task" && "doc" in change && change.doc.id === pending.id && !change.doc.run) releases++
  })
  await ticks()
  stop()
  assert.equal(read().run, undefined, "Valid clean two-parent repair stayed attached to the sleeping builder")
  assert.equal(releases, 1)
  assert.equal(read().tries, 0)
  assert.equal(read().providerRecovery, undefined)
  assert.equal(read().parked?.thread, thread)
  assert.equal(read().parked?.branch, branch)
  assert.equal(read().parked?.from, machine.id)
  assert.equal(refs(), initialRefs)
  preserved()
  await ticks()
  assert.equal(starts.length, 1, JSON.stringify(read()))
  const start = starts[0]!
  assert.equal(start.server, "delta")
  assert.equal(start.phase, "submit")
  assert.equal(start.branch, destination)
  assert.equal(read().run?.thread, "replacement")
  assert.equal(read().tries, 1)
  assert.equal(read().state, "running")
  assert.equal(read().workerStart, undefined)
  assert.equal(read().brief, pending.brief)
  assert.equal(remote("rev-parse", questRef), joined)
  const baseRef = start.base.replace(/^origin\//, "refs/heads/")
  assert.equal(remote("show", baseRef + ":saved"), "original builder work")
  assert.ok([savedRef, target + "-parked"].some(ref => remote("for-each-ref", "--format=%(objectname)", ref) === tip))
  preserved()
  console.log("Clean merge", joined, "parents", left, right, "releases", releases, "starts", starts.length, "saved", tip)

  reset()
  save("task", c)
  save("quest", { ...mergedQuest, agents: [...mergedQuest.agents!, { ...c.run!, n: c.n, state: "done", role: "builder" }] } as Kept)
  remote("update-ref", questRef, longer)
  await ticks()
  assert.equal(read().run, undefined, "Three siblings joined by successive clean merges")
  assert.equal(get("task", c.id), c)
  preserved()

  // Keep each malformed history reachable in the bare fixture without adding
  // another quest branch. In particular, valid parent IDs alone prove no tree.
  const extra = edit("extra", "unauthorized", joined)
  const synthetic = (tree: string, ...parents: string[]) =>
    git("commit-tree", tree + "^{tree}", ...parents.flatMap(id => ["-p", id]), "-m", "Unverified join")
  const injected = synthetic(extra, left, right)
  const octopus = synthetic(longer, left, right, third)
  const clash = edit("left", "different")
  assert.throws(() => git("merge-tree", "--write-tree", left, clash))
  const resolved = synthetic(left, left, clash)
  const unrelated = edit("right", "two", tip)
  const wrongBase = merge(left, unrelated)
  git("push", "-q", "origin", ...[extra, injected, octopus, resolved, wrongBase].map((id, i) => id + ":refs/fixture/" + i))
  const move = (ref: string, id: string) => () => remote("update-ref", ref, id)
  const patch = (x: KeptTask, change: Partial<KeptTask>) => () => save("task", { ...x, ...change })
  const invalidate = patch(b, { proved: head })
  const changeTask = () => save("task", { ...read(), brief: "Changed while checking" })
  const changeSleep = () => save("server", { ...machine, rented: { ...machine.rented!, idle_since: at + 101 } })
  const queue = () => sending.set(thread, Promise.resolve())
  const competing = () => save("task", { ...c, state: "running", run: { ...c.run!, branch, ended: undefined } } as KeptTask)
  const badJoin = (parent: string, id: string) => () => {
    save("task", finished(26, parent))
    remote("update-ref", rightRef, parent)
    remote("update-ref", questRef, id)
  }
  reset()
  const otherOrigin = join(home, "other.git")
  git("clone", "-q", "--mirror", url, otherOrigin)
  const cases: [string, () => void][] = [
    ["extra commit", move(questRef, extra)],
    ["extra parent", move(questRef, octopus)],
    ["injected tree", move(questRef, injected)],
    ["resolved conflict", badJoin(clash, resolved)],
    ["wrong ancestry", badJoin(unrelated, wrongBase)],
    ["wrong recorded base", patch(b, { base: tip })],
    ["missing sibling", () => remove("task", b.id)],
    ["duplicate receipt", patch(c, { commit: left, proved: left })],
    ["missing proof", patch(a, { proved: undefined })],
    ["stale proof", invalidate],
    ["unfinished sibling", patch(b, { state: "running" })],
    ["open turn", patch(b, { run: { ...b.run!, ended: undefined } })],
    ["shared thread", patch(b, { run: { ...b.run!, thread: a.run!.thread } })],
    ["shared branch", patch(b, { run: { ...b.run!, branch: a.run!.branch } })],
    ["unknown worker identity", patch(b, { run: { ...b.run!, thread: "" } })],
    ["unknown owner", () => remove("task", source.id)],
    ["unfinished owner", patch(source as KeptTask, { state: "running" })],
    ["unproved owner", patch(source as KeptTask, { proved: undefined })],
    ["wrong checkout", patch(pending, { parked: { ...pending.parked!, branch: B } })],
    ["wrong origin", () => git("remote", "set-url", "origin", otherOrigin)],
    ["advanced builder", move(builderRef, head)],
    ["missing receipt", patch(pending, { sleepCopy: undefined })],
    ["different receipt", patch(pending, { sleepCopy: { ...pending.sleepCopy!, commit: head } })],
    ["missing backup", () => remote("update-ref", "-d", savedRef)],
    ["changed backup", move(savedRef, head)],
    ["different sleep", changeSleep],
    ["replacement rental", () => save("server", { ...machine, rented: { ...machine.rented!, made: at - 99 } })],
    ["ambiguous send", patch(pending, { parked: { ...pending.parked!, unsentRepair: undefined, why: "Send timed out" } })],
    ["competing run", competing],
    ["competing branch", move(target, head)],
    ["queued work", queue],
  ]
  const detach = () => detachBorrowedRun(p, get("quest", q.id) as Kept, read())
  for (const [name, change] of cases) {
    reset()
    change()
    const before = read(), advertised = refs()
    await detach()
    assert.equal(read(), before, name)
    assert.equal(refs(), advertised, name)
    assert.equal(starts.length, 1, name)
    git("remote", "set-url", "origin", url)
  }

  reset()
  remote("update-ref", "-d", savedRef, tip)
  const awake = seed("delta")
  save("task", { ...awake.owner, proved: tip } as KeptTask)
  save("quest", { ...mergedQuest, agents: [...awake.q.agents!, ...mergedQuest.agents!.slice(1)] })
  save("task", { ...awake.t, parked: { ...awake.t.parked!, unsentRepair: true } } as KeptTask)
  queued = true
  await detach()
  assert.ok(read().run, "Queued worker turn")
  queued = false
  dirty = true
  await detach()
  assert.ok(read().run, "Unpublished checkout changes")
  dirty = false

  // Return a successful, already stale Git read and require fresh evidence.
  const races: [string, () => void][] = [
    ["sibling", invalidate], ["task", changeTask], ["quest tip", move(questRef, extra)],
    ["backup", move(savedRef, head)], ["sleep", changeSleep], ["send", queue],
  ]
  for (const [name, change] of races) {
    reset()
    afterRead = change
    await detach()
    assert.equal(afterRead, undefined, name)
    assert.deepEqual(read().run, pending.run, name)
    assert.deepEqual(read().parked, pending.parked, name)
    assert.deepEqual(read().sleepCopy, pending.sleepCopy, name)
    assert.equal(remote("rev-parse", builderRef), tip)
    assert.equal(starts.length, 1, name)
  }
  for (const [name, change] of races) {
    reset()
    await ticks()
    assert.equal(read().run, undefined, name)
    let reached = false
    beforeSend = () => { reached = true; change() }
    await ticks()
    beforeSend = undefined
    assert.ok(reached, "Did not exercise submission guard for " + name)
    assert.equal(starts.length, 1, name)
    assert.equal(read().run, undefined, name)
    assert.equal(read().tries, 0, name)
    assert.equal(read().parked?.thread, thread, name)
    assert.equal(remote("rev-parse", builderRef), tip)
    assert.equal(remote("show", builderRef + ":saved"), "original builder work")
  }
  assert.equal(contacts, 0)
  console.log("Successive clean merges", longer, "blocked cases", cases.length, "validation and submission races", races.length * 2, "sleeping worker contacts", contacts)

  // Keep the original builder's end time when a second task reused its
  // thread just to prove the same revision. Both receipts must survive.
  reset()
  const rental = save("server", { ...machine, agent: { joined: at - 86_405_000, connected: false },
    rented: { ...machine.rented!, made: at - 86_400_000 } })
  const proof = { seenCount: 1, seen: "builder result" }
  save("task", { ...sleepingOriginal, commit: tip, proved: tip } as KeptTask)
  save("task", { ...source, run: { ...source.run!, ...proof } } as KeptTask)
  save("task", { ...pending, run: { ...pending.run!, ...proof }, sleepCopy: undefined } as KeptTask)
  save("quest", { ...mergedQuest, agents: mergedQuest.agents!.map(agent => agent.thread === thread
    ? { ...agent, ended: sleepingOriginal.run!.ended } : agent) } as Kept)
  const { retiredSibling } = await import("./retired-sibling-fixture.ts")
  await retiredSibling({ home, rental, destination, joined, injected, wrongBase, tip, head, builderRef, savedRef, questRef, rightRef })
  assert.equal(contacts, 0)
} finally { rmSync(home, { recursive: true, force: true }) }
