/** Who broke a shared test, how a group is halved, what Git says about joining, and one job at a time in each workshop. */
import { judge, ONLY_WRITE, party, repair } from "../../src/prompts.ts"
import { afterLanding } from "../../src/after.ts"
import { checksAll, collectQuestProofs, mergeQuestProofs, startFirst } from "../../src/proving.ts"
import { roomForMore } from "../../src/proving.ts"
import { began, queued, questsWait, shopJobs, shopList, shopWait, shopWaiting, takeShop, waits } from "../../src/shop.ts"
import { WAIT_SHOP } from "../../src/status.ts"
import * as store from "../../src/store.ts"
import { bestOwner, blame, halves, readJoin } from "../../src/together.ts"
import { wave } from "../../src/servers.ts"
import { writerSays } from "../writer.ts"
import type { Project, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const eq = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)

{
  const owners = [{ n: 1, files: ["src/chat.ts", "deploy/tests/chat.ts"] }, { n: 2, files: ["src/web/app.tsx"] }]
  const out = "$ bun run check\nsrc/chat.ts(3,4): error TS2304: Cannot find name 'x'.\nerror: app.tsx is broken\nerror: something else\n"
  const lines = blame(out, owners)
  need(lines.get(1)?.some(l => l.includes("src/chat.ts")) && !lines.get(1)!.some(l => l.includes("app.tsx")), `the first gets its own line: ${JSON.stringify([...lines])}`)
  need(lines.get(2)?.some(l => l.includes("app.tsx")), "a file name alone is enough")
  need(lines.get(0)?.some(l => l.includes("something else")), "what names nobody is kept apart")
  eq(bestOwner("The menu in src/web/app.tsx does nothing", owners)?.n, 2, "a finding goes to the one whose file it names")
  eq(bestOwner("It is slow", owners), undefined, "a finding without a file names nobody")
  eq([...blame("error: myapp.tsx is broken", owners).keys()], [0], "part of another name is no hit")
}

eq(halves([1, 2, 3], [2]), [[2], [1, 3]], "the suspect is tried apart from the others")
eq(halves([1, 2, 3, 4], []), [[3, 4], [1, 2]], "without a hint it is cut in the middle")
eq(halves([1, 2], [1, 2]), [[2], [1]], "when all are suspects too, so that it ends")

{
  const h = "a".repeat(40), t = "b".repeat(40)
  const j = readJoin(`@file 1 src/a.ts\n@in 1\n@there 2\n@later 3\n@clash 4\n@with 4 shared file.txt\n@head ${h} ${t} ichor/q1-together-aaaaaaaa\n@subj Main: "x"`)!
  eq([j.in, j.there, j.later, [...j.clash], j.files.get(1), j.ref, j.subject], [[1], [2], [3], [[4, ["shared file.txt"]]], ["src/a.ts"], "ichor/q1-together-aaaaaaaa", 'Main: "x"'], "what Git said")
  eq(readJoin(`@in 1\n@head ${h} ${t} \n@subj x`)?.ref, undefined, "one alone on the newest main needs no branch of its own")
  eq(readJoin("fatal: gone"), undefined, "no head, no answer")
}

