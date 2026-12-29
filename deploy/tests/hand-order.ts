/**
 * Hand delivery keeps recovery checkouts before it finishes parts, and finishes
 * every part before its quest leaves for going.
 *
 * The real engine, store and SDK run against a local TerraScale. Only Git and T3
 * are simulated, and one document's saves fail while the others arrive.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"
import { fakeTs, type FakeTs } from "../fake-ts.ts"

const [phase, fullArg] = process.argv.slice(2) as [string?, string?]
const minuteAgo = Date.now() - 60_000
const model = "codex/gpt-6.3-astra:medium"
const server: Server = { id: "owned", ssh: "owned.invalid", on: true,
  load: { online: true, at: Date.now(), cores: 4, load1: 1, freeGb: 4, totalGb: 8 } }
const project = (remote: string): Project => ({ id: "p", name: "Demo", url: remote, branch: "main", rule: "any", servers: [],
  push: "ask", models: { god: model, party: model, leader: model, judge: model, helper: model } })
const quest = (): Kept => ({ id: "q", n: 7, project: "p", title: "Hand", goal: "Ship by hand", state: "working",
  round: 1, began: minuteAgo, at: minuteAgo, clock: { from: minuteAgo } })
const running = (): KeptTask => ({ id: "q-1", quest: "q", n: 1, title: "Edit", brief: "Write", role: "builder",
  state: "running", tries: 1, after: [],
  run: { server: "owned", model, thread: "worker", branch: "ichor/q7-1-abc", started: minuteAgo, link: "" } })
const parked = (): KeptTask => ({ id: "q-1", quest: "q", n: 1, title: "Repair", brief: "Fix", role: "repair",
  state: "waiting", tries: 1, after: [],
  parked: { thread: "worker", branch: "ichor/q7-1-abc" },
  run: { server: "owned", model, thread: "worker", branch: "ichor/q7-1-abc", started: minuteAgo, ended: minuteAgo - 1_000, link: "" } })

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
function repo(home: string) {
  const remote = home + "/remote.git", seed = home + "/seed"
  mkdirSync(home, { recursive: true })
  git(home, "init", "-q", "--bare", "-b", "main", remote)
  git(home, "init", "-q", "-b", "main", seed)
  git(seed, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "Hand delivered")
  git(seed, "remote", "add", "origin", remote)
  git(seed, "push", "-q", "origin", "main")
  return { remote, full: git(seed, "rev-parse", "HEAD") }
}
const seed = (ts: FakeTs, remote: string, task: KeptTask) => {
  ts.seed("project", project(remote))
  ts.seed("server", server)
  ts.seed("quest", quest())
  ts.seed("task", task)
}
const childEnv = (home: string, env: Record<string, string>) => {
  const out: Record<string, string | undefined> = {
    ...process.env, ...env, HOME: home, ICHOR_HOME: home + "/state", T3CODE_HOME: home + "/.t3",
    ICHOR_TEST: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
  }
  delete out.TS_KEY_FILE
  return out as Record<string, string>
}

if (!phase) {
  type Child = (home: string, env: Record<string, string>, phase: string, full: string) => Promise<{ code: number; err: string }>
  const spawnChild: Child = async (home, env, phase, full) => {
    const proc = Bun.spawn([process.execPath, import.meta.path, phase, full], {
      stdout: "pipe", stderr: "pipe", env: childEnv(home, env),
    })
    const code = await proc.exited
    const err = await new Response(proc.stderr as ReadableStream).text()
    return { code, err }
  }
  let failed = false
  const run = async (name: string, f: (home: string, remote: string, full: string, child: Child) => Promise<string | void>) => {
    const home = mkdtempSync("/tmp/ichor-hand-order-"), said: string[] = []
    try {
      const { remote, full } = repo(home)
      const line = await f(home, remote, full, (h, env, p, c) => spawnChild(h ?? home, env, p, c ?? full))
      if (line) said.push("  " + line)
      said.unshift("PASS " + name)
    } catch (e) {
      failed = true
      said.unshift("FAIL " + name)
      said.push("  " + (e instanceof Error ? e.message : String(e)))
    } finally { rmSync(home, { recursive: true, force: true }) }
    console.log(said.join("\n"))
  }
  const expectChild = async (r: { code: number; err: string }) => {
    assert.equal(r.code, 0, `child exited ${r.code}: ${r.err.slice(-1_500)}`)
  }

  await Promise.all([
    run("a lost task save never leaves the quest going over a running task", async (home, remote, full, child) => {
      let taskSaves = 0
      const ts = fakeTs({ intercept: (path, respond) => {
        if (path.endsWith("/tasks/documents/q-1")) {
          taskSaves++
          return Promise.resolve(Response.json({ error: { code: "unavailable", message: "down" } }, { status: 503 }))
        }
        return respond()
      } })
      try {
        seed(ts, remote, running())
        await expectChild(await child(home, ts.env, "crash", full))
        await expectChild(await child(home, ts.env, "deliver", full))
        const q = ts.get<Kept>("quest", "q"), t = ts.get<KeptTask>("task", "q-1")
        assert.ok(taskSaves > 0, "the task save was attempted")
        assert.equal(t?.state, "running", "the task was not stored as done")
        assert.equal(t?.run?.ended, undefined)
        assert.equal(q?.state, "working", `the quest was stored as ${q?.state} while its task was not done`)
        return `stored after the crash and restart: quest ${q?.state}, task ${t?.state}`
      } finally { await ts.close() }
    }),
    run("a lost reservation save stops before any part is stored done", async (home, remote, full, child) => {
      let questSaves = 0
      const ts = fakeTs({ intercept: (path, respond) => {
        if (path.endsWith("/quests/documents/q")) {
          questSaves++
          return Promise.resolve(Response.json({ error: { code: "unavailable", message: "down" } }, { status: 503 }))
        }
        return respond()
      } })
      try {
        seed(ts, remote, parked())
        await expectChild(await child(home, ts.env, "crash", full))
        const q = ts.get<Kept>("quest", "q"), t = ts.get<KeptTask>("task", "q-1")
        assert.ok(questSaves > 0, "the reservation save was attempted")
        assert.equal(q?.state, "working")
        assert.equal(t?.state, "waiting", "the task was stored done without its recovery reservation")
        assert.equal(t?.parked?.thread, "worker")
        assert.deepEqual(t?.parked?.branch, "ichor/q7-1-abc")
        return `stored after the crash: quest ${q?.state}, task ${t?.state}, reserved ${!!q?.retainedCheckouts}`
      } finally { await ts.close() }
    }),
    run("reservations are durable before the quest leaves for going", async (home, remote, full, child) => {
      let ts: FakeTs
      ts = fakeTs({ intercept: (path, respond) => {
        if (path.endsWith("/quests/documents/q") && ts.get<Kept>("quest", "q")?.retainedCheckouts)
          return Promise.resolve(Response.json({ error: { code: "unavailable", message: "down" } }, { status: 503 }))
        return respond()
      } })
      try {
        seed(ts, remote, parked())
        await expectChild(await child(home, ts.env, "crash", full))
        const q = ts.get<Kept>("quest", "q"), t = ts.get<KeptTask>("task", "q-1")
        assert.equal(q?.state, "working", `the quest was stored as ${q?.state} without saving the going step`)
        assert.ok(q?.retainedCheckouts?.threads.includes("worker"), "the recovery thread was not kept")
        assert.ok(q?.retainedCheckouts?.branches.includes("ichor/q7-1-abc"), "the recovery branch was not kept")
        assert.ok(q?.retainedCheckouts?.branches.includes("ichor/q7-1-abc-parked"), "the parked branch was not kept")
        assert.equal(t?.state, "done")
        assert.ok(t?.run?.ended)
        return `stored after the crash: quest ${q?.state}, task ${t?.state}, retained ${q?.retainedCheckouts?.threads.join(",")}`
      } finally { await ts.close() }
    }),
    ...([
      ["donePending", "already finished parts wait for their pending save"],
      ["heldPending", "a matching reservation must already be durable"],
      ["pauseGit", "a pause during Git verification stays"],
      ["archiveGit", "an archive during Git verification stays"],
      ["words", "owner words written during the wait are kept"],
      ["pause", "a pause during the wait stays and no part finishes"],
      ["unrelated", "an unrelated unsaved document does not block hand delivery"],
    ] as const).map(([p, name]) => run(name, async (home, _remote, full, child) => {
      const r = await child(home, {}, p, full)
      assert.equal(r.code, 0, `${p} exited ${r.code}: ${r.err.slice(-1_500)}`)
    })),
  ])
  process.exit(failed ? 1 : 0)
}

// Child phases: the real store and engine, against the parent's or our own local TerraScale.
delete process.env.TS_KEY_FILE
const home = process.env.HOME!, remote = home + "/remote.git", full = fullArg!
const runningTask = phase === "words" || phase === "pause" || phase === "heldPending" ? parked() : running()
let own: FakeTs | undefined
let release: (() => void) | undefined
let held = false, otherHeld = false
if (phase !== "crash" && phase !== "deliver") {
  const gate = Promise.withResolvers<void>()
  release = () => gate.resolve()
  own = fakeTs({ intercept: async (path, respond) => {
    if (phase === "unrelated") {
      if (path.endsWith("/quests/documents/other")) { otherHeld = true; await gate.promise }
    } else if (!held && path.endsWith(phase === "donePending" ? "/tasks/documents/q-1" : "/quests/documents/q")) {
      held = true
      await gate.promise
    }
    return respond()
  } })
  seed(own, remote, runningTask)
  if (phase === "unrelated") own.seed("quest", { ...quest(), id: "other", n: 8, title: "Other", goal: "Other" })
  Object.assign(process.env, own.env)
}
const { byHand, act } = await import("../../src/quests.ts")
const { get, save, openStore, confirmWrite } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
byAgent.run = async (_, script, env) => {
  if (script.includes('c=$(git rev-parse -q --verify "$COMMIT^{commit}")')) {
    if (phase === "pauseGit") act(q(), "pause")
    if (phase === "archiveGit") save("project", { ...get("project", "p")!, archived: Date.now() })
    const r = Bun.spawnSync(["bash", "-c", script], { cwd: home, env: { ...process.env, ...env } })
    return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  return { ok: false, out: "", err: "The Ichor agent there is not connected.", notStarted: true }
}
await openStore()
const until = async (what: string, ok: () => boolean, ms = 4_000) => {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(5)) assert.ok(Date.now() < end, what)
}
const q = () => get("quest", "q") as Kept
const t = () => get("task", "q-1") as KeptTask

if (phase === "crash") {
  void byHand(q(), full).catch(() => {})
  await Bun.sleep(700)
  process.exit(0)
}
if (phase === "deliver") {
  if (q().state === "going") {
    const { deliver } = await import("../../src/engine/land.ts")
    deliver(get("project", "p")!, q(), "repository")
    await confirmWrite("quest", "q")
  }
  process.exit(0)
}
try {
  if (phase === "pauseGit" || phase === "archiveGit") {
    release!()
    await assert.rejects(byHand(q(), full), /changed|over|archived/)
    assert.equal(q().state, phase === "pauseGit" ? "paused" : "working")
    assert.equal(t().state, "running")
  } else if (phase === "donePending" || phase === "heldPending") {
    if (phase === "donePending") save("task", { ...t(), state: "done", run: undefined, commit: full })
    else {
      const { reserveCheckouts } = await import("../../src/delivery-retention.ts")
      save("quest", { ...q(), retainedCheckouts: reserveCheckouts(q(), [t()], [t()]) } as Kept)
    }
    await until("the pending save was not held", () => held)
    const waiting = byHand(q(), full)
    await Bun.sleep(400)
    assert.equal(q().state, "working")
    if (phase === "heldPending") assert.equal(t().state, "waiting")
    release!()
    await waiting
    assert.equal(q().state, "going")
    assert.equal(t().state, "done")
  } else if (phase === "words") {
    const waiting = byHand(q(), full)
    await until("the reservation save was not held", () => held)
    save("quest", { ...q(), words: ["Also in blue"] })
    release!()
    await waiting
    assert.equal(q().state, "going")
    assert.deepEqual(q().words, ["Also in blue"], "owner words were lost")
    assert.equal(t().state, "done")
    assert.ok(q().retainedCheckouts?.threads.includes("worker"))
  } else if (phase === "pause") {
    const waiting = byHand(q(), full)
    await until("the reservation save was not held", () => held)
    act(q(), "pause")
    assert.equal(q().state, "paused")
    release!()
    await assert.rejects(waiting, /changed while it was being handed over/)
    assert.equal(q().state, "paused", "the pause was overwritten")
    assert.equal(q().before, "working")
    assert.equal(t().state, "waiting", "a part finished although the quest was paused")
  } else if (phase === "unrelated") {
    save("quest", { ...get("quest", "other") as Kept, words: ["Unrelated"] })
    await until("the unrelated save was not held", () => otherHeld)
    const result = await Promise.race([
      byHand(q(), full).then(() => "done"),
      Bun.sleep(2_000).then(() => "timeout"),
    ])
    release!()
    assert.equal(result, "done", "hand delivery waited for an unrelated document")
    assert.equal(q().state, "going")
    assert.equal(t().state, "done")
  } else assert.fail("unknown phase " + phase)
} finally {
  release?.()
  await own?.close()
}
process.exit(0)
