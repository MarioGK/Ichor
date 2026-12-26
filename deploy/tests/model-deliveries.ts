import { deepStrictEqual as same, strictEqual as equal, ok } from "node:assert"
import { recentModelHistory, type ModelReport } from "../../src/model-history.ts"
import type { Happened, Quest, Run, Task } from "../../src/types.ts"

const A = "example/a", B = "example/b", helper = "example/helper"
const quest = (n = 1, events: Happened[] = []): Quest => ({
  id: "q" + n, n, project: "home", title: "Build", goal: "Ship", small: true,
  at: 0, ended: 1000 + n, round: 1, state: "delivered", events,
})
const task = (over: Partial<Task> = {}): Task => ({
  id: "one", quest: "q1", n: 1, model: "planned", role: "builder", state: "done",
  title: "Write", brief: "Code", after: [], tries: 1, ...over,
})
const run = (model: string, started: number, ended?: number): Run =>
  ({ model, server: "s", thread: "t", link: "", started, ended })
const begin = (at: number, model: string, n = 1): Happened => ({ what: "begun", at, model, n })
const done = (at: number, n = 1): Happened => ({ what: "done", at, n })
const report = (events: Happened[], tasks = [task()], over: Partial<Quest> = {}) =>
  recentModelHistory([{ ...quest(1, events), ...over }], tasks, "home")
function row(r: ModelReport, model: string) {
  const found = r.rows.find(x => x.model === model)
  ok(found, JSON.stringify(r))
  return found
}

{
  const events: Happened[] = [
    begin(10, A + ":low"), { what: "again", n: 1, at: 40, cause: "fault", model: A },
    begin(50, B), done(150),
  ]
  const t = task({ tries: 2, run: run(B + ":high", 50, 130) })
  const r = report([...events, ...events], [t, { ...t, id: "duplicate" }])
  equal(r.taskCount, 1)
  equal(r.unknownFinished, 0)
  equal(r.rows.length, 2)
  same(row(r, A), { model: A, started: 1, firstTry: 0, repaired: 1, finished: 0, repairTasks: 0, attempts: 1, timedAttempts: 1, measuredMs: 30 })
  same(row(r, B), { model: B, started: 0, firstTry: 0, repaired: 0, finished: 1, repairTasks: 0, attempts: 1, timedAttempts: 1, measuredMs: 80 })
  same(r.samples, [{ quest: "q1", model: A, firstMs: 30, totalMs: 110, complete: true }])

  const repair = task({ n: 2, role: "repair", run: run(B, 200, 240) })
  const back: Happened = { what: "back", at: 180, cause: "fault", n: 1 }
  const repaired = report([...events, back], [t, repair], { round: 2 })
  equal(repaired.taskCount, 2)
  equal(row(repaired, B).repairTasks, 1)
  equal(row(repaired, B).finished, 2)
  same(repaired.samples, [{ quest: "q1", model: A, firstMs: 30, totalMs: 150, complete: true }])
  equal(report([...events, back], [t]).samples[0]!.complete, false)
  equal(report(events, [t, { ...repair, state: "running" }]).samples[0]!.complete, false)
  equal(report(events, [t, { ...repair, role: "builder" }]).samples.length, 0)
  equal(report(events, [t], { small: false }).samples.length, 0)
  equal(report(events, [t], { large: { at: 2, why: "risk" } }).samples.length, 0)
  equal(report([...events, { what: "large", at: 170 }], [t]).samples.length, 0)
}

{
  const r = report([
    begin(0, A), { what: "check", at: 10, n: 1, model: helper },
    { what: "again", at: 70, n: 1, model: helper, cause: "fault" },
    begin(80, A), { what: "again", at: 100, n: 1, why: "No usable answer." },
    begin(110, A), { what: "check", at: 140, n: 1, model: helper },
    { what: "lost", at: 180, n: 1, who: "check", cause: "server", model: helper }, done(200),
  ], [task({ tries: 3 })])
  same(r.rows, [{ model: A, started: 1, firstTry: 0, repaired: 1, finished: 1, repairTasks: 0, attempts: 3, timedAttempts: 3, measuredMs: 60 }])
  equal(r.samples[0]!.complete, false)
}