{
  const load = () => ({ at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 })
  const project = (id: string, more: Partial<Project> = {}): Project => store.save("project", { id, name: id, url: "u", branch: "main", rule: "any", servers: [], push: "alone", models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }, ...more })
  for (const s of store.all("server")) store.remove("server", s.id)
  const put = (id: string, more = {}) => { store.save("server", { id, ssh: null, on: true, ...more }); store.show("server", { id, ssh: null, on: true, load: load(), ...more }) }
  put("one"); put("two", { load: { ...load(), load1: 7 } })
  const a = project("a"), b = project("b")
  const first = takeShop(a, "Quest 1")!, second = takeShop(b, "Quest 2")!
  eq([first.server.id, second.server.id], ["one", "two"], "the server with idle cores first, then the other")
  eq(takeShop(a, "Quest 3"), undefined, "never two jobs on one server, whatever the workspace")
  eq(shopWait(a), { wait: WAIT_SHOP, cause: "room" }, "it waits for its turn")
  eq(shopWaiting().map(w => w.project), ["a"], "a rented machine can see who waits")
  for (const n of [4, 5]) waits(a, `Test of quest ${n}`)
  eq(shopWaiting()[0]!.many, 3, "each test that waits is counted, also one that is not the next")
  put("rent", { rented: { instance: "i", state: "awake", made: 1, project: "a" } })
  eq(takeShop(a, "Quest 3"), undefined, "a rented machine takes no job unless it is meant for it")
  put("rent", { rented: { instance: "i", state: "awake", made: 1, project: "a", shop: true } })
  queued.set("rent", 2)
  eq(takeShop(a, "Quest 3"), undefined, "where commands stand in line no other test begins")
  queued.clear()
  const third = takeShop(a, "Quest 3")!
  eq(third.server.id, "rent", "a rented workshop is one more place")
  eq(shopJobs().length, 3, "three servers, three jobs")
  first.leave(); first.leave()
  second.leave()
  const resumed = takeShop(a, "Resumed test", undefined, "rent")!
  eq(resumed.server.id, "rent", "a restart keeps the original rental even when owned capacity returns")
  resumed.leave()
  const fourth = takeShop(a, "Quest 4")!
  eq(fourth.server.id, "one", "a free owned server takes new work ahead of an awake rental")
  const overflow = takeShop(a, "Overflow")!
  eq(overflow.server.id, "rent", "a hot owned server stays behind an open rental")
  overflow.leave()
  put("two", { load: { ...load(), load1: 2 } })
  const recovered = takeShop(a, "Recovered capacity")!
  eq(recovered.server.id, "two", "both owned workshops take work before adding to the rental")
  recovered.leave()
  const beside = takeShop(a, "Whole check", "rented")!
  const owned = takeShop(a, "Owned only", "own")!
  eq(owned.server.id, "two", "explicit routing leaves the owned workshop available")
  put("rent2", { rented: { instance: "i2", state: "awake", made: 1, project: "a", shop: true } })
  const packed = takeShop(a, "Quest 5")!
  eq(packed.server.id, "rent", "the fullest rented one that has room is filled first, so that the empty one falls asleep")
  packed.leave(); store.remove("server", "rent2")
  eq(beside.server.id, "rent", "a rented one with idle cores takes one more job beside the first")
  beside.leave()
  third.leave()
  eq(takeShop(a, "Whole check", "rented")?.server.id, "rent", "the long check asks for the rented one alone")
  eq(takeShop(b, "Whole check", "rented"), undefined, "which is not there for another workspace")
  first.leave()
  eq(shopJobs().filter(j => j.server === "one").length, 1, "leaving twice frees nobody else's place")
  {
    // Resume on the original server even though another has more idle cores.
    owned.leave()
    fourth.leave()
    const back = takeShop(b, "Quest 2, after a restart", "own", "two")!
    eq(back.server.id, "two", "back to where it ran")
    back.leave()
    eq(takeShop(b, "Quest 4 again")?.server.id, "one", "the owned workshop with more idle cores goes first")
    // Right after a restart that server is not measured yet. The test waits for it and does not begin anew on another one.
    store.show("server", { id: "two", ssh: null, on: true })
    eq(takeShop(b, "Quest 2, right after a restart", undefined, "two"), undefined, "it waits for its server")
    put("three")
    eq(takeShop(b, "Quest 2, right after a restart", undefined, "two"), undefined, "also when another one is free")
    began.from = Date.now() - 60_000
    const other = takeShop(b, "Quest 2, a minute later", undefined, "two")!
    eq(other.server.id, "three", "but not for ever")
    other.leave(); store.remove("server", "three"); began.from = Date.now(); put("two", { load: { ...load(), load1: 7 } })
  }
  {
    // A long check that nobody waits for makes room for a quest, once, and only for a quest.
    const c = project("c", { rule: "only", servers: ["soft"] }); put("soft")
    let ended = 0
    const long = takeShop(c, "Whole check", undefined, undefined, () => { ended++ })!
    eq(takeShop(c, "Another whole check", undefined, undefined, () => {}), undefined, "one long check does not end the other")
    eq(ended, 0, "nobody waits yet")
    eq(takeShop(c, "Quest 9"), undefined, "its place is not free at once")
    takeShop(c, "Quest 9")
    eq([ended, questsWait()], [1, true], "it is ended once, and the quest is known to wait")
    long.leave()
    const nine = takeShop(c, "Quest 9")!
    eq([nine.server.id, shopList().find(j => j.server === "soft")?.what], ["soft", "Quest 9"], "then the quest has it")
    nine.leave(); store.remove("server", "soft")
  }
  put("two", { load: { ...load(), freeGb: 1 } })
  eq(takeShop(a, "Quest 5")?.server.id, "rent", "a rented machine takes one more while its cores have room")
  put("rent", { rented: { instance: "i", state: "awake", made: 1, project: "a", shop: true }, load: { ...load(), load1: 7 } })
  eq(takeShop(a, "Quest 6"), undefined, "no job where memory is short, and none where the cores are busy")
}

{
  const machine = (load1: number, freeGb: number, rented = true) => ({ id: "m", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1, freeGb, totalGb: 8, diskGb: 10 }, ...(rented && { rented: { instance: "i", state: "awake", made: 1, project: "a" } }) }) as never
  eq([roomForMore(machine(2, 5), 4), roomForMore(machine(3.6, 5), 4), roomForMore(machine(1, 2), 4), roomForMore(machine(1, 5), 12), roomForMore(machine(1, 5, false), 3)], [true, false, false, false, false], "one more only with cores and memory left, on a rented machine")
}

{
  // Threads start in waves of six on each server; the next one begins when one of them has begun.
  const begun: number[] = [], ends: (() => void)[] = []
  const all = Array.from({ length: 30 }, (_, i) => wave("w").then(end => { begun.push(i); ends.push(end) }))
  await Bun.sleep(5)
  eq(begun.length, 6, "six at the same moment")
  while (begun.length < 30) { ends.shift()!(); await Bun.sleep(1) }
  await Promise.all(all)
  for (const end of ends) end()
}

