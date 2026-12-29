/**
 * A finished part is stored before its quest leaves it behind.
 *
 * The real engine, store and SDK run against a local TerraScale. One task's saves fail while its quest's saves arrive,
 * and the process dies without a flush. Only the worker and Git are simulated.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const [phase, role] = process.argv.slice(2) as [string?, ("repair" | "scout")?]
const minuteAgo = Date.now() - 60_000
const model = "codex/gpt-6.3-astra:medium", commit = "a".repeat(40), base = "b".repeat(40)
const project: Project = { id: "p", name: "Work", url: "/nowhere/origin.git", branch: "main", rule: "any", servers: [],
  push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } }
const server: Server = { id: "one", ssh: "one.invalid", on: true,
  load: { online: true, at: Date.now(), cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } }
const quest = (r: string): Kept => ({ id: "q", n: 152, project: "p", title: "Work", goal: "Write", state: "working", round: 1, began: minuteAgo, at: minuteAgo, clock: { from: minuteAgo },
  reviewOnly: r === "scout", events: [{ at: minuteAgo, what: "begun", n: 5, server: "one", model }] })
const part = (r: "repair" | "scout"): KeptTask => ({ id: "q-5", quest: "q", n: 5, title: "Edit", brief: "Write", role: r, state: "running", tries: 1, after: [],
  run: { server: "one", model, thread: "worker", branch: "ichor/q152-5", started: minuteAgo, link: "" } })
type Ts = ReturnType<typeof fakeTs>
const seed = (ts: Ts, r: "repair" | "scout") => {
  ts.seed("project", project)
  ts.seed("server", server)
  ts.seed("quest", quest(r))
  ts.seed("task", part(r))
}
const did = (q: Kept | undefined, what: string) => (q?.events ?? []).filter(e => e.what === what).length
const until = async (what: string, ok: () => boolean, ms = 8_000) => {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(5)) assert.ok(Date.now() < end, what)
}

if (!phase) {
  type Child = (env: Record<string, string>, ...args: string[]) => Promise<void>
  let failed = false
  // Each case has its own folder, storage and process, so they run side by side.
  const run = async (name: string, f: (child: Child, say: (line: string) => void) => Promise<void>) => {
    const home = mkdtempSync("/tmp/ichor-completion-order-"), said: string[] = []
    try { await f((env, ...args) => start(home, env, ...args), line => said.push("  " + line)); said.unshift("PASS " + name) }
    catch (e) { failed = true; said.unshift("FAIL " + name); said.push("  " + (e instanceof Error ? e.message : String(e))) }
    finally { rmSync(home, { recursive: true, force: true }) }
    console.log(said.join("\n"))
  }
  const start = async (home: string, env: Record<string, string>, ...args: string[]) => {
    const proc = Bun.spawn([process.execPath, import.meta.path, ...args], { stdout: "inherit", stderr: process.env.VERBOSE ? "inherit" : "pipe",
      env: { ...process.env, ...env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" } })
    const code = await proc.exited
    assert.equal(code, 0, `${args[0]} exited ${code}: ${proc.stderr ? (await new Response(proc.stderr as ReadableStream).text()).slice(-1_500) : ""}`)
  }
  await Promise.all([
  ...(["repair", "scout"] as const).map(r => run(`${r}: a crash between the two saves never leaves a running task under a delivered quest`, async (child, say) => {
    let down = true
    const ts = fakeTs({ intercept: (path, respond) => down && path.endsWith("/tasks/documents/q-5")
      ? Promise.resolve(Response.json({ error: { code: "unavailable", message: "down" } }, { status: 503 })) : respond() })
    try {
      seed(ts, r)
      await child(ts.env, "crash", r)
      const q = ts.get<Kept>("quest", "q"), t = ts.get<KeptTask>("task", "q-5")
      say(`stored after the crash: quest ${q?.state}, done events ${did(q, "done")}, delivered events ${did(q, "delivered")}; task ${t?.state}, run ended ${t?.run?.ended}`)
      assert.equal(did(q, "done"), 1, "the quest's own save arrived")
      assert.equal(t?.state, "running", "the task's save did not")
      assert.equal(q?.state, "working", `the quest was stored as ${q?.state} while its task was still stored as running`)
      down = false
      await child(ts.env, "restart", r)
      assert.equal(ts.get<KeptTask>("task", "q-5")?.state, "done")
      assert.ok(ts.get<KeptTask>("task", "q-5")?.run?.ended)
      assert.equal(ts.get<Kept>("quest", "q")?.state, r === "scout" ? "delivered" : "judging")
      assert.equal(did(ts.get<Kept>("quest", "q"), "delivered"), r === "scout" ? 1 : 0)
    } finally { await ts.close() }
  })),
  ...([
    ["edits", "edits of the quest and of the task during the wait are stored, and the quest goes on by itself"],
    ["newer", "a newer task from elsewhere wins, and the quest does not go on without it"],
    ["paused", "a pause during the wait stays"],
    ["long", "a long outage is shown on the quest, and ends by itself"],
  ] as const).map(([name, what]) => run(what, child => child({}, name, "repair"))),
  ])
  process.exit(failed ? 1 : 0)
}

// The other phases keep their storage in the same process, so that they can hold back one save.
delete process.env.TS_KEY_FILE
let gate: Promise<void> | undefined
const own = phase === "crash" || phase === "restart" ? undefined : fakeTs({ intercept: async (path, respond) => {
  if (path.endsWith("/tasks/documents/q-5")) await gate
  return respond()
} })
if (own) { seed(own, role!); Object.assign(process.env, own.env) }
const quests = await import("../../src/quests.ts")
const { spyOn } = await import("bun:test")
const { get, save, openStore, confirmWrite, isUnsaved, settled } = await import("../../src/store.ts")
const { move } = await import("../../src/engine/record.ts")
const { deliver } = await import("../../src/engine/land.ts")
const { byAgent } = await import("../../src/servers.ts")
const t3 = await import("../../src/t3.ts")
byAgent.run = async (_, script) => ({ ok: true, err: "", out: "@ready\n" + (script.includes("@part") ? `@part 0 ${commit} ${base} -\n` : "") })
spyOn(t3, "look").mockImplementation(async () => ({ state: "done" as const, link: "", text: JSON.stringify({ done: true, result: "Written", summary: "It works." }) }))
await openStore()
const q = () => get("quest", "q") as Kept, t = () => get("task", "q-5") as KeptTask
const left = () => q().state !== "working"

if (phase === "crash") {
  quests.wakeTask("q", "q-5")
  await until("the worker's result was not taken", () => t().state === "done")
  assert.ok(isUnsaved("task", "q-5"))
  quests.wakeQuest("q")
  for (const end = Date.now() + 1_000; !left() && Date.now() < end;) await Bun.sleep(10)
  // What the Angel and the release do later, with the real last step.
  if (q().state === "judging") {
    move(q(), { state: "going", commit, pushed: Date.now() })
    deliver(get("project", "p")!, q(), "repository")
  }
  await confirmWrite("quest", "q")
  process.exit(0)
}
if (phase === "restart") {
  assert.equal(t().state, "running")
  quests.wakeTask("q", "q-5")
  await until("the work was not taken up again", () => t().state === "done")
  quests.wakeQuest("q")
  await until("the quest did not go on", left)
  assert.equal(isUnsaved("task", "q-5"), false)
  await confirmWrite("quest", "q")
  await settled()
  process.exit(0)
}

const release = Promise.withResolvers<void>()
gate = release.promise
quests.wakeTask("q", "q-5")
await until("the worker's result was not taken", () => t().state === "done")
quests.wakeQuest("q")
await Bun.sleep(150)
assert.equal(q().state, "working", "the quest went on before its task was stored")
if (phase === "edits") {
  // A quest never waits in the store for its task: what the owner says meanwhile is safe at once.
  save("quest", { ...q(), words: ["Also in blue"] })
  await until("the owner's words were held back", () => !!own!.get<Kept>("quest", "q")?.words?.includes("Also in blue"))
  // Replaces the snapshot while its lookup or save is still on the way.
  save("task", { ...t(), summary: "Edited meanwhile" })
  release.resolve()
  await until("the quest did not go on", left)
  assert.equal(own!.get<KeptTask>("task", "q-5")?.state, "done", "the task was not stored first")
  assert.equal(own!.get<KeptTask>("task", "q-5")?.summary, "Edited meanwhile")
  assert.deepEqual(q().words, ["Also in blue"])
} else if (phase === "newer") {
  own!.rawCollection("tasks").set("q-5", { ...part("repair"), id: undefined, state: "waiting", held: [{ n: 9 }], rev: (Date.now() + 60_000) * 1000 })
  release.resolve()
  await until("the newer task was not taken", () => t().state !== "done")
  await Bun.sleep(300)
  assert.equal(q().state, "working")
} else if (phase === "long") {
  const why = "Waiting for storage to save the finished tasks."
  await until("the wait was not shown", () => own!.get<Kept>("quest", "q")?.why === why)
  assert.equal(q().state, "working")
  assert.equal(did(q(), "waits"), 1)
  release.resolve()
  await until("the task was not stored", () => !isUnsaved("task", "q-5"))
  quests.wakeQuest("q") // The next tick.
  await until("the quest did not go on", left)
  assert.notEqual(q().why, why)
} else {
  save("quest", { ...q(), state: "paused", before: "working" })
  release.resolve()
  await until("the task was not stored", () => !isUnsaved("task", "q-5"))
  await Bun.sleep(300)
  assert.equal(q().state, "paused")
  assert.equal(q().before, "working")
}
process.exit(0)
