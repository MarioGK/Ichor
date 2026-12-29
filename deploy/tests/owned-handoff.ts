/** A server that is gone never strands verified work. Real store, placement, ownership checks, Git and pickup.
 * Only T3 and the worker transport are simulated. Server names are arbitrary on purpose. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2], home = phase ? process.argv[3]! : mkdtempSync("/tmp/ichor-owned-handoff-")
const model = "codex/gpt-6.3-astra:medium", B = "ichor/q8", OLD = B + "-2-old"
const url = home + "/origin.git"
const git = (...args: string[]) => execFileSync("git", args, { cwd: home, encoding: "utf8", stdio: "pipe" }).trim()
const remote = (...args: string[]) => git("--git-dir=" + url, ...args)
const load = () => ({ online: true, at: Date.now(), cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 })
const project: Project = { id: "p", name: "Work", url, branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: model, leader: model, party: model, judge: model, helper: model } }
const source: Server = { id: "north", ssh: "north.invalid", on: true, load: load() }
const target: Server = { id: "south", ssh: "south.invalid", on: true, load: { ...load(), load1: 3 } }
const run = { server: source.id, thread: "previous", branch: OLD, model, link: "", started: 10, ended: 20, seenCount: 0 }
const q: Kept = { id: "q", n: 8, project: project.id, title: "Work", goal: "Write", state: "working", round: 1, began: 1, at: 1,
  threads: ["previous"], agents: [{ thread: "previous", server: source.id, branch: OLD, role: "builder", n: 2, model, started: 10, ended: 20, state: "lost", link: "" }],
  events: [{ what: "begun", n: 2, at: 10, server: source.id }] } as unknown as Kept
const claim = { attempts: 1, phase: "waiting" as const, why: "", thread: "previous", server: source.id, branch: OLD, started: 10, token: "claim", runId: "previous:ordinal:1" }
const base: KeptTask = { id: "part", quest: q.id, n: 2, title: "Edit", brief: "Write the file", role: "builder", state: "waiting", tries: 0, after: [],
  run, providerRecovery: claim, parked: { thread: "previous", branch: OLD, from: source.id, verifyTerminal: true, said: "Half of the file is written." } }

if (!phase) {
  const ts = fakeTs()
  try {
    git("init", "-q", "-b", "main")
    git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid"); git("config", "commit.gpgsign", "false")
    git("init", "-q", "--bare", url)
    git("remote", "add", "origin", url)
    const edit = (text: string, file = "file") => { writeFileSync(home + "/" + file, text); git("add", file); git("commit", "-qm", text); return git("rev-parse", "HEAD") }
    const root = edit("base")
    git("push", "-q", "origin", "main", "HEAD:refs/heads/" + B, "HEAD:refs/heads/" + OLD)
    // The same dirty checkout as writerSnapshot (three layers) and park (one commit) store it.
    writeFileSync(home + "/file", "saved edit"); git("add", "file")
    const tree = git("write-tree")
    const commit = (t: string, parent: string, m: string) => git("commit-tree", t, "-p", parent, "-m", m)
    const snapshot = ["staged", "tracked", "untracked"].reduce((c, l) => commit(tree, c, "Ichor writer " + l + " x"), root)
    const slept = commit(tree, root, "Parked by Ichor")
    git("reset", "-q", "--hard", root)
    const other = edit("a later edit")
    const seed = (task: KeptTask, servers: Server[], quest = q) => {
      for (const s of ts.docs<Server>("server")) ts.remove("server", s.id)
      for (const t of ts.docs<KeptTask>("task")) ts.remove("task", t.id)
      ts.seed("project", project as never); ts.seed("quest", quest as never); ts.seed("task", task as never)
      for (const s of servers) ts.seed("server", s as never)
    }
    const refs = () => {
      for (const ref of remote("for-each-ref", "--format=%(refname)").split("\n")) if (ref.includes("-parked") || ref.startsWith("refs/ichor")) remote("update-ref", "-d", ref)
      git("push", "-q", "-f", "origin", snapshot + ":refs/ichor/parked/writer-" + snapshot, slept + ":refs/ichor/parked/previous",
        other + ":refs/ichor/parked/other", root + ":refs/heads/" + OLD)
    }
    const child = async (name: string, code = 0) => {
      const proc = Bun.spawn([process.execPath, import.meta.path, name, home, snapshot, slept, other], { stdout: "inherit", stderr: "inherit",
        env: { ...process.env, ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" } })
      assert.equal(await proc.exited, code, name)
    }
    const task = () => ts.get<KeptTask>("task", base.id)!
    refs()
    seed({ ...base, parked: { ...base.parked!, snapshot } }, [target])
    await child("cases")
    // Restarts: the source is gone, the process dies after publishing, then the reply to the one send is lost.
    refs()
    seed({ ...base, parked: { ...base.parked!, snapshot } }, [target])
    await child("published", 42)
    const published = remote("for-each-ref", "--format=%(refname:short)", "refs/heads/*/*-parked")
    assert.equal(remote("rev-parse", published), snapshot)
    assert.equal(task().workerStart, undefined)
    await child("lost")
    const intent = task().workerStart
    assert.equal(intent?.phase, "submit"); assert.equal(intent?.server, target.id); assert.equal(intent?.base, "origin/" + published)
    await child("absent")
    assert.deepEqual(task().workerStart, intent)
    await child("visible")
    assert.equal(task().run?.thread, "replacement")
    assert.equal(task().workerStart, undefined)
    assert.equal(remote("for-each-ref", "--format=%(refname:short)", "refs/heads/*/*-parked"), published)
    assert.equal(remote("rev-parse", "refs/ichor/parked/writer-" + snapshot), snapshot)
    console.log("Restarts: one publication, one send, no relaunch of an unknown start, one adoption. The original save survived.")
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