{
  const r = report([
    begin(0, A), { what: "lost", who: "task", n: 1, at: 2, cause: "limit" },
    begin(5, A), { what: "lost", who: "task", n: 1, at: 8, cause: "server" },
    begin(10, A), { what: "again", n: 1, at: 15, why: "It does not merge." },
    begin(20, B), done(30),
  ])
  equal(row(r, A).started, 0)
  equal(row(r, A).repaired, 0)
  equal(row(r, A).measuredMs, 10)
  equal(row(r, B).firstTry, 1)
  same(r.samples, [{ quest: "q1", model: A, firstMs: 2, totalMs: 20, complete: false }])
}

{
  const r = report([begin(1, A, 4), done(5, 4)], [
    task({ run: run(A, 0, 10), role: undefined }),
    task({ n: 2, run: run(A, 20), tries: 2 }),
    task({ n: 3 }),
    task({ n: 4, run: run(B, 1, 5) }),
    task({ n: 5, run: run(A, 80, 70) }),
    task({ n: 6, role: "scout", run: run(helper, 0, 50) }),
    task({ n: 7, role: "tester", run: run(helper, 0, 50) }),
    task({ n: 8, state: "stuck", run: run(helper, 0, 50) }),
  ])
  equal(r.taskCount, 5)
  equal(r.unknownFinished, 2)
  equal(r.rows.length, 1)
  equal(row(r, A).attempts, 3)
  equal(row(r, A).timedAttempts, 1)
  equal(row(r, A).measuredMs, 10)
  const conflict = report([], [task({ run: run(A, 0, 10) }), task({ run: run(B, 0, 10) })])
  equal(conflict.taskCount, 1)
  equal(conflict.unknownFinished, 1)
  equal(conflict.samples[0]!.complete, false)
  ok(Number.isNaN(conflict.samples[0]!.totalMs))
  const partial = report([], [task({ run: run(B, 3, 6), tries: 2 })])
  equal(row(partial, B).finished, 1)
  equal(row(partial, B).started, 0)
  equal(partial.samples[0]!.complete, false)
  const untimed = report([begin(1, A)])
  equal(untimed.unknownFinished, 1)
  equal(row(untimed, A).timedAttempts, 0)
  equal(untimed.samples[0]!.complete, false)
  const tail = report([begin(0, A), { what: "again", at: 10, cause: "answer", n: 1 }],
    [task({ tries: 2, run: run(B, 20, 50) })])
  equal(row(tail, A).repaired, 1)
  equal(row(tail, B).finished, 1)
  equal(tail.samples[0]!.totalMs, 40)
}

{
  const quests = Array.from({ length: 52 }, (_, i) => quest(i + 1))
  quests[0] = { ...quest(1, [{ what: "delivered", at: 2000 }]), ended: undefined }
  quests[2]!.ended = quests[3]!.ended
  quests.push(quest(52), { ...quest(100), project: "away" }, { ...quest(101), state: "stopped" })
  const tasks = quests.filter(q => q.n !== 52).map(q => task({ quest: q.id, run: run(q.n === 2 || q.n === 3 || q.n > 52 ? B : A, 0, 10) }))
  const r = recentModelHistory(quests, tasks, "home")
  equal(r.questCount, 50)
  equal(r.taskCount, 49)
  equal(r.rows.length, 1)
  equal(row(r, A).finished, 49)
  equal(r.samples[0]!.quest, "q1")
  equal(r.samples.at(-1)!.quest, "q4")
  same(recentModelHistory([...quests].reverse(), tasks, "home"), r)
  same(recentModelHistory(quests, tasks, "empty"), { questCount: 0, taskCount: 0, unknownFinished: 0, rows: [], samples: [] })
}

console.log("Model deliveries, retries, measured time and the 50-quest workspace window passed.")