{
  const q = { id: "q", n: 5, project: "a", title: "T", goal: "G", state: "working", round: 1, at: 1 } as Quest
  const t = { id: "q-1", quest: "q", n: 1, title: "Part", brief: "B", role: "builder", done_means: "D", after: [], state: "running", tries: 1, prove: [{ run: "bun deploy/tests/a.ts", before: true }] } as Task
  const p = store.get("project", "a")!
  for (const text of [party(p, q, t, { base: "origin/ichor/q5", branch: "ichor/q5-1-abc", before: [], files: "" }), repair(p, q, { ...t, role: "repair" }, { base: "b", branch: "c", questBranch: "ichor/q5" })])
    need(text.includes(ONLY_WRITE) && /not install packages, compile/i.test(text), "a writing agent is told not to compile")
  // Two parts name one test, and it must fail on the code from before the part that says so.
  const plan = collectQuestProofs([{ ...t, state: "done", base: "base1", prove: [{ run: "bun x.ts" }, { run: "bun run check" }] }, { ...t, n: 2, id: "q-2", state: "done", base: "base2", prove: [{ run: "bun x.ts", before: true, files: ["x.ts"] }, { run: "bun run check" }] }] as Task[])
  eq(plan.runWants, [{ run: "bun x.ts", before: true, files: ["x.ts"] }, { run: "bun run check" }], "each command once")
  eq(plan.runBases, ["main", "main"], "the old code is the main branch without the quest")
  eq(collectQuestProofs([{ ...t, role: "repair", state: "done", base: "base1", prove: [{ run: "bun x.ts", before: true }] }] as Task[]).runBases, ["base1"], "for a repair it is the quest before the repair")
}

{
  // Before going live: that it starts, and the tests of the parts. The whole check comes after.
  const t = { id: "q-1", quest: "q", n: 1, title: "Part", after: [], state: "done", tries: 1, prove: [{ run: "bun a.ts", before: true }, { run: "bun run check" }] } as unknown as Task
  const plan = collectQuestProofs([t])
  eq(startFirst(plan, undefined), plan, "without a start test nothing changes")
  const first = startFirst(plan, "bun deploy/starts.ts")
  eq(first.runWants.map(w => w.run), ["bun deploy/starts.ts", "bun a.ts"], "the start test and the part's own test")
  const said = mergeQuestProofs(first, [{ id: "P0", what: first.runWants[0]!, state: "ok" }, { id: "P1", what: first.runWants[1]!, state: "ok" }])
  eq(said.map(p => [p.id, p.state]), [["P0", "ok"], ["P1", "ok"], ["P2", "waits"]], "the whole check is said to come later")
  const older = startFirst(plan, undefined, false, true)
  eq([older.runWants.map(w => w.run), older.runIds, older.entries.map(e => e.after ?? false)], [["bun a.ts"], ["P1"], [false, true]], "a version from before the start test does not run the whole check either")
  const last = startFirst(collectQuestProofs([t], said), "bun deploy/starts.ts", true)
  eq(last.runWants.map(w => w.run), ["bun deploy/starts.ts"], "just before going live only that it starts")
  eq(mergeQuestProofs(last, [{ id: "P0", what: last.runWants[0]!, state: "ok" }], said).map(p => p.state), ["ok", "ok", "waits"], "what the parts proved stands")
  eq(afterLanding({}, "c1", []), undefined, "no whole check known, nothing to run")
  const a = afterLanding({}, "c1", [{ run: "bun run check", before: true }], 5)!
  eq(a, { commit: "c1", run: { run: "bun run check" }, at: 5, state: "waits" }, "it runs on what is live")
  eq(afterLanding({ after: { ...a, state: "bad", quest: 7 } }, "c2", [], 6), { ...a, commit: "c2", at: 6, quest: 7 }, "the newest version counts, and the open repair is kept")
}

{
  const p = store.get("project", "a")!, q = { id: "q", n: 5, project: "a", title: "T", goal: "G", state: "judging", round: 1, at: 1 } as Quest
  need(judge(p, q, { tasks: [], files: "", passed: "abc123" }).includes("git diff abc123..HEAD"), "after a join the Angel looks at the join alone")
  need(!judge(p, q, { tasks: [], files: "" }).includes("You passed this quest already"), "else it looks at everything")
  for (const run of ["bun deploy/check.ts", "bun run phone", "bun deploy/tests.ts", "bun run check"]) need(checksAll(run), `${run} is a whole check`)
  for (const run of ["bun deploy/tests/a.ts", "bun run phone --only menu", "bun deploy/trial.ts x"]) need(!checksAll(run), `${run} is one test`)
}

for (const b of ["ichor/q5-1-11oab", "ichor/q12-13-3blyn"]) need(writerSays(b, {}), `${b} only writes`)
for (const b of ["ichor/q5-judge-2", "ichor/q5-plan-1", "main", "ui/speed", "ichor/q5", ""]) need(!writerSays(b, {}), `${b} may run everything`)
need(!writerSays("ichor/q5-1-11oab", { ICHOR_PROOF: "x" }), "Ichor's own run is never refused")

console.log("All together tests passed.")
process.exit(0)