const [snapshot, slept, other] = process.argv.slice(4) as [string, string, string]
delete process.env.TS_KEY_FILE
await import("../../src/quests.ts")
const { spyOn } = await import("bun:test")
const { all, get, save, remove, openStore, confirmWrite } = await import("../../src/store.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { byAgent } = await import("../../src/servers.ts")
const { taskWaits } = await import("../../src/engine/waits.ts")
const t3 = await import("../../src/t3.ts")
await openStore()
const read = () => get("task", base.id) as KeptTask
const starts: { server: string; base: string; message: string; branch: string }[] = []
const contacted: string[] = []
let rows: Record<string, unknown>[] = [], during: (() => void) | undefined
byAgent.run = async (s, script, env) => {
  contacted.push(s.id)
  if (script.includes("thread list")) return { ok: true, out: JSON.stringify(rows), err: "" }
  if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: rows[0], messages: [] }), err: "" }
  const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home } })
  if (script.includes(t3.PICKUP)) { during?.(); if (phase === "published") process.exit(42) }
  return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
}
spyOn(t3, "start").mockImplementation(async (s, _, x) => {
  await x.beforeSubmit!()
  starts.push({ server: s.id, base: x.base, message: x.message, branch: x.branch })
  if (phase === "lost") throw new Error("Reply lost after submission")
  return { server: s.id, thread: starts.length > 1 ? "second" : "replacement", branch: x.branch, model, started: Date.now(), link: "" }
})
const lookup = spyOn(t3, "findWorkerStart").mockImplementation(async (s, _, x) => phase === "visible"
  ? { server: s.id, thread: "replacement", branch: x.branch, model, started: 30, link: "" } : null)
spyOn(t3, "look").mockImplementation(async () => ({ state: "busy" as const, text: "", link: "" }))
const tick = () => Promise.all(Array.from({ length: 3 }, () => taskStep(q.id, base.id)))

