/** Q10 offered a fourth repair to a removed rental, after a different builder
 * had already advanced its old branch to a commit joined into the quest. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-removed-rental-")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { detachBorrowedRun } = await import("../../src/engine/borrowed-run.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const root = join(home, "ichor/git/demo"), url = join(home, "origin.git")
  mkdirSync(root, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    { cwd: root, encoding: "utf8" }).trim()
  git("init", "-q", "--bare", "--object-format=sha256", "-b", "main", url)
  git("init", "-q", "--object-format=sha256", "-b", "main")
  git("remote", "add", "origin", url)
  const commit = (n: number) => { git("commit", "--allow-empty", "-qm", "T" + n); return git("rev-parse", "HEAD") }
  const tips = [1, 3, 7, 9].map(commit), joined = commit(11), quest = commit(15), advanced = commit(16)
  const branch = "ichor/q10-1-11oab", B = "ichor/q10", old = "refs/heads/" + branch
  git("push", "-q", "origin", joined + ":" + old, advanced + ":refs/heads/" + B)
  const model = "codex/gpt-6.3-astra:medium"
  const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  save("server", { id: "delta", ssh: "worker.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const server = "a37-abcdef", thread = "mcp:former", at = Date.now() - 10_000
  const run = { server, thread, model, branch, link: "" }
  const agent = { ...run, n: 1, state: "done", role: "builder", started: at, ended: at + 31 }
  const q = save("quest", { id: "q", project: p.id, n: 10, title: "Q", goal: "Repair", round: 3, state: "working",
    at, commit: quest, agents: [agent] } as Kept) as Kept
  const task = { quest: q.id, title: "Fix", brief: "Keep the proof", after: [], tries: 1, state: "done" as const }
  const peers = [1, 3, 7, 9].map((n, i) => save("task", { ...task, id: "t" + n, n, role: n === 1 ? "builder" : "repair",
    run: { ...run, started: at + n * 10, ended: at + n * 10 + 1, seenCount: i + 1, seen: "answer" + n },
    commit: tips[i], proved: tips[i] } as KeptTask))
  const worker = { ...run, server: "delta", thread: "mcp:later", branch: "ichor/q10-11-3blyn" }
  const later = save("task", { ...task, id: "t11", n: 11, role: "builder", commit: joined, proved: joined,
    run: { ...worker, started: at + 110, ended: at + 111 } } as KeptTask)
  const sibling = save("task", { ...task, id: "t16", n: 16, role: "repair", base: quest, commit: advanced, proved: advanced,
    run: { ...worker, started: at + 160, ended: at + 161 } } as KeptTask)
  const t = save("task", { ...task, id: "t17", n: 17, state: "waiting", role: "repair", tries: 0, together: true,
    run: { ...peers[3]!.run!, ended: at + 150 }, parked: { from: server, thread, branch, unsentRepair: true, why: server + " did not answer." },
    providerRecovery: { thread, server, branch, started: at + 90, phase: "blocked", token: "saved", attempts: 0,
      why: "Original worker is unavailable." } } as KeptTask) as KeptTask
  const read = () => get("task", t.id) as KeptTask
  let race = false
  byAgent.run = async (s, script, env) => {
    assert.equal(s.id, "delta")
    assert.ok(script.includes("git ls-remote"))
    if (race) save("task", { ...later, proved: undefined } as KeptTask)
    const proc = Bun.spawn(["bash", "-c", script], { env: { PATH: process.env.PATH!, HOME: home, ...env }, stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { ok: code === 0, out, err }
  }
  const middle = peers[1]!
  for (const change of [
    { ...t, parked: { ...t.parked!, unsentRepair: undefined } }, { ...t, workerStart: { phase: "submit" } },
    { ...middle, proved: undefined }, { ...middle, run: { ...middle.run!, seenCount: 3 } },
    { ...middle, run: { ...middle.run!, started: at + 5 } }, { ...middle, commit: joined, proved: joined },
    { ...later, proved: undefined }, { ...later, run: { ...later.run!, ended: at + 151 } },
    { ...sibling, proved: undefined },
  ]) {
    const original = get("task", change.id)!
    save("task", change as KeptTask)
    assert.equal(await detachBorrowedRun(p, q, read()), false, change.id)
    assert.ok(read().run)
    save("task", original)
  }
  const ambiguous = save("quest", { ...q, agents: [...q.agents!, ...q.agents!] } as Kept) as Kept
  assert.equal(await detachBorrowedRun(p, ambiguous, read()), false)
  save("quest", q)
  git("--git-dir", url, "update-ref", old, quest, joined)
  assert.equal(await detachBorrowedRun(p, q, read()), false, "Unrecorded source advance")
  git("--git-dir", url, "update-ref", old, advanced, quest)
  save("task", { ...later, proved: advanced, commit: advanced } as KeptTask)
  assert.equal(await detachBorrowedRun(p, q, read()), false, "The source must already be joined at the failed revision")
  save("task", later)
  git("--git-dir", url, "update-ref", old, joined, advanced)
  for (const ref of ["refs/ichor/parked/mcp-former", "refs/heads/ichor/q10-17-abcde"]) {
    git("push", "-q", "origin", quest + ":" + ref)
    assert.equal(await detachBorrowedRun(p, q, read()), false)
    git("push", "-q", "origin", ":" + ref)
  }
  race = true
  await detachBorrowedRun(p, q, read())
  assert.ok(read().run)
  race = false
  save("task", later)
  const before = git("ls-remote", "origin")
  await taskStep(q.id, t.id)
  assert.equal(read().run, undefined, "The unsent repair is still pinned to the removed rental")
  assert.equal(read().tries, 0)
  assert.equal(read().providerRecovery, undefined)
  assert.deepEqual(read().parked, t.parked)
  assert.equal(get("quest", q.id)?.commit, quest)
  for (const previous of [...peers, later, sibling]) assert.equal(get("task", previous.id), previous)
  assert.equal(git("ls-remote", "origin"), before)
  console.log("Q10 released only unsent T17 after four proved turns, a joined T11 source tip and the T16 quest advance. All original refs remain.")
  console.log("Missing, reordered, unjoined or changing proof, ambiguous agents, a pending start and new repair or parked refs blocked recovery.")
} finally { rmSync(home, { recursive: true, force: true }) }
