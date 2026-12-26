/** The hour of a quest never throws, and quests that got stuck over the clock go on by themselves. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"
import type { Project, Run } from "../../src/types.ts"
// A second process whose environment holds only made-up places, so that nothing here can reach the real T3 Code.
if (!process.env.HOUR_TMP) {
  const dir = mkdtempSync("/tmp/ichor-hour-")
  mkdirSync(join(dir, "home"))
  const p = Bun.spawn([process.execPath, import.meta.path], { env: { PATH: process.env.PATH!, HOME: join(dir, "home"), HOUR_TMP: dir, ICHOR_HOME: join(dir, "ichor"), ICHOR_TEST: "1", T3CODE_HOME: join(dir, "t3") }, stdout: "inherit", stderr: "inherit" })
  const code = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(code)
}
const { all, get, remove, save } = await import("../../src/store.ts")
const quests = await import("../../src/quests.ts")
const { stuckHelp } = await import("../../src/stuck.ts")
stuckHelp.on = false

const project = { id: "p", name: "Hour", url: join(process.env.HOUR_TMP!, "no-such-repository.git"), branch: "main", rule: "any", servers: [], push: "alone", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } } as unknown as Project
save("project", project)

let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }
/** Each case reports by itself, also when what it calls throws. */
const test = async (what: string, f: () => unknown) => {
  try { await f() } catch (e) { ok(what, false, e instanceof Error ? e.message : String(e)) }
}

const MIN = 60_000
const run = (thread: string, more: Partial<Run> = {}): Run => ({ server: "none", thread, link: "l", model: "a/b", started: Date.now(), ...more })
function quest(state: Kept["state"], minutes: number, partStates: KeptTask["state"][], more: Partial<Kept> = {}): Kept {
  const n = 1 + Math.max(0, ...all("quest").map(q => q.n)), id = `q${n}`, at = Date.now() - minutes * MIN
  partStates.forEach((s, i) => save("task", { id: `${id}-t${i + 1}`, quest: id, n: i + 1, title: `Part ${i + 1}`, brief: "Write it.", role: "builder", after: [], state: s, tries: 0 } as KeptTask))
  return save("quest", { id, n, project: "p", title: `Quest ${n}`, goal: "Something.", state, round: 1, at, clock: { from: at }, events: [{ at, what: "posted" }], ...more } as Kept) as Kept
}
const now = (q: Kept) => get("quest", q.id) as Kept
const parts = (q: Kept) => quests.tasksOf(q)

// The real engine comes first, so that a fault of the clock shows with its own message.
await test("a step of the engine", async () => {
  const q = quest("judging", 50, ["done", "done"], { judge: run("first"), commit: "c", provedCommit: "c" })
  quests.tick()
  await Bun.sleep(300)
  ok("a step of the engine does not throw for a quest whose parts are all written", now(q).state === "judging" && !now(q).why?.includes("Cannot access"), `${now(q).state}, ${now(q).why ?? "no reason"}`)
  for (const t of parts(q)) remove("task", t.id)
  remove("quest", q.id)
})

for (const state of ["working", "judging"] as const) for (const minutes of [50, 100]) {
  const what = `${state}, all parts written, ${minutes} minutes: it goes on`
  await test(what, () => {
    const q = quest(state, minutes, ["done", "done"])
    const changed = quests.keepHour(project, q)
    ok(what, !changed && now(q).state === state, now(q).state)
  })
}

await test("30 minutes with an open part", () => {
  const q = quest("working", 30, ["waiting"])
  ok("30 minutes with an open part: nothing is cut", !quests.keepHour(project, q) && now(q).state === "working", now(q).state)
})

await test("50 minutes with one part written and one open", () => {
  const q = quest("working", 50, ["done", "waiting"])
  const changed = quests.keepHour(project, q)
  ok("50 minutes: the written part goes live and the open one becomes the next quest", changed && now(q).state === "working" && now(q).rest?.quest !== undefined && parts(q).map(t => t.state).join() === "done", `${now(q).state}, rest ${now(q).rest?.quest}`)
})

await test("50 minutes without a plan", () => {
  const q = quest("planning", 50, [])
  ok("planning without parts at 50 minutes goes on", !quests.keepHour(project, q) && now(q).state === "planning", now(q).state)
})

for (const [minutes, part] of [[61, "waiting"], [121, "done"]] as const) {
  const what = `the last limit at ${minutes} minutes`
  await test(what, () => {
    const q = quest("working", minutes, [part])
    const changed = quests.keepHour(project, q)
    ok(`${what}: it begins again`, changed && now(q).state === "planning" && now(q).clock?.again === 1, now(q).state)
    const second = quest("working", minutes, [part], { clock: { from: Date.now() - minutes * MIN, again: 1 } })
    const stopped = quests.keepHour(project, second)
    ok(`${what}, the second time: it is stuck`, stopped && now(second).state === "stuck", now(second).state)
  })
}

await test("quests that got stuck over the clock", () => {
  const fault = "Cannot access 'done' before initialization."
  const since = Date.now() - 180 * MIN, from = since - 47 * MIN
  const stuck = (partStates: KeptTask["state"][], more: Partial<Kept> = {}, why = fault, before: NonNullable<Kept["events"]> = []) =>
    quest("stuck", 0, partStates, { round: 4, why, help: {} as Kept["help"], at: from, clock: { from }, events: [{ at: from, what: "posted" }, ...before, { at: since, what: "stuck", cause: "error", why }], ...more })
  const angel = stuck(["done", "done"], { judge: run("angel"), commit: "c", provedCommit: "c" })
  const building = stuck(["done", "running"])
  const written = stuck(["done", "done"], { judge: run("old", { ended: since }) })
  const planning = stuck([], { leader: run("leader") })
  const again = stuck(["stuck"], { replanned: "The first plan failed." }, fault, [{ at: from, what: "planned" }, { at: from, what: "step", step: "branch" }])
  const other = stuck(["waiting"], {}, "Something else.")
  const once = stuck(["waiting"], { wentOn: true })
  const running = JSON.stringify(parts(building))

  quests.goOnAfterFault()

  const a = now(angel), minutes = (Date.now() - (a.clock?.from ?? 0)) / MIN
  ok("with its Angel it goes on in the same round", a.state === "judging" && a.judge?.thread === "angel" && !a.judge.ended && a.round === 4 && a.provedCommit === "c", `${a.state}, round ${a.round}`)
  ok("its help and reason are gone, and the time in which it was stuck does not count", !a.help && !a.why && Math.abs(minutes - 47) < 1, `${Math.round(minutes)} minutes`)
  ok("and the clock lets it be", !quests.keepHour(project, a) && now(angel).state === "judging", now(angel).state)
  ok("a running part stays as it was", now(building).state === "working" && JSON.stringify(parts(building)) === running, now(building).state)
  ok("with all parts written and no Angel it is put together again", now(written).state === "working", now(written).state)
  ok("with its Leader it goes on planning", now(planning).state === "planning" && now(planning).leader?.thread === "leader" && !now(planning).leader?.ended, now(planning).state)
  ok("a new plan that was being made goes on", now(again).state === "planning", now(again).state)
  ok("one that is stuck over something else stays", now(other).state === "stuck", now(other).state)
  ok("one goes on by itself only once", now(once).state === "stuck", now(once).state)
})

console.log(bad ? `FAIL: ${bad} wrong` : "The hour works.")
process.exit(bad ? 1 : 0)