if (phase !== "cases") {
  await tick()
  assert.equal(starts.length, phase === "lost" ? 1 : 0, phase)
  await confirmWrite("task", base.id); await confirmWrite("quest", q.id)
  process.exit(0)
}

const saved = (extra: Partial<KeptTask> = {}): KeptTask => ({ ...base, parked: { ...base.parked!, snapshot }, ...extra })
const rental: Server = { ...source, rented: { instance: "i1", state: "asleep", made: 5, idle_since: 25, project: project.id }, on: false, load: undefined }
const copy = (commit: string) => ({ thread: "previous", branch: OLD, server: source.id, made: 5, asleep: 25, commit })
const paid: Server = { id: "a37-abcdef", ssh: null, on: true, load: { ...load(), cores: 64, freeGb: 100, totalGb: 128 },
  rented: { instance: "i2", state: "awake", made: 5, project: project.id } }
const offline = { ...source, load: { ...source.load!, online: false } }
const failures: string[] = []
async function scene(name: string, task: KeptTask, servers: Server[], check: () => void | Promise<void>, quest = q) {
  for (const s of all("server")) remove("server", s.id)
  for (const t of all("task")) remove("task", t.id)
  for (const ref of remote("for-each-ref", "--format=%(refname)", "refs/heads").split("\n")) if (ref.endsWith("-parked")) remote("update-ref", "-d", ref)
  starts.length = 0; contacted.length = 0; rows = []; during = undefined; taskWaits.clear(); lookup.mockClear()
  save("project", project)
  save("quest", structuredClone(quest)); save("task", structuredClone(task))
  for (const s of servers) save("server", { ...s, ...(s.load && { load: { ...s.load, at: Date.now() } }) })
  try { await check(); console.log("ok   " + name) }
  catch (e) { failures.push(name); console.log("FAIL " + name + ": " + (e as Error).message.split("\n")[0] + " | wait: " + (taskWaits.get(base.id)?.wait ?? "none")) }
}
const moved = async (commit = snapshot) => {
  await tick(); await tick()
  assert.equal(starts.length, 1, "one replacement")
  assert.equal(starts[0]!.server, target.id, "goes to the available owned server")
  assert.equal(remote("rev-parse", starts[0]!.base.slice(7)), commit, "exact checkpoint")
  assert.equal(remote("show", starts[0]!.base.slice(7) + ":file"), "saved edit")
  assert.match(starts[0]!.message, /Half of the file is written/)
  assert.match(starts[0]!.message, /Write the file/)
  assert.equal(read().run?.server, target.id)
  assert.equal(read().run?.from, source.id)
  assert.ok(!contacted.includes(source.id), "the lost server is never contacted")
}
const held = async () => {
  await tick(); await tick()
  assert.equal(starts.length, 0, "no launch")
  assert.equal(read().state, "waiting")
  assert.equal(read().run?.thread, "previous")
  assert.ok(!taskWaits.get(base.id)?.owner, "no owner decision")
}

