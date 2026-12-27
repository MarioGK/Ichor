import type { Question } from "../../src/types.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { finishFakeThread, gitCmd, quests, readFakeThread, scenario } from "../trial-kit.ts"

const title = "Check and push the exact rebased commit"
const shared = { run: "test -f docs.md" }

await scenario("required work survives docs finishing before the original shipping builder pushes", async c => {
  const { working } = await import("../../src/engine/working.ts")
  const p = c.project()
  const builders = new Map<number, Turn>()
  const reviewed: string[] = []
  c.agent(byRole({
    leader: json({ summary: "Ship and document.", hard: 1, tasks: [
      { n: 1, title, brief: "Implement deploy/ship.ts", role: "builder", done_means: "Shipping is checked", proof: [{ run: "test -f deploy/ship.ts", before: true }], files: ["deploy/ship.ts"], after: [] },
      { n: 2, title: "Document shipping", brief: "Write docs.md", role: "builder", done_means: "Documented", proof: [shared], files: ["docs.md"], after: [] },
    ], tests: ["Shipping is checked"], ask: false }),
    builder: t => {
      builders.set(t.title.includes("Check and push") ? 1 : 2, t)
      return { status: "running", text: "" }
    },
    judge: () => {
      reviewed.push(gitCmd(["--git-dir", p.url, "rev-parse", `ichor/q${q.n}`]).trim())
      return json({ passed: true, evidence: ["Both changes joined"], problems: [] })
    },
  }))
  const q = c.post(p, { title: "Protect shipping", goal: "Check the rebased commit and document it" })
  await c.waitUntil("both original workers attached", () => builders.size === 2 &&
    c.tasks(q.id).every(t => t.state === "running" && t.run?.thread === builders.get(t.n)?.thread))
  const worker = builders.get(1)!, docs = builders.get(2)!
  worker.write("deploy/ship.ts", "export const checked = true\n")
  docs.write("docs.md", "Check before pushing.\n")
  docs.ship("Document shipping")
  finishFakeThread(docs.thread, json({ done: true, summary: "Documented shipping" }))
  await c.waitFor(q.id, () => c.tasks(q.id).some(t => t.n === 2 && t.state === "done"))
  for (let i = 0; i < 2; i++) {
    await working(p, c.store.get("quest", q.id)!)
    const task = c.tasks(q.id).find(t => t.n === 1)
    need(task?.state === "running" && task.run?.thread === worker.thread && !task.run.ended, "Docs completion lost the original shipping worker")
    need(readFakeThread(worker.thread)?.status === "running" && !reviewed.length, "Worker interrupted or review started early")
    need(!worker.git("ls-remote", "origin", `refs/heads/${worker.branch}`).trim(), "Builder already pushed")
  }
  const commit = worker.ship("Check the rebased commit")
  finishFakeThread(worker.thread, json({ done: true, summary: "Checked shipping" }))
  await c.waitFor(q.id, x => x.state === "delivered")
  need(reviewed.length && c.tasks(q.id).find(t => t.n === 1)?.commit === commit, "Missing original implementation commit")
  gitCmd(["--git-dir", p.url, "merge-base", "--is-ancestor", commit, reviewed[0]!])
  need(c.mainFile(p, "deploy/ship.ts").includes("checked") && c.mainFile(p, "docs.md").includes("pushing"), "Missing delivered work")
})