const disconnected = { ...source, agent: { joined: 1, only: true, connected: false } }
await scene("broken agent-only connection with a stale online reading", saved(), [disconnected, target], () => moved())
await scene("an SSH fallback still needs direct verification", saved(), [{ ...disconnected, agent: { ...disconnected.agent, only: false } }, target], held)
await scene("broken connection without a checkpoint", base, [disconnected, target], held)
await scene("reconnected before pickup completes", saved(), [disconnected, target], async () => {
  during = () => save("server", { ...disconnected, agent: { ...disconnected.agent, connected: true } })
  await tick()
  assert.equal(get("server", source.id)?.agent?.connected, true)
  assert.equal(starts.length, 0)
  assert.equal(read().run?.thread, "previous")
})
await scene("stopped rental carries pending instructions", saved({ run: { ...run, heard: 0 } }), [rental, target], async () => {
  await moved()
  assert.match(starts[0]!.message, /Keep the original layout/)
  assert.equal(read().run?.heard, 1)
}, { ...q, words: ["Keep the original layout"] })
await scene("owned server offline", saved(), [offline, target], () => moved())
await scene("owned server switched off", saved(), [{ ...source, on: false }, target], () => moved())
await scene("server record removed", saved(), [target], () => moved())
await scene("owned server preferred over a larger awake rental", saved(), [offline, paid, target], () => moved())
await scene("replaced by another rental with the same name", saved(), [{ ...rental, rented: { ...rental.rented!, instance: "new", made: 900 } }, target], () => moved())
await scene("rental removed after its verified sleep backup", saved({ parked: base.parked, sleepCopy: copy(slept) }), [target], () => moved(slept))
await scene("sleep backup and snapshot of one dirty checkout", saved({ sleepCopy: copy(slept) }), [rental, target], async () => { await tick(); await moved() })
await scene("no server free, then one returns", saved(), [offline], async () => {
  await held()
  assert.equal(read().providerRecovery?.attempts, 1, "waiting for a server spends nothing")
  save("server", { ...target, load: load() })
  const rec = read().providerRecovery!
  save("task", { ...read(), providerRecovery: { ...rec, retryAt: undefined } } as KeptTask)
  await moved()
})
for (const loss of ["removed", "disconnected"]) await scene("a second loss after the first handoff: " + loss, saved(), [target], async () => {
  await moved()
  const r = { ...read().run!, ended: Date.now(), thread: "replacement" }, east = { ...target, id: "east", ssh: "east.invalid", load: load() }
  if (loss === "removed") remove("server", target.id)
  else save("server", { ...target, agent: disconnected.agent })
  save("server", east)
  save("task", { ...read(), state: "waiting", run: r, parked: { thread: r.thread, branch: r.branch, from: r.server, snapshot, verifyTerminal: true },
    providerRecovery: { ...claim, attempts: 2, thread: r.thread, server: r.server, branch: r.branch, started: r.started, runId: "replacement:ordinal:1" } } as KeptTask)
  const now = get("quest", q.id) as Kept
  save("quest", { ...now, words: ["Save the new layout"], agents: now.agents?.map(a => ({ ...a, state: "lost", ended: a.ended ?? r.ended })) } as Kept)
  await tick(); await tick()
  assert.equal(starts.length, 2, "the first lost server must not block the second handoff")
  assert.equal(starts[1]!.server, "east")
  assert.match(starts[1]!.message, /Save the new layout/)
  assert.equal(read().run?.heard, 1)
  assert.equal(read().run?.thread, "second")
  assert.deepEqual(read().handoffs?.map(x => x.server), [source.id, target.id])
})
await scene("conflicting branch keeps both versions", saved(), [target], async () => {
  git("push", "-q", "-f", "origin", other + ":refs/heads/" + OLD)
  try {
    await moved()
    assert.match(starts[0]!.message, new RegExp("Conflicting commits on origin/" + OLD))
    assert.equal(remote("rev-parse", OLD), other)
  } finally { git("push", "-q", "-f", "origin", git("rev-parse", "main~1") + ":refs/heads/" + OLD) }
})