await scenario("required work survives ambiguous titles, protected testers and repeated ticks", async c => {
  const { working, onlyTries } = await import("../../src/engine/working.ts")
  const { readTasks } = await import("../../src/engine/plan.ts")
  const p = c.project()
  const q: Kept = { id: "required", n: 73, project: p.id, title, goal: title, state: "working", round: 1, at: Date.now() }
  const done: KeptTask = { id: "docs", quest: q.id, n: 2, title: "Docs", brief: "Docs", role: "builder", state: "done", tries: 1, after: [], prove: [shared] }
  const optional: KeptTask = { id: "measurement", quest: q.id, n: 1, title: "Measure", brief: "Measure", role: "tester", optionalMeasurement: true, after: [], state: "waiting", tries: 0, prove: [shared] }
  const run = { thread: "original", server: "alpha", model: "model", started: Date.now(), link: "" }
  const key = `task ${optional.id}`
  const question: Question = { state: "open", id: "ask", n: 1, who: "task", task: 1, thread: run.thread, server: run.server, at: Date.now(), kind: "asked", about: "other", parts: [{ text: "Which?", choices: [] }] }
  const cases: Partial<KeptTask>[] = [
    ...["Check", "Verify", "Test", "Prove", "Try", "Measure", "Benchmark", "Compare"].map(word => ({ role: "builder" as const, title: word + " the change" })),
    { role: "builder", title: "Measure before and after", optionalMeasurement: undefined, state: "running", run, tries: 1 },
    { role: undefined }, { role: "scout" }, { role: "repair" }, { optionalMeasurement: undefined },
    { prove: [{ run: "bun test" }] }, { prove: [{ ...shared, before: true }] }, { needsProof: true },
    { files: ["ship.ts"] }, { after: [2] }, { held: [{ n: 2, file: "docs.md" }] },
    { tries: 1 }, { tried: ["retry"] }, { parked: { thread: run.thread } }, { run }, { check: run },
    { state: "running", run }, { workerStart: { ...run, key, token: "launch", title, branch: "part", base: "base", had: 0, phase: "submit" } },
  ]
  c.store.save("task", done)
  for (const change of cases) {
    const t = { ...optional, ...change }
    need(!onlyTries(t, [t, done], q), "Unsafe omission " + JSON.stringify(change))
    c.store.save("quest", q)
    c.store.save("task", t)
    // Reserve the fake worker while stepping so no real launch can race the fixture.
    quests.busy.add(key)
    try {
      await working(p, q)
      await working(p, q)
      need(c.store.get("task", t.id) === t && c.store.get("quest", q.id)?.state === "working", "Lost " + JSON.stringify(change))
    } finally { quests.busy.delete(key) }
  }
  need(!onlyTries(optional, [optional, { ...done, after: [1] }], q), "Dropped a prerequisite")
  need(!onlyTries(optional, [optional, done], { ...q, scope: { tasks: [2], retired: ["run:test -f docs.md|0"], history: [] } }), "Relied on retired proof")
  for (const marker of ["true", 1, false, undefined, true]) for (const role of ["tester", "builder", "repair", "scout", undefined]) {
    const [parsed] = readTasks([{ title, brief: title, role, optionalMeasurement: marker }])
    need(parsed?.optionalMeasurement === (role === "tester" && marker === true ? true : undefined), "Incorrect marker parsing")
  }
  c.store.save("task", optional)
  for (const state of ["open", "answered"] as const) {
    const item = { ...question, state, answer: state === "answered" ? "Yes" : undefined }
    const current = c.store.save("quest", { ...q, questions: [item] })
    // Block only the queued launch, after the synchronous omission decision.
    const tick = working(p, current)
    quests.busy.add(key)
    try {
      await tick
      need(c.store.get("task", optional.id) && c.store.get("quest", q.id)?.questions?.[0] === item, "Lost question or pending answer")
    } finally { quests.busy.delete(key) }
  }
  c.store.save("quest", q)
  quests.busy.add(key)
  try {
    await working(p, q)
    need(c.store.get("task", optional.id), "Lost a reserved launch")
  } finally { quests.busy.delete(key) }
})

await scenario("required work survives omission of only an untouched optional measurement", async c => {
  const { working } = await import("../../src/engine/working.ts")
  const p = c.project()
  c.agent(byRole({ leader: json({ summary: "Docs and timing", hard: 1, ask: true, tests: ["Docs exist"], tasks: [
    { n: 1, title: "Write docs", brief: "Document it", role: "builder", files: ["docs.md"], proof: [shared], after: [] },
    { n: 2, title: "Time it", brief: "Optional timing", role: "tester", optionalMeasurement: true, files: [], proof: [shared], after: [] },
  ] }) }))
  const q = c.post(p, { title: "Documentation", goal: "Write docs and optionally measure" })
  const planned = await c.waitFor(q.id, x => x.state === "asking")
  const [docs, timing] = c.tasks(q.id) as KeptTask[]
  need(docs && timing?.optionalMeasurement === true, "Plan lost the marker")
  c.store.save("task", { ...docs, state: "done", tries: 1 })
  const current: Kept = { ...planned, state: "working", rest: { quest: 42, what: ["Elsewhere"], omitted: ["Earlier"] } }
  c.store.save("quest", current)
  await working(p, current)
  await working(p, c.store.get("quest", q.id)!)
  const after = c.store.get("quest", q.id) as Kept
  need(after.state === "judging" && c.tasks(q.id).length === 1 && c.tasks(q.id)[0]?.prove?.[0]?.run === shared.run, "Lost shared proof")
  need(after.rest?.quest === 42 && after.rest.what.join() === "Elsewhere" && after.rest.omitted?.join() === "Earlier,Time it", "Lost or duplicated omissions")
})