await scene("no saved checkpoint", { ...base }, [target], held)
await scene("snapshot without a verified turn", saved({ providerRecovery: { ...claim, runId: undefined } }), [target], held)
await scene("unconfirmed stop", saved({ providerRecovery: { ...claim, stop: "unconfirmed" } }), [target], held)
await scene("interrupted while saving", saved({ providerRecovery: { ...claim, phase: "preserving" } }), [target], held)
await scene("claim for another turn", saved({ providerRecovery: { ...claim, started: 11 } }), [target], held)
const backup = "refs/ichor/parked/previous"
git("push", "-q", "-f", "origin", other + ":" + backup)
await scene("sleep backup with other files", saved({ sleepCopy: copy(other) }), [rental, target], held)
git("push", "-q", "-f", "origin", slept + ":" + backup)
await scene("backup from before a wake", saved({ parked: base.parked, sleepCopy: copy(slept) }), [{ ...rental, rented: { ...rental.rented!, idle_since: 26 } }, target], held)
await scene("the original is only being measured", saved(), [{ ...source, load: undefined }, target], held)
await scene("remote save missing", saved({ parked: { ...base.parked!, snapshot: "c".repeat(40) } }), [target], held)
await scene("another thread on the task's branch", saved(), [target], async () => {
  rows = [{ threadId: "stranger", title: "[Q8][T2][BUILDER] Edit", projectId: "t3", status: "running", settled: false, branch: B + "-2-zz" }]
  await held()
})
await scene("paused by the owner", saved(), [target], held, { ...q, state: "paused" })
await scene("open question of this worker", saved(), [target], held, { ...q, questions: [{ id: "x", text: "Which?", state: "open", at: 1, by: "previous", thread: "previous", n: 2 }] } as unknown as Kept)
for (const [name, change] of [
  ["workspace moved to another repository", () => save("project", { ...project, url: url + "-other" })],
  ["workspace archived", () => save("project", { ...project, archived: 1 } as never)],
  ["paused during pickup", () => save("quest", { ...get("quest", q.id)!, state: "paused" })],
  ["original server returned during pickup", () => save("server", source)],
] as const) await scene(name, saved(), [target], async () => { during = () => { during = undefined; change() }; await tick(); assert.equal(starts.length, 0); assert.equal(read().run?.thread, "previous") })

// Interrupted dispatch: only a saved lookup proves that nothing was sent.
const { attemptKey } = await import("../../src/engine/worker-start.ts")
const { lookupReceipt } = await import("../../src/engine/legacy-start.ts")
const fresh: KeptTask = { ...base, run: undefined, parked: undefined, providerRecovery: undefined }
const start = (phase: "lookup" | "submit", changes = {}) => {
  const x = { server: source.id, model, title: "[Q8][T2][BUILDER] Edit", branch: B + "-2-new", base: "origin/" + B, had: 0, key: attemptKey(q, fresh), token: "f".repeat(24), origin: "o".repeat(64), phase }
  return { ...fresh, workerStart: { ...x, ...(phase === "lookup" && { lookupReceipt: lookupReceipt(x) }), ...changes } } as KeptTask
}
const blank = { ...q, threads: [], agents: [], events: [] } as Kept
for (const [name, servers] of [["removed", [target]], ["offline", [offline, target]], ["switched off", [{ ...source, on: false }, target]],
  ["replaced by another rental", [{ ...rental, on: true, load: { ...load(), online: true, load1: 7 }, rented: { ...rental.rented!, state: "awake", instance: "new", drain: true } } as Server, target]]] as const)
  await scene("unsent start on a server " + name, start("lookup"), [...servers], async () => {
    await tick(); await tick()
    assert.equal(starts.length, 1); assert.equal(starts[0]!.server, target.id)
  }, blank)
for (const [name, task] of [["unknown send", start("submit")], ["changed lookup receipt", start("lookup", { base: "origin/x" })], ["old record without a phase", start("submit", { phase: undefined })]] as const)
  await scene(name + " on a removed server", task, [target], async () => {
    await tick(); await tick()
    assert.equal(starts.length, 0); assert.deepEqual(read().workerStart, task.workerStart)
  }, blank)
await scene("unsent starts keep their limit of three", { ...start("lookup"), workerRepairs: { key: attemptKey(q, fresh), count: 3 } } as KeptTask, [target], async () => {
  await tick(); assert.equal(starts.length, 0); assert.ok(read().workerStart)
}, blank)
await confirmWrite("task", base.id)
if (failures.length) { console.log(failures.length + " failed"); process.exit(1) }
console.log("Every verified save moved once to the free owned server. Every uncertain one stayed protected.")
process.exit(0)
